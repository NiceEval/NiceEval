import { CurrentAttemptCredentials } from "../context/attempt-sensitive-values.ts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { makeSendFailure, normalizeSendFailure } from "../context/send-failures.ts";
import { makeSandboxAgent } from "../define.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import { jsonCommandSensitiveValues, knownSensitiveValues, redactSensitiveEvidence } from "../sandbox/redaction.ts";
import type { SandboxCommand } from "../sandbox/commands.ts";
import type { AgentInstallationManifest, McpServer, SandboxAgent, SkillSpec, TurnEvidenceCoverage } from "../types.ts";
import { getEnv, requireEnv } from "../util.ts";
import { createAmpProgressTracker, parseAmpStream } from "./amp-stream.ts";
import { DEFAULT_AMP_CLI_VERSION, resolveExactCliVersion } from "./coding-cli-versions.ts";
import { assertMcpServers, isHttpMcp, mcpManifestEntries } from "./mcp.ts";
import {
  assertJsonNativeConfig,
  loadNativeConfigFileEffect,
  uploadNativeConfigFileEffect,
  type LoadedNativeConfig,
} from "./native-config.ts";
import { createNpmCliInstaller, resolveAgentBinEffect } from "./npm-staged.ts";
import {
  assertAgentLifecycleNames,
  registerAgentLifecycleHookCommands,
  runPostSetupHooks,
  runPreTeardownHooks,
} from "./post-setup.ts";
import { shared } from "./shared.ts";
import { installSkills } from "./skills.ts";
import type { AgentArtifactPlatform } from "./types.ts";
import { UnrecognizedAgentEvents } from "./unrecognized-events.ts";
import { reportUpstreamFailure, upstreamHttpFailureStatus } from "./upstream-failure.ts";

// ───────────────────────────────────────────────────────────────────────────
// Amp CLI (`@ampcode/cli`) 的内置 Sandbox Agent 适配器。
//
// 连接方式：在 Sandbox 中以 `--execute --stream-json-thinking` 运行 `amp` CLI，
// 续轮通过 `amp threads continue <session_id>` 恢复会话，将官方 NDJSON 帧归一为标准事件流。
// ───────────────────────────────────────────────────────────────────────────

const AMP_API_KEY_ENV = "AMP_API_KEY";
const AMP_URL_ENV = "AMP_URL";

/** Amp 原生扫描的工作区 Skill 目录。 */
const SKILL_DIR = ".agents/skills";

/** `settingsFile` 保留键：MCP 与自更新策略由 Adapter 管理。 */
const RESERVED_SETTINGS_KEYS = ["amp.mcpServers", "amp.updates.mode"] as const;

/** 配置 {@link ampAgent} 在 Sandbox 中使用的 Amp CLI 版本、鉴权、模式与扩展。模型与推理档位由 Experiment 指定。 */
export interface AmpConfig {
  /** Amp API key，对应 `AMP_API_KEY`。省略时读取宿主 `AMP_API_KEY`。 */
  apiKey?: string | undefined;
  /** 自定义 Amp 服务地址，对应 `AMP_URL`。省略时读取宿主 `AMP_URL`，两者都没有则使用官方端点 `https://ampcode.com/`。 */
  baseUrl?: string | undefined;
  /**
   * 钉 npm `@ampcode/cli` 的精确版本；省略时用 NiceEval 默认版本。
   * 不接受 `latest` 或范围表达式，确保执行身份与结果沿用可复现。
   */
  version?: string | undefined;
  /**
   * Amp agent 模式（如 `"low"`、`"medium"`、`"high"`、`"ultra"` 或 `"claude-code"`，对应 `--mode`）。
   * 未声明 Experiment `model` 时生效；同时指定 `mode` 与 Experiment `model` 会在 send 前拒绝，避免互相覆盖。
   */
  mode?: string | undefined;
  /**
   * Amp CLI 进程的额外环境变量。值只保留在运行时并按敏感值脱敏，不进入结果沿用身份。
   * `AMP_API_KEY` 与 `PATH` 是保留键，出现在 `env` 中时在构造期报错。
   */
  env?: Readonly<globalThis.Record<string, string>> | undefined;
  /**
   * 额外 MCP server（每个 Sandbox before 时写进本 Attempt 隔离配置并经 `--mcp-config` 传入）。
   * 支持 stdio（`command` / `args` / `env`）与 Streamable HTTP（`url` / `headers`）。
   */
  mcpServers?: readonly McpServer[] | undefined;
  /**
   * 装进 Sandbox 的 Skill（本地目录/文件，或 repo + 可钉 ref + 可选启用集）。
   * 落在项目级 `.agents/skills/<name>/`，Amp CLI 原生发现。
   */
  skills?: readonly SkillSpec[] | undefined;
  /**
   * 一份完整的 Amp `settings.json` 在本地项目里的路径 —— 相对运行 niceeval 的项目根解析，
   * 不是 Sandbox 内路径。原始字节原样上传到本 Attempt 隔离的 `settings.json`；
   * 保留键 `amp.mcpServers` 与 `amp.updates.mode` 出现时在 before 阶段报错。
   */
  settingsFile?: string | undefined;
  /** 安装后按数组顺序运行的用户 Hook（与 `claudeCodeAgent` / `codexAgent` 语义一致）。 */
  before?: readonly SandboxCommand[] | undefined;
  /** 与 `before` 成对的收尾 Hook（LIFO 逆序）。 */
  after?: readonly SandboxCommand[] | undefined;
}

