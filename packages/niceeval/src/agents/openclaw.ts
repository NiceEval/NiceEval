import { jsonCommandSensitiveValues, knownSensitiveValues } from "../sandbox/redaction.ts";
import { makeSandboxAgent } from "../define.ts";
import { Effect } from "effect";
import { requireEnv, getEnv } from "../util.ts";
import { shared } from "./shared.ts";
import { appendProjectInstruction, installSkills, installedSkillNames, skillDiscoveryInstruction } from "./skills.ts";
import { mapGenericSpans } from "../o11y/otlp/canonical.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import { parseOpenClawTranscript, parseOpenClawRunJson } from "../o11y/parsers/openclaw.ts";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { DEFAULT_OPENCLAW_CLI_VERSION, AGENT_BASELINE_RECIPE_REVISION } from "./coding-cli-versions.ts";
import { createNpmCliInstaller, resolveAgentBinEffect } from "./npm-staged.ts";
import { randomUUID } from "node:crypto";
import type { Agent, AgentInstallationManifest, SkillSpec, StreamEvent, TurnEvidenceCoverage } from "../types.ts";
import { makeSendFailure, sendAcceptanceFromEvents } from "../context/send-failures.ts";
import { shell } from "../sandbox/commands.ts";
import { shellQuote } from "../sandbox/shell.ts";
import type { AgentInstall, AgentInstaller } from "./types.ts";
import { exactNpmPluginRevision, normalizeExactNpmPlugins, type ExactNpmPlugin } from "./exact-npm-plugins.ts";
import { createSessionKey } from "./session-key.ts";
import { reportUpstreamFailure } from "./upstream-failure.ts";

// ───────────────────────────────────────────────────────────────────────────
// OpenClaw 的 agent adapter(沙箱型)。
//
// 连接方式:在沙箱里 spawn `openclaw agent --local --json`(嵌入式 agent 循环,不依赖
// 长驻 gateway),读回结果封包 + session transcript → 标准事件流。方言解析全部住
// src/o11y/parsers/openclaw.ts,不进 core(契约见 docs/feature/adapters/library/sdk/openclaw/README.md)。
//
// 行为轨优先级(collection.md):session transcript(完整工具轨迹)优先;transcript 拿不到
// 时只保留 `--json` 封包的最终回复,不从最终文本猜工具行为——此时负断言不可信,send 会
// 经 ctx.log 明确记录这个限制。
// ───────────────────────────────────────────────────────────────────────────

/** OpenClaw 的 skill 目录(`skills` 生态的「通用」目录);发现靠 AGENTS.md 指引,不依赖原生扫描。 */
const SKILL_DIR = ".agents/skills";
/** 自定义 OpenAI 兼容网关在 openclaw.json 里的 provider id。 */
const COMPAT_PROVIDER = "compat";

const transcriptCursor = createSessionKey<string>("openclaw/transcript-cursor");

// Resolve the public SDK from the CLI selected by install. A checkpoint
// drains existing pages without emitting events. A read emits only appended
// events, followed by the opaque cursor on the last line.
const READ_SESSION_TRANSCRIPT = `
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const require = createRequire(realpathSync(process.argv[1]));
const transcript = await import(pathToFileURL(require.resolve("openclaw/plugin-sdk/session-transcript-runtime")).href);
const runtime = await import(pathToFileURL(require.resolve("openclaw/plugin-sdk/runtime-config-snapshot")).href);
await runtime.captureRuntimeConfigAsyncReader()();
const target = await transcript.resolveSessionTranscriptIdentity({
  agentId: "main", sessionId: process.argv[2], sessionKey: "",
});
const checkpoint = process.argv[3] === "checkpoint";
let cursor = process.argv[4] || undefined;
while (true) {
  // The SDK reports requiredBytes for an event above its maximum page size.
  const page = await transcript.readSessionTranscriptRawDelta({ ...target, cursor, maxBytes: 64 * 1024 * 1024 });
  if (checkpoint && page.kind === "missing") {
    cursor = undefined;
    break;
  }
  if (checkpoint && page.kind === "reset") {
    cursor = page.cursor;
    continue;
  }
  if (page.kind !== "page" || page.requiredBytes !== undefined) {
    throw new Error("OpenClaw transcript delta unavailable: " + (page.reason ?? page.kind));
  }
  cursor = page.cursor;
  if (!checkpoint) {
    for (const { event } of page.events) {
      if (!process.stdout.write(JSON.stringify(event) + "\\n")) await once(process.stdout, "drain");
    }
  }
  if (!page.hasMore) break;
}
process.stdout.write((cursor ?? "") + "\\n");
`;

