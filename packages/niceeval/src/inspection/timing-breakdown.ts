/** Pure, browser-neutral timing breakdown and trace tool-call pairing helpers for Inspection snapshots. */
import type { InspectionAttemptTimingActivity, InspectionAttemptTraceItem } from "./reader-types.ts";

/** Per-category timing breakdown (in milliseconds) computed from interval unions across Attempt activities. */
export interface InspectionTimingBreakdown {
  readonly executionMs: number;
  readonly agentMs: number;
  readonly prepareMs: number;
  readonly assertionMs: number;
  readonly teardownMs: number;
}

/** Parsed shell command invocation and optional outcome/output extracted from a shell tool call pair. */
export interface InspectionParsedShellCommand {
  readonly command: string;
  readonly exitCode?: number | null;
  readonly output?: string | null;
}

/** A `tool-call` trace item paired with its matching `tool-result` item (when present). */
export interface InspectionPairedToolCall {
  readonly toolOccurrenceId: string | null;
  readonly tool: string;
  readonly turnId: string | null;
  readonly callSequence: number;
  readonly resultSequence: number | null;
  readonly outcome: string | null;
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly inputTruncated: boolean;
  readonly outputTruncated: boolean;
  readonly shell?: InspectionParsedShellCommand;
}

interface TimeInterval {
  readonly start: number;
  readonly end: number;
}

const AGENT_PHASES = new Set<string>(["agent.send"]);

const ASSERTION_PHASES = new Set<string>(["assertion.evaluate", "assertions.evaluate", "verdict.fold"]);

const PURE_TEARDOWN_PHASES = new Set<string>([
  "attempt.after",
  "attempt.teardown",
  "agent.after",
  "agent.teardown",
  "sandbox.after",
  "sandbox.teardown",
  "sandbox.stop",
  "sandbox.cleanup",
  "sandbox.suspend",
  "telemetry.collect",
  "telemetry.settle",
  "telemetry.read",
  "telemetry.decode",
  "telemetry.map",
  "workspace.diff.export",
]);

const TEARDOWN_PHASES = new Set<string>([...PURE_TEARDOWN_PHASES, "workspace.diff"]);

const PREPARE_PHASES = new Set<string>([
  "sandbox.queue",
  "sandbox.create",
  "sandbox.prepare",
  "sandbox.before",
  "sandbox.setup",
  "agent.install",
  "agent.ensure",
  "niceeval.agent-install",
  "niceeval.agent-ensure",
  "agent.before",
  "agent.setup",
  "attempt.before",
  "attempt.setup",
  "telemetry.configure",
  "workspace.baseline",
]);

const SHELL_TOOL_NAMES = new Set<string>([
  "command_execution",
  "shell",
  "bash",
  "local_shell",
  "local_shell_call",
  "shell_command",
  "execute_command",
  "run_command",
  "exec",
  "terminal",
]);

function isValidTimingInterval(activity: { readonly startOffsetMs: number; readonly durationMs: number }): boolean {
  return (
    Number.isFinite(activity.startOffsetMs) &&
    activity.startOffsetMs >= 0 &&
    Number.isFinite(activity.durationMs) &&
    activity.durationMs >= 0 &&
    Number.isFinite(activity.startOffsetMs + activity.durationMs)
  );
}

