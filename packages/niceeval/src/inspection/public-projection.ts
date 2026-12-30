// @concord-file
// @concord-implements docs/feature/inspection/library.md
/** Pure, browser-neutral public Attempt and timing projection helpers for Inspection SDK consumers. */
import type {
  InspectionAdapterSummary,
  InspectionAssertionSummary,
  InspectionAttemptAssertion,
  InspectionAttemptDetail,
  InspectionAttemptDiffFile,
  InspectionAttemptTimingActivity,
  InspectionEvalMeta,
  InspectionScoreSummary,
  InspectionTokenTotals,
  InspectionVerdictCounts,
} from "./reader-types.ts";
import { redactPublicText, redactPublicValue, type PublicRedactionOptions } from "./redaction.ts";
import { pairToolCalls, summarizeAttemptTimingBreakdown, type InspectionTimingBreakdown } from "./timing-breakdown.ts";

/** Coarse execution stage assigned to a public timing span. */
export type PublicTimingSpanKind = "prepare" | "eval" | "agent" | "finish";

/** Closed protocol outcome vocabulary emitted on public timing spans. */
export type PublicTimingSpanOutcome = "completed" | "failed" | "cancelled" | "interrupted" | "unknown";

/** Sanitized timing span projected from an Attempt activity without raw internal IDs or private labels. */
export interface PublicTimingSpan {
  readonly kind: PublicTimingSpanKind;
  readonly label: string;
  readonly parent?: number;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly completed: boolean;
  readonly outcome: PublicTimingSpanOutcome;
}

/** Approved public conversation message projected from an Attempt trace. */
export interface PublicTraceMessage {
  readonly sequence: number;
  readonly turn: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly truncated: boolean;
}

/** Closed event kind vocabulary emitted on public trace events. */
export type PublicTraceEventKind = "skill-load" | "context-injection" | "compaction";

/** Approved public trace lifecycle event projected from an Attempt trace. */
export type PublicTraceEvent =
  | { readonly kind: "skill-load"; readonly sequence: number; readonly turn: number; readonly skill: string }
  | { readonly kind: "context-injection"; readonly sequence: number; readonly turn: number; readonly summary: string }
  | { readonly kind: "compaction"; readonly sequence: number; readonly turn: number; readonly summary: string };

/** Closed outcome vocabulary emitted on projected public tool calls. */
export type PublicToolCallState = "completed" | "failed" | "rejected" | "cancelled" | "unknown";

/** Sanitized shell command invocation and optional outcome/output projected from a paired shell tool call. */
export interface PublicShellToolCall {
  readonly command: string;
  readonly exitCode?: number | null;
  readonly output?: string | null;
}

/** Sanitized tool call paired with its matching result without internal IDs or unapproved non-shell payloads. */
export interface PublicToolCall {
  readonly tool: string;
  readonly sequence: number;
  readonly resultSequence: number | null;
  readonly turn: number;
  readonly state: PublicToolCallState;
  readonly truncated: boolean;
  readonly outputTruncated: boolean;
  readonly outputLength: number | null;
  readonly shell?: PublicShellToolCall;
}

/** Approved public Assertion outcome projected from an Attempt detail. */
export interface PublicAssertion {
  readonly label: string;
  readonly groupPath: readonly string[];
  readonly gate: string;
  readonly result: string;
  readonly earned: number | null;
  readonly points: number | null;
  readonly state: string;
  readonly rationale: string | null;
  readonly citations: readonly string[];
}

/** Approved public score summary projected from an Attempt detail. */
export interface PublicAttemptScore {
  readonly earned: number | null;
  readonly rawEarned: number | null;
  readonly zeroedByGate: boolean;
  readonly possible: number | null;
  readonly state: string;
}

/** Approved public token usage summary projected from an Attempt detail. */
export interface PublicAttemptTokens {
  readonly input: number | null;
  readonly uncachedInput?: number | null;
  readonly cacheRead?: number | null;
  readonly cacheWrite?: number | null;
  readonly output: number | null;
  readonly requests: number | null;
}

