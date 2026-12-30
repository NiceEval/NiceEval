import { knownSensitiveValues } from "../sandbox/redaction.ts";
import { UnrecognizedAgentEvents } from "./unrecognized-events.ts";
import { makeSandboxAgent } from "../define.ts";
import { Effect } from "effect";
import { requireEnv, getEnv } from "../util.ts";
import { shared } from "./shared.ts";
import { appendProjectInstruction, installSkills, installedSkillNames, skillDiscoveryInstruction } from "./skills.ts";
import { mapGenericSpans } from "../o11y/otlp/canonical.ts";
import { unclassifiedToolActionsCoverage } from "../o11y/command-projection.ts";
import { shellQuote } from "../sandbox/shell.ts";
import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import {
  parseOpenCodeTranscript,
  sessionIdFromOpenCodeTranscript,
  extractOpenCodeJsonl,
} from "../o11y/parsers/opencode.ts";
import { DEFAULT_OPENCODE_CLI_VERSION, AGENT_BASELINE_RECIPE_REVISION } from "./coding-cli-versions.ts";
import { createNpmCliInstaller, resolveAgentBinEffect } from "./npm-staged.ts";
import type {
  Agent,
  AgentInstallationManifest,
  Sandbox,
  SkillSpec,
  StreamEvent,
  TurnEvidenceCoverage,
} from "../types.ts";
import { makeSendFailure, normalizeSendFailure, sendAcceptanceFromEvents } from "../context/send-failures.ts";
import { reportUpstreamFailure } from "./upstream-failure.ts";

// OpenCode sandbox adapter。驱动:`opencode run --format json --auto`;
// 行为轨优先 stdout JSONL,不足时 `opencode export <sessionID>`。
// 契约见 docs/feature/adapters/library/sdk/opencode/README.md。

const SKILL_DIR = ".agents/skills";
/** 自定义 OpenAI 兼容网关在 opencode.json 里的 provider id。 */
const COMPAT_PROVIDER = "compat";

/**
 * OpenCode 的 native skill registry 需要 YAML frontmatter 才会把 SKILL.md 广播给
 * `skill` 工具。共享 SkillSpec 同时服务不要求 frontmatter 的 coding agents，所以只在
 * OpenCode 沙箱内为缺失的元数据补一个由安装名派生的最小头；作者已有的 native header
 * 原样保留，仍由 OpenCode 自己校验。
 */
async function addOpenCodeSkillFrontmatter(sb: Sandbox, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const path = `${SKILL_DIR}/${name}/SKILL.md`;
    const quotedPath = shellQuote(path);
    const header = [
      "---",
      `name: ${JSON.stringify(name)}`,
      `description: ${JSON.stringify(`NiceEval-installed skill ${name}`)}`,
      "---",
      "",
    ].join("\n");
    const result = await sb.runShell(
      [
        `if [ \"$(sed -n '1p' ${quotedPath})\" != \"---\" ]; then`,
        "  tmp=$(mktemp) || exit 1",
        "  cat > \"$tmp\" <<'NICEEVAL_OPENCODE_SKILL_HEADER'",
        header,
        "NICEEVAL_OPENCODE_SKILL_HEADER",
        `  cat ${quotedPath} >> \"$tmp\" && mv \"$tmp\" ${quotedPath} || { rm -f \"$tmp\"; exit 1; }`,
        "fi",
      ].join("\n"),
      { allowNonZero: true },
    );
    if (result.exitCode !== 0) {
      throw new Error(`OpenCode skill ${JSON.stringify(name)} could not receive native frontmatter.`);
    }
  }
}

export interface OpenCodeConfig {
  /** 模型 API key。省略时读 OPENCODE_API_KEY,再回落 ANTHROPIC_API_KEY。 */
  apiKey?: string | undefined;
  /** OpenAI 兼容端点。省略时读 OPENCODE_BASE_URL。 */
  baseUrl?: string | undefined;
  /** 钉 npm `opencode-ai` 版本;省略时用 NiceEval 默认 pin。 */
  version?: string | undefined;
  /** 装进沙箱的 Skill,落在 `.agents/skills/<name>/`。 */
  skills?: SkillSpec[] | undefined;
}

