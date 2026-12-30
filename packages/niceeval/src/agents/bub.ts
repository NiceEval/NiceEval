import { knownSensitiveValues } from "../sandbox/redaction.ts";
import { UnrecognizedAgentEvents } from "./unrecognized-events.ts";
import { attachCodingAgentExtensions } from "./plugin-extensions.ts";
import { Effect } from "effect";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { makeSandboxAgent } from "../define.ts";
import { requireEnv } from "../util.ts";
import { shared } from "./shared.ts";
import { installSkills } from "./skills.ts";
import { mapBubSpans } from "../o11y/otlp/mappers/bub.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import {
  assertAgentLifecycleNames,
  registerAgentLifecycleHookCommands,
  runPostSetupHooks,
  runPreTeardownHooks,
} from "./post-setup.ts";
import type { Agent, AgentInstallationManifest, Turn, SkillSpec, TurnEvidenceCoverage } from "../types.ts";
import type { SandboxCommand } from "../sandbox/commands.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  BUB_CLI_PACKAGE,
  BUB_INSTALL_MARKER,
  DEFAULT_BUB_DEPENDENCY_OVERRIDES,
  DEFAULT_BUB_OTEL_PLUGIN,
  DEFAULT_BUB_REQUIREMENT,
  bubInstallHash,
  normalizeBubPackages,
} from "./bub-install-spec.ts";
import { makeSendFailure, sendAcceptanceFromEvents } from "../context/send-failures.ts";
import { defineSandboxCommand } from "../sandbox/commands.ts";
import { shellQuote } from "../sandbox/shell.ts";
import { DEFAULT_BUB_VERSION } from "./coding-cli-versions.ts";
import { parseBubTranscriptWithFailure } from "../o11y/parsers/bub.ts";
import { reportUpstreamFailure } from "./upstream-failure.ts";

// ───────────────────────────────────────────────────────────────────────────
// bub 的 agent adapter(沙箱型)。
//
//    · 安装:uv tool install 'bub[app]'，使用 Python 3.12。
//    · 调用:bub --workspace <path> run "<prompt>" --session-id <id>。
//    · 模型 + 代理:BUB_MODEL=openai:<model>、BUB_API_BASE、BUB_API_KEY、BUB_CLIENT_ARGS。
//    · 会话 tape:~/.bub/tapes/<md5(ws)[:16]>__<md5(sess)[:16]>.jsonl。
// ───────────────────────────────────────────────────────────────────────────

/**
 * Bub 的扩展单元 —— **只属于 Bub**:Bub 的插件是运行环境里的 Python Package,
 * 与 Claude Code / Codex 的 native plugin 没有共同的安装协议,不共用类型。
 */
export interface PythonPluginSpec {
  /** PyPI Package、Version Specifier 或 Git URL(如 `bub-plugin-memory==1.3.0`、`git+https://…@8f3c1a2`)。 */
  package: string;
}

export interface BubConfig {
  /** OpenAI 兼容代理的 API key。省略时读 BUB_API_KEY env。 */
  apiKey?: string | undefined;
  /** OpenAI 兼容代理的 base URL。省略时读 BUB_API_BASE env。 */
  baseUrl?: string | undefined;
  /**
   * 装进 Sandbox 的 Skill(本地目录/文件,或 repo + 可钉 ref + 可选启用集)。
   * 落在 Bub 原生扫描的 `.agents/skills/<name>/`。
   */
  skills?: SkillSpec[] | undefined;
  /**
   * 固定 Bub 0.6.1 协议。省略或填写 "0.6.1"。其它版本在定义期抛出 TypeError。
   */
  version?: string | undefined;
  /**
   * OTel tape store 插件的 git 依赖(时间轨的来源)。省略时用 NiceEval 钉的默认 pin。
   *
   * 自定义插件必须支持 Bub 0.6.1 的 tape 协议。
   */
  otelPlugin?: string | undefined;
  /**
   * 额外装进 bub tool 环境的 Python Package,每个 Sandbox before 时进 `uv tool install … --with <pkg>`。
   * 规范化后的 package 列表进安装 checkpoint key:plugin 集合不同的两个 agent 变体不会复用同一个
   * 安装 checkpoint(否则第二个变体会静默拿到第一个变体的环境)。
   */
  pythonPlugins?: PythonPluginSpec[] | undefined;
  /**
   * 安装后按数组顺序运行的用户 Hook(复用 SandboxCommand 的窄上下文):在装 bub、装 Skills /
   * Python package、写 manifest 全部完成后执行。抛错按基础设施错误计(attempt errored)。
   * 见 docs/feature/adapters/library/coding-agent-extensions.md「安装后运行脚本」。
   */
  before?: SandboxCommand[] | undefined;
  /**
   * 与 `before` 成对的收尾 Hook:按 `before` 的逆序语义,在 agent 自己的 after 步骤
   * 之前执行(LIFO 镜像 —— `before` 跑在 agent 安装之后,`after` 就跑在 agent 收尾
   * 之前),当且仅当 `before` 的时点走到过才触发。抛错按基础设施错误计,由 after 段
   * 按 teardown-failed 诊断收束。
   * 见 docs/feature/adapters/library/coding-agent-extensions.md「安装后运行脚本」。
   */
  after?: SandboxCommand[] | undefined;
}