export interface OpenClawConfig {
  /** 模型 API key。省略时读 OPENCLAW_API_KEY,再回落 ANTHROPIC_API_KEY。 */
  apiKey?: string | undefined;
  /** OpenAI 兼容端点。省略时读 OPENCLAW_BASE_URL。 */
  baseUrl?: string | undefined;
  /** 固定安装的 openclaw npm 版本(如 "1.2.3");省略时用内置默认。 */
  version?: string | undefined;
  /**
   * 装进沙箱的 Skill(本地目录/文件,或 repo + 可钉 ref + 可选启用集)。
   * 落在 `.agents/skills/<name>/`,并写一段发现指引进 AGENTS.md。
   */
  skills?: SkillSpec[] | undefined;
  /** Native OpenClaw plugins as exact npm package@version declarations. */
  plugins?: readonly string[] | undefined;
}

function openClawPluginLayer(
  cliVersion: string,
  plugins: readonly ExactNpmPlugin[],
): { install: AgentInstall; installer: AgentInstaller } {
  const identity = {
    agent: "openclaw-plugins",
    version: cliVersion,
    revision: `umask-022:${exactNpmPluginRevision(plugins)}`,
  };
  const verifyFiles =
    `const fs=require("node:fs"),path=require("node:path");` +
    `const expected=${JSON.stringify(plugins)},base=path.join(process.env.HOME,".openclaw");` +
    `const projects=path.join(base,"npm/projects"),found=[];` +
    `for(const dir of fs.readdirSync(projects)){const root=path.join(projects,dir),p=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));` +
    `for(const [name,version] of Object.entries(p.dependencies||{})){const packageRoot=path.join(root,"node_modules",name);if(fs.statSync(packageRoot).mode&0o002)process.exit(1);const pkg=JSON.parse(fs.readFileSync(path.join(packageRoot,"package.json"),"utf8"));` +
    `const manifest=JSON.parse(fs.readFileSync(path.join(root,"node_modules",name,"openclaw.plugin.json"),"utf8"));found.push({name,version,pkgVersion:pkg.version,id:manifest.id});}}` +
    `if(found.length!==expected.length)process.exit(1);` +
    `const config=JSON.parse(fs.readFileSync(path.join(base,"openclaw.json"),"utf8"));` +
    `const ordered=expected.map(e=>found.find(x=>x.name===e.name&&x.version===e.version));` +
    `for(const x of ordered){if(!x||x.pkgVersion!==x.version||!config.plugins?.entries?.[x.id]?.enabled||!/^[A-Za-z0-9._-]+$/.test(x.id))process.exit(1);}`;
  return {
    install: { identity, probe: shell(`node -e ${shellQuote(verifyFiles)}`) },
    installer: {
      identity,
      installMode: "sandbox-network",
      install: async (sandbox, context) => {
        const installs = plugins
          .map((plugin) => `openclaw plugins install --force --pin ${shellQuote(`npm:${plugin.spec}`)}`)
          .join("\n");
        // Docker exec can inherit umask 0000. OpenClaw refuses world-writable
        // plugin roots; use ordinary package permissions and let its native
        // installer replace a previously blocked installation.
        const script = `set -eu
umask 022
ids=$(openclaw plugins list --json | node -e ${shellQuote(`let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const x=JSON.parse(s);for(const p of x.plugins||[])if(p.origin==="global")console.log(p.id)})`)})
for id in $ids; do openclaw plugins uninstall --force "$id"; done
${installs}`;
        await sandbox.runShell(script, { signal: context.signal });
      },
    },
  };
}

