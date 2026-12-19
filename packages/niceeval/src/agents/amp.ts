import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CurrentAttemptCredentials } from "../context/attempt-sensitive-values.ts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { makeSendFailure, normalizeSendFailure } from "../context/send-failures.ts";
import { makeSandboxAgent } from "../define.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import { jsonCommandSensitiveValues, knownSensitiveValues, redactSensitiveEvidence } from "../sandbox/redaction.ts";
import type { SandboxCommand } from "../sandbox/commands.ts";
import type { AgentInstallationManifest, McpServer, SandboxAgent, SkillSpec, TurnEvidenceCoverage } from "../types.ts";
import { getEnv } from "../util.ts";
import { createAmpProgressTracker, parseAmpStream } from "./amp-stream.ts";
import { DEFAULT_AMP_CLI_VERSION, resolveExactCliVersion } from "./coding-cli-versions.ts";
import { registerAgentHostServices, type AgentHostService } from "./host-services.ts";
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
const DEFAULT_AMP_URL = "https://ampcode.com/";
const DEFAULT_LOCAL_RELAY_RUNNER_ID = "niceeval-amp-relay";
const DEFAULT_LOCAL_RELAY_TIMEOUT_MS = 20_000;

/** Amp 原生扫描的工作区 Skill 目录。 */
const SKILL_DIR = ".agents/skills";

/** `settingsFile` 保留键：MCP 与自更新策略由 Adapter 管理。 */
const RESERVED_SETTINGS_KEYS = ["amp.mcpServers", "amp.updates.mode"] as const;

/** 配置宿主机 `amp --no-tui` 本地转发（Google AI Ultra 等需要本机已登录 Amp CLI 转发的模型）。 */
export interface AmpLocalRelayOptions {
  /** 传给 `amp --no-tui --runner-id` 的标识；省略时使用 `"niceeval-amp-relay"`。 */
  readonly runnerId?: string | undefined;
  /** 等待 relay 输出 `"Registered as "` 的超时毫秒数；默认 20000。 */
  readonly timeoutMs?: number | undefined;
}

/** 配置 {@link ampAgent} 在 Sandbox 中使用的 Amp CLI 版本、鉴权、模式与扩展。模型与推理档位由 Experiment 指定。 */
export interface AmpConfig {
  /**
   * Amp API key，支持字符串或运行期懒求值函数 `() => string`。
   * 省略时依次读取宿主 `AMP_API_KEY` 与本机 `amp login` 保存的 `$XDG_DATA_HOME/amp/secrets.json`。
   */
  apiKey?: string | (() => string) | undefined;
  /** 自定义 Amp 服务地址，对应 `AMP_URL`，支持字符串或懒求值函数。省略时读取宿主 `AMP_URL`，两者都没有则使用官方端点 `https://ampcode.com/`。 */
  baseUrl?: string | (() => string | undefined) | undefined;
  /**
   * 启用宿主机 `amp --no-tui` 本地转发服务（例如路由到本机 Google AI Ultra Plan 账号）。
   * 仅在本次 Invocation 有实际待执行 Attempt 时启动，跨并发 Experiment 共享并在结束或中断时自动回收。
   */
  localRelay?: boolean | AmpLocalRelayOptions | undefined;
  /** 在每次 Attempt 启动前从沙箱探测 Amp 端点可达性，不可达时提前失败而不破坏 Sandbox before 缓存链。 */
  checkEndpoint?: boolean | undefined;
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

function normalizeAmpUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_AMP_URL;
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function readLocalAmpApiKey(ampUrl: string): string | undefined {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  const secretsPath = join(xdgDataHome, "amp", "secrets.json");
  if (!existsSync(secretsPath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(secretsPath, "utf8"));
    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) return undefined;
    const value = Reflect.get(parsed, `apiKey@${ampUrl}`);
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

interface NormalizedLocalRelay {
  readonly runnerId: string;
  readonly timeoutMs: number;
}

function normalizeLocalRelay(value: AmpConfig["localRelay"]): NormalizedLocalRelay | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) {
    return { runnerId: DEFAULT_LOCAL_RELAY_RUNNER_ID, timeoutMs: DEFAULT_LOCAL_RELAY_TIMEOUT_MS };
  }
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    throw new TypeError("ampAgent localRelay must be a boolean or an options object.");
  }
  const rawRunnerId: unknown = value.runnerId;
  if (rawRunnerId !== undefined && typeof rawRunnerId !== "string") {
    throw new TypeError("ampAgent localRelay.runnerId must be a non-empty, control-free string.");
  }
  const runnerId = rawRunnerId === undefined ? DEFAULT_LOCAL_RELAY_RUNNER_ID : rawRunnerId.trim();
  if (runnerId.length === 0 || /\p{Cc}/u.test(runnerId)) {
    throw new TypeError("ampAgent localRelay.runnerId must be a non-empty, control-free string.");
  }
  const timeoutMs: unknown = value.timeoutMs === undefined ? DEFAULT_LOCAL_RELAY_TIMEOUT_MS : value.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("ampAgent localRelay.timeoutMs must be a positive safe integer.");
  }
  return { runnerId, timeoutMs };
}

function stopRelayProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const forceKill = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(forceKill);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(forceKill);
      resolve();
    }
  });
}

