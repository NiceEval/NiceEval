import { NiceEvalCredentials } from "../credentials/index.ts";
import { jsonCommandSensitiveValues } from "../sandbox/redaction.ts";
import { attachCodingAgentExtensions } from "./plugin-extensions.ts";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { Effect } from "effect";
import { makeSandboxAgent } from "../define.ts";
import { getEnv } from "../util.ts";
import { shared } from "./shared.ts";
import { cloneRepo, installSkills } from "./skills.ts";
import { verifyMarketplaceName } from "./marketplace.ts";
import {
  assertJsonNativeConfig,
  loadNativeConfigFileEffect,
  uploadNativeConfigFileEffect,
  type LoadedNativeConfig,
} from "./native-config.ts";
import { mapClaudeCodeSpans } from "../o11y/otlp/mappers/claude-code.ts";
import {
  DEFAULT_CLAUDE_CODE_CLI_VERSION,
  AGENT_BASELINE_RECIPE_REVISION,
  resolveExactCliVersion,
} from "./coding-cli-versions.ts";
import { probeAgentHttpEndpoint } from "./endpoint-probe.ts";
import { assertMcpServers, isHttpMcp, mcpManifestEntries } from "./mcp.ts";
import {
  assertAgentLifecycleNames,
  registerAgentLifecycleHookCommands,
  runPostSetupHooks,
  runPreTeardownHooks,
} from "./post-setup.ts";
import { createNpmCliInstaller } from "./npm-staged.ts";
import type { Agent, AgentInstallationManifest, McpServer, Sandbox, SkillSpec } from "../types.ts";
import type { SandboxCommand } from "../sandbox/commands.ts";
import { requireManagedProcessCapability } from "../sandbox/backend.ts";
import { attemptResources } from "../context/attempt-resources.ts";
import { CLAUDE_API_KEY_ENV, CLAUDE_OAUTH_TOKEN_ENV, sendClaudeCodeNative } from "./claude-code-native.ts";
import type { ClaudeCodeAuthentication } from "./claude-code-native.ts";

// ───────────────────────────────────────────────────────────────────────────
// Claude Code 的 agent adapter(沙箱型)。
//
// 连接方式:在沙箱里 spawn `claude` CLI,跑完读回 transcript JSONL → 标准事件流。
// 扩展(skill / plugin / MCP)全部是构造参数,setup 里翻译成 Claude Code 的原生形态,
// 装完写一份 manifest(见 docs/feature/adapters/architecture/coding-agent-extensions.md)。
// ───────────────────────────────────────────────────────────────────────────

/** Claude Code 的 skill 目录(project 级):CLI 原生扫描它,不需要额外的发现指引。 */
const SKILL_DIR = ".claude/skills";

/** 沙箱里用户级 settings 的落点:`settingsFile` 的原始字节原样替换这份原本为空的用户层。 */
const SETTINGS_PATH = "~/.claude/settings.json";

/**
 * `settingsFile` 的保留键:`model` 归 experiment(经 `--model` flag),`env` 归 Adapter
 * (鉴权与 OTel 导出经进程环境变量注入)。清单定稿见 docs/feature/adapters/library/sdk/claude-code/README.md。
 */
const RESERVED_SETTINGS_KEYS = ["model", "env"] as const;

/**
 * Claude Code 的原生 Plugin —— **只属于 Claude Code**,不能传给 Codex(Codex 有自己的
 * {@link import("./codex.ts").CodexPluginSpec})。每一项同时声明 Marketplace 连接和其中的 Plugin 名:
 * 连上 Marketplace 不等于启用它的全部 Plugin。
 */
export interface ClaudeCodePluginSpec {
  marketplace: {
    /** 目标仓库 manifest 声明的真实 name；CLI 不支持由调用方另取连接别名。 */
    name: string;
    /** Marketplace 来源:GitHub `owner/repo`、Git URL 或路径。 */
    source: string;
    /** 固定 Marketplace 的 Tag、Commit 或 Branch;给了就先按 ref clone 下来再以本地路径连接。 */
    ref?: string | undefined;
  };
  /** Marketplace 中的 Plugin 名。 */
  name: string;
}