/** Sanitized Attempt note projected when `includeNotes: true` is opted in. */
export interface PublicAttemptNote {
  readonly label: string;
  readonly unit: string | null;
  readonly value: unknown;
}

/** Approved public workspace diff file entry projected when `includeDiff: true` is opted in. */
export interface PublicDiffFile {
  readonly path: string;
  readonly kind: string;
  readonly byteLength: number | null;
  readonly hunks: string | null;
  readonly hunksTruncated: boolean;
  readonly elidedReason: string | null;
}

/** Approved public workspace diff summary projected when `includeDiff: true` is opted in. */
export interface PublicAttemptDiff {
  readonly state: string;
  readonly totalFiles: number;
  readonly files: readonly PublicDiffFile[];
}

/** Structural public projection of an `InspectionAttemptDetail`, excluding private host and internal fields. */
export interface PublicAttemptProjection {
  readonly evalId: string;
  readonly experimentId: string;
  readonly runId: string;
  readonly model: string | null;
  readonly verdict: string;
  readonly outcome: string;
  readonly score: PublicAttemptScore;
  readonly costUSD: number | null;
  readonly durationMs: number | null;
  readonly tokens: PublicAttemptTokens;
  readonly truncated: boolean;
  readonly messages: readonly PublicTraceMessage[];
  readonly calls: readonly PublicToolCall[];
  readonly events?: readonly PublicTraceEvent[];
  readonly assertions: readonly PublicAssertion[];
  readonly timing: readonly PublicTimingSpan[];
  readonly timingBreakdown: InspectionTimingBreakdown | null;
  readonly notes?: readonly PublicAttemptNote[];
  readonly diff?: PublicAttemptDiff;
}

/** Options controlling redaction and opt-in sections for `projectPublicAttempt`. */
export interface ProjectPublicAttemptOptions {
  /** Redaction options applied across all emitted text and optional values. */
  readonly redaction?: PublicRedactionOptions;
  /** Include workspace file diffs with redacted paths and hunks. Defaults to `false`. */
  readonly includeDiff?: boolean;
  /** Include Attempt notes with redacted labels, units, and values. Defaults to `false`. */
  readonly includeNotes?: boolean;
  /** Include `context-injection` trace events with redacted summaries. Defaults to `false`. */
  readonly includeContextInjections?: boolean;
}

const PUBLIC_ACTIVITY_LABELS: ReadonlyMap<string, string> = new Map([
  ["sandbox.queue", "Queue sandbox"],
  ["sandbox.create", "Create sandbox"],
  ["sandbox.prepare", "Prepare sandbox"],
  ["sandbox.prepare.eval", "Prepare eval sandbox"],
  ["sandbox.prepare.group", "Prepare group sandbox"],
  ["sandbox.prepare.experiment", "Prepare experiment sandbox"],
  ["sandbox.before", "Setup sandbox"],
  ["sandbox.setup", "Setup sandbox"],
  ["telemetry.configure", "Configure telemetry"],
  ["agent.install", "Install agent"],
  ["niceeval.agent-install", "Install agent"],
  ["agent.ensure", "Verify agent"],
  ["niceeval.agent-ensure", "Verify agent"],
  ["agent.before", "Initialize agent"],
  ["agent.setup", "Initialize agent"],
  ["workspace.baseline", "Capture workspace baseline"],
  ["attempt.before", "Setup attempt"],
  ["attempt.setup", "Setup attempt"],
  ["eval.run", "Run eval"],
  ["simulated-user.reply", "Simulated user reply"],
  ["sandbox.command", "Run command"],
  ["agent.send", "Agent turn"],
  ["assertion.evaluate", "Evaluate assertions"],
  ["assertions.evaluate", "Evaluate assertions"],
  ["verdict.fold", "Fold verdict"],
  ["judge.entry", "Evaluate judge"],
  ["judge.request", "Judge request"],
  ["agent-judge.session", "Agent judge session"],
  ["agent-judge.prompt", "Agent judge prompt"],
  ["agent-judge.compaction", "Agent judge compaction"],
  ["workspace.diff", "Diff workspace"],
  ["workspace.diff.export", "Export workspace diff"],
  ["telemetry.collect", "Collect telemetry"],
  ["telemetry.settle", "Settle telemetry"],
  ["telemetry.read", "Read telemetry"],
  ["telemetry.decode", "Decode telemetry"],
  ["telemetry.map", "Map telemetry"],
  ["agent.after", "Teardown agent"],
  ["agent.teardown", "Teardown agent"],
  ["sandbox.after", "Teardown sandbox"],
  ["sandbox.teardown", "Teardown sandbox"],
  ["sandbox.stop", "Stop sandbox"],
  ["sandbox.cleanup", "Cleanup sandbox"],
  ["sandbox.suspend", "Suspend sandbox"],
  ["attempt.after", "Teardown attempt"],
  ["attempt.teardown", "Teardown attempt"],
]);