function resolveApiKey(config?: OpenCodeConfig): string {
  return config?.apiKey ?? getEnv("OPENCODE_API_KEY") ?? requireEnv("ANTHROPIC_API_KEY");
}

function resolveBaseUrl(config?: OpenCodeConfig): string | undefined {
  return config?.baseUrl ?? getEnv("OPENCODE_BASE_URL");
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
 * OpenCode 的内置 sandbox Agent 工厂。
 */
// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/opencode/README.md
export function openCodeAgent(config?: OpenCodeConfig): Agent {
  const version = config?.version ?? DEFAULT_OPENCODE_CLI_VERSION;
  const { install, installer } = createNpmCliInstaller({
    identity: {
      agent: "opencode",
      version,
      revision: String(AGENT_BASELINE_RECIPE_REVISION.opencode),
    },
    packageName: "opencode-ai",
    bin: "opencode",
  });

  const unknownEvents = new Map<string, UnrecognizedAgentEvents>();
  return makeSandboxAgent({
    name: "opencode",
    evidenceCoverage: completeEvidenceCoverage,
    spanMapper: mapGenericSpans,
    install,
    installers: [installer],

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
          unknownEvents.set(sb.sandboxId, new UnrecognizedAgentEvents());
          const baseUrl = resolveBaseUrl(config);
          const provider: globalThis.Record<string, unknown> = {};
          if (baseUrl) {
            const compatModel = compatModelId(ctx.model);
            // OpenAI 兼容网关必须走 openai-compatible npm 包 + 显式 models 表,
            // 否则 OpenCode 不会把自定义 baseURL 接到请求上。
            provider[COMPAT_PROVIDER] = {
              npm: "@ai-sdk/openai-compatible",
              name: "OpenAI-compatible",
              options: {
                apiKey: "{env:OPENCODE_API_KEY}",
                baseURL: baseUrl,
              },
              models: compatModel ? { [compatModel]: { name: compatModel } } : {},
            };
          }
          const opencodeConfig = {
            $schema: "https://opencode.ai/config.json",
            ...(Object.keys(provider).length ? { provider } : {}),
            permission: {
              write: "allow",
              edit: "allow",
              bash: "allow",
              read: "allow",
            },
          };
          await shared.writeFile(sb, "opencode.json", JSON.stringify(opencodeConfig, null, 2));

          const manifest: AgentInstallationManifest = { skills: [] };
          if (config?.skills?.length) {
            manifest.skills = await installSkills(sb, config.skills, { dir: SKILL_DIR });
            await addOpenCodeSkillFrontmatter(sb, installedSkillNames(manifest.skills));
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

    after: (sb, ctx) =>
      Effect.sync(() => {
        unknownEvents.get(sb.sandboxId)?.report((diagnostic) => ctx.diagnostic(diagnostic));
        unknownEvents.delete(sb.sandboxId);
      }),

    send: (input, ctx) =>
      Effect.gen(function* () {
        const sb = ctx.sandbox;
        const opencodeBin = yield* resolveAgentBinEffect(sb, "opencode").pipe(Effect.mapError(normalizeSendFailure));
        const baseUrl = resolveBaseUrl(config);
        const args = ["run", input.text, "--format", "json", "--auto"];
        const model = resolveModelFlag(ctx.model, Boolean(baseUrl));
        if (model) args.push("--model", model);
        if (ctx.session.id) args.push("--session", ctx.session.id);

        const apiKey = yield* Effect.try({ try: () => resolveApiKey(config), catch: normalizeSendFailure });
        const env: globalThis.Record<string, string> = {
          OPENCODE_API_KEY: apiKey,
          OPENAI_API_KEY: apiKey,
          ANTHROPIC_API_KEY: apiKey,
          ...ctx.telemetry?.env,
        };
        if (baseUrl) {
          env.OPENCODE_BASE_URL = baseUrl;
          env.OPENAI_BASE_URL = baseUrl;
        }

        const sensitiveValues = knownSensitiveValues(apiKey);
        const res = yield* Effect.tryPromise({
          try: (signal) =>
            sb.runCommand(opencodeBin, args, { env, sensitiveValues, stream: true, signal, allowNonZero: true }),
          catch: normalizeSendFailure,
        });
        let raw = extractOpenCodeJsonl(res.stdout) ?? extractOpenCodeJsonl(`${res.stdout}\n${res.stderr}`);
        let sessionId = sessionIdFromOpenCodeTranscript(raw) ?? sessionIdFromOpenCodeTranscript(res.stdout);
        if (sessionId) ctx.session.capture(sessionId);

        let parsed = parseOpenCodeTranscript(raw);
        if (parsed.upstreamFailure !== undefined) reportUpstreamFailure(ctx, "OpenCode", parsed.upstreamFailure);
        let hasUnrecognizedEvents = Object.keys(parsed.unrecognizedEvents ?? {}).length > 0;
        const unknown = unknownEvents.get(sb.sandboxId);
        unknown?.observe(parsed.unrecognizedEvents);
        // 仅当 stdout 既没有工具也没有助手文本时才 export 补读——纯对话轮
        // (session/recall) 的 text 事件已在 JSONL 里,再 export 会冲掉已解析事件。
        const hasActions = parsed.events.some((e) => e.type === "operation.started" && e.operation.kind === "tool");
        const hasMessages = parsed.events.some((e) => e.type === "message");
        const sid = sessionId ?? ctx.session.id;
        if (!hasActions && !hasMessages && sid) {
          const exported = yield* Effect.tryPromise({
            try: (signal) =>
              sb.runCommand(opencodeBin, ["export", sid], { env, sensitiveValues, signal, allowNonZero: true }),
            catch: normalizeSendFailure,
          });
          if (exported.exitCode === 0 && exported.stdout.trim()) {
            raw = exported.stdout;
            parsed = parseOpenCodeTranscript(raw);
            hasUnrecognizedEvents ||= Object.keys(parsed.unrecognizedEvents ?? {}).length > 0;
            unknown?.observe(parsed.unrecognizedEvents, `export:${sid}`);
            sessionId = sessionIdFromOpenCodeTranscript(raw) ?? sessionId;
            if (sessionId) ctx.session.capture(sessionId);
          }
        }

        const events: StreamEvent[] = [...parsed.events];
        const hasErrorEvent = events.some((e) => e.type === "error");
        let turnEvidenceCoverage: TurnEvidenceCoverage | undefined;
        if (!raw?.trim()) {
          const reason = "OpenCode transcript/export was unavailable; tool trace was not observed.";
          turnEvidenceCoverage = {
            events: { status: "unavailable", reason },
            actions: { status: "unavailable", reason },
            usage: { status: "unavailable", reason },
          };
        } else if (!parsed.parseSuccess || hasUnrecognizedEvents) {
          const reason = "Some OpenCode transcript lines could not be parsed.";
          turnEvidenceCoverage = {
            events: { status: "partial", reason },
            actions: { status: "partial", reason },
          };
        } else {
          turnEvidenceCoverage = unclassifiedToolActionsCoverage(events);
        }
        if (res.exitCode !== 0) {
          return yield* Effect.fail(
            makeSendFailure({
              acceptance: sendAcceptanceFromEvents(events),
              message: shared.diagnoseFailure(res, parsed.events, raw),
              events,
              usage: parsed.usage,
              process: res,
            }),
          );
        }
        return {
          events,
          usage: parsed.usage,
          status: hasErrorEvent ? ("failed" as const) : ("completed" as const),
          evidenceCoverage: turnEvidenceCoverage,
        };
      }),
  });
}

export default openCodeAgent();