export interface ClaudeCodeConfig {
  /** Anthropic API key，对应 `ANTHROPIC_API_KEY`，支持字符串或运行期懒求值函数。与 `oauthToken` 二选一。两者都省略时先读宿主 `ANTHROPIC_API_KEY`。 */
  apiKey?: string | (() => string) | undefined;
  /**
   * `claude setup-token` 生成的长期 OAuth token，用 Claude 订阅额度运行，支持字符串或运行期懒求值函数。
   * 未显式配置鉴权且宿主没有 API key 时，读宿主 `CLAUDE_CODE_OAUTH_TOKEN`。
   */
  oauthToken?: string | (() => string) | undefined;
  /**
   * 钉 npm `@anthropic-ai/claude-code` 的精确版本；省略时用 NiceEval 默认版本。
   * 不接受 `latest` 或范围表达式，确保执行身份与结果沿用可复现。
   */
  version?: string | undefined;
  /**
   * 自定义 API base URL(代理 / 内网端点)，支持字符串或运行期懒求值函数。省略时读 ANTHROPIC_BASE_URL env;
   * 两者都没有则用 Anthropic 官方端点(claude CLI 默认行为)。
   */
  baseUrl?: string | (() => string | undefined) | undefined;
  /** 在每次 Attempt 启动前从沙箱探测 Anthropic 模型端点可达性，不破坏 Sandbox before 缓存链。 */
  checkEndpoint?: boolean | undefined;
  /**
   * Claude Code 进程的额外环境变量。值只保留在运行时，不进入结果沿用身份。
   * 会改变行为的非敏感值应同时写入 Experiment flags 或所属 Plugin 的身份。
   * `ANTHROPIC_API_KEY` 和 `CLAUDE_CODE_OAUTH_TOKEN` 是保留键。传入 `oauthToken` 时也不能设置 `CLAUDE_CODE_SIMPLE`。
   */
  env?: Readonly<globalThis.Record<string, string>> | undefined;
  /**
   * 最多跑几个 tool-use 轮次(→ `--max-turns`)。
   * 控制评估用例成本上限;省略时用 CLI 原生默认(无限制)。
   */
  maxTurns?: number | undefined;
  /**
   * 额外 MCP server(每个 Sandbox before 时写进用户级 ~/.claude.json)。
   * stdio 形态写 command(可带 args / env);Streamable HTTP 形态写 url(可带 headers,
   * 逐字进请求头),落成 { "type": "http", "url": …, "headers": … } 条目。
   */
  mcpServers?: readonly McpServer[] | undefined;
  /**
   * 装进 Sandbox 的 Skill(本地目录/文件,或 repo + 可钉 ref + 可选启用集)。
   * 落在 project 级 `.claude/skills/<name>/`,claude CLI 原生发现。
   */
  skills?: readonly SkillSpec[] | undefined;
  /** Claude Code 原生 Plugin(先连 Marketplace,再从中装指定 Plugin)。 */
  plugins?: readonly ClaudeCodePluginSpec[] | undefined;
  /**
   * 一份完整的 Claude Code `settings.json`(官方格式)在本地项目里的路径 —— 相对运行
   * niceeval 的项目根(含 `niceeval.config.ts` 的目录)解析,不是 Sandbox 内路径;只接受
   * 项目根内的相对路径,包含 `..` 的路径、绝对路径、`~` 路径和解析后逃出项目根的符号链接
   * 都在 before 阶段报错。原始字节原样上传为 Sandbox 里原本为空的用户级 `~/.claude/settings.json`
   * (不继承宿主机配置、不拼接、不重新序列化);保留键 `model` 与 `env` 出现在文件里
   * before 报错。manifest 只记项目相对路径与字节 SHA-256,不落正文。
   */
  settingsFile?: string | undefined;
  /**
   * 安装后按数组顺序运行的用户 Hook(复用 SandboxCommand 的窄上下文):在写 settings、挂 MCP、
   * 装 Skills / Plugin、写 manifest 全部完成后执行,适合跑插件自带的 before 脚本这类
   * 「安装产物就位后才能跑」的过程动作。抛错按基础设施错误计(attempt errored)。
   * 见 docs/feature/adapters/library/coding-agent-extensions.md「安装后运行脚本」。
   */
  before?: readonly SandboxCommand[] | undefined;
  /**
   * 与 `before` 成对的收尾 Hook:按 `before` 的逆序语义,在 agent 自己的 after 步骤
   * 之前执行(LIFO 镜像 —— `before` 跑在 agent 安装之后,`after` 就跑在 agent 收尾
   * 之前),当且仅当 `before` 的时点走到过才触发。抛错按基础设施错误计,由 after 段
   * 按 teardown-failed 诊断收束。
   * 见 docs/feature/adapters/library/coding-agent-extensions.md「安装后运行脚本」。
   */
  after?: readonly SandboxCommand[] | undefined;
}