const SANDBOX_PREPARE_SPECIFIC_LABELS: ReadonlySet<string> = new Set([
  "sandbox.prepare.eval",
  "sandbox.prepare.group",
  "sandbox.prepare.experiment",
]);

function isValidTimingInterval(activity: InspectionAttemptTimingActivity): boolean {
  return (
    Number.isFinite(activity.startOffsetMs) &&
    activity.startOffsetMs >= 0 &&
    Number.isFinite(activity.durationMs) &&
    activity.durationMs >= 0 &&
    Number.isFinite(activity.startOffsetMs + activity.durationMs)
  );
}

function classifyTimingKind(phase: string, cache: Map<string, PublicTimingSpanKind>): PublicTimingSpanKind {
  const cached = cache.get(phase);
  if (cached !== undefined) return cached;

  // Delegate directly to timing-breakdown.ts so phase classification stays strictly aligned without drifting copies.
  const breakdown = summarizeAttemptTimingBreakdown([
    {
      activityId: "single",
      phase,
      startOffsetMs: 0,
      durationMs: 1,
      parentActivityId: null,
    },
  ]);

  let kind: PublicTimingSpanKind = "eval";
  if (breakdown !== null) {
    if (breakdown.agentMs > 0) {
      kind = "agent";
    } else if (breakdown.assertionMs > 0 || breakdown.teardownMs > 0) {
      kind = "finish";
    } else if (breakdown.prepareMs > 0) {
      kind = "prepare";
    }
  }
  cache.set(phase, kind);
  return kind;
}

function normalizeTimingOutcome(outcome: string): PublicTimingSpanOutcome {
  switch (outcome) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return outcome;
    default:
      return "unknown";
  }
}

function formatPublicTurnLabel(rawLabel: string): string | null {
  const main = /^turn([1-9]\d*)$/.exec(rawLabel);
  if (main !== null) {
    const turn = Number(main[1]);
    if (Number.isSafeInteger(turn)) return `Agent turn ${turn}`;
  }
  const session = /^(?:session([1-9]\d*)\/turn([1-9]\d*)|s([1-9]\d*)\/t([1-9]\d*))$/.exec(rawLabel);
  if (session !== null) {
    const sessionIndex = Number(session[1] ?? session[3]);
    const turnIndex = Number(session[2] ?? session[4]);
    if (Number.isSafeInteger(sessionIndex) && Number.isSafeInteger(turnIndex)) {
      return `Session ${sessionIndex} turn ${turnIndex}`;
    }
  }
  return null;
}

function resolvePublicTimingLabel(
  activity: InspectionAttemptTimingActivity,
  kind: PublicTimingSpanKind,
  parent: number | undefined,
  nextSandboxStep: () => number,
): string {
  const phase = typeof activity.phase === "string" ? activity.phase : "";
  const label = typeof activity.label === "string" ? activity.label : "";

  if (phase === "agent.send") {
    return formatPublicTurnLabel(label) ?? "Agent turn";
  }

  if (phase === "sandbox.prepare" && parent !== undefined) {
    if (SANDBOX_PREPARE_SPECIFIC_LABELS.has(label)) {
      return PUBLIC_ACTIVITY_LABELS.get(label)!;
    }
    return `Sandbox step ${nextSandboxStep()}`;
  }

  const exactLabel = PUBLIC_ACTIVITY_LABELS.get(label);
  if (exactLabel !== undefined) return exactLabel;

  if (label.startsWith("telemetry.read.")) return "Read telemetry";
  if (label.startsWith("telemetry.decode.")) return "Decode telemetry";
  if (label.startsWith("telemetry.map.")) return "Map telemetry";

  const exactPhase = PUBLIC_ACTIVITY_LABELS.get(phase);
  if (exactPhase !== undefined) return exactPhase;

  if (phase.startsWith("sandbox.prepare.")) return "Prepare sandbox";
  if (phase.startsWith("agent.install.")) return "Install agent";
  if (phase.startsWith("agent.ensure.")) return "Verify agent";

  switch (kind) {
    case "prepare":
      return "Prepare";
    case "agent":
      return "Agent turn";
    case "finish":
      return "Finish";
    case "eval":
      return "Run eval";
  }
}

