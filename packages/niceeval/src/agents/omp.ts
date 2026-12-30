import { knownSensitiveValues } from "../sandbox/redaction.ts";
import { Effect } from "effect";
import { makeSandboxAgent } from "../define.ts";
import { getEnv, requireEnv } from "../util.ts";
import type { Agent, EvidenceCoverage, JsonValue, StreamEvent } from "../types.ts";
import { makeSendFailure, normalizeSendFailure, sendAcceptanceFromEvents } from "../context/send-failures.ts";
import { shared } from "./shared.ts";
import { createPiAgentEventStream, type PiAgentEventLike } from "./sdk-streams.ts";
import { normalizeToolName } from "../o11y/tool-names.ts";
import { notCommandProjection, projectShellCommand } from "../o11y/command-projection.ts";
import { createNpmCliInstaller, resolveAgentBinEffect } from "./npm-staged.ts";
import { AGENT_BASELINE_RECIPE_REVISION, DEFAULT_BUN_VERSION, DEFAULT_OMP_CLI_VERSION } from "./coding-cli-versions.ts";
import type { AgentArtifactPlatform } from "./types.ts";
import { reportUpstreamFailure } from "./upstream-failure.ts";

const COMPAT_PROVIDER = "niceeval-compat";
const API_KEY_ENV = "NICEEVAL_OMP_API_KEY";

const OMP_EVIDENCE_COVERAGE: EvidenceCoverage = {
  events: { status: "complete" },
  actions: { status: "complete" },
  messages: { status: "complete" },
  usage: { status: "partial", reason: "OMP JSONL omits cold-start thinking capability probe usage." },
  status: { status: "complete" },
  data: { status: "unavailable", reason: "OMP print mode does not expose a separate Turn.data value." },
};

export interface OmpConfig {
  /** OpenAI-compatible API key. Defaults to OMP_API_KEY, then OPENAI_API_KEY. */
  apiKey?: string | undefined;
  /** OpenAI-compatible endpoint. Defaults to OMP_BASE_URL, then OPENAI_BASE_URL. */
  baseUrl?: string | undefined;
  /** Exact npm version of `@oh-my-pi/pi-coding-agent`. */
  version?: string | undefined;
  /** Exact Bun runtime version used by the fallback installer. */
  bunVersion?: string | undefined;
}

function resolveApiKey(config?: OmpConfig): string {
  return config?.apiKey ?? getEnv("OMP_API_KEY") ?? requireEnv("OPENAI_API_KEY");
}

function resolveBaseUrl(config?: OmpConfig): string | undefined {
  return config?.baseUrl ?? getEnv("OMP_BASE_URL") ?? getEnv("OPENAI_BASE_URL");
}

function bunPlatformPackage(
  version: string,
  platform: AgentArtifactPlatform,
): { spec: string; binPath: string } | undefined {
  if (platform.os === "linux") {
    const arch = platform.arch === "arm64" ? "aarch64" : platform.arch;
    if (arch !== "x64" && arch !== "aarch64") return undefined;
    const musl = platform.libc === "musl" ? "-musl" : "";
    return { spec: `@oven/bun-linux-${arch}${musl}@${version}`, binPath: "bin/bun" };
  }
  if (platform.os === "darwin") {
    const arch = platform.arch === "arm64" ? "aarch64" : platform.arch;
    if (arch !== "x64" && arch !== "aarch64") return undefined;
    return { spec: `@oven/bun-darwin-${arch}@${version}`, binPath: "bin/bun" };
  }
  return undefined;
}

function parseJsonl(raw: string): PiAgentEventLike[] {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line, index) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (cause) {
        throw new Error(`OMP emitted invalid JSONL at line ${index + 1}`, { cause });
      }
      if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
        throw new Error(`OMP emitted an invalid event at line ${index + 1}`);
      }
      return value as PiAgentEventLike;
    });
}

const NATIVE_SKILL_TOOLS = new Set(["skill", "load_skill", "read_skill", "skill_view", "use_skill", "skill_load"]);
const FILE_READ_SKILL_TOOLS = new Set(["read_file", "read", "view_file"]);
const SKILL_READ_PATH =
  /(?:^|\/)(?:\.agents|\.claude|\.codex|\.hermes|\.openclaw|\.omp)\/skills\/([^/]+)\/SKILL\.md$/iu;