function resolveApiKey(config?: OpenClawConfig): string {
  return config?.apiKey ?? getEnv("OPENCLAW_API_KEY") ?? requireEnv("ANTHROPIC_API_KEY");
}

function resolveBaseUrl(config?: OpenClawConfig): string | undefined {
  return config?.baseUrl ?? getEnv("OPENCLAW_BASE_URL");
}

/** experiment.model → `--model`。裸模型名在自定义网关下补成 `compat/<model>`。 */
function resolveModelFlag(model: string | undefined, hasCompatBase: boolean): string | undefined {
  if (!model) return undefined;
  if (model.includes("/")) return model;
  return hasCompatBase ? `${COMPAT_PROVIDER}/${model}` : model;
}

/** 自定义网关下需要注册到 compat provider.models 里的裸模型 ID。 */
function compatModelId(model: string | undefined): string | undefined {
  if (!model) return undefined;
  if (model.startsWith(`${COMPAT_PROVIDER}/`)) return model.slice(COMPAT_PROVIDER.length + 1) || undefined;
  return model.includes("/") ? undefined : model;
}

/**
 * OpenClaw 的内置 sandbox Agent 工厂。复用 `defineSandboxAgent`、`shared` 安装工具、
 * `ctx.session` 存取器与 canonical OTel 通用 mapper(`mapGenericSpans`);OpenClaw 方言
 * (transcript / `agent --json` 字段)只住 `src/o11y/parsers/openclaw.ts`,不进 core。
 *
 * 会话契约:首轮显式发一个全新 session id 并 `ctx.session.capture()`(不依赖 OpenClaw 的
 * 默认主会话——否则相邻 attempt 会静默共享历史),后续轮用 `ctx.session.id` resume;
 * `t.newSession()` 后的新会话线自然拿到新 id,session 之间互相隔离。
 */
// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/openclaw/README.md
export function openClawAgent(config?: OpenClawConfig): Agent {
  const version = config?.version ?? DEFAULT_OPENCLAW_CLI_VERSION;
  const plugins = normalizeExactNpmPlugins(config?.plugins, "openClawAgent plugins");
  const { install, installer } = createNpmCliInstaller({
    identity: {
      agent: "openclaw",
      version,
      revision: String(AGENT_BASELINE_RECIPE_REVISION.openclaw),
    },
    packageName: "openclaw",
    bin: "openclaw",
  });

  const pluginLayer = plugins.length === 0 ? undefined : openClawPluginLayer(version, plugins);
  return makeSandboxAgent({
    name: "openclaw",
    // e2e 已用真实 CLI 证明 session transcript 能给出工具轨 / 消息 / 用量;
    // 采集失败的单轮仍会在 send 里把 coverage 降成 unavailable/partial。
    evidenceCoverage: completeEvidenceCoverage,
    // OpenClaw 没有专属 span 方言 mapper:原生 span 走 canonical 通用 heuristic。
    // OTel 内容采集关闭时只影响 trace 证据面;行为轨(下面的 transcript 解析)不受影响。
    spanMapper: mapGenericSpans,
    install: pluginLayer === undefined ? install : [install, pluginLayer.install],
    installers: pluginLayer === undefined ? [installer] : [installer, pluginLayer.installer],

    tracing: {
      protocol: "http/protobuf",
      env: (endpoint) => ({
        OTEL_TRACES_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
      }),
    },

    before: (sb, ctx) =>
      Effect.tryPromise({
        try: async () => {
          const baseUrl = resolveBaseUrl(config);
          if (baseUrl) {
            const apiKey = resolveApiKey(config);
            // OpenAI 兼容网关走自定义 provider + openai-completions;
            // skipBootstrap 跳过首轮身份仪式,否则 agent 会先问 "Who am I"。
            // workspace 钉沙箱工作目录,文件工具写到 eval 可见的路径。
            let persistentConfig: globalThis.Record<string, unknown> = {};
            try {
              const existing = await sb.runShell('cat "$HOME/.openclaw/openclaw.json"', { allowNonZero: true });
              if (existing.exitCode === 0) persistentConfig = JSON.parse(existing.stdout);
            } catch {
              persistentConfig = {};
            }
            const openclawConfig = {
              ...persistentConfig,
              agents: {
                defaults: {
                  skipBootstrap: true,
                  workspace: sb.workdir,
                },
              },
              models: {
                mode: "merge",
                providers: {
                  [COMPAT_PROVIDER]: {
                    baseUrl,
                    apiKey,
                    api: "openai-completions",
                    models: (() => {
                      const compatModel = compatModelId(ctx.model);
                      return compatModel ? [{ id: compatModel, name: compatModel }] : [];
                    })(),
                  },
                },
              },
            };
            await shared.writeFile(sb, "~/.openclaw/openclaw.json", JSON.stringify(openclawConfig, null, 2), {
              sensitiveValues: jsonCommandSensitiveValues(apiKey),
            });
            // 预置最小身份文件,避免缺 IDENTITY 时仍触发仪式文案。
            await shared.writeFile(sb, `${sb.workdir}/IDENTITY.md`, "# Identity\n\nName: niceeval\nEmoji: ✓\n");
            await shared.writeFile(sb, `${sb.workdir}/USER.md`, "# User\n\nEval harness operator.\n");
            await shared.writeFile(
              sb,
              `${sb.workdir}/SOUL.md`,
              "# Soul\n\nExecute the user's task directly. Do not ask who you are.\n",
            );
          }

          const manifest: AgentInstallationManifest = { skills: [] };
          if (config?.skills?.length) {
            manifest.skills = await installSkills(sb, config.skills, { dir: SKILL_DIR });
            // 发现指引跟着一起写:不提示 = 白装。
            await appendProjectInstruction(
              sb,
              skillDiscoveryInstruction(SKILL_DIR, installedSkillNames(manifest.skills)),
            );
          }
          if (manifest.skills.length) {
            ctx.reportInstallation(manifest);
          }
        },
        catch: (cause) => cause,
      }),

    send: (input, ctx) =>
      Effect.gen(function* () {
        const sb = ctx.sandbox;
        const openclawBin = yield* resolveAgentBinEffect(sb, "openclaw");
        return yield* Effect.tryPromise({
          try: async (signal) => {
            // 会话契约:新会话线显式发新 session id(隔离);后续轮 resume 记录的 id。
            const resumedSessionId = ctx.session.id;
            const sessionId = resumedSessionId ?? `niceeval-${sb.sandboxId}-${randomUUID().slice(0, 8)}`;
            ctx.session.capture(sessionId);

            const reader = ["--input-type=module", "-e", READ_SESSION_TRANSCRIPT, openclawBin, sessionId];
            // Drain up to the native transcript tail immediately before the send.
            // The previous read's cursor skips history already seen by this Session.
            const checkpoint = resumedSessionId
              ? await sb.runCommand("node", [...reader, "checkpoint", ctx.session.take(transcriptCursor) ?? ""], {
                  signal,
                  allowNonZero: true,
                })
              : undefined;

            const baseUrl = resolveBaseUrl(config);
            const args = ["agent", "--local", "--session-id", sessionId, "--message", input.text, "--json"];
            const model = resolveModelFlag(ctx.model, Boolean(baseUrl));
            if (model) args.push("--model", model);

            const apiKey = resolveApiKey(config);
            const env: globalThis.Record<string, string> = {
              OPENCLAW_API_KEY: apiKey,
              ANTHROPIC_API_KEY: apiKey,
              OPENAI_API_KEY: apiKey,
              ...ctx.telemetry?.env,
            };
            if (baseUrl) {
              env.OPENCLAW_BASE_URL = baseUrl;
              env.OPENAI_BASE_URL = baseUrl;
            }

            const res = await sb.runCommand(openclawBin, args, {
              env,
              sensitiveValues: knownSensitiveValues(apiKey),
              stream: true,
              signal,
              allowNonZero: true,
            });

            const runJson = parseOpenClawRunJson(res.stdout);
            const matchesSession = runJson.sessionId === undefined || runJson.sessionId === sessionId;
            if (matchesSession && runJson.upstreamFailure !== undefined) {
              reportUpstreamFailure(ctx, "OpenClaw", runJson.upstreamFailure);
            }
            const transcript =
              (checkpoint === undefined || checkpoint.exitCode === 0) && matchesSession
                ? await sb.runCommand("node", [...reader, "read", checkpoint?.stdout.trim() ?? ""], {
                    signal,
                    allowNonZero: true,
                  })
                : undefined;
            let raw: string | undefined;
            if (transcript?.exitCode === 0) {
              const output = transcript.stdout.trimEnd();
              const cursorStart = output.lastIndexOf("\n") + 1;
              const cursor = output.slice(cursorStart);
              if (cursor) {
                ctx.session.set(transcriptCursor, cursor);
                raw = output.slice(0, cursorStart);
              }
            }
            if (raw === undefined) {
              ctx.log("openclaw session accessor failed; tool trace was not collected");
            }
            const parsed = parseOpenClawTranscript(raw);
            const events: StreamEvent[] = [...parsed.events];

            // transcript 缺失 / 有解析不了的行:这一轮的工具轨迹不可信,coverage 降级说出来
            // (负断言由此落 unavailable,而不是在空流上假通过),不从最终文本猜工具行为。
            let turnEvidenceCoverage: TurnEvidenceCoverage | undefined;
            if (raw === undefined || parsed.events.length === 0) {
              const reason = "session transcript unavailable; only the --json final reply was collected";
              turnEvidenceCoverage = {
                events: { status: "unavailable", reason },
                actions: { status: "unavailable", reason },
                usage: { status: "unavailable", reason },
              };
              ctx.log(
                "openclaw transcript unavailable: tool trace missing for this turn, negative assertions are unreliable",
              );
              if (runJson.text) events.push({ type: "message", role: "assistant", text: runJson.text });
            } else if (!parsed.parseSuccess) {
              const reason = "some transcript lines could not be parsed";
              turnEvidenceCoverage = {
                events: { status: "partial", reason },
                actions: { status: "partial", reason },
              };
            } else {
              turnEvidenceCoverage = unclassifiedToolActionsCoverage(events);
            }

            // 用量:transcript 逐消息累加优先;transcript 没报时用封包摘要,都没有就是空对象。
            const usage =
              (parsed.usage.inputTokens ?? 0) > 0 || (parsed.usage.outputTokens ?? 0) > 0
                ? parsed.usage
                : (runJson.usage ?? parsed.usage);

            if (res.exitCode !== 0) {
              throw makeSendFailure({
                acceptance: sendAcceptanceFromEvents(events),
                message: shared.diagnoseFailure(res, parsed.events, raw),
                events,
                usage,
                process: res,
              });
            }
            if (runJson.failed)
              events.push({ type: "error", message: shared.diagnoseFailure(res, parsed.events, raw) });

            return {
              events,
              usage,
              status: runJson.failed ? ("failed" as const) : ("completed" as const),
              ...(turnEvidenceCoverage ? { evidenceCoverage: turnEvidenceCoverage } : {}),
            };
          },
          catch: (cause) => cause,
        });
      }),
    after: () => Effect.void,
  });
}

export default openClawAgent();