function computeActivityDepths(activities: readonly InspectionAttemptTimingActivity[]): ReadonlyMap<string, number> {
  const byId = new Map<string, InspectionAttemptTimingActivity>();
  for (const activity of activities) {
    if (!byId.has(activity.activityId)) byId.set(activity.activityId, activity);
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (activityId: string): number => {
    const existing = depths.get(activityId);
    if (existing !== undefined) return existing;
    if (visiting.has(activityId)) return 0;
    const activity = byId.get(activityId);
    if (activity === undefined || activity.parentActivityId === null || !byId.has(activity.parentActivityId)) {
      depths.set(activityId, 0);
      return 0;
    }
    visiting.add(activityId);
    const depth = depthOf(activity.parentActivityId) + 1;
    visiting.delete(activityId);
    depths.set(activityId, depth);
    return depth;
  };

  for (const activity of activities) {
    depthOf(activity.activityId);
  }
  return depths;
}

/**
 * Projects raw Attempt timing activities into sanitized public timing spans.
 * Drops invalid/negative intervals, sorts chronologically by `startOffsetMs` then `sequence`,
 * replaces raw `activityId`/`parentActivityId` with local integer parent indices, classifies each span
 * using `timing-breakdown.ts` phase semantics, and maps labels to closed English display names.
 */
export function projectPublicTiming(activities: readonly InspectionAttemptTimingActivity[]): PublicTimingSpan[] {
  const valid = activities.filter(isValidTimingInterval);
  if (valid.length === 0) return [];

  const depths = computeActivityDepths(valid);
  const sorted = [...valid].sort((left, right) => {
    if (left.startOffsetMs !== right.startOffsetMs) {
      return left.startOffsetMs - right.startOffsetMs;
    }
    const leftSeq = typeof left.sequence === "number" && Number.isFinite(left.sequence) ? left.sequence : 0;
    const rightSeq = typeof right.sequence === "number" && Number.isFinite(right.sequence) ? right.sequence : 0;
    if (leftSeq !== rightSeq) return leftSeq - rightSeq;
    return (depths.get(left.activityId) ?? 0) - (depths.get(right.activityId) ?? 0);
  });

  const indexById = new Map<string, number>();
  for (let index = 0; index < sorted.length; index += 1) {
    const id = sorted[index]!.activityId;
    if (!indexById.has(id)) indexById.set(id, index);
  }

  const kindCache = new Map<string, PublicTimingSpanKind>();
  let sandboxStep = 0;
  const nextSandboxStep = (): number => {
    sandboxStep += 1;
    return sandboxStep;
  };

  return sorted.map((activity, index): PublicTimingSpan => {
    const candidateParent = activity.parentActivityId !== null ? indexById.get(activity.parentActivityId) : undefined;
    const parent = candidateParent !== undefined && candidateParent < index ? candidateParent : undefined;
    const kind = classifyTimingKind(activity.phase, kindCache);
    const label = resolvePublicTimingLabel(activity, kind, parent, nextSandboxStep);
    const outcome = normalizeTimingOutcome(activity.outcome);

    return {
      kind,
      label,
      ...(parent === undefined ? {} : { parent }),
      startOffsetMs: activity.startOffsetMs,
      durationMs: activity.durationMs,
      completed: outcome === "completed",
      outcome,
    };
  });
}

function normalizeToolCallState(outcome: string | null): PublicToolCallState {
  switch (outcome) {
    case "completed":
    case "failed":
    case "rejected":
    case "cancelled":
      return outcome;
    default:
      return "unknown";
  }
}

function projectPublicAssertion(
  assertion: InspectionAttemptAssertion,
  redaction: PublicRedactionOptions | undefined,
): PublicAssertion {
  return {
    label: redactPublicText(assertion.label, redaction),
    groupPath: assertion.groupPath.map((segment) => redactPublicText(segment, redaction)),
    gate: redactPublicText(assertion.gate, redaction),
    result: redactPublicText(assertion.result, redaction),
    earned: assertion.earned,
    points: assertion.points,
    state: redactPublicText(assertion.state, redaction),
    rationale: assertion.rationale === null ? null : redactPublicText(assertion.rationale, redaction),
    citations: assertion.citations.map((citation) => redactPublicText(citation, redaction)),
  };
}

function projectPublicDiffFile(
  file: InspectionAttemptDiffFile,
  redaction: PublicRedactionOptions | undefined,
): PublicDiffFile {
  return {
    path: redactPublicText(file.path, redaction),
    kind: redactPublicText(file.kind, redaction),
    byteLength: file.byteLength,
    hunks: file.hunks === null ? null : redactPublicText(file.hunks, redaction),
    hunksTruncated: Boolean(file.hunksTruncated),
    elidedReason: file.elidedReason === null ? null : redactPublicText(file.elidedReason, redaction),
  };
}

const TRACE_ITEM_KIND_PATTERNS: Readonly<Record<PublicTraceEventKind, RegExp>> = {
  "skill-load": /"kind"\s*:\s*"skill-load"/,
  "context-injection": /"kind"\s*:\s*"context-injection"/,
  compaction: /"kind"\s*:\s*"compaction"/,
};

type TraceEventJsonField = "skill" | "code" | "summary" | "reason" | "text";

const TRUNCATED_JSON_FIELD_PATTERNS: Readonly<Record<TraceEventJsonField, RegExp>> = {
  skill: /(?:^|[,{])\s*"skill"\s*:\s*"/,
  code: /(?:^|[,{])\s*"code"\s*:\s*"/,
  summary: /(?:^|[,{])\s*"summary"\s*:\s*"/,
  reason: /(?:^|[,{])\s*"reason"\s*:\s*"/,
  text: /(?:^|[,{])\s*"text"\s*:\s*"/,
};

function readOwnStringField(value: object, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(value, key)) return undefined;
  const field = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
}

function parseSerializedTraceItem(
  text: string | undefined,
  expectedKind: PublicTraceEventKind,
): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.kind === expectedKind) return record;
    if (expectedKind === "skill-load" && (typeof record.skill === "string" || typeof record.code === "string")) {
      return record;
    }
  } catch {
    // Fall through to truncated-JSON handling below.
  }
  return null;
}

function isTruncatedSerializedTraceItem(text: string | undefined, expectedKind: PublicTraceEventKind): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  return trimmed.startsWith("{") && TRACE_ITEM_KIND_PATTERNS[expectedKind].test(trimmed);
}

function extractTruncatedJsonStringField(text: string, key: TraceEventJsonField): string | undefined {
  const match = TRUNCATED_JSON_FIELD_PATTERNS[key].exec(text);
  if (match === null) return undefined;
  let index = match.index + match[0].length;
  let raw = "";
  let escaped = false;
  let closed = false;
  while (index < text.length) {
    const ch = text[index]!;
    if (escaped) {
      raw += ch;
      escaped = false;
      index += 1;
      continue;
    }
    if (ch === "\\") {
      raw += ch;
      escaped = true;
      index += 1;
      continue;
    }
    if (ch === '"') {
      closed = true;
      break;
    }
    if (ch === "\n" && text.startsWith("\n... [truncated ", index)) {
      break;
    }
    raw += ch;
    index += 1;
  }
  if (escaped && raw.endsWith("\\")) {
    raw = raw.slice(0, -1);
  }
  raw = raw.replace(/\\u[0-9a-fA-F]{0,3}$/, "");
  try {
    const decoded: unknown = JSON.parse(`"${raw}"`);
    if (typeof decoded === "string") {
      return closed ? decoded : `${decoded}…`;
    }
  } catch {
    // Ignore malformed escapes in truncated input.
  }
  return undefined;
}

function projectPublicTraceEvent(
  item: InspectionAttemptDetail["trace"]["items"][number],
  turn: number,
  includeContextInjections: boolean,
  redaction: PublicRedactionOptions | undefined,
): PublicTraceEvent | null {
  if (!Number.isFinite(item.sequence)) return null;

  if (item.kind === "skill-load") {
    let rawSkill = readOwnStringField(item, "skill") ?? readOwnStringField(item, "code");
    if (rawSkill === undefined && typeof item.text === "string") {
      const parsed = parseSerializedTraceItem(item.text, "skill-load");
      if (parsed !== null) {
        rawSkill = readOwnStringField(parsed, "skill") ?? readOwnStringField(parsed, "code");
      } else if (isTruncatedSerializedTraceItem(item.text, "skill-load")) {
        rawSkill =
          extractTruncatedJsonStringField(item.text, "skill") ?? extractTruncatedJsonStringField(item.text, "code");
      } else {
        rawSkill = item.text;
      }
    }
    const trimmed = rawSkill?.trim() ?? "";
    if (trimmed.length === 0) return null;
    const skill = redactPublicText(trimmed, redaction).trim();
    if (skill.length === 0) return null;
    return {
      kind: "skill-load",
      sequence: item.sequence,
      turn,
      skill,
    };
  }

  if (item.kind === "compaction") {
    let rawSummary = readOwnStringField(item, "summary");
    if (rawSummary === undefined && typeof item.text === "string") {
      const parsed = parseSerializedTraceItem(item.text, "compaction");
      if (parsed !== null) {
        rawSummary = readOwnStringField(parsed, "summary") ?? readOwnStringField(parsed, "reason");
      } else if (isTruncatedSerializedTraceItem(item.text, "compaction")) {
        rawSummary =
          extractTruncatedJsonStringField(item.text, "summary") ?? extractTruncatedJsonStringField(item.text, "reason");
      } else {
        rawSummary = item.text;
      }
    }
    const trimmed = rawSummary?.trim() ?? "";
    const summary = redactPublicText(trimmed.length > 0 ? trimmed : "Context compacted.", redaction);
    return {
      kind: "compaction",
      sequence: item.sequence,
      turn,
      summary,
    };
  }

  if (item.kind === "context-injection") {
    if (!includeContextInjections) return null;
    let rawSummary = readOwnStringField(item, "summary");
    if (rawSummary === undefined && typeof item.text === "string") {
      const parsed = parseSerializedTraceItem(item.text, "context-injection");
      if (parsed !== null) {
        rawSummary = readOwnStringField(parsed, "summary") ?? readOwnStringField(parsed, "text");
      } else if (isTruncatedSerializedTraceItem(item.text, "context-injection")) {
        rawSummary =
          extractTruncatedJsonStringField(item.text, "summary") ?? extractTruncatedJsonStringField(item.text, "text");
      } else {
        rawSummary = item.text;
      }
    }
    if (rawSummary === undefined) return null;
    return {
      kind: "context-injection",
      sequence: item.sequence,
      turn,
      summary: redactPublicText(rawSummary, redaction),
    };
  }

  return null;
}

function copyTimingBreakdown(breakdown: InspectionTimingBreakdown | null): InspectionTimingBreakdown | null {
  if (breakdown === null) return null;
  return {
    executionMs: breakdown.executionMs,
    agentMs: breakdown.agentMs,
    prepareMs: breakdown.prepareMs,
    assertionMs: breakdown.assertionMs,
    teardownMs: breakdown.teardownMs,
  };
}

/**
 * Structurally projects only approved public fields from an `InspectionAttemptDetail`,
 * stripping internal locators, diagnostics, agent-install metadata, hidden reasoning/system items,
 * and opt-in notes/diffs while applying `redactPublicText`/`redactPublicValue` across all emitted text.
 */
export function projectPublicAttempt(
  detail: InspectionAttemptDetail,
  options?: ProjectPublicAttemptOptions,
): PublicAttemptProjection {
  const redaction = options?.redaction;
  const turnNumberById = new Map<string, number>();
  for (let index = 0; index < detail.trace.turns.length; index += 1) {
    const turn = detail.trace.turns[index]!;
    turnNumberById.set(
      turn.turnId,
      Number.isSafeInteger(turn.sequence) && turn.sequence > 0 ? turn.sequence : index + 1,
    );
  }
  const resolveTurn = (turnId: string | null): number => (turnId === null ? 1 : (turnNumberById.get(turnId) ?? 1));

  const includeContextInjections = options?.includeContextInjections === true;
  const messages: PublicTraceMessage[] = [];
  const events: PublicTraceEvent[] = [];
  for (const item of detail.trace.items) {
    if (item.kind === "message") {
      if (item.role !== "user" && item.role !== "assistant") continue;
      if (!Number.isFinite(item.sequence)) continue;
      messages.push({
        sequence: item.sequence,
        turn: resolveTurn(item.turnId),
        role: item.role,
        text: redactPublicText(item.text ?? "", redaction),
        truncated: Boolean(item.truncated),
      });
      continue;
    }
    const event = projectPublicTraceEvent(item, resolveTurn(item.turnId), includeContextInjections, redaction);
    if (event !== null) events.push(event);
  }
  events.sort((left, right) => left.sequence - right.sequence);

  const calls: PublicToolCall[] = pairToolCalls(detail.trace.items).map((paired): PublicToolCall => {
    let shell: PublicShellToolCall | undefined;
    let redactedShellOutput: string | undefined;
    if (paired.shell !== undefined) {
      const command = redactPublicText(paired.shell.command, redaction);
      if (typeof paired.shell.output === "string") {
        redactedShellOutput = redactPublicText(paired.shell.output, redaction);
      }
      shell = {
        command,
        ...(paired.shell.exitCode === undefined ? {} : { exitCode: paired.shell.exitCode }),
        ...(paired.shell.output === undefined
          ? {}
          : { output: paired.shell.output === null ? null : redactedShellOutput! }),
      };
    }

    const outputLength =
      redactedShellOutput !== undefined
        ? redactedShellOutput.length
        : typeof paired.outputPreview === "string"
          ? redactPublicText(paired.outputPreview, redaction).length
          : null;

    return {
      tool: redactPublicText(paired.tool, redaction),
      sequence: paired.callSequence,
      resultSequence: paired.resultSequence,
      turn: resolveTurn(paired.turnId),
      state: normalizeToolCallState(paired.outcome),
      truncated: Boolean(paired.inputTruncated),
      outputTruncated: Boolean(paired.outputTruncated),
      outputLength,
      ...(shell === undefined ? {} : { shell }),
    };
  });

  const assertions: PublicAssertion[] = detail.assertions.map((assertion) =>
    projectPublicAssertion(assertion, redaction),
  );

  const timing = projectPublicTiming(detail.timing.activities);
  const timingBreakdown =
    detail.timingBreakdown !== undefined
      ? copyTimingBreakdown(detail.timingBreakdown)
      : summarizeAttemptTimingBreakdown(detail.timing.activities);

  const score: PublicAttemptScore = {
    earned: detail.score.earned,
    rawEarned: detail.score.rawEarned,
    zeroedByGate: Boolean(detail.score.zeroedByGate),
    possible: detail.score.possible,
    state: redactPublicText(detail.score.state, redaction),
  };

  const tokens: PublicAttemptTokens = {
    input: detail.tokens.input,
    ...(detail.tokens.uncachedInput === undefined ? {} : { uncachedInput: detail.tokens.uncachedInput }),
    ...(detail.tokens.cacheRead === undefined ? {} : { cacheRead: detail.tokens.cacheRead }),
    ...(detail.tokens.cacheWrite === undefined ? {} : { cacheWrite: detail.tokens.cacheWrite }),
    output: detail.tokens.output,
    requests: detail.tokens.requests,
  };

  const truncated = detail.trace.omittedItemCount > 0 || detail.trace.totalItemCount > detail.trace.items.length;

  const notes: readonly PublicAttemptNote[] | undefined =
    options?.includeNotes === true
      ? detail.notes.map((note) => ({
          label: redactPublicText(note.label, redaction),
          unit: note.unit === null ? null : redactPublicText(note.unit, redaction),
          value: redactPublicValue(note.value, redaction),
        }))
      : undefined;

  const diff: PublicAttemptDiff | undefined =
    options?.includeDiff === true
      ? {
          state: redactPublicText(detail.diff.state, redaction),
          totalFiles: detail.diff.totalFiles,
          files: detail.diff.files.map((file) => projectPublicDiffFile(file, redaction)),
        }
      : undefined;

  return {
    evalId: redactPublicText(detail.evalId, redaction),
    experimentId: redactPublicText(detail.experimentId, redaction),
    runId: redactPublicText(detail.runId, redaction),
    model: detail.model === null ? null : redactPublicText(detail.model, redaction),
    verdict: redactPublicText(detail.verdict, redaction),
    outcome: redactPublicText(detail.outcome, redaction),
    score,
    costUSD: detail.costUSD,
    durationMs: detail.durationMs,
    tokens,
    truncated,
    messages,
    calls,
    ...(events.length === 0 ? {} : { events }),
    assertions,
    timing,
    timingBreakdown,
    ...(notes === undefined ? {} : { notes }),
    ...(diff === undefined ? {} : { diff }),
  };
}

/** Canonical schema version identifier for locator-free, fail-closed public Inspection bundles. */
export const PUBLIC_BUNDLE_SCHEMA_VERSION = "niceeval.public-bundle/v1" as const;

/** Builds a stable, locator-free attempt key for indexing projected Attempts inside a public bundle. */
export function publicAttemptKey(runId: string, evalId: string, attemptOrdinal: number): string {
  return `${runId}:${evalId}:${attemptOrdinal}`;
}

/** Locator-free public cell summary inside a `PublicRunSummary`. */
export interface PublicCellSummary {
  readonly attemptKey: string | null;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly verdict: string;
  readonly outcome: string;
  readonly action: string;
  readonly scoreEarned: number | null;
  readonly rawScoreEarned: number | null;
  readonly zeroedByGate: boolean;
  readonly scoreMax: number | null;
  readonly costUSD: number | null;
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly uncachedInputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly outputTokens: number | null;
  readonly requests: number | null;
  readonly turnCount: number;
  readonly firstUserPrompt?: string | null;
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
  readonly assertionSummary?: InspectionAssertionSummary | null;
  readonly diffFileCount?: number | null;
}

/** Locator-free public Run summary inside a `PublicInspectionBundleV1`. */
export interface PublicRunSummary {
  readonly runId: string;
  readonly experimentId: string;
  readonly displayName: string;
  readonly state: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly adapter: InspectionAdapterSummary | null;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly labels: Readonly<Record<string, string | number>>;
  readonly denominator: {
    readonly expected: number;
    readonly published: number;
    readonly missing: number;
  };
  readonly coverage: {
    readonly state: string;
    readonly observed: number;
    readonly expected: number;
  };
  readonly verdicts: InspectionVerdictCounts;
  readonly score: InspectionScoreSummary;
  readonly costUSD: number | null;
  readonly tokens: InspectionTokenTotals;
  readonly totalDurationMs: number;
  readonly planDigest: string | null;
  readonly timingBreakdown?: InspectionTimingBreakdown | null;
  readonly evals: Readonly<Record<string, InspectionEvalMeta>>;
  readonly cells: readonly PublicCellSummary[];
}

/** Sanitized, locator-free public bundle produced by `exportPublicBundle`. */
export interface PublicInspectionBundleV1 {
  readonly schemaVersion: typeof PUBLIC_BUNDLE_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly niceevalVersion?: string | null;
  readonly runs: readonly PublicRunSummary[];
  readonly attempts: Readonly<Record<string, PublicAttemptProjection>>;
}