interface AttemptState {
  readonly stateDir: string;
  readonly settingsPath: string;
  readonly mcpConfigPath: string | undefined;
  readonly apiKey: string;
  readonly baseUrl: string | undefined;
  readonly unknownEvents: UnrecognizedAgentEvents;
  readonly sensitiveValues: readonly string[];
}

/**
 * `@ampcode/cli` 为 glibc Linux 与 macOS 发布自带运行时的原生二进制包（`@ampcode/cli-<os>-<arch>`）。
 * 优先走原生包：安装退化成解压 + 链接，不要求题目镜像自带 Node / npm。
 * musl Linux 上游未提供原生二进制，返回 undefined。
 */
export function ampPlatformPackage(
  platform: AgentArtifactPlatform,
  version: string,
): { spec: string; binPath: string } | undefined {
  if (platform.os === "linux") {
    if (platform.libc === "musl") return undefined;
    if (platform.arch === "x64") return { spec: `@ampcode/cli-linux-x64@${version}`, binPath: "amp" };
    if (platform.arch === "arm64") return { spec: `@ampcode/cli-linux-arm64@${version}`, binPath: "amp" };
    return undefined;
  }
  if (platform.os === "darwin") {
    if (platform.arch === "x64") return { spec: `@ampcode/cli-darwin-x64@${version}`, binPath: "amp" };
    if (platform.arch === "arm64") return { spec: `@ampcode/cli-darwin-arm64@${version}`, binPath: "amp" };
    return undefined;
  }
  return undefined;
}

/** `amp --version` 输出 `0.0.1797379264-g36b874 (released ...)`，只取首段版本串。 */
export function parseAmpVersion(stdout: string): string | undefined {
  return stdout.trim().match(/^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u)?.[1];
}

function ampHttpStatus(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  return upstreamHttpFailureStatus(/\b(?:HTTP|status|API Error:?)\s*([45][0-9]{2})\b/iu.exec(text)?.[1]);
}

function turnCoverage(parsed: ReturnType<typeof parseAmpStream>): TurnEvidenceCoverage {
  if (Object.keys(parsed.unrecognizedEvents).length !== 0) {
    const traceGap = { status: "partial", reason: "Amp emitted unrecognized stream-json frames or blocks." } as const;
    return { events: traceGap, actions: traceGap };
  }
  return unclassifiedToolActionsCoverage(parsed.events) ?? {};
}