function resolveAuthentication(config: Pick<ClaudeCodeConfig, "apiKey" | "oauthToken">): ClaudeCodeAuthentication {
  if (config.apiKey !== undefined) {
    return {
      source: CLAUDE_API_KEY_ENV,
      value: typeof config.apiKey === "function" ? config.apiKey() : config.apiKey,
    };
  }
  if (config.oauthToken !== undefined) {
    return {
      source: CLAUDE_OAUTH_TOKEN_ENV,
      value: typeof config.oauthToken === "function" ? config.oauthToken() : config.oauthToken,
    };
  }
  const apiKey = getEnv(CLAUDE_API_KEY_ENV);
  if (apiKey !== undefined) return { source: CLAUDE_API_KEY_ENV, value: apiKey };
  const oauthToken = getEnv(CLAUDE_OAUTH_TOKEN_ENV);
  if (oauthToken !== undefined) return { source: CLAUDE_OAUTH_TOKEN_ENV, value: oauthToken };
  throw new Error(
    `Claude Code needs ${CLAUDE_API_KEY_ENV} or ${CLAUDE_OAUTH_TOKEN_ENV}. Set one in the environment or configure apiKey or oauthToken.`,
  );
}

// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/claude-code/README.md
export function claudeCodeAgent(config?: ClaudeCodeConfig): Agent {
  assertAgentLifecycleNames(config, "claudeCodeAgent");
  assertMarketplaceRefsPinnable(config?.plugins ?? []);
  const { apiKey, oauthToken } = config ?? {};
  if (apiKey !== undefined && oauthToken !== undefined) {
    throw new TypeError("claudeCodeAgent accepts either apiKey or oauthToken.");
  }
  const getBaseUrl = (): string | undefined => {
    const value = typeof config?.baseUrl === "function" ? config.baseUrl() : config?.baseUrl;
    return value ?? getEnv("ANTHROPIC_BASE_URL");
  };
  const agentEnv = Object.freeze({ ...(config?.env ?? {}) });
  for (const name of [CLAUDE_API_KEY_ENV, CLAUDE_OAUTH_TOKEN_ENV]) {
    if (Object.hasOwn(agentEnv, name)) {
      throw new TypeError(`claudeCodeAgent env contains reserved key ${name}. Configure apiKey or oauthToken instead.`);
    }
  }
  if (oauthToken !== undefined && Object.hasOwn(agentEnv, "CLAUDE_CODE_SIMPLE")) {
    throw new TypeError("claudeCodeAgent oauthToken cannot be combined with CLAUDE_CODE_SIMPLE in env.");
  }
  const cliVersion = resolveExactCliVersion(config?.version, DEFAULT_CLAUDE_CODE_CLI_VERSION, "claudeCodeAgent");
  const { install, installer } = createNpmCliInstaller({
    identity: {
      agent: "claude-code",
      version: cliVersion,
      revision: String(AGENT_BASELINE_RECIPE_REVISION["claude-code"]),
    },
    packageName: "@anthropic-ai/claude-code",
    bin: "claude",
  });

  return attachCodingAgentExtensions(
    registerAgentLifecycleHookCommands(
      makeSandboxAgent({
        name: "claude-code",
        // 官方 adapter:transcript 经生命周期 fixture 验证,全通道 complete。
        evidenceCoverage: completeEvidenceCoverage,
        spanMapper: mapClaudeCodeSpans,
        install,
        installers: [installer],

        // claude CLI 原生 OTLP trace spans(beta):interaction / llm_request / tool 层级,
        // 需要 CLAUDE_CODE_ENHANCED_TELEMETRY_BETA 开关。
        tracing: {
          protocol: "http/protobuf",
          env: (endpoint) => ({
            CLAUDE_CODE_ENABLE_TELEMETRY: "1",
            CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
            OTEL_TRACES_EXPORTER: "otlp",
            OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
            OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
            // CLI 是短命进程:压短导出间隔,别让 span 死在退出前的批处理队列里。
            OTEL_TRACES_EXPORT_INTERVAL: "1000",
          }),
        },

        before: (sb, ctx) =>
          Effect.gen(function* () {
            yield* Effect.try({
              try: () => requireManagedProcessCapability(sb, "claude-code"),
              catch: (cause) => cause,
            });
            if (config?.checkEndpoint === true) {
              const probeBase = yield* Effect.try({
                try: () => (getBaseUrl() ?? "https://api.anthropic.com").replace(/\/+$/u, ""),
                catch: (cause) => cause,
              });
              yield* probeAgentHttpEndpoint({
                sandbox: sb,
                label: "Claude Code endpoint",
                url: `${probeBase}/v1/models`,
                progress: ctx.progress,
              });
            }
            // 原生配置文件最先落(安装顺序契约的第 1 步):本地读原始字节 → 验 JSON 语法与保留键
            // → 原样替换沙箱里原本为空的用户级 settings.json。字节 SHA-256 进 manifest 与安装
            // checkpoint key(见 native-config.ts 的 nativeConfigCheckpointItem)。
            let settings: LoadedNativeConfig | undefined;
            if (config?.settingsFile !== undefined) {
              settings = yield* loadNativeConfigFileEffect({
                agent: "claude-code",
                field: "settingsFile",
                path: config.settingsFile,
              });
              yield* Effect.try({
                try: () =>
                  assertJsonNativeConfig(settings!, {
                    agent: "claude-code",
                    field: "settingsFile",
                    reservedKeys: RESERVED_SETTINGS_KEYS,
                  }),
                catch: (cause) => cause,
              });
              yield* uploadNativeConfigFileEffect(sb, settings, SETTINGS_PATH);
            }

            yield* Effect.tryPromise({
              try: async () => {
                if (config?.mcpServers?.length) {
                  assertMcpServers(config.mcpServers);
                  const servers: globalThis.Record<string, object> = {};
                  const sensitiveValues: string[] = [];
                  for (const s of config.mcpServers) {
                    if (isHttpMcp(s)) {
                      const headers = s.headers;
                      if (headers) sensitiveValues.push(...Object.values(headers));
                      servers[s.name] = {
                        type: "http",
                        url: s.url,
                        ...(headers && Object.keys(headers).length && { headers }),
                      };
                    } else {
                      const env = s.env;
                      if (env) sensitiveValues.push(...Object.values(env));
                      servers[s.name] = {
                        command: s.command,
                        ...(s.args?.length && { args: s.args }),
                        ...(env && { env }),
                      };
                    }
                  }
                  // 用户级 MCP 配置在 ~/.claude.json(顶层 mcpServers 字段),不是 ~/.claude/claude.json
                  // ——后者 claude CLI 根本不读,MCP 静默挂不上(本机 `claude mcp list` 可核对)。
                  await shared.writeFile(sb, "~/.claude.json", JSON.stringify({ mcpServers: servers }, null, 2), {
                    sensitiveValues: jsonCommandSensitiveValues(...sensitiveValues),
                  });
                }

                const manifest: AgentInstallationManifest = { skills: [] };
                if (config?.skills?.length) {
                  manifest.skills = await installSkills(sb, config.skills, { dir: SKILL_DIR });
                }
                if (config?.plugins?.length) {
                  manifest.nativePlugins = await installPlugins(sb, config.plugins);
                }
                if (config?.mcpServers?.length) {
                  // manifest 里只记「挂了哪个 server、怎么连」;env / headers 里可能有 token,不落盘。
                  manifest.mcpServers = mcpManifestEntries(config.mcpServers);
                }
                if (settings) {
                  // 只记来源路径与字节哈希,不落正文(任意官方配置都可能带敏感字符串)。
                  manifest.nativeConfigFile = { agent: "claude-code", path: settings.path, sha256: settings.sha256 };
                }
                // 什么都没装就不写 manifest:空 artifact 不落文件(同 results 的落盘规则)。
                if (
                  manifest.skills.length ||
                  manifest.nativePlugins?.length ||
                  manifest.mcpServers?.length ||
                  manifest.nativeConfigFile
                ) {
                  ctx.reportInstallation(manifest);
                }

                // 安装后钩子(before):排在 manifest 之后——manifest 审计 Adapter 自身的安装事实,
                // 钩子失败不该丢掉这份证据。
                await runPostSetupHooks(sb, ctx, "claude-code", config?.before);
              },
              catch: (cause) => cause,
            });
          }),

        after: (sb, ctx) =>
          Effect.tryPromise({
            try: async (signal) => {
              // after 与 before 成对:LIFO 镜像,先于 agent 自己的收尾步骤执行。
              // claude-code 目前没有其它收尾步骤,这段就是整个 teardown。
              try {
                await runPreTeardownHooks(sb, { ...ctx, signal }, "claude-code", config?.after);
              } finally {
                await attemptResources(ctx)?.shutdownAll(signal);
              }
            },
            catch: (cause) => cause,
          }),

        send: (input, ctx) =>
          Effect.flatMap(NiceEvalCredentials, (credentials) =>
            Effect.tryPromise({
              try: () => {
                const args: string[] = [];
                if (ctx.model) args.push("--model", ctx.model);
                if (config?.maxTurns != null) args.push("--max-turns", String(config.maxTurns));
                if (ctx.flags.webResearch) args.push("--allowedTools", "WebSearch,WebFetch");

                const authentication = resolveAuthentication({ apiKey, oauthToken });
                const env: globalThis.Record<string, string> = {
                  ...agentEnv,
                  // Eval runs must not silently change CLI version after the sandbox artifact was built.
                  DISABLE_AUTOUPDATER: "1",
                  ...ctx.telemetry?.env,
                };
                const baseUrl = getBaseUrl();
                if (baseUrl) env["ANTHROPIC_BASE_URL"] = baseUrl;
                credentials.register(authentication.value, ...Object.keys(agentEnv).map((key) => env[key]));
                return sendClaudeCodeNative(input, ctx, args, env, authentication);
              },
              catch: (cause) => cause,
            }),
          ),
      }),
      config?.before,
      config?.after,
    ),
    "claudeCode",
    config,
    claudeCodeAgent,
  );
}