function isRecord(value: JsonValue | undefined): value is globalThis.Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nativeSkillName(name: string, input: JsonValue | undefined): string | undefined {
  if (!NATIVE_SKILL_TOOLS.has(name.toLowerCase()) || !isRecord(input)) return undefined;
  const candidate = input.skill ?? input.name ?? input.Skill ?? input.Name;
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function skillNameFromReadPath(rawPath: string): string | undefined {
  const normalized = rawPath.trim().replaceAll("\\", "/").replace(/\/+/gu, "/");
  const match = SKILL_READ_PATH.exec(normalized);
  const name = match?.[1]?.trim();
  return name && name !== "." && name !== ".." ? name : undefined;
}

function fileReadSkillName(name: string, input: JsonValue | undefined): string | undefined {
  if (!FILE_READ_SKILL_TOOLS.has(name.toLowerCase()) || !isRecord(input)) return undefined;
  const candidate = input.path ?? input.file_path ?? input.filePath ?? input.Path ?? input.AbsolutePath ?? input.file;
  return typeof candidate === "string" ? skillNameFromReadPath(candidate) : undefined;
}

function enrichOmpEvent(event: StreamEvent): StreamEvent {
  if (event.type !== "operation.started" || event.operation.kind !== "tool") return event;
  const tool = normalizeToolName(event.operation.name);
  return {
    ...event,
    operation: {
      ...event.operation,
      tool,
      command:
        tool === "shell"
          ? projectShellCommand(
              isRecord(event.operation.input)
                ? (event.operation.input.command ?? event.operation.input.cmd)
                : undefined,
            )
          : notCommandProjection(),
    },
  };
}

function normalizeOmpEvents(rawEvents: readonly StreamEvent[]): StreamEvent[] {
  const events: StreamEvent[] = [];
  const nativeSkillEvents = new Map<string, StreamEvent>();
  const fileReadSkills = new Map<string, string>();
  for (const event of rawEvents) {
    if (event.type === "operation.started" && event.operation.kind === "tool") {
      const nativeSkill = nativeSkillName(event.operation.name, event.operation.input);
      if (nativeSkill !== undefined) {
        const skillEvent: StreamEvent = {
          type: "skill.loaded",
          skill: nativeSkill,
          operationId: event.operationId,
        };
        events.push(skillEvent);
        nativeSkillEvents.set(event.operationId, skillEvent);
        continue;
      }
      const readSkill = fileReadSkillName(event.operation.name, event.operation.input);
      if (readSkill !== undefined) fileReadSkills.set(event.operationId, readSkill);
      events.push(enrichOmpEvent(event));
      continue;
    }
    if (event.type === "operation.finished" && event.kind === "tool") {
      const nativeSkillEvent = nativeSkillEvents.get(event.operationId);
      if (nativeSkillEvent !== undefined) {
        nativeSkillEvents.delete(event.operationId);
        if (event.status !== "completed") {
          const eventIndex = events.indexOf(nativeSkillEvent);
          if (eventIndex !== -1) events.splice(eventIndex, 1);
        }
        continue;
      }
      events.push(event);
      const readSkill = fileReadSkills.get(event.operationId);
      fileReadSkills.delete(event.operationId);
      if (readSkill !== undefined && event.status === "completed") {
        events.push({ type: "skill.loaded", skill: readSkill, operationId: event.operationId });
      }
      continue;
    }
    events.push(event);
  }
  return events;
}

/** Oh My Pi sandbox adapter backed by `omp --print --mode json`. */
// @concord-code
// @concord-implements docs/feature/adapters/README.md
// @concord-implements docs/feature/adapters/library/sdk/omp/README.md
export function ompAgent(config?: OmpConfig): Agent {
  const version = config?.version ?? DEFAULT_OMP_CLI_VERSION;
  const bunVersion = config?.bunVersion ?? DEFAULT_BUN_VERSION;
  const ompInstall = createNpmCliInstaller({
    identity: { agent: "omp", version, revision: String(AGENT_BASELINE_RECIPE_REVISION.omp) },
    packageName: "@oh-my-pi/pi-coding-agent",
    bin: "omp",
  });
  const bunInstall = createNpmCliInstaller({
    identity: { agent: "bun", version: bunVersion, revision: "1" },
    packageName: "bun",
    bin: "bun",
    platformPackage: (platform) => bunPlatformPackage(bunVersion, platform),
  });
  const configDirs = new Map<string, string>();

  return makeSandboxAgent({
    name: "omp",
    evidenceCoverage: OMP_EVIDENCE_COVERAGE,
    install: [bunInstall.install, ompInstall.install],
    installers: [bunInstall.installer, ompInstall.installer],

    before: (sb, ctx) =>
      Effect.tryPromise({
        try: async () => {
          const homeResult = await sb.runShell('test -n "$HOME" && printf "%s" "$HOME"');
          const home = homeResult.stdout.trim();
          if (homeResult.exitCode !== 0 || !home.startsWith("/")) {
            throw new Error("OMP setup requires an absolute sandbox HOME directory");
          }
          const dir = `${home}/.niceeval-omp`;
          configDirs.set(sb.sandboxId, dir);
          const baseUrl = resolveBaseUrl(config);
          const model = ctx.model?.trim();
          if (!model) {
            throw new Error("ompAgent requires an experiment model");
          }
          const models = {
            providers: {
              [COMPAT_PROVIDER]: {
                ...(baseUrl ? { baseUrl } : {}),
                api: "openai-completions",
                apiKey: API_KEY_ENV,
                models: [{ id: model, name: model }],
              },
            },
          };
          await shared.writeFile(sb, `${dir}/models.yml`, JSON.stringify(models, null, 2));
        },
        catch: (cause) => cause,
      }),

    send: (input, ctx) =>
      Effect.gen(function* () {
        const ompBin = yield* resolveAgentBinEffect(ctx.sandbox, "omp").pipe(Effect.mapError(normalizeSendFailure));
        const apiKey = yield* Effect.try({ try: () => resolveApiKey(config), catch: normalizeSendFailure });
        const dir = configDirs.get(ctx.sandbox.sandboxId);
        if (!dir) {
          return yield* Effect.fail(normalizeSendFailure(new Error("OMP setup state is unavailable")));
        }
        const model = ctx.model?.trim();
        if (!model) {
          return yield* Effect.fail(normalizeSendFailure(new Error("ompAgent requires an experiment model")));
        }
        const env: globalThis.Record<string, string> = {
          [API_KEY_ENV]: apiKey,
          PI_CODING_AGENT_DIR: dir,
          ...ctx.telemetry?.env,
        };
        const args = [
          "--print",
          "--mode",
          "json",
          "--model",
          `${COMPAT_PROVIDER}/${model}`,
          "--approval-mode",
          "yolo",
          "--no-pty",
          "--no-title",
          input.text,
        ];
        const res = yield* Effect.tryPromise({
          try: (signal) =>
            ctx.sandbox.runCommand(ompBin, args, {
              env,
              sensitiveValues: knownSensitiveValues(apiKey),
              stream: true,
              signal,
            }),
          catch: normalizeSendFailure,
        });
        const nativeEvents = yield* Effect.try({
          try: () => parseJsonl(res.stdout),
          catch: (cause) =>
            makeSendFailure({
              acceptance: "unknown",
              message: cause instanceof Error ? cause.message : "OMP transcript could not be parsed",
              process: res,
            }),
        });
        const stream = createPiAgentEventStream();
        const events = normalizeOmpEvents(nativeEvents.flatMap((event) => stream.add(event)));
        const terminal = nativeEvents.filter(
          (event) => event.type === "agent_end" && event.isTerminal === true && Array.isArray(event.messages),
        );
        if (stream.failed) {
          const failedMessage = nativeEvents.findLast(
            (event) =>
              event.type === "message_end" &&
              event.message?.role === "assistant" &&
              (event.message.stopReason === "error" || event.message.stopReason === "aborted"),
          );
          reportUpstreamFailure(ctx, "Oh My Pi", { reason: failedMessage?.message?.stopReason });
        }
        if (res.exitCode !== 0 || terminal.length !== 1) {
          return yield* Effect.fail(
            makeSendFailure({
              acceptance: sendAcceptanceFromEvents(events),
              message:
                res.exitCode !== 0
                  ? shared.diagnoseFailure(res, events, res.stdout)
                  : `OMP produced ${terminal.length} valid terminal agent_end events; expected exactly one.`,
              events,
              usage: stream.usage,
              process: res,
            }),
          );
        }
        return {
          events,
          usage: stream.usage,
          status: stream.failed ? ("failed" as const) : ("completed" as const),
        };
      }),
    after: () => Effect.void,
  });
}

export default ompAgent;