const UV = "$HOME/.local/bin/uv";

/** Bub 原生扫描的项目 Skill 目录。 */
const SKILL_DIR = ".agents/skills";

// bub 与 OTel 插件的 pin 都从 config 来(缺省用源码里的默认 pin)——不设环境变量后门:
// 装哪个包是配置,配置的家是代码(边界见 docs/architecture.md「配置从代码来,凭据从环境来」)。
//
// The override pins the PyPI release even when the plugin workspace uses Bub from Git.
const BUB_OVERRIDE_FILE = "/tmp/bub-override.txt";

/** 一个 agent 变体装的那套 bub:requirement + OTel 插件,两者都进安装指纹。 */
interface BubInstallPin {
  requirement: string;
  otelPlugin: string;
  dependencyOverrides: readonly string[];
}

function resolvePin(config?: BubConfig): BubInstallPin {
  return {
    requirement: DEFAULT_BUB_REQUIREMENT,
    otelPlugin: config?.otelPlugin ?? DEFAULT_BUB_OTEL_PLUGIN,
    dependencyOverrides: DEFAULT_BUB_DEPENDENCY_OVERRIDES,
  };
}

// NiceEval 的预制配方与运行时安装都写到 $HOME/.local；显式使用该路径，避免 PATH 上
// 另一个未知版本的 bub 抢先命中。
const BUB = "$HOME/.local/bin/bub";

/** 规范化 python plugin:去空白、丢空串、去重 —— 安装命令与 checkpoint key 用同一份列表。 */
function normalizePackages(plugins?: readonly PythonPluginSpec[]): string[] {
  return normalizeBubPackages((plugins ?? []).map((plugin) => plugin.package));
}

function installHashOf(packages: readonly string[], pin: BubInstallPin): string {
  return bubInstallHash(packages, pin.requirement, pin.otelPlugin, pin.dependencyOverrides);
}

function tapePath(workspace: string, sessionId: string, bubHome: string): string {
  const w = createHash("md5").update(workspace).digest("hex").slice(0, 16);
  const s = createHash("md5").update(sessionId).digest("hex").slice(0, 16);
  return `${bubHome}/tapes/${w}__${s}.jsonl`;
}

// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/bub/README.md
export function bubAgent(config?: BubConfig): Agent {
  if (config !== undefined && Object.hasOwn(config, "apiBase")) {
    throw new TypeError("bubAgent() apiBase is no longer supported. Use baseUrl.");
  }
  if (config?.version !== undefined && config.version !== DEFAULT_BUB_VERSION) {
    throw new TypeError(
      `bubAgent() only supports Bub ${DEFAULT_BUB_VERSION}; remove version or set version: "${DEFAULT_BUB_VERSION}".`,
    );
  }
  assertAgentLifecycleNames(config, "bubAgent");
  const getApiKey = () => config?.apiKey ?? requireEnv("BUB_API_KEY");
  const getApiBase = () => config?.baseUrl ?? requireEnv("BUB_API_BASE");
  const packages = normalizePackages(config?.pythonPlugins);
  const pin = resolvePin(config);
  const identity = {
    agent: "bub",
    version: config?.version ?? DEFAULT_BUB_VERSION,
    revision: installHashOf(packages, pin),
  } as const;
  const marker = `$HOME/${BUB_INSTALL_MARKER}`;
  const probe = defineSandboxCommand(
    { id: "niceeval.agent.probe.bub", revision: identity.revision, inputs: identity },
    async (sandbox) => {
      await sandbox.runShell(
        `test -x ${BUB} && test "$(cat ${marker} 2>/dev/null)" = ${shellQuote(identity.revision)}`,
      );
    },
  );
  // sandboxId → { home, workspace }; persists values detected in setup() so send() can use them.
  const sessionInfo = new Map<string, { home: string; workspace: string; unknown: UnrecognizedAgentEvents }>();

  return attachCodingAgentExtensions(
    registerAgentLifecycleHookCommands(
      makeSandboxAgent({
        name: "bub",
        install: { identity, probe },
        installers: [
          {
            identity,
            installMode: "sandbox-network",
            install: async (sandbox) => {
              await sandbox.runShell(`test -x ${UV} || (curl -LsSf https://astral.sh/uv/install.sh | sh)`);
              await sandbox.writeText(
                BUB_OVERRIDE_FILE,
                `${[pin.requirement, ...pin.dependencyOverrides].join("\n")}\n`,
              );
              const withPlugins = packages.map((pkg) => `--with ${shellQuote(pkg)}`).join(" ");
              let last = "";
              for (let attempt = 1; attempt <= 3; attempt += 1) {
                const result = await sandbox.runShell(
                  `${UV} tool install --reinstall --python 3.12 --prerelease allow ${shellQuote(BUB_CLI_PACKAGE)} --overrides ${BUB_OVERRIDE_FILE} --with ${shellQuote(pin.otelPlugin)}${withPlugins ? ` ${withPlugins}` : ""}`,
                  { allowNonZero: true },
                );
                if (result.exitCode === 0) {
                  await sandbox.runShell(
                    `mkdir -p "$(dirname ${marker})" && printf '%s' ${shellQuote(identity.revision)} > ${marker}`,
                  );
                  return;
                }
                last = (result.stdout + result.stderr).split("\n").slice(-15).join("\n");
              }
              throw new Error(`bub install failed after ${3} attempts:
${last}`);
            },
          },
        ],
        // 官方 adapter:transcript 经生命周期 fixture 验证,全通道 complete。
        evidenceCoverage: completeEvidenceCoverage,
        spanMapper: mapBubSpans,

        tracing: {
          protocol: "http/protobuf",
          env: (endpoint) => ({
            BUB_TAPESTORE_OTEL_ENABLED: "true",
            OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
            OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
          }),
        },

        before: (sb, ctx) =>
          Effect.tryPromise({
            try: async () => {
              // home 必须来自运行时探测:各 sandbox provider 不同(/home/node、/home/vercel-sandbox…),
              // 兜一个 provider 专属常量会静默走错路径(tape 读不到 → 空事件流 → 负断言假通过)。
              const home = (await sb.runShell("printf '%s' $HOME")).stdout.trim();
              if (!home)
                throw new Error(
                  `Failed to detect sandbox $HOME (empty output from \`printf $HOME\`). Refusing to fall back to a provider-specific path; check the sandbox provider.`,
                );
              const workspace = sb.workdir;
              sessionInfo.set(sb.sandboxId, { home, workspace, unknown: new UnrecognizedAgentEvents() });
              // Agent CLI 已由 runner 的 agent.install 循环完成安装与复检。
              // adapter setup 只写本 Attempt 的 runtime config。
              if (!(await sb.pathExists(`${workspace}/AGENTS.md`))) {
                await shared.writeFile(
                  sb,
                  `${workspace}/AGENTS.md`,
                  [
                    `You are a coding agent working in a Next.js project at ${workspace}.`,
                    ``,
                    `Implement the requested feature by writing files directly to disk with the available tools:`,
                    `- fs_write(path, content): create or overwrite a file`,
                    `- fs_edit(path, old, new): edit an existing file`,
                    `- bash(cmd): run shell commands`,
                    ``,
                    `Do NOT respond with only a text explanation — write the actual code files.`,
                    `After writing, verify with bash("cd ${workspace} && npm run build").`,
                  ].join("\n"),
                );
              }

              const manifest: AgentInstallationManifest = { skills: [] };
              if (config?.skills?.length) {
                manifest.skills = await installSkills(sb, config.skills, { dir: SKILL_DIR });
              }
              if (packages.length) manifest.pythonPlugins = packages.map((pkg) => ({ package: pkg }));
              if (manifest.skills.length || manifest.pythonPlugins?.length) {
                ctx.reportInstallation(manifest);
              }

              // 安装后钩子(before):排在 manifest 之后——manifest 审计 Adapter 自身的安装事实,
              // 钩子失败不该丢掉这份证据。
              await runPostSetupHooks(sb, ctx, "bub", config?.before);
            },
            catch: (cause) => cause,
          }),

        after: (sb, ctx) =>
          Effect.tryPromise({
            try: async () => {
              // after 与 before 成对:LIFO 镜像,先于 agent 自己的收尾步骤执行。
              // bub 目前没有其它收尾步骤,这段就是整个 teardown。
              try {
                await runPreTeardownHooks(sb, ctx, "bub", config?.after);
              } finally {
                sessionInfo.get(sb.sandboxId)?.unknown.report((diagnostic) => ctx.diagnostic(diagnostic));
                sessionInfo.delete(sb.sandboxId);
              }
            },
            catch: (cause) => cause,
          }),

        send: (input, ctx) =>
          Effect.tryPromise({
            try: async (): Promise<Turn> => {
              const sb = ctx.sandbox;
              const info = sessionInfo.get(sb.sandboxId);
              if (!info)
                throw new Error(
                  `bub adapter setup() has not run in this sandbox (missing home/workspace info). The runner must call setup before send.`,
                );
              const { home, workspace } = info;
              const bubHome = `${home}/.bub`;
              // 会话契约:ctx.session.id 未记录时开新 tape(新 sessionId),否则 resume 传入的 id。
              // tape 路径由 md5(workspace)+md5(sessionId) 决定,同沙箱多会话靠 sessionId 区分。
              const resumedSession = ctx.session.id;
              const sessionId = resumedSession ?? `fe-${sb.sandboxId}-${randomUUID().slice(0, 8)}`;
              const path = tapePath(workspace, sessionId, bubHome);
              const priorTape =
                resumedSession === undefined ? undefined : await sb.readText(path).catch(() => undefined);
              ctx.session.capture(sessionId);

              const apiKey = getApiKey();
              const env: globalThis.Record<string, string> = {
                BUB_API_KEY: apiKey,
                BUB_API_BASE: getApiBase(),
                BUB_HOME: bubHome,
                BUB_CLIENT_ARGS: JSON.stringify({ api_format: "chat" }),
                ...ctx.telemetry?.env,
              };
              // model 归属:实验决定(ctx.model),省略时交给 bub 原生默认 / 用户环境,不硬编码。
              if (ctx.model) env.BUB_MODEL = `openai:${ctx.model}`;
              const res = await sb.runShell(
                `${BUB} --workspace ${shellQuote(workspace)} run ${shared.shellQuote(input.text)} --session-id ${shellQuote(sessionId)}`,
                { env, sensitiveValues: knownSensitiveValues(apiKey), stream: true, allowNonZero: true },
              );

              const tape = await sb.readText(path).catch(() => undefined);
              // A resumed session keeps its earlier entries in the file. Return this send's evidence.
              const appendedTape =
                priorTape !== undefined && tape?.startsWith(priorTape) ? tape.slice(priorTape.length) : undefined;
              const raw = appendedTape ?? tape;
              const { transcript: parsed, upstreamFailure } = parseBubTranscriptWithFailure(raw);
              info.unknown.observe(parsed.unrecognizedEvents);
              const events = [...parsed.events];
              let turnEvidenceCoverage: TurnEvidenceCoverage | undefined;
              if (!raw?.trim()) {
                const reason = "Bub tape was unavailable; tool trace was not observed.";
                turnEvidenceCoverage = {
                  events: { status: "unavailable", reason },
                  actions: { status: "unavailable", reason },
                  usage: { status: "unavailable", reason },
                };
              } else if (!parsed.parseSuccess || Object.keys(parsed.unrecognizedEvents ?? {}).length > 0) {
                const reason = "Some Bub tape lines could not be parsed.";
                turnEvidenceCoverage = {
                  events: { status: "partial", reason },
                  actions: { status: "partial", reason },
                };
              } else {
                turnEvidenceCoverage = unclassifiedToolActionsCoverage(events);
              }
              if (res.exitCode !== 0) {
                if (resumedSession === undefined || appendedTape !== undefined) {
                  reportUpstreamFailure(ctx, "Bub", upstreamFailure);
                }
                throw makeSendFailure({
                  acceptance: sendAcceptanceFromEvents(events),
                  message: shared.diagnoseFailure(res, parsed.events, raw),
                  events,
                  usage: parsed.usage,
                  process: res,
                });
              }
              return {
                events,
                usage: parsed.usage,
                status: "completed",
                evidenceCoverage: turnEvidenceCoverage,
              };
            },
            catch: (cause) => cause,
          }),
      }),
      config?.before,
      config?.after,
    ),
    "bub",
    config,
    bubAgent,
  );
}

export default bubAgent();