/** `anthropics/<repo>` shorthand or its github.com URL; Claude Code reserves official names for these. */
const ANTHROPIC_GITHUB_SOURCE = /^(?:https:\/\/github\.com\/)?anthropics\/[^/#@\s]+?(?:\.git)?\/?$/iu;

/**
 * A pinned marketplace is cloned and connected by local path; Claude Code refuses that for
 * official names, which only register from the Anthropic GitHub organization, and its remote
 * source cannot be frozen to a commit. Reject the declaration when the factory is built instead
 * of letting setup fail later (docs/feature/adapters/library/sdk/claude-code/README.md).
 */
function assertMarketplaceRefsPinnable(plugins: readonly ClaudeCodePluginSpec[]): void {
  for (const { marketplace } of plugins) {
    if (marketplace.ref === undefined || !ANTHROPIC_GITHUB_SOURCE.test(marketplace.source.trim())) continue;
    throw new TypeError(
      `claudeCodeAgent plugins marketplace "${marketplace.name}" (source: ${marketplace.source}) cannot use ref "${marketplace.ref}": Claude Code registers Anthropic marketplaces only from their remote GitHub source, which cannot be pinned to a commit, and refuses a local clone. Remove ref to connect the official remote source.`,
    );
  }
}

/**
 * 先按 `marketplace.name` 建立 Marketplace 连接(同名只连一次,add 后回读注册列表校验
 * 名字真的注册上了),再从该连接装指定 Plugin。
 * `claude plugin marketplace add` 没有钉 ref 的入口,所以要钉 ref 时先自己按 ref clone 下来,
 * 再以本地路径连接(CLI 支持 path 形态的 marketplace 源)—— 「来源必须可复现」不因 CLI 少个
 * flag 就打折。
 *
 * 注册类命令是追加式的,而 Sandbox 复用下沙箱带着上一条 attempt 的 `$HOME` 进场,所以每一步
 * 先读沙箱真实状态、把它收敛到声明,再执行 add / install(契约见 docs/feature/adapters/
 * architecture/coding-agent-extensions.md「安装收敛:不假设沙箱空白」)。空白沙箱读回为空,
 * 走的是同一条代码路径。
 */
export async function installPlugins(
  sb: Sandbox,
  plugins: readonly ClaudeCodePluginSpec[],
): Promise<NonNullable<AgentInstallationManifest["nativePlugins"]>> {
  const connected = new Set<string>();
  const out: NonNullable<AgentInstallationManifest["nativePlugins"]> = [];

  // 摘除顺序固定「先卸完全部同名插件、后摘 marketplace」:插件按 `<plugin>@<marketplace>` 定位,
  // 注册先没了就定位不到残留的那份安装。整体先于安装循环执行,多个插件共用一个 marketplace
  // 时第二个插件的残留才摘得到。
  for (const plugin of plugins) {
    await uninstallPlugins(sb, plugin.name);
  }

  for (const plugin of plugins) {
    const { marketplace } = plugin;
    if (!connected.has(marketplace.name)) {
      await dropRegisteredMarketplace(sb, marketplace.name);
      const source = marketplace.ref ? await cloneRepo(sb, marketplace.source, marketplace.ref) : marketplace.source;
      const addCommand = `${shared.agentBin("claude")} plugin marketplace add ${shared.shellQuote(source)}`;
      let add = await sb.runShell(addCommand, { allowNonZero: true });
      // The native CLI fetches remote marketplace metadata during add. A
      // transient connection failure must not discard an otherwise reusable
      // Sandbox, but every retry starts from the same declared empty state.
      for (let attempt = 1; add.exitCode !== 0 && attempt < 3; attempt += 1) {
        await dropRegisteredMarketplace(sb, marketplace.name);
        add = await sb.runShell(addCommand, { allowNonZero: true });
      }
      if (add.exitCode !== 0) {
        throw new Error(
          `Could not connect ${"claude-code"} marketplace "${marketplace.name}" (source: ${marketplace.source}, ref: ${marketplace.ref ?? "(default)"}):
${outputTail(add)}`,
        );
      }
      // add 静默按目标仓库 manifest 的 name 注册,错名会拖到 plugin install 才炸;
      // 回读注册列表立刻校验(契约与真机复现见 marketplace.ts 顶部说明)。
      await verifyMarketplaceName(sb, {
        agent: "claude-code",
        listCommand: "claude plugin marketplace list --json",
        marketplace,
        knownNames: connected,
      });
      connected.add(marketplace.name);
    }

    const id = `${plugin.name}@${marketplace.name}`;
    const install = await sb.runShell(`${shared.agentBin("claude")} plugin install ${shared.shellQuote(id)}`, {
      allowNonZero: true,
    });
    if (install.exitCode !== 0) {
      throw new Error(
        `Could not install ${"claude-code"} plugin "${plugin.name}" (marketplace: ${marketplace.name}):
${outputTail(install)}`,
      );
    }

    const resolvedVersion = await installedVersion(sb, id);
    out.push({
      agent: "claude-code",
      marketplace: {
        name: marketplace.name,
        source: marketplace.source,
        ...(marketplace.ref !== undefined ? { ref: marketplace.ref } : {}),
      },
      name: plugin.name,
      ...(resolvedVersion !== undefined ? { resolvedVersion } : {}),
    });
  }
  return out;
}

/**
 * `claude plugin list --json` 的已安装条目:`[{ id: "<plugin>@<marketplace>", version, scope, … }]`
 * (真机核对 claude 2.1.220)。同一个 plugin 可以在 user / project / local 多个 scope 各有一条,
 * 卸载要带上条目自己的 scope。抠不出(非 JSON / 未知形状)返回 undefined,由调用方决定放行还是抛错。
 */
// Third-party JSON boundary: Claude's installed-plugin output omits unavailable fields.
interface ClaudeInstalledPlugin {
  id?: string;
  version?: string;
  scope?: string;
}

function claudeInstalledPlugins(stdout: string): ClaudeInstalledPlugin[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is ClaudeInstalledPlugin => !!item && typeof item === "object");
}