/** 在 Sandbox 内安装并运行 Amp CLI（`@ampcode/cli`）。 */
// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/amp/README.md
export function ampAgent(config?: AmpConfig): SandboxAgent {
  assertAgentLifecycleNames(config, "ampAgent");
  const cliVersion = resolveExactCliVersion(config?.version, DEFAULT_AMP_CLI_VERSION, "ampAgent");
  const agentEnv = Object.freeze({ ...(config?.env ?? {}) });
  if (Object.hasOwn(agentEnv, AMP_API_KEY_ENV)) {
    throw new TypeError(`ampAgent env contains reserved key ${AMP_API_KEY_ENV}. Configure apiKey instead.`);
  }
  if (Object.hasOwn(agentEnv, "PATH")) {
    throw new TypeError(
      "ampAgent config.env.PATH is not supported: PATH is a Sandbox-managed variable. Use Sandbox pathPrepend instead.",
    );
  }
  const configuredMode = config?.mode?.trim();
  if (config?.mode !== undefined && !configuredMode) {
    throw new TypeError("ampAgent mode must be a non-empty string when provided.");
  }

  const { install, installer } = createNpmCliInstaller({
    identity: {
      agent: "amp",
      version: cliVersion,
      revision: "1",
    },
    packageName: "@ampcode/cli",
    bin: "amp",
    platformPackage: (platform) => ampPlatformPackage(platform, cliVersion),
    parseVersion: parseAmpVersion,
    progress: {
      checking: `checking Amp CLI ${cliVersion}`,
      installing: `installing official Amp CLI ${cliVersion}`,
      ready: `Amp CLI ${cliVersion} ready`,
    },
  });

  const attempts = new Map<string, AttemptState>();

  return registerAgentLifecycleHookCommands(
    makeSandboxAgent({
      name: "amp",
      evidenceCoverage: completeEvidenceCoverage,
      install,
      installers: [installer],

      before: (sandbox, ctx) =>
        Effect.flatMap(CurrentAttemptCredentials, (remember) =>
          Effect.gen(function* () {
            const apiKey = yield* Effect.try({
              try: () => {
                const resolved = config?.apiKey ?? requireEnv(AMP_API_KEY_ENV);
                if (!resolved) throw new Error("Amp requires a non-empty AMP_API_KEY.");
                return resolved;
              },
              catch: (cause) => cause,
            });
            const baseUrl = config?.baseUrl ?? getEnv(AMP_URL_ENV);
            const servers = config?.mcpServers ?? [];
            yield* Effect.try({
              try: () => {
                if (servers.length > 0) assertMcpServers(servers);
              },
              catch: (cause) => cause,
            });

            let settings: LoadedNativeConfig | undefined;
            if (config?.settingsFile !== undefined) {
              settings = yield* loadNativeConfigFileEffect({
                agent: "amp",
                field: "settingsFile",
                path: config.settingsFile,
              });
              yield* Effect.try({
                try: () =>
                  assertJsonNativeConfig(settings!, {
                    agent: "amp",
                    field: "settingsFile",
                    reservedKeys: RESERVED_SETTINGS_KEYS,
                  }),
                catch: (cause) => cause,
              });
            }

            const stateDir = yield* Effect.tryPromise({
              try: async (signal) => {
                const created = await sandbox.runCommandOrThrow("mktemp", ["-d", "/tmp/niceeval-amp.XXXXXXXX"], {
                  signal,
                });
                return created.stdout.trim();
              },
              catch: (cause) => cause,
            });

            const settingsPath = `${stateDir}/config/amp/settings.json`;
            const mcpSensitive: string[] = [];
            for (const server of servers) {
              const values = isHttpMcp(server) ? server.headers : server.env;
              if (values) mcpSensitive.push(...Object.values(values));
            }
            const sensitiveValues = knownSensitiveValues(apiKey, ...Object.values(agentEnv), ...mcpSensitive);
            remember(...sensitiveValues);

            attempts.set(ctx.attempt?.id ?? sandbox.sandboxId, {
              stateDir,
              settingsPath,
              mcpConfigPath: servers.length > 0 ? `${stateDir}/config/amp/mcp.json` : undefined,
              apiKey,
              baseUrl,
              unknownEvents: new UnrecognizedAgentEvents(),
              sensitiveValues,
            });

            if (settings !== undefined) {
              yield* uploadNativeConfigFileEffect(sandbox, settings, settingsPath);
            } else {
              yield* Effect.tryPromise({
                try: async () => {
                  await shared.writeFile(
                    sandbox,
                    settingsPath,
                    JSON.stringify({ "amp.updates.mode": "disabled" }, null, 2),
                  );
                },
                catch: (cause) => cause,
              });
            }

            yield* Effect.tryPromise({
              try: async () => {
                if (servers.length > 0) {
                  const entries: globalThis.Record<string, object> = {};
                  for (const server of servers) {
                    if (isHttpMcp(server)) {
                      const headers = server.headers;
                      entries[server.name] = {
                        url: server.url,
                        ...(headers && Object.keys(headers).length ? { headers } : {}),
                      };
                    } else {
                      const env = server.env;
                      entries[server.name] = {
                        command: server.command,
                        ...(server.args?.length ? { args: server.args } : {}),
                        ...(env && Object.keys(env).length ? { env } : {}),
                      };
                    }
                  }
                  await shared.writeFile(sandbox, `${stateDir}/config/amp/mcp.json`, JSON.stringify(entries, null, 2), {
                    sensitiveValues: jsonCommandSensitiveValues(...mcpSensitive),
                  });
                }

                const manifest: AgentInstallationManifest = { skills: [] };
                if (config?.skills?.length) {
                  manifest.skills = await installSkills(sandbox, config.skills, { dir: SKILL_DIR });
                }
                if (servers.length > 0) {
                  manifest.mcpServers = mcpManifestEntries(servers);
                }
                if (settings !== undefined) {
                  manifest.nativeConfigFile = { agent: "amp", path: settings.path, sha256: settings.sha256 };
                }
                if (manifest.skills.length || manifest.mcpServers?.length || manifest.nativeConfigFile) {
                  ctx.reportInstallation(manifest);
                }

                await runPostSetupHooks(sandbox, ctx, "amp", config?.before);
              },
              catch: (cause) => cause,
            });
          }),
        ),

      after: (sandbox, ctx) =>
        Effect.gen(function* () {
          const attemptId = ctx.attempt?.id ?? sandbox.sandboxId;
          const state = attempts.get(attemptId);
          const cleanup = Effect.suspend(() => {
            if (state === undefined) return Effect.void;
            attempts.delete(attemptId);
            state.unknownEvents.report((diagnostic) => ctx.diagnostic(diagnostic));
            return Effect.tryPromise({
              try: (signal) => sandbox.runCommandOrThrow("rm", ["-rf", "--", state.stateDir], { signal }),
              catch: (cause) => cause,
            }).pipe(Effect.ignore);
          });
          yield* Effect.tryPromise({
            try: (signal) => runPreTeardownHooks(sandbox, { ...ctx, signal }, "amp", config?.after),
            catch: (cause) => cause,
          }).pipe(Effect.ensuring(cleanup));
        }),

      send: (input, ctx) =>
        Effect.gen(function* () {
          if (input.files?.length || input.responses?.length) {
            return yield* Effect.fail(
              makeSendFailure({ acceptance: "rejected", message: "Amp execute mode accepts text prompts only." }),
            );
          }
          if (ctx.model !== undefined && configuredMode !== undefined) {
            return yield* Effect.fail(
              makeSendFailure({
                acceptance: "rejected",
                message: `Amp cannot combine Experiment model "${ctx.model}" with ampAgent mode "${configuredMode}". Choose either model or mode.`,
              }),
            );
          }
          const sandbox = ctx.sandbox;
          const state = attempts.get(ctx.attempt?.id ?? sandbox.sandboxId);
          if (state === undefined) {
            return yield* Effect.fail(
              makeSendFailure({ acceptance: "rejected", message: "Amp was not configured for this Attempt." }),
            );
          }

          const bin = yield* resolveAgentBinEffect(sandbox, "amp").pipe(Effect.mapError(normalizeSendFailure));
          const args: string[] = [];
          if (ctx.session.id !== undefined) {
            args.push("threads", "continue", ctx.session.id);
          }
          args.push(
            `--execute=${input.text}`,
            "--stream-json-thinking",
            "--dangerously-allow-all",
            "--no-ide",
            "--no-color",
            "--no-notifications",
            "--no-archive-after-execute",
            "--settings-file",
            state.settingsPath,
          );
          if (state.mcpConfigPath !== undefined) args.push("--mcp-config", state.mcpConfigPath);
          if (ctx.session.id === undefined) {
            if (ctx.model !== undefined) args.push("--model", ctx.model);
            else if (configuredMode !== undefined) args.push("--mode", configuredMode);
            if (ctx.reasoningEffort !== undefined) args.push("--effort", ctx.reasoningEffort);
          }

          const stdout: string[] = [];
          const stderr: string[] = [];
          const progressTracker = createAmpProgressTracker();
          const execution = yield* Effect.tryPromise({
            try: (signal) =>
              sandbox.runCommand(bin, args, {
                signal: AbortSignal.any([ctx.signal, signal]),
                env: {
                  ...agentEnv,
                  XDG_CONFIG_HOME: `${state.stateDir}/config`,
                  XDG_DATA_HOME: `${state.stateDir}/data`,
                  XDG_CACHE_HOME: `${state.stateDir}/cache`,
                  AMP_SETTINGS_FILE: state.settingsPath,
                  NO_ANIMATION: "1",
                  [AMP_API_KEY_ENV]: state.apiKey,
                  ...(state.baseUrl === undefined ? {} : { [AMP_URL_ENV]: state.baseUrl }),
                },
                sensitiveValues: state.sensitiveValues,
                onStdout: (chunk) => {
                  stdout.push(chunk);
                  for (const message of progressTracker.pushChunk(chunk)) {
                    ctx.progress({ message: redactSensitiveEvidence(message, state.sensitiveValues) });
                  }
                },
                onStderr: (chunk) => {
                  stderr.push(chunk);
                },
              }),
            catch: normalizeSendFailure,
          }).pipe(Effect.result);

          const rawStdout = Result.isSuccess(execution) ? execution.success.stdout : stdout.join("");
          const parsed = parseAmpStream(rawStdout);
          if (parsed.sessionId !== undefined) ctx.session.capture(parsed.sessionId);
          if (parsed.malformedLine === undefined && parsed.terminal?.isError) {
            reportUpstreamFailure(ctx, "Amp", {
              reason: parsed.terminal.subtype,
              httpStatus: ampHttpStatus(parsed.terminal.error ?? parsed.terminal.result),
            });
          }
          state.unknownEvents.observe(redactSensitiveEvidence(parsed.unrecognizedEvents, state.sensitiveValues));

          const evidence = {
            events: parsed.events,
            ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
          };
          const acceptance = parsed.accepted ? "started" : "unknown";

          if (Result.isFailure(execution)) {
            const failure = makeSendFailure({
              ...execution.failure,
              ...evidence,
              acceptance,
              process: { stdout: stdout.join(""), stderr: stderr.join(""), ...execution.failure.process },
            });
            return yield* Effect.fail(redactSensitiveEvidence(failure, state.sensitiveValues));
          }

          const result = execution.success;
          const failureMessage =
            result.exitCode !== 0
              ? shared.diagnoseFailure(result, parsed.events, result.stdout || undefined)
              : parsed.malformedLine !== undefined
                ? `Amp emitted an invalid NDJSON frame at line ${parsed.malformedLine}.`
                : parsed.terminal === undefined
                  ? "Amp exited without a terminal result."
                  : parsed.terminal.isError
                    ? (parsed.terminal.error ??
                      parsed.terminal.result ??
                      `Amp failed with subtype ${parsed.terminal.subtype ?? "error"}.`)
                    : undefined;

          if (failureMessage !== undefined) {
            return yield* Effect.fail(
              redactSensitiveEvidence(
                makeSendFailure({ ...evidence, acceptance, message: failureMessage, process: result }),
                state.sensitiveValues,
              ),
            );
          }

          return {
            ...evidence,
            events: [...redactSensitiveEvidence(evidence.events, state.sensitiveValues)],
            status: "completed" as const,
            evidenceCoverage: turnCoverage(parsed),
          };
        }),
    }),
    config?.before,
    config?.after,
  );
}

export default ampAgent();