function ampLocalRelayService(relay: NormalizedLocalRelay): AgentHostService {
  return {
    key: `amp:local-relay:${relay.runnerId}`,
    start: (context) =>
      Effect.gen(function* () {
        context.progress({ message: `starting host amp --no-tui relay (${relay.runnerId})` });
        const acquired = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const dir = await mkdtemp(join(tmpdir(), "niceeval-amp-relay-"));
              const child = spawn("amp", ["--no-tui", "--runner-id", relay.runnerId], {
                cwd: dir,
                stdio: ["ignore", "pipe", "pipe"],
              });
              return { dir, child };
            },
            catch: (cause) =>
              new Error(
                `Failed to start host amp --no-tui relay: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
          }),
          ({ dir, child }) =>
            Effect.promise(async () => {
              await stopRelayProcess(child);
              await rm(dir, { recursive: true, force: true });
            }),
        );

        yield* Effect.tryPromise({
          try: () =>
            new Promise<void>((resolve, reject) => {
              let settled = false;
              let output = "";
              const { child } = acquired;

              const cleanupListeners = () => {
                clearTimeout(timer);
                context.signal.removeEventListener("abort", onAbort);
                child.stdout?.off("data", onChunk);
                child.stderr?.off("data", onChunk);
                child.off("error", onError);
                child.off("exit", onExit);
              };

              const fail = (error: Error) => {
                if (settled) return;
                settled = true;
                cleanupListeners();
                reject(error);
              };

              const succeed = () => {
                if (settled) return;
                settled = true;
                cleanupListeners();
                resolve();
              };

              const onChunk = (chunk: Buffer) => {
                output += chunk.toString("utf8");
                if (output.includes("Registered as ")) succeed();
              };

              const onError = (error: Error) => {
                fail(
                  new Error(
                    `Failed to start host amp --no-tui relay (local logged-in Amp CLI is required): ${error.message}`,
                  ),
                );
              };

              const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
                fail(
                  new Error(
                    `Host amp --no-tui relay exited early (code=${code}, signal=${sig}): ${output.trim() || "(no output)"}`,
                  ),
                );
              };

              const onAbort = () => {
                fail(new Error("Starting host amp --no-tui relay was interrupted."));
              };

              const timer = setTimeout(() => {
                fail(
                  new Error(
                    `Timed out waiting ${relay.timeoutMs}ms for host amp --no-tui relay to register: ${output.trim() || "(no output)"}`,
                  ),
                );
              }, relay.timeoutMs);

              if (context.signal.aborted) {
                onAbort();
                return;
              }
              context.signal.addEventListener("abort", onAbort, { once: true });
              child.stdout?.on("data", onChunk);
              child.stderr?.on("data", onChunk);
              child.once("error", onError);
              child.once("exit", onExit);
            }),
          catch: (cause) => cause,
        });
      }),
  };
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
  const localRelay = normalizeLocalRelay(config?.localRelay);
  const checkEndpoint = config?.checkEndpoint === true;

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

  const agent = registerAgentLifecycleHookCommands(
    makeSandboxAgent({
      name: "amp",
      evidenceCoverage: completeEvidenceCoverage,
      install,
      installers: [installer],

      before: (sandbox, ctx) =>
        Effect.flatMap(CurrentAttemptCredentials, (remember) =>
          Effect.gen(function* () {
            const baseUrl =
              (typeof config?.baseUrl === "function" ? config.baseUrl() : config?.baseUrl) ?? getEnv(AMP_URL_ENV);
            const normalizedUrl = normalizeAmpUrl(baseUrl);
            const apiKey = yield* Effect.try({
              try: () => {
                const configuredKey = typeof config?.apiKey === "function" ? config.apiKey() : config?.apiKey;
                const resolved =
                  configuredKey?.trim() || getEnv(AMP_API_KEY_ENV)?.trim() || readLocalAmpApiKey(normalizedUrl);
                if (!resolved) {
                  throw new Error(
                    `Missing required Amp credential: set ${AMP_API_KEY_ENV} (or run \`amp login\` so secrets.json has an entry for ${normalizedUrl}).`,
                  );
                }
                return resolved;
              },
              catch: (cause) => cause,
            });
            if (checkEndpoint) {
              yield* Effect.tryPromise({
                try: async (signal) => {
                  ctx.progress({ message: `checking Amp endpoint (${normalizedUrl})` });
                  const probe = await sandbox.runCommand(
                    "curl",
                    [
                      "--proto",
                      "=http,=https",
                      "--connect-timeout",
                      "5",
                      "--max-time",
                      "15",
                      "--silent",
                      "--show-error",
                      "--output",
                      "/dev/null",
                      "--write-out",
                      "%{http_code}",
                      normalizedUrl,
                    ],
                    { signal },
                  );
                  const status = Number(probe.stdout.trim());
                  if (probe.exitCode !== 0 || !Number.isFinite(status) || status < 200 || status >= 500) {
                    throw new Error(
                      `Amp endpoint is unreachable (${normalizedUrl}): curl exit=${probe.exitCode} http=${probe.stdout.trim() || "none"}`,
                    );
                  }
                },
                catch: (cause) => cause,
              });
            }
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
  return localRelay === undefined ? agent : registerAgentHostServices(agent, [ampLocalRelayService(localRelay)]);
}

export default ampAgent();