/**
 * 与声明同名的 Plugin 已安装就先卸载(不论它出自哪个 marketplace),让本条 attempt 的安装与
 * manifest 里的解析版本同源。claude 对已装的 plugin 重装是空操作(`Plugin "…" is already
 * installed`,真机 2.1.220),不先卸就等于把上一条 attempt 装出的内容记成本条的安装事实。
 */
async function uninstallPlugins(sb: Sandbox, name: string): Promise<void> {
  const listCommand = "claude plugin list --json";
  const res = await sb.runShell(`${shared.agentBin("claude")} plugin list --json`, { allowNonZero: true });
  const list = res.exitCode === 0 ? claudeInstalledPlugins(res.stdout) : undefined;
  if (list === undefined) {
    throw new Error(`Could not read the installed ${"claude-code"} plugin list (${listCommand}):
${outputTail(res)}`);
  }

  const targets = new Map<string, { id: string; scope: string | undefined }>();
  for (const entry of list) {
    const id = entry.id;
    if (!id || id.split("@")[0] !== name) continue;
    targets.set(`${id} ${entry.scope ?? ""}`, { id, scope: entry.scope });
  }
  for (const target of targets.values()) {
    const scopeFlag = target.scope ? ` --scope ${shared.shellQuote(target.scope)}` : "";
    const remove = await sb.runShell(
      `${shared.agentBin("claude")} plugin uninstall ${shared.shellQuote(target.id)}${scopeFlag}`,
      { allowNonZero: true },
    );
    if (remove.exitCode !== 0) {
      throw new Error(`Could not remove the same-named installed ${"claude-code"} plugin "${target.id}":
${outputTail(remove)}
Installation converges the sandbox to the declaration: a leftover install under the same name is removed first, then reinstalled from the declared marketplace.`);
    }
  }
}