function intervalUnionMs(intervals: readonly TimeInterval[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  let total = 0;
  let currentStart = sorted[0]!.start;
  let currentEnd = sorted[0]!.end;
  for (let index = 1; index < sorted.length; index += 1) {
    const next = sorted[index]!;
    if (next.start <= currentEnd) {
      if (next.end > currentEnd) currentEnd = next.end;
    } else {
      total += currentEnd - currentStart;
      currentStart = next.start;
      currentEnd = next.end;
    }
  }
  total += currentEnd - currentStart;
  return total;
}

function isAgentPhase(phase: string): boolean {
  return AGENT_PHASES.has(phase);
}

function isAssertionPhase(phase: string): boolean {
  return ASSERTION_PHASES.has(phase);
}

function isTeardownPhase(phase: string): boolean {
  return TEARDOWN_PHASES.has(phase) || phase.endsWith(".after") || phase.endsWith(".teardown");
}

function isPureTeardownActivity(activity: { readonly phase: string; readonly label?: string }): boolean {
  // Pre-verdict workspace.diff is grouped under attempt.teardown/attempt.after in Record,
  // but belongs to the Attempt execution clock (aligned with isAttemptExecutionRoot).
  if (activity.phase === "workspace.diff" || activity.label === "workspace.diff") return false;
  return (
    PURE_TEARDOWN_PHASES.has(activity.phase) ||
    activity.phase.endsWith(".after") ||
    activity.phase.endsWith(".teardown")
  );
}

function isPreparePhase(phase: string): boolean {
  return (
    PREPARE_PHASES.has(phase) ||
    phase.startsWith("sandbox.prepare.") ||
    phase.startsWith("agent.install.") ||
    phase.startsWith("agent.ensure.") ||
    phase.endsWith(".setup") ||
    phase.endsWith(".before")
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pickFirstOwn(
  record: Record<string, unknown>,
  keys: readonly string[],
): { readonly found: boolean; readonly value: unknown } {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) return { found: true, value: record[key] };
  }
  return { found: false, value: undefined };
}

function extractCommandText(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string")) {
    const joined = (value as readonly string[]).join(" ").trim();
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/**
 * Summarizes Attempt timing activities into categorized millisecond buckets using interval-union semantics.
 * Execution duration uses execution-root activities excluding pure closing teardown (keeping pre-verdict
 * `workspace.diff` aligned with Attempt execution duration semantics). Returns `null` when no activities
 * have valid finite non-negative offsets and durations.
 */
export function summarizeAttemptTimingBreakdown(
  activities: readonly (Pick<
    InspectionAttemptTimingActivity,
    "activityId" | "phase" | "startOffsetMs" | "durationMs" | "parentActivityId"
  > & { readonly label?: string })[],
): InspectionTimingBreakdown | null {
  const valid = activities.filter(isValidTimingInterval);
  if (valid.length === 0) return null;

  const presentIds = new Set<string>(valid.map((activity) => activity.activityId));
  const executionIntervals: TimeInterval[] = [];
  const agentIntervals: TimeInterval[] = [];
  const prepareIntervals: TimeInterval[] = [];
  const assertionIntervals: TimeInterval[] = [];
  const teardownIntervals: TimeInterval[] = [];

  for (const activity of valid) {
    const interval: TimeInterval = {
      start: activity.startOffsetMs,
      end: activity.startOffsetMs + activity.durationMs,
    };
    const isRoot = activity.parentActivityId === null || !presentIds.has(activity.parentActivityId);
    if (isRoot && !isPureTeardownActivity(activity)) {
      executionIntervals.push(interval);
    }
    if (isAgentPhase(activity.phase)) {
      agentIntervals.push(interval);
    } else if (isAssertionPhase(activity.phase)) {
      assertionIntervals.push(interval);
    } else if (isTeardownPhase(activity.phase)) {
      teardownIntervals.push(interval);
    } else if (isPreparePhase(activity.phase)) {
      prepareIntervals.push(interval);
    }
  }

  return {
    executionMs: intervalUnionMs(executionIntervals),
    agentMs: intervalUnionMs(agentIntervals),
    prepareMs: intervalUnionMs(prepareIntervals),
    assertionMs: intervalUnionMs(assertionIntervals),
    teardownMs: intervalUnionMs(teardownIntervals),
  };
}

/** Sums each timing bucket across non-null breakdowns, or returns `null` if none are present. */
export function aggregateTimingBreakdowns(
  breakdowns: readonly (InspectionTimingBreakdown | null | undefined)[],
): InspectionTimingBreakdown | null {
  let count = 0;
  let executionMs = 0;
  let agentMs = 0;
  let prepareMs = 0;
  let assertionMs = 0;
  let teardownMs = 0;

  for (const breakdown of breakdowns) {
    if (breakdown == null) continue;
    count += 1;
    executionMs += breakdown.executionMs;
    agentMs += breakdown.agentMs;
    prepareMs += breakdown.prepareMs;
    assertionMs += breakdown.assertionMs;
    teardownMs += breakdown.teardownMs;
  }

  if (count === 0) return null;
  return { executionMs, agentMs, prepareMs, assertionMs, teardownMs };
}

/**
 * Safely parses a shell/command execution tool call and its optional tool result into a structured command.
 * Recognizes `command_execution`, `shell`, `bash`, and common shell tool aliases, parsing JSON `command`
 * and JSON `{ output, exit_code }` or plain-text output without ever throwing.
 */
export function parseShellToolCall(
  call: Pick<InspectionAttemptTraceItem, "tool" | "inputPreview">,
  result?: Pick<InspectionAttemptTraceItem, "outputPreview">,
): InspectionParsedShellCommand | null {
  if (typeof call.tool !== "string" || !SHELL_TOOL_NAMES.has(call.tool.trim().toLowerCase())) {
    return null;
  }
  const rawInput = call.inputPreview;
  if (typeof rawInput !== "string") return null;
  const trimmedInput = rawInput.trim();
  if (trimmedInput.length === 0) return null;

  let command: string | null = null;
  try {
    const parsed: unknown = JSON.parse(trimmedInput);
    if (isPlainRecord(parsed)) {
      command =
        extractCommandText(parsed.command) ??
        extractCommandText(parsed.cmd) ??
        (isPlainRecord(parsed.action) ? extractCommandText(parsed.action.command) : null);
    } else {
      command = extractCommandText(parsed);
    }
  } catch {
    if (!trimmedInput.startsWith("{") && !trimmedInput.startsWith("[")) {
      command = trimmedInput;
    }
  }
  if (command === null) return null;

  let exitCode: number | null | undefined;
  let output: string | null | undefined;

  if (result !== undefined && typeof result.outputPreview === "string") {
    const rawOutput = result.outputPreview;
    try {
      const parsedOutput: unknown = JSON.parse(rawOutput);
      if (isPlainRecord(parsedOutput)) {
        const exitField = pickFirstOwn(parsedOutput, ["exit_code", "exitCode", "exit"]);
        if (exitField.found) {
          if (typeof exitField.value === "number" && Number.isFinite(exitField.value)) {
            exitCode = exitField.value;
          } else if (exitField.value === null) {
            exitCode = null;
          }
        }

        const outputField = pickFirstOwn(parsedOutput, [
          "output",
          "aggregated_output",
          "aggregatedOutput",
          "stdout",
          "stderr",
        ]);
        if (outputField.found) {
          if (typeof outputField.value === "string") {
            output = outputField.value;
          } else if (outputField.value === null) {
            output = null;
          }
        }

        if (!exitField.found && !outputField.found) {
          output = rawOutput;
        }
      } else if (typeof parsedOutput === "string") {
        output = parsedOutput;
      } else {
        output = rawOutput;
      }
    } catch {
      output = rawOutput;
    }
  }

  return {
    command,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(output === undefined ? {} : { output }),
  };
}

/**
 * Pairs `tool-call` trace items with their corresponding `tool-result` items via `toolOccurrenceId`,
 * falling back cleanly when unpaired or when neither side carries an occurrence ID, and attaching
 * parsed shell command metadata when available.
 */
export function pairToolCalls(items: readonly InspectionAttemptTraceItem[]): readonly InspectionPairedToolCall[] {
  const resultsByOccurrenceId = new Map<string, InspectionAttemptTraceItem[]>();
  const unkeyedResults: InspectionAttemptTraceItem[] = [];

  for (const item of items) {
    if (item.kind !== "tool-result") continue;
    const occurrenceId = item.toolOccurrenceId;
    if (typeof occurrenceId === "string" && occurrenceId.length > 0) {
      const bucket = resultsByOccurrenceId.get(occurrenceId);
      if (bucket === undefined) {
        resultsByOccurrenceId.set(occurrenceId, [item]);
      } else {
        bucket.push(item);
      }
    } else {
      unkeyedResults.push(item);
    }
  }

  const consumedUnkeyed = new Set<InspectionAttemptTraceItem>();
  const paired: InspectionPairedToolCall[] = [];

  for (const item of items) {
    if (item.kind !== "tool-call") continue;
    const occurrenceId =
      typeof item.toolOccurrenceId === "string" && item.toolOccurrenceId.length > 0 ? item.toolOccurrenceId : null;

    let matchedResult: InspectionAttemptTraceItem | undefined;
    if (occurrenceId !== null) {
      const bucket = resultsByOccurrenceId.get(occurrenceId);
      if (bucket !== undefined && bucket.length > 0) {
        matchedResult = bucket.shift();
      }
    } else {
      matchedResult = unkeyedResults.find(
        (candidate) =>
          !consumedUnkeyed.has(candidate) &&
          candidate.sequence > item.sequence &&
          (item.turnId === null || candidate.turnId === null || candidate.turnId === item.turnId),
      );
      if (matchedResult !== undefined) {
        consumedUnkeyed.add(matchedResult);
      }
    }

    const shell = parseShellToolCall(item, matchedResult);
    paired.push({
      toolOccurrenceId: occurrenceId,
      tool: item.tool ?? "unknown",
      turnId: item.turnId,
      callSequence: item.sequence,
      resultSequence: matchedResult?.sequence ?? null,
      outcome: matchedResult?.outcome ?? null,
      ...(item.inputPreview === undefined ? {} : { inputPreview: item.inputPreview }),
      ...(matchedResult?.outputPreview === undefined ? {} : { outputPreview: matchedResult.outputPreview }),
      inputTruncated: item.truncated,
      outputTruncated: matchedResult?.truncated ?? false,
      ...(shell === null ? {} : { shell }),
    });
  }

  return paired;
}