/**
 * 按声明名字无条件摘除同名 marketplace 注册,再由调用方按声明的 source(必要时是按 ref clone
 * 出的本地路径)重新 add。不比对来源等价性、也不以注册在回读列表里可见为前提(与 codex 侧
 * 同一条收敛规则,机制见 codex.ts 的 dropRegisteredMarketplace 注释):claude 对已注册的名字
 * 直接复用磁盘上那份(`Marketplace '…' already on disk`,真机 2.1.220),声明的来源根本不生效,
 * 不先摘干净就是静默陈旧。「本就没有可摘的」(`not found`,exit 1)按已收敛处理;
 * 摘除不带 `--scope`,按 CLI 默认摘掉所有 scope 里的声明。
 */
async function dropRegisteredMarketplace(sb: Sandbox, name: string): Promise<void> {
  await sb.runShell(`${shared.agentBin("claude")} plugin marketplace remove ${shared.shellQuote(name)}`, {
    allowNonZero: true,
  });
}

/** 装完回读版本;取不到不阻断安装(manifest 里 resolvedVersion 省略)。 */
async function installedVersion(sb: Sandbox, id: string): Promise<string | undefined> {
  const res = await sb.runShell(`${shared.agentBin("claude")} plugin list --json`, { allowNonZero: true });
  if (res.exitCode !== 0) return undefined;
  return claudeInstalledPlugins(res.stdout)?.find((p) => p.id === id)?.version;
}

function outputTail(res: { stdout: string; stderr: string }, n = 12): string {
  return (res.stdout + res.stderr).trim().split("\n").slice(-n).join("\n");
}

export default claudeCodeAgent();
