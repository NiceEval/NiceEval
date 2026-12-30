// @concord-file
// @concord-implements docs/feature/assertions/README.md
// @concord-implements docs/feature/assertions/library/README.md
// @concord-implements docs/feature/assertions/library/scoped-assertions.md
// @concord-implements docs/feature/assertions/library/score-points.md
// @concord-implements docs/feature/verdict/README.md
import { judgeMaxConcurrency } from "../judge/provider.ts";
import { commandAssertionSnapshot } from "./command-evidence.ts";
import { CurrentJudgeTiming, JudgeTimingSpan } from "../judge/timing.ts";
import {
  validateMaterialQAInputs,
  captureContextualMatch,
  materialExistenceRegistration,
  materialQARegistration,
  contextBooleanRegistration,
  contextScoreRegistration,
} from "./material.ts";
import { isContextualMatch, contextMatchDefinitionOf, type ContextualMatch } from "./context-match.ts";
import { optionsFor, type JudgePresetOptions } from "./judge-presets.ts";
import { Cause, Deferred, Effect, Schema } from "effect";
import { isRecord } from "../shared/objects.ts";

import type { SourceLoc } from "../shared/types.ts";
import { AuthorPromise, type UnawaitedControls } from "./author-promise.ts";
import type { ResolvedJudgeConfig } from "./types.ts";
import { isJudgeImage } from "../judge/image.ts";

import {
  assertionHandleBrand,
  AssertionAuthoringClosedError,
  UnusedAssertionError,
  type AssertionCoverage,
  type AssertionCollectionReceipt,
  type AssertionCriterion,
  type AssertionDisplay,
  type AssertionEvaluationKind,
  type AssertionLimitation,
  type AssertionMaterial,
  type AssertionResult,
  type AssertionScoreContribution,
  type AssertionSealError,
  type AssertionSealOptions,
  type AssertionSnapshotObject,
  type AssertionSnapshotValue,
  type AssertionStopError,
  type AssertionStopExecutor,
  type AssertionsContext,
  type MeasurementAssertionHandle,
  type PassMeasurementAssertionHandle,
  type AssertionsRuntime,
  type BooleanAssertionHandle,
  type BooleanAssertionEvaluation,
  type BooleanAssertionRegistration,
  type CapturedAssertionSnapshot,
  type MeasurementAssertionEvaluation,
  type MeasurementAssertionRegistration,
  type MatcherQueryArtifact,
  type PassBooleanAssertionHandle,
  type PostRunBooleanAssertionHandle,
  type ScoreBooleanAssertionHandle,
  type SealedAssertionEntry,
  type SealedAssertionEvaluation,
  type SealedAssertionsRuntime,
} from "./api.ts";
import { collectionMatchRegistration } from "./collection.ts";
import {
  assertManagedValueMatch,
  equalityOperandsOf,
  evaluateBooleanMatch,
  evaluateScoreMatch,
  isManagedCollectionMatch,
  isManagedEventMatch,
  isManagedToolMatch,
  isNumericComparisonMatch,
  looksLikeCollectionMatch,
  managedScoreMatchOf,
  exactLlmOptions,
  type BooleanMatch,
  type CollectionMatch,
  type MatchDiagnostic,
  type ManagedToolCalls,
  type ManagedEventOccurrences,
  type NumericComparisonMatch,
  type NumericMaterial,
  type ScoreMatch,
  type ToolMatch,
} from "./match.ts";
import { mapEvidenceText, type RedactEvidenceText } from "../sandbox/redaction.ts";
import type { PriorJudgeResults } from "./prior-judge-results.ts";
import { prepareManagedScoreMatch } from "./score-match-gateway.ts";
import {
  agentJudgeDefinitionOf,
  registerJudgeAgentTarget,
  type JudgeAgent,
  type JudgeAgentReview,
} from "./agent-judge-definition.ts";
import { AgentJudgeSession, type AgentJudgeReviewStart } from "./agent-judge-gateway.ts";
import { assertionRuntimeLimits } from "./limits.ts";
import { numericBooleanRegistration } from "./numeric.ts";
import { isQuantity, type Unit } from "./quantity.ts";
import { transferFullAssertionContent } from "./full-content.ts";
import { redactCriterion, redactMaterial, redactMatcherArtifact } from "./sealed-redaction.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";
import { boundedSafeDiagnosticText } from "../shared/bounded-error-text.ts";

const unitRatio = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const weightedScoreInput = Schema.Struct({
  ratio: Schema.Union([
    unitRatio,
    Schema.Struct({ state: Schema.Literal("exact"), value: unitRatio }),
    Schema.Struct({ state: Schema.Literal("lower-bound"), value: Schema.Finite }),
    Schema.Struct({ state: Schema.Literal("unavailable"), reason: Schema.String }),
  ]),
  weight: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});

const UTF8 = new TextEncoder();

const runtimeByCheck = new WeakMap<object, AssertionsRuntimeImplementation>();
interface AssertionContextReceiver {
  readonly owner: object;
  binding:
    | { readonly state: "unbound" | "closed" }
    | {
        readonly state: "bound";
        readonly read: () => unknown;
        readonly cut: () => import("./api.ts").MatcherSourceSnapshot | undefined;
        readonly release: () => void;
      };
}
const contextByCheck = new WeakMap<object, AssertionContextReceiver>();
/** @internal Binding is Attempt-local and happens only after app assembly. */
export function bindAssertionContext(
  check: object,
  read: () => unknown,
  cut?: () => import("./api.ts").MatcherSourceSnapshot,
  release?: () => void,
): void {
  runtimeByCheck.get(check)?.assertAuthoringOpen();
  const receiver = contextByCheck.get(check);
  if (receiver === undefined || receiver.binding.state !== "unbound")
    throw new TypeError("Assertion context must bind exactly once to its owning receiver");
  receiver.binding = { state: "bound", read, cut: cut ?? (() => undefined), release: release ?? (() => {}) };
}
/** @internal A scope owns its ctx and observation cut while sharing the Attempt runtime. */
export function createScopedAssertionCheck<Kind extends import("./api.ts").AssertionCheckKind, C>(
  root: object,
  read: () => unknown,
  cut: () => import("./api.ts").MatcherSourceSnapshot,
  release?: () => void,
): import("./api.ts").AssertionCheck<Kind, C> {
  const runtime = runtimeByCheck.get(root);
  const receiver = contextByCheck.get(root);
  if (runtime === undefined || receiver === undefined)
    throw new TypeError("Scoped checks require an Assertion runtime");
  runtime.assertAuthoringOpen();
  const scoped = (...args: readonly unknown[]) => runtime.checkFor(scoped, args);
  const scopedReceiver: AssertionContextReceiver = {
    owner: receiver.owner,
    binding: { state: "bound", read, cut, release: release ?? (() => {}) },
  };
  runtimeByCheck.set(scoped, runtime);
  contextByCheck.set(scoped, scopedReceiver);
  runtime.trackContextReceiver(scopedReceiver);
  return scoped as unknown as import("./api.ts").AssertionCheck<Kind, C>;
}
/** @internal Gated stop-on-failure wrapper over a bound `check` function. */
export function createScopedAssertionRequire<C>(
  check: import("./api.ts").AssertionCheck<AssertionEvaluationKind, C>,
): import("./api.ts").AssertionRequire<C> {
  const requireFn = (...args: readonly unknown[]): import("./api.ts").RequireAssertionHandle<unknown> => {
    if (args.length < 1 || args.length > 3) {
      throw new TypeError("require() accepts (contextualMatch, minimum?) or (value, match, minimum?)");
    }
    const first = args[0];
    const isContextual =
      isContextualMatch(first) || (typeof first === "object" && first !== null && compiledMaterialQA.has(first));
    let handle:
      | BooleanAssertionHandle<AssertionEvaluationKind, unknown>
      | MeasurementAssertionHandle<AssertionEvaluationKind>;
    let minimum: unknown;
    if (isContextual) {
      if (args.length > 2) throw new TypeError("require(contextualMatch, minimum?) accepts at most two arguments");
      minimum = args.length === 2 ? args[1] : undefined;
      handle = (check as unknown as (match: unknown) => typeof handle)(first);
    } else {
      if (args.length < 2) {
        throw new TypeError("require() accepts (contextualMatch, minimum?) or (value, match, minimum?)");
      }
      minimum = args.length === 3 ? args[2] : undefined;
      handle = (check as unknown as (value: unknown, match: unknown) => typeof handle)(first, args[1]);
    }
    let stopPromise: () => Promise<unknown>;
    if (handle.kind === "measurement") {
      if (minimum === undefined) {
        throw new TypeError("require() with a measurement Match requires a minimum threshold");
      }
      const gated = (handle as PassMeasurementAssertionHandle<false>).gate(minimum as number);
      stopPromise = () => gated.require();
    } else {
      if (minimum !== undefined) {
        throw new TypeError("require() with a Boolean Match does not accept a minimum threshold");
      }
      const gated = (handle as PassBooleanAssertionHandle<unknown, false>).gate();
      stopPromise = () => gated.require();
    }
    if (handle instanceof HandleBase) handle.expectAwait();
    const wrapper: import("./api.ts").RequireAssertionHandle<unknown> = {
      label(value: string) {
        handle.label(value);
        return wrapper;
      },
      group(title: string) {
        handle.group(title);
        return wrapper;
      },
      then(onFulfilled, onRejected) {
        return stopPromise().then(onFulfilled, onRejected);
      },
    };
    assertionHandleRegistry.add(wrapper);
    return wrapper;
  };
  return requireFn as unknown as import("./api.ts").AssertionRequire<C>;
}
const assertionHandleRegistry = new WeakSet<object>();

function isBooleanArraySubject(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !("value" in descriptor) || typeof descriptor.value !== "boolean") {
      return false;
    }
  }
  return true;
}

/** @internal Shared author-boundary guard for check() and Judge dispatch. */
export function assertAssertionSubject(value: unknown, operation: "check" | "judge" | "grade"): void {
  if (typeof value === "object" && value !== null && assertionHandleRegistry.has(value)) {
    throw new TypeError(`${operation}() cannot use an AssertionHandle as a subject`);
  }
}

type EntryKind = "boolean" | "measurement" | "direct-score";

interface SettlementDiagnostic {
  readonly receipt: AssertionCollectionReceipt | undefined;
  readonly evidence:
    | { readonly kind: "none" }
    | {
        readonly kind: "matcher";
        readonly diagnostic: MatchDiagnostic | undefined;
        readonly artifact: MatcherQueryArtifact | undefined;
      }
    | { readonly kind: "measurement"; readonly detail: AssertionSnapshotObject | undefined };
}

type AvailableResult =
  | ({ readonly state: "matched"; readonly value: unknown } & SettlementDiagnostic)
  | ({ readonly state: "mismatched" } & SettlementDiagnostic)
  | ({ readonly state: "measured"; readonly value: number } & SettlementDiagnostic);

type EntrySettlement =
  | AvailableResult
  | ({
      readonly state: "unavailable";
      readonly reason: "evidence-unavailable" | "source-unavailable" | "redacted";
    } & SettlementDiagnostic)
  | ({ readonly state: "not-applicable" } & SettlementDiagnostic)
  | ({ readonly state: "errored"; readonly failure?: { readonly cause: unknown } } & SettlementDiagnostic)
  | ({ readonly state: "interrupted" } & SettlementDiagnostic);

function evaluatorFailureSummary(cause: unknown, redact: RedactEvidenceText | undefined) {
  let name = "Error";
  let message = "An unexpected value was thrown.";
  try {
    if (cause instanceof Error) {
      if (typeof cause.name === "string" && cause.name !== "") name = cause.name;
      if (typeof cause.message === "string") message = cause.message;
    } else if (typeof cause === "string") {
      message = cause;
    }
  } catch {
    // A thrown object may have throwing getters. Keep the safe fallback.
  }
  const summarize = (value: string) => {
    const redacted = redact?.(value) ?? value;
    return boundedSafeDiagnosticText(redacted.split(/[\r\n\u2028\u2029]/u, 1)[0] ?? "");
  };
  const safeName = summarize(name);
  const safeMessage = summarize(message);
  return { name: safeName.text, message: safeMessage.text, truncated: safeName.truncated || safeMessage.truncated };
}

interface AssertionEntry {
  readonly index: number;
  readonly kind: EntryKind;
  readonly criterion: AssertionCriterion;
  readonly subject: AssertionMaterial;
  readonly evidence: readonly AssertionMaterial[];
  readonly initialCoverage: AssertionCoverage;
  readonly initialLimitations: readonly AssertionLimitation[];
  readonly evaluate: () => Effect.Effect<EntrySettlement, unknown, never>;
  readonly display: {
    label: string | undefined;
    groupPath: string[];
  };
  readonly interruptedMatcherArtifact: MatcherQueryArtifact | undefined;
  readonly terminalReceipt: () => import("./api.ts").AssertionCollectionReceipt | undefined;
  readonly terminalDetail: () => AssertionSnapshotObject | undefined;
  readonly terminalEvidence: () => readonly AssertionMaterial[];
  readonly terminalSubject?: (() => AssertionMaterial) | undefined;
  readonly terminalCriterion: () => AssertionCriterion;
  readonly terminalJudgedIn?: (() => string | undefined) | undefined;
  optionalConfigured: boolean;
  recordOnlyConfigured: boolean;
  gateConfigured: boolean;
  conditionMinimum: number | undefined;
  scorePoints: number | undefined;
  configurationClosed: boolean;
  stopConfigured: boolean;
  control: "none" | "pending" | "continued" | "stopped";
  stopPromise: Promise<unknown> | undefined;
  evaluation:
    | { readonly state: "unstarted" }
    | { readonly state: "pending"; readonly deferred: Deferred.Deferred<EntrySettlement> }
    | { readonly state: "settled"; readonly value: EntrySettlement };
  sealedEvidence: readonly AssertionMaterial[] | undefined;
}

function settledValueOf(entry: AssertionEntry): EntrySettlement | undefined {
  return entry.evaluation.state === "settled" ? entry.evaluation.value : undefined;
}

/**
 * Source navigation remains a Runner-owned observation.  These types are
 * intentionally package-internal: neither the author-facing handle nor the
 * sealed Assertion value acquires a source field or durable identity.
 */
export type AssertionRuntimeSourceRole = "declaration" | "threshold" | "score" | "gate" | "optional" | "stop";

export interface AssertionRuntimeSourceSite {
  readonly location: SourceLoc;
  readonly sourceOrder: number;
}

export interface AssertionRuntimeSourceOccurrence {
  readonly role: AssertionRuntimeSourceRole;
  readonly site: AssertionRuntimeSourceSite | undefined;
  readonly outcome: "continued" | "stopped" | "interrupted" | undefined;
}

export interface AssertionsRuntimeSourceCaptureSnapshot {
  readonly entries: readonly {
    readonly occurrences: readonly AssertionRuntimeSourceOccurrence[];
  }[];
}

interface MutableAssertionRuntimeSourceOccurrence {
  readonly role: AssertionRuntimeSourceRole;
  readonly site: AssertionRuntimeSourceSite | undefined;
  outcome: "continued" | "stopped" | "interrupted" | undefined;
}

interface AssertionRuntimeSourceEntry {
  readonly occurrences: MutableAssertionRuntimeSourceOccurrence[];
}

interface AssertionsRuntimeSourceCapture {
  readonly capture: () => AssertionRuntimeSourceSite | undefined;
  readonly entries: AssertionRuntimeSourceEntry[];
  readonly byEntry: WeakMap<AssertionEntry, AssertionRuntimeSourceEntry>;
}

const sourceCaptureByRuntime = new WeakMap<AssertionsRuntimeImplementation, AssertionsRuntimeSourceCapture>();

interface SnapshotState {
  truncated: boolean;
  omittedBytes: number;
  readonly seen: WeakSet<object>;
  readonly redactText?: ((value: string) => string) | undefined;
  remainingNodes?: number;
}

type AvailableScoreContribution = Extract<AssertionScoreContribution, { readonly state: "not-scored" | "earned" }>;

type IncompleteScoreContribution = Extract<
  AssertionScoreContribution,
  { readonly state: "not-scored" | "unavailable" }
>;

/**
 * Sandbox result criteria read the Attempt-owned workspace diff, which is frozen
 * only after the author phase settles. They are never evaluated by a stop barrier.
 */
function isPostRunSandboxCriterion(criterion: AssertionCriterion): boolean {
  return (
    criterion.kind === "sandbox-diff-paths" ||
    criterion.kind === "agent-judge-measurement" ||
    criterion.kind === "sandbox-result" ||
    criterion.kind === "sandbox-change-scope" ||
    criterion.kind === "sandbox-unchanged-within" ||
    criterion.kind === "sandbox-in-diff" ||
    criterion.kind === "sandbox-workspace-access"
  );
}

/** `test(t)` ended at a required check; the check itself holds the outcome. */
export function isAssertionStop(value: unknown): value is AssertionStopError {
  return isRecord(value) && value._tag === "AssertionStopError";
}

function isStopLatchedClosure(value: unknown): boolean {
  return value instanceof AssertionAuthoringClosedError && value.reason === "stop-latched";
}

function isInterruptedAuthoringClosure(value: unknown): boolean {
  return value instanceof AssertionAuthoringClosedError && value.reason === "attempt-interrupted";
}

function assertFiniteNonNegative(value: unknown, owner: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${owner} must be a finite non-negative number`);
  }
}

function assertUnitInterval(value: unknown, owner: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`${owner} must be a finite number in [0, 1]`);
  }
}

function assertDisplayText(value: unknown, owner: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${owner} must be a non-empty string`);
  }
  if (/\p{Cc}/u.test(value)) {
    throw new TypeError(`${owner} must not contain control characters`);
  }
}

function marker(value: string): AssertionSnapshotObject {
  return Object.freeze({ $niceeval: value });
}

function omittedBytes(value: string): number {
  return UTF8.encode(value).byteLength;
}

function markTruncated(state: SnapshotState, bytes = 1): void {
  state.truncated = true;
  state.omittedBytes += Math.max(1, bytes);
}

function boundedSnapshotString(
  value: string,
  state: SnapshotState,
  limit = assertionRuntimeLimits.stringBytes,
): string {
  const bytes = omittedBytes(value);
  if (bytes <= limit) return value;

  let retainedBytes = 0;
  let retainedEnd = 0;
  for (const point of value) {
    const pointBytes = omittedBytes(point);
    if (retainedBytes + pointBytes > limit) break;
    retainedBytes += pointBytes;
    retainedEnd += point.length;
  }
  markTruncated(state, bytes - retainedBytes);
  return value.slice(0, retainedEnd);
}

function snapshotKey(
  key: string,
  index: number,
  existing: ReadonlySet<string>,
  state: SnapshotState,
  maximumBytes = Infinity,
): string {
  const redacted = state.redactText?.(key) ?? key;
  if (
    (maximumBytes === Infinity || omittedBytes(redacted) <= maximumBytes) &&
    (redacted === key || !existing.has(redacted))
  )
    return redacted;

  markTruncated(state, omittedBytes(key));
  let replacement = `$niceeval:truncated-key:${index}`;
  let suffix = 0;
  while (existing.has(replacement)) {
    suffix += 1;
    replacement = `$niceeval:truncated-key:${index}:${suffix}`;
  }
  return replacement;
}

/**
 * Produces a bounded, safe-to-persist view without changing the actual value
 * consumed by a Match. Non-JSON runtime objects remain visible only as a
 * tagged placeholder and make the entry's material explicitly partial.
 */
function boundedSnapshotValue(value: unknown, depth: number, state: SnapshotState): AssertionSnapshotValue {
  if (state.remainingNodes !== undefined) state.remainingNodes--;
  if (value === null || typeof value === "boolean") return value;

  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    markTruncated(state, String(value).length);
    return marker("non-finite-number");
  }

  if (typeof value === "string") {
    return boundedSnapshotString(state.redactText?.(value) ?? value, state);
  }

  if (typeof value === "undefined") {
    // undefined has no JSON primitive representation, but the tagged
    // placeholder below preserves the fact exactly. It is therefore complete
    // snapshot material; only values that cannot be represented safely or
    // boundedly should make coverage partial.
    return marker("undefined");
  }

  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    markTruncated(state, String(value).length);
    return marker(typeof value);
  }

  if (depth >= assertionRuntimeLimits.jsonDepth) {
    markTruncated(state);
    return marker("depth-truncated");
  }

  if (state.seen.has(value)) {
    markTruncated(state);
    return marker("cyclic-or-shared-reference");
  }
  state.seen.add(value);

  if (Array.isArray(value)) {
    const length = Math.min(value.length, assertionRuntimeLimits.jsonArrayItems);
    if (length < value.length) markTruncated(state, value.length - length);
    const entries: AssertionSnapshotValue[] = [];
    for (let index = 0; index < length; index += 1) {
      if (state.remainingNodes === 0) {
        markTruncated(state, length - index);
        break;
      }
      try {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined) {
          markTruncated(state);
          entries.push(marker("array-hole"));
        } else if (!("value" in descriptor)) {
          markTruncated(state);
          entries.push(marker("accessor-element"));
        } else {
          entries.push(boundedSnapshotValue(descriptor.value, depth + 1, state));
        }
      } catch {
        markTruncated(state);
        entries.push(marker("unreadable-element"));
      }
    }
    return Object.freeze(entries);
  }

  if (value instanceof Date) {
    const time = value.getTime();
    if (!Number.isFinite(time)) {
      markTruncated(state);
      return marker("invalid-date");
    }
    markTruncated(state);
    return Object.freeze({ $niceeval: "date", value: value.toISOString() });
  }

  let keys: readonly string[];
  try {
    keys = Object.keys(value);
  } catch {
    markTruncated(state);
    return marker("uninspectable-object");
  }
  const length = Math.min(keys.length, assertionRuntimeLimits.jsonObjectKeys);
  if (length < keys.length) markTruncated(state, keys.length - length);
  const entries: Array<readonly [string, AssertionSnapshotValue]> = [];
  const reservedKeys = new Set(keys);
  for (let index = 0; index < length; index += 1) {
    if (state.remainingNodes === 0) {
      markTruncated(state, length - index);
      break;
    }
    const key = keys[index];
    if (key === undefined) continue;
    const capturedKey = snapshotKey(key, index, reservedKeys, state, assertionRuntimeLimits.stringBytes);
    reservedKeys.add(capturedKey);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        markTruncated(state);
        entries.push([capturedKey, marker("accessor-property")]);
      } else {
        entries.push([capturedKey, boundedSnapshotValue(descriptor.value, depth + 1, state)]);
      }
    } catch {
      markTruncated(state);
      entries.push([capturedKey, marker("unreadable-property")]);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

type SnapshotFrame = {
  readonly source: object;
  readonly assign: (value: AssertionSnapshotValue) => void;
  index: number;
} & (
  | { readonly kind: "array"; readonly length: number; readonly output: AssertionSnapshotValue[] }
  | {
      readonly kind: "object";
      readonly keys: readonly string[];
      readonly reservedKeys: Set<string>;
      readonly output: Record<string, AssertionSnapshotValue>;
    }
);

/** Copies complete JSON-shaped evidence without using the JavaScript call stack for container traversal. */
function fullSnapshotValue(value: unknown, state: SnapshotState): AssertionSnapshotValue {
  const frames: SnapshotFrame[] = [];
  const ancestors = new WeakSet<object>();
  let result: AssertionSnapshotValue = null;
  const append = (input: unknown, assign: SnapshotFrame["assign"]): void => {
    if (typeof input === "string") {
      assign(state.redactText?.(input) ?? input);
      return;
    }
    if (input === null || typeof input !== "object" || input instanceof Date) {
      assign(boundedSnapshotValue(input, 0, state));
      return;
    }
    if (ancestors.has(input)) {
      markTruncated(state);
      assign(marker("cyclic-or-shared-reference"));
      return;
    }
    if (Array.isArray(input)) {
      frames.push({ kind: "array", source: input, length: input.length, assign, index: 0, output: [] });
    } else {
      const keys = Object.keys(input);
      frames.push({ kind: "object", source: input, keys, reservedKeys: new Set(keys), assign, index: 0, output: {} });
    }
    ancestors.add(input);
  };
  try {
    append(value, (captured) => {
      result = captured;
    });
  } catch {
    markTruncated(state);
    return marker("uninspectable-object");
  }
  while (frames.length !== 0) {
    const frame = frames.at(-1)!;
    if (frame.index === (frame.kind === "array" ? frame.length : frame.keys.length)) {
      frames.pop();
      ancestors.delete(frame.source);
      frame.assign(Object.freeze(frame.output));
      continue;
    }
    const index = frame.index++;
    const key = frame.kind === "array" ? String(index) : frame.keys[index]!;
    const capturedKey = frame.kind === "array" ? key : snapshotKey(key, index, frame.reservedKeys, state);
    const assign = (captured: AssertionSnapshotValue) => {
      if (frame.kind === "array") frame.output.push(captured);
      else Object.defineProperty(frame.output, capturedKey, { value: captured, enumerable: true });
    };
    if (frame.kind === "object") frame.reservedKeys.add(capturedKey);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
      if (descriptor !== undefined && "value" in descriptor) {
        append(descriptor.value, assign);
      } else {
        markTruncated(state);
        assign(
          marker(
            frame.kind === "object"
              ? "accessor-property"
              : descriptor === undefined
                ? "array-hole"
                : "accessor-element",
          ),
        );
      }
    } catch {
      markTruncated(state);
      assign(marker(frame.kind === "array" ? "unreadable-element" : "unreadable-property"));
    }
  }
  return result;
}

function equalityOperandPreview(value: unknown, redactText: (value: string) => string): string {
  const state: SnapshotState = {
    seen: new WeakSet(),
    truncated: false,
    omittedBytes: 0,
    redactText,
    remainingNodes: assertionRuntimeLimits.diagnosticNodes,
  };
  try {
    const preview = boundedSnapshotString(JSON.stringify(boundedSnapshotValue(value, 0, state)), state, 2_048);
    return state.truncated ? `${preview} … [truncated]` : preview;
  } catch {
    return "[unavailable]";
  }
}

export function captureAssertionSnapshot(
  value: unknown,
  redactText?: (value: string) => string,
  preview = false,
): CapturedAssertionSnapshot {
  const command = commandAssertionSnapshot(value);
  const state: SnapshotState = {
    truncated: command !== undefined && Number(command.stdoutOmittedBytes) + Number(command.stderrOmittedBytes) > 0,
    omittedBytes: command === undefined ? 0 : Number(command.stdoutOmittedBytes) + Number(command.stderrOmittedBytes),
    seen: new WeakSet<object>(),
    redactText,
  };
  const snapshot = preview
    ? boundedSnapshotValue(command ?? value, 0, state)
    : fullSnapshotValue(command ?? value, state);
  const material: Extract<AssertionMaterial, { readonly kind: "snapshot" }> = Object.freeze({
    kind: "snapshot",
    value: snapshot,
  });
  if (!state.truncated) {
    return {
      material,
      coverage: { state: "complete" as const },
      limitations: [],
    };
  }
  return {
    material,
    coverage: { state: "partial" as const, reason: "truncated" as const },
    limitations: [
      {
        kind: "truncated" as const,
        omittedBytes: Math.max(1, state.omittedBytes),
      },
    ],
  };
}

function redactEqualitySubject(
  settlement: EntrySettlement,
  redactText: AssertionSealOptions["redactOperandText"],
): CapturedAssertionSnapshot | undefined {
  if (
    redactText === undefined ||
    settlement.evidence.kind !== "matcher" ||
    settlement.evidence.diagnostic === undefined
  )
    return undefined;
  const operands = equalityOperandsOf(settlement.evidence.diagnostic);
  if (operands === undefined) return undefined;
  let fieldCount = 0;
  let captured: CapturedAssertionSnapshot;
  try {
    captured = captureAssertionSnapshot(operands.received, (value) => {
      const safe = redactText(value);
      if (safe !== value) fieldCount++;
      return safe;
    });
  } catch {
    return {
      material: { kind: "snapshot", value: marker("uninspectable-object") },
      coverage: { state: "unavailable", reason: "source-unavailable" },
      limitations: [],
    };
  }
  if (fieldCount === 0) return captured;
  return {
    material: captured.material,
    coverage: { state: "partial", reason: "redacted" },
    limitations: [...captured.limitations, { kind: "redacted", fieldCount }],
  };
}

/**
 * Seal matcher diagnostics as data with their children and locators intact.
 */
function captureMatchDiagnostic(
  value: MatchDiagnostic | undefined,
  redactOperandText: ((value: string) => string) | undefined,
  seen = new WeakSet<object>(),
): AssertionSnapshotObject | undefined {
  if (value === undefined) return undefined;
  if (seen.has(value)) {
    return { code: "diagnostic-truncated", message: "matcher diagnostic contained a cycle", path: [] };
  }
  seen.add(value);
  try {
    const output: globalThis.Record<string, AssertionSnapshotValue> = {
      code: value.code,
      message: value.message,
      path: [...value.path],
    };
    if (value.expected !== undefined) output.expected = value.expected;
    if (value.received !== undefined) output.received = value.received;
    const operands = equalityOperandsOf(value);
    if (operands !== undefined && redactOperandText !== undefined) {
      output.expected = equalityOperandPreview(operands.expected, redactOperandText);
      output.received = equalityOperandPreview(operands.received, redactOperandText);
    }
    if (value.reason !== undefined) output.reason = value.reason;
    if (value.locator !== undefined) {
      output.locator =
        value.locator.kind === "json-pointer"
          ? { kind: "json-pointer", pointer: value.locator.pointer }
          : { kind: "tool-occurrence", id: value.locator.id };
    }
    if (value.truncation !== undefined) {
      output.truncation = value.truncation;
    }
    if (value.children !== undefined) {
      const children: AssertionSnapshotValue[] = [];
      for (const child of value.children) {
        const entry: globalThis.Record<string, AssertionSnapshotValue> = {
          index: child.index,
          state: child.state,
        };
        if (child.label !== undefined) entry.label = child.label;
        const diagnostic = captureMatchDiagnostic(child.diagnostic, redactOperandText, seen);
        if (diagnostic !== undefined) entry.diagnostic = diagnostic;
        children.push(entry);
      }
      output.children = children;
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function freezeAssertionMaterial(material: AssertionMaterial): AssertionMaterial {
  if (material.kind === "snapshot") {
    const frozen = Object.freeze({ kind: "snapshot" as const, value: material.value });
    transferFullAssertionContent(material, frozen);
    return frozen;
  }
  if (material.kind === "judge-image") {
    if (!isJudgeImage(material.image)) throw new TypeError("judge-image material requires a judgeImage() value");
    return Object.freeze({ kind: "judge-image", image: material.image });
  }
  if (typeof material.preview !== "string" || material.preview.trim() === "") {
    throw new TypeError("record-attachment material requires a non-empty preview");
  }
  return Object.freeze({
    kind: "record-attachment",
    preview: material.preview,
  });
}

function cloneCoverage(coverage: AssertionCoverage): AssertionCoverage {
  return { ...coverage };
}

function cloneLimitations(limitations: readonly AssertionLimitation[]): readonly AssertionLimitation[] {
  return limitations.map((limitation) => ({ ...limitation }));
}

function noScore(): Extract<AssertionScoreContribution, { readonly state: "not-scored" }> {
  return { state: "not-scored" as const };
}

function earnedScore(
  points: number,
  earned: number,
): Extract<AssertionScoreContribution, { readonly state: "earned" }> {
  return { state: "earned" as const, points, earned };
}

function unavailableScore(
  points: number,
  reason: Extract<AssertionScoreContribution, { readonly state: "unavailable" }>["reason"],
): Extract<AssertionScoreContribution, { readonly state: "unavailable" }> {
  return { state: "unavailable" as const, points, reason };
}

const recordOnlyConflict = "recordOnly() cannot be combined with gate(), score(), require() or optional()";

class HandleBase {
  readonly [assertionHandleBrand] = true as const;

  protected readonly runtime: AssertionsRuntimeImplementation;
  protected readonly entry: AssertionEntry;
  constructor(runtime: AssertionsRuntimeImplementation, entry: AssertionEntry) {
    this.runtime = runtime;
    this.entry = entry;
    assertionHandleRegistry.add(this);
  }

  /** `t.require(...)` starts only when awaited, so the runtime has to know it is owed an `await`. */
  expectAwait(): void {
    this.runtime.expectAwait(this.entry);
  }

  label(value: string): this {
    this.runtime.configureLabel(this.entry, value);
    return this;
  }

  group(title: string): this {
    this.runtime.configureGroup(this.entry, title);
    return this;
  }
}

class BooleanHandle extends HandleBase {
  readonly kind = "boolean" as const;

  optional(): this {
    this.runtime.configureOptional(this.entry);
    return this;
  }

  gate(...extra: readonly unknown[]): this {
    if (extra.length > 0) throw new TypeError("gate() accepts no arguments");
    this.runtime.configureGate(this.entry);
    return this;
  }

  score(points: number): this {
    this.runtime.configureScore(this.entry, points);
    return this;
  }

  recordOnly(): this {
    this.runtime.configureRecordOnly(this.entry);
    return this;
  }

  require(...extra: readonly unknown[]): Promise<unknown> {
    if (extra.length > 0) throw new TypeError("Boolean require() accepts no arguments");
    return this.runtime.requestRequireBoolean(this.entry);
  }
}

function isScoreBooleanAssertionHandle<Refined>(
  handle: PassBooleanAssertionHandle<Refined> | ScoreBooleanAssertionHandle<Refined>,
): handle is ScoreBooleanAssertionHandle<Refined> {
  return "score" in handle && typeof handle.score === "function";
}

/**
 * Gives a post-run producer a configuration-only view of an ordinary Boolean
 * entry. Keeping this as a distinct, null-prototype object matters at the
 * JavaScript boundary too: a cast must not recover `require()` and force a
 * deferred producer to evaluate before its Attempt has frozen its evidence.
 */
export function postRunBooleanAssertionHandle<Kind extends AssertionEvaluationKind, Refined>(
  handle: BooleanAssertionHandle<Kind, Refined>,
  evaluationKind: Kind,
): PostRunBooleanAssertionHandle<Kind, Refined> {
  const view = Object.create(null) as object;
  const descriptor = (value: unknown): PropertyDescriptor => ({
    value,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  Object.defineProperties(view, {
    [assertionHandleBrand]: {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    },
    kind: descriptor("boolean"),
    label: descriptor((value: string) => {
      handle.label(value);
      return view;
    }),
    group: descriptor((title: string) => {
      handle.group(title);
      return view;
    }),
    recordOnly: descriptor(() => {
      (handle as { recordOnly(): unknown }).recordOnly();
      return view;
    }),
    ...(evaluationKind === "pass"
      ? (() => {
          const passHandle = handle as PassBooleanAssertionHandle<Refined>;
          return {
            optional: descriptor(() => {
              passHandle.optional();
              return view;
            }),
            gate: descriptor((...args: readonly unknown[]) => {
              if (args.length > 0) throw new TypeError("Boolean gate() accepts no arguments");
              passHandle.gate();
              return view;
            }),
          };
        })()
      : {}),
    ...(evaluationKind === "score"
      ? (() => {
          if (!isScoreBooleanAssertionHandle(handle)) {
            throw new Error("Score post-run Boolean Assertion received a non-score handle");
          }
          return {
            gate: descriptor((...args: readonly unknown[]) => {
              if (args.length > 0) throw new TypeError("Boolean gate() accepts no arguments");
              handle.gate();
              return view;
            }),
            score: descriptor((points: number) => {
              handle.score(points);
              return view;
            }),
          };
        })()
      : {}),
  });
  assertionHandleRegistry.add(view);
  return Object.freeze(view) as PostRunBooleanAssertionHandle<Kind, Refined>;
}

class MeasurementHandle extends HandleBase {
  readonly kind = "measurement" as const;

  gate(minimum: number, ...extra: readonly unknown[]): this {
    if (extra.length > 0) throw new TypeError("gate() accepts exactly one minimum");
    this.runtime.configureMeasurementGate(this.entry, minimum);
    return this;
  }

  score(points: number): this {
    this.runtime.configureScore(this.entry, points);
    return this;
  }

  recordOnly(): this {
    this.runtime.configureRecordOnly(this.entry);
    return this;
  }

  require(...args: readonly unknown[]): Promise<number> {
    return this.runtime.requestRequireMeasurement(this.entry, args);
  }
}

class DirectScoreHandle extends HandleBase {
  readonly kind = "direct-score" as const;
}

function criterionName(criterion: AssertionCriterion): string {
  if ("matcher" in criterion && typeof criterion.matcher === "object" && criterion.matcher.state === "declared")
    return criterion.matcher.name;
  if ("name" in criterion) return criterion.name;
  if ("scope" in criterion && "assertion" in criterion) return `${criterion.scope} ${criterion.assertion}`;
  return criterion.kind;
}

class AssertionsRuntimeImplementation {
  private agentJudgeSandbox: import("../sandbox/types.ts").Sandbox | undefined;
  private agentJudgeShared = false;
  private agentJudgeStarted: ((review: AgentJudgeReviewStart) => () => void) | undefined;
  private readonly agentJudgeReviews: Array<{
    session: AgentJudgeSession;
    entries: AssertionEntry[];
    concurrent: boolean;
  }> = [];
  private readonly agentJudgeEntryCancels = new WeakMap<AssertionEntry, () => void>();
  attachAgentJudgeSandbox(
    sandbox: import("../sandbox/types.ts").Sandbox | undefined,
    shared: boolean,
    onStart: ((review: AgentJudgeReviewStart) => () => void) | undefined,
  ): void {
    this.agentJudgeStarted = onStart;
    this.agentJudgeSandbox = sandbox;
    this.agentJudgeShared = shared;
  }
  private readonly contextReceivers = new Set<AssertionContextReceiver>();
  private readingContext = false;
  readonly t: AssertionsContext<AssertionEvaluationKind>;
  private readonly entries: AssertionEntry[] = [];
  private readonly managedJudgeEntryIndexes = new Set<number>();
  private readonly groupStack: string[] = [];
  private stopped: AssertionStopError | undefined;
  private readonly requires = new Map<AssertionEntry, AuthorPromise<unknown> | undefined>();
  /** Set when `test(t)` has ended: whatever a `.require()` still returns, no author code acts on it. */
  private controlsClosed = false;
  private readonly groups: {
    readonly title: string;
    readonly location: SourceLoc | undefined;
    readonly promise: AuthorPromise<unknown>;
  }[] = [];
  private readonly drives: {
    readonly method: string;
    readonly location: SourceLoc | undefined;
    readonly promise: AuthorPromise<unknown>;
  }[] = [];
  private closing = false;
  private closingReason: "attempt-sealing" | "attempt-interrupted" = "attempt-sealing";
  private sealStarted = false;
  private sealed: SealedAssertionsRuntime | undefined;
  private readonly contextualEntries = new WeakSet<AssertionEntry>();

  readonly evaluationKind: AssertionEvaluationKind;
  private readonly executeStop: AssertionStopExecutor;
  private readonly judge: ResolvedJudgeConfig | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly judgeUsage: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  private readonly judgePromptCache: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  private readonly redactEvidenceText: RedactEvidenceText | undefined;
  private readonly judgeTiming: import("../runner/timing.ts").TimingRecorder | undefined;
  private readonly priorJudgeResults: PriorJudgeResults | undefined;
  constructor(
    evaluationKind: AssertionEvaluationKind,
    executeStop: AssertionStopExecutor,
    judge: ResolvedJudgeConfig | undefined,
    signal: AbortSignal | undefined,
    judgeUsage?: import("../o11y/judge-usage.ts").JudgeCalls,
    judgeTiming?: import("../runner/timing.ts").TimingRecorder,
    judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache,
    redactEvidenceText?: RedactEvidenceText,
    priorJudgeResults?: PriorJudgeResults,
  ) {
    this.evaluationKind = evaluationKind;
    this.executeStop = executeStop;
    this.judge = judge;
    this.redactEvidenceText = redactEvidenceText;
    this.signal = signal;
    this.judgeUsage = judgeUsage;
    this.judgeTiming = judgeTiming;
    this.judgePromptCache = judgePromptCache;
    this.priorJudgeResults = priorJudgeResults;
    const check = (...args: readonly unknown[]) => this.checkFor(check, args);
    const base = {
      evaluationKind,
      check,
      group: this.withGroup.bind(this),
    };
    runtimeByCheck.set(base.check, this);
    const receiver: AssertionContextReceiver = {
      owner: base.check,
      binding: { state: "unbound" },
    };
    contextByCheck.set(base.check, receiver);
    this.trackContextReceiver(receiver);
    this.t = Object.freeze(
      evaluationKind === "score" ? { ...base, score: this.directScore.bind(this) } : base,
    ) as unknown as AssertionsContext<AssertionEvaluationKind>;
    registerJudgeAgentTarget(this.t, (reviewer, options) => this.openAgentJudge(reviewer, options));
  }

  /** @internal Registers a scoped handle (Turn/Session/Root) that supplies automatic opening context to JudgeAgent. */
  bindScopedJudgeAgentTarget(target: object, readScopeMaterial: () => Record<string, unknown> | undefined): void {
    registerJudgeAgentTarget(target, (reviewer, options) =>
      this.openAgentJudge(reviewer, options, readScopeMaterial()),
    );
  }

  private openAgentJudge(
    reviewer: JudgeAgent,
    options?: import("./api.ts").JudgeAgentSessionOptions,
    scopeMaterial?: Record<string, unknown>,
  ): JudgeAgentReview<AssertionEvaluationKind> {
    this.assertCanRegister();
    const definition = agentJudgeDefinitionOf(reviewer);
    let context: import("../judge/image.ts").JudgeMaterial | undefined;
    if (options !== undefined) {
      if (typeof options !== "object" || options === null || Array.isArray(options)) {
        throw new TypeError("JudgeAgent options must be a plain object");
      }
      const proto = Object.getPrototypeOf(options);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError("JudgeAgent options must be a plain object");
      }
      for (const key of Reflect.ownKeys(options)) {
        if (key === "instructions") {
          throw new TypeError(
            "JudgeAgent options.instructions is not supported; pass static instructions to defineJudgeAgent() and dynamic values via options.context",
          );
        }
        if (key !== "context") {
          throw new TypeError(`JudgeAgent options has unknown property ${String(key)}`);
        }
      }
      context = options.context;
    }
    const material: import("../judge/image.ts").JudgeMaterial =
      scopeMaterial !== undefined
        ? context !== undefined
          ? ({ ...scopeMaterial, context } as import("../judge/image.ts").JudgeMaterial)
          : (scopeMaterial as import("../judge/image.ts").JudgeMaterial)
        : (context ?? {});
    if (this.agentJudgeSandbox === undefined)
      throw new TypeError("judge.agent-requires-sandbox: Agent Judge requires the Attempt's main Sandbox");
    if (this.agentJudgeShared)
      throw new TypeError("judge.agent-shared-sandbox: Agent Judge requires an exclusive Sandbox");
    const session = new AgentJudgeSession(
      definition,
      material,
      this.agentJudgeSandbox,
      this.judge,
      this.signal,
      (index) => this.judgeUsage?.forEntry(index),
      this.judgeTiming,
      this.judgePromptCache,
      this.redactEvidenceText,
      this.agentJudgeStarted,
    );
    const owner = { session, entries: [] as AssertionEntry[], concurrent: definition.concurrent };
    this.agentJudgeReviews.push(owner);
    const registerReviewEntry = (
      kind: "judge" | "grade",
      prompt: string | { readonly anchors: import("./judge.ts").GradeAnchorsInput },
      options?: { readonly anchors: import("./judge.ts").GradeAnchorsInput },
    ) => {
      this.assertCanRegister();
      const index = this.entries.length;
      const key = String(index);
      const handle = this.registerMeasurement(session.register(kind, key, prompt, options, index));
      const entry = this.entries[index]!;
      owner.entries.push(entry);
      this.agentJudgeEntryCancels.set(entry, () => {
        session.cancelStep(key);
        const ownerIdx = owner.entries.indexOf(entry);
        if (ownerIdx >= 0) owner.entries.splice(ownerIdx, 1);
      });
      return handle;
    };
    return Object.freeze({
      judge: (prompt: string, ...extra: readonly unknown[]) =>
        registerReviewEntry("judge", prompt, extra.length > 0 ? (extra[0] as never) : undefined),
      grade: (
        promptOrOptions: string | { readonly anchors: import("./judge.ts").GradeAnchorsInput },
        options?: { readonly anchors: import("./judge.ts").GradeAnchorsInput },
        ...extra: readonly unknown[]
      ) => {
        if (extra.length > 0) {
          throw new TypeError("Agent Judge grade accepts (prompt, { anchors }) or ({ anchors })");
        }
        return registerReviewEntry("grade", promptOrOptions, options);
      },
    }) as unknown as JudgeAgentReview<AssertionEvaluationKind>;
  }

  private recordSourceOccurrence(
    entry: AssertionEntry,
    role: AssertionRuntimeSourceRole,
  ): MutableAssertionRuntimeSourceOccurrence | undefined {
    const capture = sourceCaptureByRuntime.get(this);
    const capturedEntry = capture?.byEntry.get(entry);
    if (capturedEntry === undefined || capture === undefined) return undefined;
    let site: AssertionRuntimeSourceSite | undefined;
    try {
      site = capture.capture();
    } catch {
      // Source navigation must never change authoring or assertion behavior.
    }
    const occurrence: MutableAssertionRuntimeSourceOccurrence = {
      role,
      site,
      outcome: undefined,
    };
    capturedEntry.occurrences.push(occurrence);
    return occurrence;
  }

  private contextualRegistration(
    check: object,
    match: ContextualMatch,
    qa?: { question: string; options: JudgePresetOptions | undefined },
  ): BooleanHandle | MeasurementHandle {
    this.assertCanRegister();
    const receiver = contextByCheck.get(check);
    const binding = receiver?.binding;
    if (receiver === undefined || binding === undefined || binding.state !== "bound")
      throw new TypeError("Contextual Match requires an application-bound Assertion receiver");
    const definition = contextMatchDefinitionOf(match);
    if (qa !== undefined) exactLlmOptions(optionsFor("judge-evidence", qa.options ?? {}).llm);
    this.readingContext = true;
    let prepared: ReturnType<typeof captureContextualMatch>;
    try {
      const cut = binding.cut();
      prepared = captureContextualMatch(definition, binding.read(), { owner: receiver.owner, cut });
    } finally {
      this.readingContext = false;
    }
    const entryIndex = this.entries.length;
    const register = () => {
      if (prepared.kind === "material") {
        if (qa === undefined) return this.registerBoolean(materialExistenceRegistration(prepared));
        const registration = materialQARegistration(
          prepared,
          qa.question,
          qa.options,
          this.judge,
          this.signal,
          this.judgeUsage?.forEntry(entryIndex),
          this.judgePromptCache,
          this.redactEvidenceText,
          this.priorJudgeResults,
        );
        this.managedJudgeEntryIndexes.add(entryIndex);
        return this.registerMeasurement(registration);
      }
      if (prepared.kind === "context-boolean") return this.registerBoolean(contextBooleanRegistration(prepared));
      return this.registerMeasurement(
        contextScoreRegistration(
          prepared,
          this.judge,
          this.signal,
          this.judgeUsage?.forEntry(entryIndex),
          this.judgePromptCache,
          this.redactEvidenceText,
          this.priorJudgeResults,
        ),
      );
    };
    const handle = register();
    this.contextualEntries.add(this.entries[entryIndex]!);
    return handle;
  }

  checkFor(receiver: object, args: readonly unknown[]): BooleanHandle | MeasurementHandle {
    this.assertCanRegister();
    const value = args[0];
    const qa = typeof value === "object" && value !== null ? compiledMaterialQA.get(value) : undefined;
    if (qa !== undefined) {
      if (args.length !== 1) throw new TypeError("compiled judge evidence accepts one argument");
      return this.contextualRegistration(receiver, qa.selector, qa);
    }
    if (isContextualMatch(value)) {
      if (args.length !== 1) throw new TypeError("check(contextualMatch) accepts one argument");
      return this.contextualRegistration(receiver, value);
    }
    if (args.length !== 2) {
      throw new TypeError("t.check() accepts (contextualMatch) or (value, match)");
    }
    return this.checkValue(value, args[1]);
  }

  check(match: ContextualMatch): BooleanHandle | MeasurementHandle;
  check(value: import("./match.ts").NumericMaterial, match: NumericComparisonMatch): BooleanHandle;
  check<Value, Refined extends Value>(
    value: Value,
    match: BooleanMatch<NoInfer<Value>, Refined, "value">,
  ): BooleanHandle;
  check<Value>(
    value: Value,
    match: import("./match.ts").Match<NoInfer<Value>, "value"> & { readonly kind: "boolean" },
  ): BooleanHandle;
  check<Value extends readonly unknown[]>(value: Value, match: NumericComparisonMatch): BooleanHandle;
  check(value: ManagedToolCalls, match: ToolMatch): BooleanHandle;
  check(value: ManagedEventOccurrences, match: import("./match.ts").EventMatch): BooleanHandle;
  check<Value>(value: Value, match: CollectionMatch<NoInfer<Value>>): BooleanHandle;
  check<Value>(value: Value, match: ScoreMatch<NoInfer<Value>>): MeasurementHandle;
  check(...args: readonly unknown[]): BooleanHandle | MeasurementHandle {
    return this.checkFor(this.t.check, args);
  }

  private checkValue(value: unknown, match: unknown): BooleanHandle | MeasurementHandle {
    this.assertCanRegister();
    assertAssertionSubject(value, "check");
    if (
      isManagedCollectionMatch(match) ||
      looksLikeCollectionMatch(match) ||
      isManagedToolMatch(match) ||
      isManagedEventMatch(match) ||
      (Array.isArray(value) && isNumericComparisonMatch(match))
    ) {
      return this.registerBoolean(collectionMatchRegistration(value, match));
    }
    const managed = assertManagedValueMatch(match, "t.check() match");
    if (managed.kind === "boolean") {
      if (isNumericComparisonMatch(managed)) {
        const isMaterial =
          typeof value === "object" &&
          value !== null &&
          ["exact", "lower-bound", "unavailable"].includes(String((value as { state: unknown }).state));
        function numericMaterial(): NumericMaterial<Unit | undefined> {
          if (isMaterial) return value as NumericMaterial<Unit | undefined>;
          if (isQuantity(value))
            return {
              state: "exact" as const,
              value: value.value,
              unit: value.unit,
              provenance: undefined,
            };
          if (typeof value === "number" && Number.isFinite(value))
            return {
              state: "exact" as const,
              value,
              unit: undefined,
              provenance: undefined,
            };
          return {
            state: "unavailable" as const,
            reason: "non-finite-number",
            unit: undefined,
            provenance: undefined,
          };
        }
        const material = numericMaterial();
        const captured = captureAssertionSnapshot({
          ...omitUndefined(material),
          cut: { kind: "call-time" as const },
          coverage: { state: "complete" as const },
          derivation: { kind: "explicit-value" as const },
        });
        return this.registerBoolean(
          numericBooleanRegistration({
            match: managed,
            criterionSubject: { kind: "explicit-value" as const },
            material,
            captured,
            matchedValue: (numericValue) => (!isMaterial && isQuantity(value) ? value : numericValue),
          }),
        );
      }
      const captured = captureAssertionSnapshot(value);
      const entry = this.createEntry({
        kind: "boolean",
        criterion: {
          kind: "value-match" as const,
          subject: "explicit-value" as const,
          matcher: { state: "declared" as const, name: managed.name },
        },
        subject: captured.material,
        evidence: [],
        coverage: captured.coverage,
        limitations: captured.limitations,
        evaluate: () => this.evaluateBooleanMatch(managed, value),
        terminalReceipt: () => undefined,
        terminalDetail: () => undefined,
        terminalEvidence: () => [],
        terminalCriterion: () => ({
          kind: "value-match",
          subject: "explicit-value",
          matcher: { state: "declared", name: managed.name },
        }),
        interruptedMatcherArtifact: undefined,
      });
      return new BooleanHandle(this, entry);
    }
    if (isBooleanArraySubject(value)) {
      throw new TypeError(
        "ScoreMatch subject cannot be a boolean array; register each invariant as its own t.check(observedValue, matcher).score(points) so failures remain attributable",
      );
    }
    const managedScore = managedScoreMatchOf(managed);
    if (managedScore !== undefined) {
      return this.registerMeasurement(
        prepareManagedScoreMatch({
          match: managed,
          options: managedScore,
          material: value,
          judge: this.judge,
          promptCache: this.judgePromptCache,
          redactEvidenceText: this.redactEvidenceText,
          usage: this.judgeUsage === undefined ? undefined : this.judgeUsage.forEntry(this.entries.length),
          signal: this.signal,
          priorResults: this.priorJudgeResults,
        }),
      );
    }
    const captured = captureAssertionSnapshot(value);
    const entry = this.createEntry({
      kind: "measurement",
      criterion: {
        kind: "value-match" as const,
        subject: "explicit-value" as const,
        matcher: { state: "declared" as const, name: managed.name },
      },
      subject: captured.material,
      evidence: [],
      coverage: captured.coverage,
      limitations: captured.limitations,
      evaluate: () => this.evaluateScoreMatch(managed, value),
      terminalReceipt: () => undefined,
      terminalDetail: () => undefined,
      terminalEvidence: () => [],
      terminalCriterion: () => ({
        kind: "value-match",
        subject: "explicit-value",
        matcher: { state: "declared", name: managed.name },
      }),
      interruptedMatcherArtifact: undefined,
    });
    return new MeasurementHandle(this, entry);
  }

  /** Registers a Judge entry of an earlier grading so that this runtime evaluates and seals it again. */
  registerSealedJudge(sealed: SealedJudgeRegistration): void {
    const registration = prepareManagedScoreMatch({
      match: sealed.match,
      options: managedScoreMatchOf(sealed.match)!,
      material: sealed.material,
      judge: this.judge,
      promptCache: this.judgePromptCache,
      redactEvidenceText: this.redactEvidenceText,
      usage: this.judgeUsage?.forEntry(this.entries.length),
      signal: this.signal,
    });
    const index = this.entries.length;
    const handle = this.registerMeasurement({
      ...registration,
      coverage: sealed.coverage,
      limitations: sealed.limitations,
      terminalReceipt: () => sealed.receipt,
      terminalDetail: () => sealed.detail,
    });
    if (sealed.contextual) this.contextualEntries.add(this.entries[index]!);
    if (sealed.minimum !== undefined) handle.gate(sealed.minimum);
    if (sealed.points !== undefined) handle.score(sealed.points);
  }

  registerBoolean<Refined>(definition: BooleanAssertionRegistration<Refined>): BooleanHandle {
    this.assertCanRegister();
    this.assertRegistration(definition, "registerBoolean()");
    const entry = this.createEntry({
      kind: "boolean",
      criterion: definition.criterion,
      subject: freezeAssertionMaterial(definition.subject),
      evidence: definition.evidence.map(freezeAssertionMaterial),
      coverage: cloneCoverage(definition.coverage),
      limitations: cloneLimitations(definition.limitations),
      terminalReceipt: definition.terminalReceipt,
      terminalCriterion: definition.terminalCriterion,
      terminalEvidence: definition.terminalEvidence,
      interruptedMatcherArtifact: definition.interruptedMatcherArtifact,
      evaluate: () =>
        Effect.suspend(definition.evaluate).pipe(
          Effect.map((evaluation): EntrySettlement => this.booleanSettlement(evaluation)),
          this.captureEvaluationFailure(definition.interruptedMatcherArtifact),
        ),
      terminalDetail: () => undefined,
    });
    return new BooleanHandle(this, entry);
  }

  registerMeasurement(definition: MeasurementAssertionRegistration): MeasurementHandle {
    this.assertCanRegister();
    this.assertRegistration(definition, "registerMeasurement()");
    const entry = this.createEntry({
      kind: "measurement",
      criterion: definition.criterion,
      subject: freezeAssertionMaterial(definition.subject),
      evidence: definition.evidence.map(freezeAssertionMaterial),
      coverage: cloneCoverage(definition.coverage),
      limitations: cloneLimitations(definition.limitations),
      terminalReceipt: definition.terminalReceipt,
      terminalCriterion: definition.terminalCriterion,
      terminalDetail: definition.terminalDetail,
      terminalSubject: definition.terminalSubject,
      terminalJudgedIn: definition.terminalJudgedIn,
      terminalEvidence: definition.terminalEvidence,
      evaluate: () =>
        Effect.suspend(definition.evaluate).pipe(
          Effect.map((evaluation): EntrySettlement => this.measurementSettlement(evaluation)),
        ),
      interruptedMatcherArtifact: undefined,
    });
    return new MeasurementHandle(this, entry);
  }

  directScore(points: number): DirectScoreHandle;
  directScore(ratio: number | NumericMaterial, options: { readonly weight: number }): MeasurementHandle;
  directScore(
    points: number | NumericMaterial,
    options?: { readonly weight: number },
    ...extra: readonly unknown[]
  ): DirectScoreHandle | MeasurementHandle {
    this.assertCanRegister();
    if (this.evaluationKind !== "score") {
      throw new TypeError("t.score() is available only in a Score Eval");
    }
    if (extra.length > 0) throw new TypeError("t.score() accepts points, or ratio and { weight }");
    if (options !== undefined) {
      let decoded: typeof weightedScoreInput.Type;
      try {
        const weight = Schema.decodeUnknownSync(
          Schema.Struct({ weight: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) }),
          { onExcessProperty: "error" },
        )(options).weight;
        decoded = Schema.decodeUnknownSync(weightedScoreInput)({ ratio: points, weight });
      } catch (cause) {
        throw new TypeError("t.score() requires a finite ratio in [0, 1] and a finite non-negative weight", { cause });
      }
      function exactRatio(): number | undefined {
        if (typeof decoded.ratio === "number") return decoded.ratio;
        if (decoded.ratio.state === "exact") return decoded.ratio.value;
        return undefined;
      }
      const ratio = exactRatio();
      const captured = captureAssertionSnapshot({ ratio: points, weight: decoded.weight });
      const handle = this.registerMeasurement({
        criterion: {
          kind: "value-match",
          subject: "explicit-value",
          matcher: { state: "declared", name: "author-weighted-score" },
        },
        subject: captured.material,
        coverage: captured.coverage,
        limitations: captured.limitations,
        evaluate: () =>
          Effect.succeed(
            ratio === undefined
              ? {
                  state: "unavailable",
                  reason: "source-unavailable",
                  detail: {
                    reason:
                      typeof decoded.ratio !== "number" && decoded.ratio.state === "unavailable"
                        ? decoded.ratio.reason
                        : "ratio-is-only-a-lower-bound",
                  },
                  receipt: undefined,
                }
              : {
                  state: "measured",
                  value: ratio,
                  detail: undefined,
                  receipt: undefined,
                },
          ),
        terminalCriterion: () => ({
          kind: "value-match",
          subject: "explicit-value",
          matcher: { state: "declared", name: "author-weighted-score" },
        }),
        terminalReceipt: () => undefined,
        terminalDetail: () => undefined,
        terminalEvidence: () => [],
        evidence: [],
      });
      handle.score(decoded.weight);
      return handle;
    }
    assertFiniteNonNegative(points, "t.score() points");
    const captured = captureAssertionSnapshot(points);
    const entry = this.createEntry({
      kind: "direct-score",
      criterion: { kind: "direct-score" as const, source: "author" as const },
      subject: captured.material,
      evidence: [],
      coverage: captured.coverage,
      limitations: captured.limitations,
      directScorePoints: points,
      evaluate: () =>
        Effect.succeed({
          state: "matched",
          value: points,
          receipt: undefined,
          evidence: { kind: "none" },
        }),
      interruptedMatcherArtifact: undefined,
      terminalReceipt: () => undefined,
      terminalDetail: () => undefined,
      terminalEvidence: () => [],
      terminalCriterion: () => ({ kind: "direct-score", source: "author" }),
    });
    return new DirectScoreHandle(this, entry);
  }

  withGroup<Value>(title: string, body: () => Value | PromiseLike<Value>): Promise<Awaited<Value>> {
    const location = sourceCaptureByRuntime.get(this)?.capture()?.location;
    const promise = AuthorPromise.track(this.runGroup(title, body));
    this.groups.push({ title, location, promise });
    return promise;
  }

  private async runGroup<Value>(title: string, body: () => Value | PromiseLike<Value>): Promise<Awaited<Value>> {
    this.assertCanRegister();
    assertDisplayText(title, "t.group() title");
    this.groupStack.push(title);
    try {
      return (await body()) as Awaited<Value>;
    } finally {
      const popped = this.groupStack.pop();
      if (popped !== title) {
        throw new Error("Assertion group stack lost nesting order");
      }
    }
  }

  private rejectAgentJudgeRegistration(entry: AssertionEntry): void {
    if (
      entry.criterion.kind !== "agent-judge-measurement" ||
      this.closing ||
      this.sealed !== undefined ||
      this.stopped !== undefined ||
      entry.configurationClosed ||
      entry.evaluation.state !== "unstarted"
    ) {
      return;
    }
    entry.configurationClosed = true;
    entry.evaluation = {
      state: "settled",
      value: { state: "errored", receipt: undefined, evidence: { kind: "none" } },
    };
    this.agentJudgeEntryCancels.get(entry)?.();
  }

  configureLabel(entry: AssertionEntry, value: string): void {
    this.assertMutable(entry, "label()");
    assertDisplayText(value, "label() value");
    if (entry.display.label !== undefined) throw new Error("An Assertion label is already configured");
    entry.display.label = value;
  }

  configureGroup(entry: AssertionEntry, title: string): void {
    this.assertMutable(entry, "group()");
    assertDisplayText(title, "group() title");
    if (entry.display.groupPath.length !== this.groupStack.length) {
      throw new Error("An Assertion group is already configured");
    }
    entry.display.groupPath.push(title);
  }

  configureRecordOnly(entry: AssertionEntry): void {
    this.assertMutable(entry, "recordOnly()");
    if (entry.recordOnlyConfigured) throw new Error("recordOnly() is already configured");
    if (entry.gateConfigured || entry.optionalConfigured || entry.scorePoints !== undefined) {
      throw new Error(recordOnlyConflict);
    }
    entry.recordOnlyConfigured = true;
    // The sealed requirement of a record-only entry is optional.
    this.recordSourceOccurrence(entry, "optional");
  }

  private assertNotRecordOnly(entry: AssertionEntry): void {
    if (entry.recordOnlyConfigured) throw new Error(recordOnlyConflict);
  }

  configureOptional(entry: AssertionEntry): void {
    this.assertMutable(entry, "optional()");
    this.assertNotRecordOnly(entry);
    if (this.evaluationKind === "score") {
      throw new TypeError("optional() is not available in a Score Eval; every score contribution must be comparable");
    }
    if (entry.optionalConfigured) throw new Error("An Assertion optional policy is already configured");
    entry.optionalConfigured = true;
    this.recordSourceOccurrence(entry, "optional");
  }

  configureGate(entry: AssertionEntry): void {
    this.assertMutable(entry, "gate()");
    this.assertNotRecordOnly(entry);
    if (entry.kind === "direct-score") throw new TypeError("A direct-score Assertion cannot be a gate");
    if (entry.kind === "measurement") throw new TypeError("A measurement gate requires gate(minimum)");
    if (entry.gateConfigured) throw new Error("An Assertion gate policy is already configured");
    entry.gateConfigured = true;
    this.recordSourceOccurrence(entry, "gate");
  }

  configureMeasurementGate(entry: AssertionEntry, minimum: number): void {
    this.assertMutable(entry, "gate()");
    this.assertNotRecordOnly(entry);
    if (entry.kind !== "measurement") throw new TypeError("gate(minimum) is available only on a measurement Assertion");
    assertUnitInterval(minimum, "gate() minimum");
    if (entry.gateConfigured) throw new Error("An Assertion gate policy is already configured");
    if (entry.conditionMinimum !== undefined)
      throw new Error("An Assertion measurement condition is already configured");
    entry.conditionMinimum = minimum;
    entry.gateConfigured = true;
    this.recordSourceOccurrence(entry, "gate");
  }

  configureScore(entry: AssertionEntry, points: number): void {
    this.assertMutable(entry, "score()");
    this.assertNotRecordOnly(entry);
    if (this.evaluationKind !== "score") {
      throw new TypeError("handle.score() is available only in a Score Eval");
    }
    if (entry.kind === "direct-score")
      throw new TypeError("A direct-score Assertion already has its score contribution");
    assertFiniteNonNegative(points, "score() points");
    if (entry.scorePoints !== undefined) throw new Error("An Assertion score contribution is already configured");
    entry.scorePoints = points;
    this.recordSourceOccurrence(entry, "score");
  }

  requestRequireBoolean(entry: AssertionEntry): Promise<unknown> {
    if (entry.stopPromise !== undefined) return entry.stopPromise;
    if (!entry.gateConfigured) this.configureGate(entry);
    this.closeForStop(entry);
    const result = AuthorPromise.track(this.observeStop(entry, this.requestStop(this.stopBoolean(entry))));
    entry.stopPromise = result;
    this.requires.set(entry, result);
    return result;
  }

  requestRequireMeasurement(entry: AssertionEntry, args: readonly unknown[]): Promise<number> {
    if (entry.criterion.kind === "agent-judge-measurement") {
      this.assertMutable(entry, "require()");
      this.rejectAgentJudgeRegistration(entry);
      throw new TypeError("judge.agent-stop-unsupported: Agent Judge cannot stop author control flow");
    }
    if (args.length > 1) {
      throw new TypeError("require() accepts zero arguments after gate(minimum), or exactly one minimum");
    }
    if (entry.stopPromise !== undefined) {
      if (args.length === 1) throw new Error("An Assertion measurement condition is already configured");
      return entry.stopPromise as Promise<number>;
    }
    if (args.length === 1) this.configureMeasurementGate(entry, args[0] as number);
    else if (entry.conditionMinimum === undefined) {
      throw new TypeError("require() requires a minimum unless gate(minimum) already configured the condition");
    }
    this.closeForStop(entry);
    const result = AuthorPromise.track(this.observeStop(entry, this.requestStop(this.stopMeasurement(entry))));
    entry.stopPromise = result;
    this.requires.set(entry, result);
    return result;
  }

  private closeForStop(entry: AssertionEntry): void {
    this.assertMutable(entry, "require()");
    entry.stopConfigured = true;
    entry.configurationClosed = true;
  }

  private observeStop<Value>(entry: AssertionEntry, result: Promise<Value>): Promise<Value> {
    const occurrence = this.recordSourceOccurrence(entry, "stop");
    return result.then(
      (value) => {
        if (this.controlsClosed) return value;
        entry.control = "continued";
        if (occurrence !== undefined && occurrence.outcome === undefined) {
          occurrence.outcome = "continued";
        }
        return value;
      },
      (error: unknown) => {
        if (this.controlsClosed) throw error;
        if (isAssertionStop(error)) entry.control = "stopped";
        if (occurrence !== undefined && occurrence.outcome === undefined) {
          if (isAssertionStop(error)) occurrence.outcome = "stopped";
          else if (isInterruptedAuthoringClosure(error)) occurrence.outcome = "interrupted";
        }
        throw error;
      },
    );
  }

  private requestStop<Value>(effect: Effect.Effect<Value, AssertionStopError, never>): Promise<Value> {
    if (this.stopped !== undefined) return Promise.reject(this.stopped);
    if (this.sealed !== undefined) {
      return Promise.reject(new AssertionAuthoringClosedError("attempt-sealed"));
    }
    if (this.closing) {
      return Promise.reject(new AssertionAuthoringClosedError(this.closingReason));
    }
    try {
      return this.executeStop(effect);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Settles the entry whose result author code waits for. */
  private settleForAuthor(entry: AssertionEntry): Effect.Effect<EntrySettlement> {
    return this.settleThrough(entry).pipe(
      Effect.tap(() => Effect.sync(() => this.judgeUsage?.awaited?.(entry.index, entry.display.label))),
    );
  }

  private stopBoolean(entry: AssertionEntry): Effect.Effect<unknown, AssertionStopError> {
    return this.settleForAuthor(entry).pipe(
      Effect.flatMap((settlement) => {
        if (settlement.state === "matched") return Effect.succeed(settlement.value);
        return Effect.fail(this.latchStop(entry, settlement));
      }),
    );
  }

  private stopMeasurement(entry: AssertionEntry): Effect.Effect<number, AssertionStopError> {
    return this.settleForAuthor(entry).pipe(
      Effect.flatMap((settlement) => {
        if (
          settlement.state === "measured" &&
          entry.conditionMinimum !== undefined &&
          settlement.value >= entry.conditionMinimum
        ) {
          return Effect.succeed(settlement.value);
        }
        return Effect.fail(this.latchStop(entry, settlement));
      }),
    );
  }

  expectAwait(entry: AssertionEntry): void {
    this.requires.set(entry, undefined);
  }

  /**
   * Fixes what each `.require()` did to the author's later steps. One the author waited for that has not returned,
   * as when it lost a `Promise.race`, is `pending`: how long it took decided what ran next.
   */
  private closeControls(): void {
    if (this.controlsClosed) return;
    this.controlsClosed = true;
    for (const [entry, promise] of this.requires) {
      if (promise === undefined) continue;
      // Nothing waited for it, so whatever the condition said, the later steps ran.
      if (!promise.consumed) entry.control = "continued";
      else if (entry.control === "none") entry.control = "pending";
    }
  }

  trackDrive<Value>(method: string, location: SourceLoc | undefined, source: Promise<Value>): Promise<Value> {
    const promise = AuthorPromise.track(source);
    this.drives.push({ method, location, promise });
    return promise;
  }

  /**
   * Waits for every `.require()`, group and, with `includeDrives`, Turn the author did not, including
   * ones started meanwhile.
   */
  async settleUnawaited(includeDrives: boolean): Promise<UnawaitedControls> {
    const seen = new Set<AuthorPromise<unknown>>();
    let stopped = false;
    let failure: UnawaitedControls["failure"];
    const failed = new Set<AuthorPromise<unknown>>();
    const started = () => (includeDrives ? [...this.groups, ...this.drives] : this.groups);
    for (;;) {
      const next = [...this.requires.values(), ...started().map(({ promise }) => promise)].find(
        (promise) => promise !== undefined && !promise.consumed && !seen.has(promise),
      );
      if (next === undefined) break;
      seen.add(next);
      try {
        await next.settled();
      } catch (error) {
        failed.add(next);
        if (isAssertionStop(error) || (isStopLatchedClosure(error) && this.stopped !== undefined)) stopped = true;
        else if (!(error instanceof AssertionAuthoringClosedError)) failure ??= { error };
      }
    }
    this.closeControls();
    const at = (location: SourceLoc | undefined) =>
      location === undefined ? "" : ` at ${location.file}:${location.line}`;
    const capture = sourceCaptureByRuntime.get(this);
    const messages: string[] = [];
    for (const [entry, promise] of this.requires) {
      if (promise?.consumed) continue;
      const occurrences = capture?.byEntry.get(entry)?.occurrences;
      const stop = occurrences?.find((item) => item.role === "stop");
      const site = (stop ?? occurrences?.[0])?.site;
      if (promise !== undefined) {
        if (stop !== undefined) stop.outcome = "continued";
      }
      const label = JSON.stringify(entry.display.label ?? criterionName(entry.criterion));
      messages.push(
        `Missing await${at(site?.location)}: later steps did not wait for require() on ${label}. Add await before the call.`,
      );
    }
    for (const { title, location, promise } of this.groups) {
      // A finished group changed nothing; only a failed one hid something from the author.
      if (promise.consumed || !failed.has(promise)) continue;
      messages.push(
        `Missing await${at(location)}: later steps did not wait for t.group(${JSON.stringify(title)}), which failed. Add await before the call.`,
      );
    }
    for (const { method, location, promise } of includeDrives ? this.drives : []) {
      if (promise.consumed) continue;
      messages.push(
        `Missing await${at(location)}: later steps did not wait for ${method}${failed.has(promise) ? ", which failed" : ""}. Add await before the call.`,
      );
    }
    return { messages, stop: stopped ? this.stopped : undefined, failure };
  }

  /** Entries whose result nothing consumes; the Eval would silently ignore them. */
  unusedAssertions(): UnusedAssertionError | undefined {
    if (this.stopped !== undefined) return undefined;
    const unused = this.entries.filter(
      (entry) =>
        !entry.gateConfigured &&
        !entry.recordOnlyConfigured &&
        (this.evaluationKind === "score"
          ? entry.kind !== "direct-score" && entry.scorePoints === undefined
          : entry.kind === "measurement"),
    );
    if (unused.length === 0) return undefined;
    const capture = sourceCaptureByRuntime.get(this);
    return new UnusedAssertionError(
      this.evaluationKind,
      unused.map((entry) => ({
        label: entry.display.label ?? criterionName(entry.criterion),
        location: capture?.byEntry.get(entry)?.occurrences.find((item) => item.role === "declaration")?.site?.location,
      })),
    );
  }

  seal(
    options: AssertionSealOptions = { execution: "completed", explicitlySkipped: false, interrupted: false },
  ): Effect.Effect<SealedAssertionsRuntime, AssertionSealError, never> {
    return Effect.suspend(() => {
      if (this.sealed !== undefined) return Effect.succeed(this.sealed);
      this.closeControls();
      if (options.interrupted) {
        this.closeAuthoring("attempt-interrupted");
        for (const entry of this.entries) {
          if (entry.evaluation.state !== "settled") {
            entry.evaluation = {
              state: "settled",
              value: {
                state: "interrupted" as const,
                evidence: {
                  kind: "matcher",
                  artifact: entry.interruptedMatcherArtifact,
                  diagnostic: undefined,
                },
                receipt: undefined,
              },
            };
          }
        }
        return Effect.sync(() =>
          this.finishSeal({
            ...options,
            execution: "errored",
          }),
        );
      }
      if (this.sealStarted) throw new Error("Assertions are already sealing");
      this.closeAuthoring("attempt-sealing");
      this.sealStarted = true;
      return this.settleOrdinary(this.entries).pipe(
        Effect.andThen(this.settleAgentReviews()),
        Effect.andThen(Effect.sync(() => this.finishSeal(options))),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            this.sealStarted = false;
          }),
        ),
      );
    });
  }

  trackContextReceiver(receiver: AssertionContextReceiver): void {
    this.contextReceivers.add(receiver);
  }

  closeAuthoring(reason: "attempt-sealing" | "attempt-interrupted"): void {
    if (this.sealed !== undefined) return;
    if (this.closingReason !== "attempt-interrupted") this.closingReason = reason;
    this.closing = true;
    for (const receiver of this.contextReceivers) {
      const binding = receiver.binding;
      receiver.binding = { state: "closed" };
      if (binding.state === "bound") binding.release();
    }
    this.contextReceivers.clear();
  }

  assertAuthoringOpen(): void {
    this.assertCanRegister(false);
  }

  private createEntry(
    input: {
      readonly criterion: AssertionCriterion;
      readonly subject: AssertionMaterial;
      readonly evidence: readonly AssertionMaterial[];
      readonly coverage: AssertionCoverage;
      readonly limitations: readonly AssertionLimitation[];
      readonly evaluate: () => Effect.Effect<EntrySettlement, unknown, never>;
      readonly interruptedMatcherArtifact: MatcherQueryArtifact | undefined;
      readonly terminalReceipt: () => import("./api.ts").AssertionCollectionReceipt | undefined;
      readonly terminalDetail: () => AssertionSnapshotObject | undefined;
      readonly terminalEvidence: () => readonly AssertionMaterial[];
      readonly terminalSubject?: (() => AssertionMaterial) | undefined;
      readonly terminalCriterion: () => AssertionCriterion;
      readonly terminalJudgedIn?: (() => string | undefined) | undefined;
    } & (
      | { readonly kind: "direct-score"; readonly directScorePoints: number }
      | { readonly kind: "boolean" | "measurement" }
    ),
  ): AssertionEntry {
    const entry: AssertionEntry = {
      index: this.entries.length,
      kind: input.kind,
      criterion: input.criterion,
      subject: input.subject,
      evidence: input.evidence,
      initialCoverage: input.coverage,
      initialLimitations: input.limitations,
      evaluate: input.evaluate,
      display: { label: undefined, groupPath: [...this.groupStack] },
      interruptedMatcherArtifact: input.interruptedMatcherArtifact,
      terminalReceipt: input.terminalReceipt,
      terminalDetail: input.terminalDetail,
      terminalEvidence: input.terminalEvidence,
      terminalSubject: input.terminalSubject,
      terminalCriterion: input.terminalCriterion,
      terminalJudgedIn: input.terminalJudgedIn,
      optionalConfigured: false,
      recordOnlyConfigured: false,
      gateConfigured: false,
      conditionMinimum: undefined,
      scorePoints: input.kind === "direct-score" ? input.directScorePoints : undefined,
      configurationClosed: false,
      stopConfigured: false,
      control: "none",
      stopPromise: undefined,
      evaluation: { state: "unstarted" },
      sealedEvidence: undefined,
    };
    this.entries.push(entry);
    const capture = sourceCaptureByRuntime.get(this);
    if (capture !== undefined) {
      const capturedEntry: AssertionRuntimeSourceEntry = { occurrences: [] };
      capture.entries.push(capturedEntry);
      capture.byEntry.set(entry, capturedEntry);
      this.recordSourceOccurrence(entry, "declaration");
    }
    return entry;
  }

  private assertRegistration(
    definition: unknown,
    owner: string,
  ): asserts definition is BooleanAssertionRegistration<unknown> | MeasurementAssertionRegistration {
    if (!isRecord(definition) || typeof definition.evaluate !== "function") {
      throw new TypeError(`${owner} requires an Effect evaluation function`);
    }
    if (
      !isRecord(definition.subject) ||
      (definition.subject.kind !== "snapshot" && definition.subject.kind !== "record-attachment")
    ) {
      throw new TypeError(`${owner} requires snapshot or same-owner record-attachment subject material`);
    }
    if (definition.subject.kind === "record-attachment" && typeof definition.subject.preview !== "string") {
      throw new TypeError(`${owner} requires a record-attachment preview`);
    }
    if (
      definition.evidence !== undefined &&
      (!Array.isArray(definition.evidence) ||
        definition.evidence.some(
          (material) =>
            !isRecord(material) ||
            (material.kind !== "snapshot" &&
              material.kind !== "record-attachment" &&
              material.kind !== "judge-image") ||
            (material.kind === "record-attachment" && typeof material.preview !== "string") ||
            (material.kind === "judge-image" && !isJudgeImage(material.image)),
        ))
    ) {
      throw new TypeError(`${owner} evidence must use snapshot, record-attachment, or judge-image material`);
    }
  }

  private evaluateBooleanMatch(
    match: BooleanMatch<unknown, unknown, "value">,
    value: unknown,
  ): Effect.Effect<EntrySettlement> {
    return Effect.tryPromise({
      try: () => evaluateBooleanMatch(match, value),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(
        (evaluation): EntrySettlement =>
          evaluation.state === "unavailable"
            ? {
                state: "unavailable" as const,
                reason: "source-unavailable" as const,
                evidence: {
                  kind: "matcher",
                  diagnostic: evaluation.diagnostic,
                  artifact: undefined,
                },
                receipt: evaluation.receipt,
              }
            : this.booleanSettlement({
                ...evaluation,
                matcherArtifact: undefined,
              }),
      ),
      this.captureEvaluationFailure(),
    );
  }

  private evaluateScoreMatch(match: ScoreMatch<unknown>, value: unknown): Effect.Effect<EntrySettlement> {
    return evaluateScoreMatch(match, value).pipe(
      Effect.map((value): EntrySettlement => {
        assertUnitInterval(value, "measurement Match result");
        return {
          state: "measured" as const,
          value,
          receipt: undefined,
          evidence: { kind: "none" },
        };
      }),
      this.captureEvaluationFailure(),
    );
  }

  private captureEvaluationFailure(
    matcherArtifact?: MatcherQueryArtifact,
  ): <Value>(effect: Effect.Effect<Value, unknown, never>) => Effect.Effect<Value | EntrySettlement, never, never> {
    return (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.succeed<EntrySettlement>({
                state: "errored" as const,
                failure: { cause: Cause.squash(cause) },
                evidence: {
                  kind: "matcher",
                  diagnostic: undefined,
                  artifact: matcherArtifact,
                },
                receipt: undefined,
              }),
        ),
      );
  }

  private booleanSettlement(evaluation: BooleanAssertionEvaluation<unknown>): EntrySettlement {
    switch (evaluation.state) {
      case "matched":
        return {
          state: "matched" as const,
          value: evaluation.value,
          receipt: evaluation.receipt,
          evidence: { kind: "matcher", diagnostic: evaluation.diagnostic, artifact: evaluation.matcherArtifact },
        };
      case "mismatched":
        return {
          state: "mismatched" as const,
          receipt: evaluation.receipt,
          evidence: { kind: "matcher", diagnostic: evaluation.diagnostic, artifact: evaluation.matcherArtifact },
        };
      case "unavailable":
        return {
          state: "unavailable" as const,
          reason: evaluation.reason,
          receipt: evaluation.receipt,
          evidence: { kind: "matcher", diagnostic: evaluation.diagnostic, artifact: evaluation.matcherArtifact },
        };
      case "not-applicable":
        return {
          state: "not-applicable" as const,
          evidence: { kind: "matcher", diagnostic: evaluation.diagnostic, artifact: evaluation.matcherArtifact },
          receipt: undefined,
        };
    }
  }

  private measurementSettlement(evaluation: MeasurementAssertionEvaluation): EntrySettlement {
    switch (evaluation.state) {
      case "measured":
        assertUnitInterval(evaluation.value, "measurement Assertion result");
        return {
          receipt: evaluation.receipt,
          state: "measured" as const,
          value: evaluation.value,
          evidence: { kind: "measurement", detail: evaluation.detail },
        };
      case "unavailable":
        return {
          receipt: evaluation.receipt,
          state: "unavailable" as const,
          reason: evaluation.reason,
          evidence: { kind: "measurement", detail: evaluation.detail },
        };
      case "not-applicable":
        return {
          state: "not-applicable" as const,
          evidence: { kind: "measurement", detail: evaluation.detail },
          receipt: undefined,
        };
      case "errored":
        return {
          state: "errored" as const,
          evidence: { kind: "measurement", detail: evaluation.detail },
          receipt: undefined,
        };
    }
  }

  private isManagedJudge(entry: AssertionEntry): boolean {
    return entry.criterion.kind === "managed-score-measurement" || this.managedJudgeEntryIndexes.has(entry.index);
  }

  /** Author callbacks form ordering boundaries; only adjacent managed entries overlap. */
  private settleOrdinary(entries: readonly AssertionEntry[]): Effect.Effect<void> {
    const batches: AssertionEntry[][] = [];
    let managed: AssertionEntry[] | undefined;
    for (const entry of entries) {
      if (entry.criterion.kind === "agent-judge-measurement") continue;
      if (this.isManagedJudge(entry)) {
        if (managed === undefined) batches.push((managed = []));
        managed.push(entry);
      } else {
        managed = undefined;
        batches.push([entry]);
      }
    }
    return Effect.forEach(
      batches,
      (batch) =>
        Effect.forEach(batch, (entry) => this.settle(entry), {
          concurrency: judgeMaxConcurrency(this.judge),
          discard: true,
        }),
      { discard: true },
    );
  }

  /** A session owns one slot through its final entry; never flatten its questions into concurrent work. */
  private settleAgentReviews(): Effect.Effect<void> {
    const batches: (typeof this.agentJudgeReviews)[] = [];
    let concurrent: typeof this.agentJudgeReviews | undefined;
    for (const review of this.agentJudgeReviews) {
      if (review.concurrent) {
        if (concurrent === undefined) batches.push((concurrent = []));
        concurrent.push(review);
      } else {
        concurrent = undefined;
        batches.push([review]);
      }
    }
    return Effect.forEach(
      batches,
      (batch) =>
        Effect.forEach(
          batch,
          (review) => Effect.forEach(review.entries, (entry) => this.settle(entry), { discard: true }),
          { concurrency: judgeMaxConcurrency(this.judge), discard: true },
        ),
      { discard: true },
    );
  }

  /** Evaluates an entry at most once even when multiple Effect fibers await it. */
  private settle(entry: AssertionEntry): Effect.Effect<EntrySettlement> {
    const timing = this.judgeTiming;
    const managed = this.isManagedJudge(entry);
    return Effect.suspend(() => {
      if (entry.evaluation.state === "settled") return Effect.succeed(entry.evaluation.value);
      if (entry.evaluation.state === "pending") return Deferred.await(entry.evaluation.deferred);
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (entry.evaluation.state === "settled") return entry.evaluation.value;
          if (entry.evaluation.state === "pending") return yield* Deferred.await(entry.evaluation.deferred);
          const deferred = yield* Deferred.make<EntrySettlement>();
          entry.evaluation = { state: "pending", deferred };
          const span = managed ? JudgeTimingSpan.start(timing, "judge.entry", undefined, entry.index) : undefined;
          const settled = yield* restore(
            Effect.suspend(entry.evaluate).pipe(
              Effect.provideService(CurrentJudgeTiming, span),
              Effect.onExit((exit) =>
                Effect.sync(() =>
                  span?.end(
                    exit._tag === "Success"
                      ? exit.value.state === "unavailable" || exit.value.state === "errored"
                        ? "failed"
                        : "completed"
                      : Cause.hasInterruptsOnly(exit.cause)
                        ? "cancelled"
                        : "failed",
                  ),
                ),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.succeed({
                      state: "errored" as const,
                      failure: { cause: Cause.squash(cause) },
                      receipt: undefined,
                      evidence: { kind: "none" as const },
                    }),
              ),
            ),
          ).pipe(
            Effect.onInterrupt(() =>
              Deferred.interrupt(deferred).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (entry.evaluation.state === "pending" && entry.evaluation.deferred === deferred)
                      entry.evaluation = { state: "unstarted" };
                  }),
                ),
              ),
            ),
          );
          // An enclosing Attempt interruption may have synchronously sealed
          // this entry while its evaluator was unwinding. Preserve that
          // producer-interrupted terminal fact rather than resurrecting a
          // late evaluator result.
          const terminal = settledValueOf(entry) ?? settled;
          entry.evaluation = { state: "settled", value: terminal };
          yield* Deferred.succeed(deferred, terminal);
          return terminal;
        }),
      );
    });
  }

  /**
   * A control barrier may force evaluation early, but it must not let a later
   * Judge entry leapfrog an earlier author-phase declaration. Sandbox result
   * entries wait for the frozen post-run diff and cannot be stop barriers.
   * `settle()` memoizes the eligible work for the normal seal.
   */
  private settleThrough(entry: AssertionEntry): Effect.Effect<EntrySettlement> {
    return this.settleOrdinary(
      this.entries.slice(0, entry.index + 1).filter((candidate) => !isPostRunSandboxCriterion(candidate.criterion)),
    ).pipe(Effect.andThen(this.settle(entry)));
  }

  private latchStop(entry: AssertionEntry, settlement: EntrySettlement): AssertionStopError {
    if (this.stopped !== undefined) return this.stopped;
    function stopReason(): AssertionStopError["reason"] {
      switch (settlement.state) {
        case "mismatched":
        case "measured":
          return "condition-not-met";
        case "unavailable":
          return "source-unavailable";
        case "not-applicable":
          return "not-applicable";
        default:
          return "evaluator-failed";
      }
    }
    this.stopped = {
      _tag: "AssertionStopError" as const,
      entryIndex: entry.index,
      reason: stopReason(),
    };
    return this.stopped;
  }

  private finishSeal(options: AssertionSealOptions): SealedAssertionsRuntime {
    if (this.sealed !== undefined) return this.sealed;
    const entries: SealedAssertionEntry[] = [];
    const assertions: SealedAssertionEvaluation["assertions"][number][] = [];
    for (const entry of this.entries) {
      const sealedEntry = this.toSealedEntry(entry, options.redactOperandText);
      entries.push(sealedEntry);
      assertions.push({
        required: this.isRequired(entry),
        result: sealedEntry.result,
      });
    }
    const evaluation: SealedAssertionEvaluation = {
      execution: options.execution,
      explicitlySkipped: options.explicitlySkipped,
      assertions,
    };
    this.sealed = {
      entries,
      evaluation,
    };
    return this.sealed;
  }

  private toSealedEntry(
    entry: AssertionEntry,
    redactOperandText: AssertionSealOptions["redactOperandText"],
  ): SealedAssertionEntry {
    if (entry.evaluation.state !== "settled") throw new Error("Attempted to seal an unsettled Assertion entry");
    const settlement = entry.evaluation.value;
    const evaluatorFailure =
      settlement.state === "errored" && settlement.failure !== undefined
        ? evaluatorFailureSummary(settlement.failure.cause, this.redactEvidenceText ?? redactOperandText)
        : undefined;
    // Authors build names from values too, and every reader shows them.
    const name = redactOperandText ?? ((value: string) => value);
    const display: AssertionDisplay = {
      label: entry.display.label === undefined ? undefined : name(entry.display.label),
      groupPath: entry.display.groupPath.map(name),
    };
    const redacted = redactEqualitySubject(settlement, redactOperandText);
    const original = redacted?.material ?? entry.terminalSubject?.() ?? entry.subject;
    const safe = redactOperandText === undefined ? undefined : redactMaterial(original, redactOperandText);
    const subject = safe?.material ?? original;
    const captured = redacted ?? this.materialFor(entry, settlement);
    const material =
      safe === undefined || safe.fieldCount === 0
        ? captured
        : {
            coverage:
              captured.coverage.state === "complete"
                ? { state: "partial" as const, reason: "redacted" as const }
                : captured.coverage,
            limitations: [...captured.limitations, { kind: "redacted" as const, fieldCount: safe.fieldCount }],
          };
    const evidence = this.evidenceFor(entry);
    const criterion = entry.terminalCriterion();
    const artifact = settlement.evidence.kind === "matcher" ? settlement.evidence.artifact : undefined;
    function observedResult(settlement: EntrySettlement): SealedAssertionEntry["observed"] {
      if (entry.kind === "boolean") {
        const snapshot = subject.kind === "snapshot" ? subject.value : undefined;
        const commandResult =
          settlement.state === "mismatched" &&
          isRecord(snapshot) &&
          typeof snapshot.command === "string" &&
          typeof snapshot.exitCode === "number" &&
          typeof snapshot.stdout === "string" &&
          typeof snapshot.stderr === "string"
            ? (snapshot as AssertionSnapshotObject)
            : undefined;
        return {
          kind: "boolean" as const,
          ...(commandResult === undefined ? {} : { commandResult }),
          outcome:
            settlement.state === "measured" || settlement.state === "interrupted"
              ? ("errored" as const)
              : settlement.state,
        };
      }
      if (entry.kind === "measurement") {
        if (settlement.state === "measured") {
          return { kind: "measurement" as const, state: "available" as const, value: settlement.value };
        }
        return { kind: "measurement" as const, state: "unavailable" as const };
      }
      if (settlement.state === "measured") {
        return { kind: "direct-score" as const, state: "available" as const, value: settlement.value };
      }
      return { kind: "direct-score" as const, state: "unavailable" as const };
    }
    const judgedIn = entry.terminalJudgedIn?.();
    return {
      display,
      ...(judgedIn === undefined ? {} : { judgedIn }),
      criterion: redactOperandText === undefined ? criterion : redactCriterion(criterion, redactOperandText),
      subject,
      evidence:
        redactOperandText === undefined
          ? evidence
          : evidence.map((item) => redactMaterial(item, redactOperandText).material),
      coverage: material.coverage,
      limitations: material.limitations,
      result: this.resultFor(entry, settlement, redactOperandText ?? ((value) => value)),
      ...(evaluatorFailure === undefined ? {} : { evaluatorFailure }),
      policy: {
        requirement: this.isRequired(entry) ? ("required" as const) : ("optional" as const),
        condition: this.conditionFor(entry),
      },
      control: { state: "available" as const, value: entry.control },
      observed: observedResult(settlement),
      matcherArtifact:
        artifact === undefined || redactOperandText === undefined
          ? artifact
          : redactMatcherArtifact(artifact, redactOperandText),
    };
  }

  private materialFor(
    entry: AssertionEntry,
    settlement: EntrySettlement,
  ): {
    readonly coverage: AssertionCoverage;
    readonly limitations: readonly AssertionLimitation[];
  } {
    if (
      settlement.state === "unavailable" &&
      this.contextualEntries.has(entry) &&
      entry.initialCoverage.state === "partial"
    )
      return { coverage: entry.initialCoverage, limitations: entry.initialLimitations };
    if (settlement.state === "unavailable") {
      return {
        coverage: { state: "unavailable" as const, reason: "source-unavailable" as const },
        limitations: [],
      };
    }
    if (settlement.state === "not-applicable") {
      return {
        coverage: { state: "not-applicable" as const, reason: "optional-material" as const },
        limitations: [],
      };
    }
    return {
      coverage: entry.initialCoverage,
      limitations: entry.initialLimitations,
    };
  }

  private evidenceFor(entry: AssertionEntry): readonly AssertionMaterial[] {
    if (entry.sealedEvidence !== undefined) return entry.sealedEvidence;
    const terminal = entry.terminalEvidence();
    entry.sealedEvidence = [...entry.evidence, ...terminal.map(freezeAssertionMaterial)];
    return entry.sealedEvidence;
  }

  private resultFor(
    entry: AssertionEntry,
    settlement: EntrySettlement,
    redactOperandText?: AssertionSealOptions["redactOperandText"],
  ): AssertionResult {
    const terminalDetail = entry.terminalDetail();
    const evidence = settlement.evidence;
    function evidenceDiagnostic() {
      switch (evidence.kind) {
        case "measurement":
          return evidence.detail;
        case "matcher":
          return captureMatchDiagnostic(evidence.diagnostic, redactOperandText);
        default:
          return undefined;
      }
    }
    const baseDiagnostic = evidenceDiagnostic();
    const capturedDiagnostic =
      terminalDetail === undefined ? baseDiagnostic : { ...(baseDiagnostic ?? {}), ...terminalDetail };
    const diagnostic = mapEvidenceText(mapEvidenceText(capturedDiagnostic, this.redactEvidenceText), redactOperandText);
    const receipt = entry.terminalReceipt() ?? settlement.receipt;
    switch (settlement.state) {
      case "matched":
        return {
          state: "matched" as const,
          gate: this.gateForMatched(entry),
          score: this.availableScoreFor(entry, 1),
          diagnostic,
          receipt,
        };
      case "mismatched":
        return {
          state: "mismatched" as const,
          reason: "condition-not-met" as const,
          gate: this.gateForMismatched(entry),
          score: this.availableScoreFor(entry, 0),
          diagnostic,
          receipt,
        };
      case "measured": {
        const matched = entry.conditionMinimum === undefined || settlement.value >= entry.conditionMinimum;
        return matched
          ? {
              state: "matched" as const,
              gate: this.gateForMatched(entry),
              score: this.availableScoreFor(entry, settlement.value),
              diagnostic,
              receipt,
            }
          : {
              state: "mismatched" as const,
              reason: "condition-not-met" as const,
              gate: this.gateForMismatched(entry),
              score: this.availableScoreFor(entry, settlement.value),
              diagnostic,
              receipt,
            };
      }
      case "unavailable":
        return {
          state: "unavailable" as const,
          reason: settlement.reason,
          gate: this.gateForUnavailable(entry),
          score: this.incompleteScoreFor(entry, "source-unavailable"),
          diagnostic,
          receipt,
        };
      case "not-applicable":
        return {
          state: "not-applicable" as const,
          reason: "coverage-not-applicable" as const,
          gate: this.gateForNotApplicable(entry),
          score: this.incompleteScoreFor(entry, "not-applicable"),
          diagnostic,
          receipt,
        };
      case "errored":
        return {
          state: "errored" as const,
          reason: "evaluator-failed" as const,
          gate: this.gateForUnavailable(entry),
          score: this.incompleteScoreFor(entry, "evaluation-errored"),
          diagnostic,
          receipt,
        };
      case "interrupted":
        return {
          state: "errored" as const,
          reason: "producer-interrupted" as const,
          gate: this.gateForUnavailable(entry),
          score: this.incompleteScoreFor(entry, "evaluation-errored"),
          diagnostic,
          receipt,
        };
    }
  }

  private isGate(entry: AssertionEntry): boolean {
    if (entry.gateConfigured) return true;
    if (entry.recordOnlyConfigured) return false;
    return this.evaluationKind === "pass" && entry.kind === "boolean";
  }

  private isRequired(entry: AssertionEntry): boolean {
    if (entry.kind === "direct-score") return true;
    if (entry.gateConfigured || entry.scorePoints !== undefined || entry.stopConfigured) return true;
    if (entry.recordOnlyConfigured) return false;
    return this.evaluationKind === "pass" && entry.kind === "boolean" && !entry.optionalConfigured;
  }

  private conditionFor(entry: AssertionEntry): SealedAssertionEntry["policy"]["condition"] {
    if (entry.recordOnlyConfigured) return { kind: "record-only" as const };
    if (entry.kind === "measurement" && entry.conditionMinimum !== undefined) {
      return { kind: "at-least" as const, threshold: entry.conditionMinimum };
    }
    if (
      entry.kind === "boolean" &&
      (this.evaluationKind === "pass" ||
        entry.gateConfigured ||
        entry.scorePoints !== undefined ||
        entry.stopConfigured)
    ) {
      return { kind: "boolean" as const, expected: true as const };
    }
    return { kind: "record-only" as const };
  }

  private gateForMatched(entry: AssertionEntry): "not-gate" | "satisfied" {
    return this.isGate(entry) ? "satisfied" : "not-gate";
  }

  private gateForMismatched(entry: AssertionEntry): "not-gate" | "failed" {
    return this.isGate(entry) ? "failed" : "not-gate";
  }

  private gateForUnavailable(entry: AssertionEntry): "not-gate" | "unavailable" {
    return this.isGate(entry) ? "unavailable" : "not-gate";
  }

  private gateForNotApplicable(entry: AssertionEntry): "not-gate" | "not-applicable" {
    return this.isGate(entry) ? "not-applicable" : "not-gate";
  }

  private availableScoreFor(entry: AssertionEntry, normalized: number): AvailableScoreContribution {
    const points = entry.scorePoints;
    if (points === undefined) return noScore();
    return earnedScore(points, points * normalized);
  }

  private incompleteScoreFor(
    entry: AssertionEntry,
    reason: Extract<AssertionScoreContribution, { readonly state: "unavailable" }>["reason"],
  ): IncompleteScoreContribution {
    const points = entry.scorePoints;
    return points === undefined ? noScore() : unavailableScore(points, reason);
  }

  private assertCanRegister(reentry = true): void {
    if (reentry && this.readingContext) throw new TypeError("Context Match readers cannot reenter Assertion authoring");
    if (this.stopped !== undefined) {
      throw new AssertionAuthoringClosedError("stop-latched");
    }
    if (this.sealed !== undefined) {
      throw new AssertionAuthoringClosedError("attempt-sealed");
    }
    if (this.closing) {
      throw new AssertionAuthoringClosedError(this.closingReason);
    }
  }

  private assertMutable(entry: AssertionEntry, method: string): void {
    this.assertCanRegister();
    if (entry.configurationClosed) {
      throw new Error(`Cannot configure an Assertion after require() closed its configuration`);
    }
    if (entry.evaluation.state !== "unstarted") {
      throw new Error(`Cannot configure an Assertion after ${method} has begun evaluation`);
    }
  }
}

function sourceCaptureRuntime(
  runtime: AssertionsRuntime<"pass" | "score">,
): AssertionsRuntimeImplementation | undefined {
  return runtime instanceof AssertionsRuntimeImplementation ? runtime : undefined;
}

/** @internal Grants only the Attempt's unobserved Sandbox after Context construction. */
export function attachAssertionsAgentJudgeSandbox(
  runtime: AssertionsRuntime<"pass" | "score">,
  sandbox: import("../sandbox/types.ts").Sandbox | undefined,
  shared: boolean,
  onStart: (review: AgentJudgeReviewStart) => () => void,
): void {
  const implementation = sourceCaptureRuntime(runtime);
  if (implementation === undefined) throw new TypeError("Agent Judge requires a NiceEval AssertionsRuntime");
  implementation.attachAgentJudgeSandbox(sandbox, shared, onStart);
}

/** @internal Binds a scoped Turn, Session, or Root handle so JudgeAgent calls receive automatic scope context. */
export function bindScopedJudgeAgentTarget(
  runtime: AssertionsRuntime<"pass" | "score">,
  target: object,
  readScopeMaterial: () => Record<string, unknown> | undefined,
): void {
  const implementation = sourceCaptureRuntime(runtime);
  if (implementation === undefined) throw new TypeError("Judge Agent requires a NiceEval AssertionsRuntime");
  implementation.bindScopedJudgeAgentTarget(target, readScopeMaterial);
}

/** @internal Runner-only source observation hook; it never changes the public runtime value. */
export function attachAssertionsRuntimeSourceCapture(
  runtime: AssertionsRuntime<"pass" | "score">,
  capture: () => AssertionRuntimeSourceSite | undefined,
): void {
  const implementation = sourceCaptureRuntime(runtime);
  if (implementation === undefined) {
    throw new TypeError("Assertions source capture requires a NiceEval AssertionsRuntime");
  }
  if (sourceCaptureByRuntime.has(implementation)) {
    throw new Error("Assertions source capture is already attached to this runtime");
  }
  sourceCaptureByRuntime.set(implementation, {
    capture,
    entries: [],
    byEntry: new WeakMap<AssertionEntry, AssertionRuntimeSourceEntry>(),
  });
}

/** @internal Called once after `test(t)` returns normally, before the Attempt seals. */
export function unusedAssertionsError(
  runtime: AssertionsRuntime<"pass" | "score"> | undefined,
): UnusedAssertionError | undefined {
  return runtime === undefined ? undefined : sourceCaptureRuntime(runtime)?.unusedAssertions();
}

/** @internal Wraps the Promise of an author-facing method that drives a Turn. */
export function trackAuthorDrive<Value>(
  runtime: AssertionsRuntime<"pass" | "score">,
  method: string,
  location: SourceLoc | undefined,
  source: Promise<Value>,
): Promise<Value> {
  return sourceCaptureRuntime(runtime)?.trackDrive(method, location, source) ?? source;
}

/** @internal Called once when `test(t)` ends, before the Attempt closes authoring. */
export function settleUnawaitedControls(
  runtime: AssertionsRuntime<"pass" | "score"> | undefined,
  includeDrives: boolean,
): Promise<UnawaitedControls | undefined> {
  const implementation = runtime === undefined ? undefined : sourceCaptureRuntime(runtime);
  return implementation?.settleUnawaited(includeDrives) ?? Promise.resolve(undefined);
}

/** @internal Detached immutable journal for the Runner source producer. */
export function assertionsRuntimeSourceCaptureSnapshot(
  runtime: AssertionsRuntime<"pass" | "score">,
): AssertionsRuntimeSourceCaptureSnapshot | undefined {
  const implementation = sourceCaptureRuntime(runtime);
  if (implementation === undefined) return undefined;
  const capture = sourceCaptureByRuntime.get(implementation);
  if (capture === undefined) return undefined;
  return {
    entries: capture.entries.map((entry) => ({
      occurrences: entry.occurrences.map((occurrence) => ({
        role: occurrence.role,
        site: occurrence.site,
        outcome: occurrence.outcome,
      })),
    })),
  };
}

/** @internal Attempt interruption gives pending real stop calls their terminal disposition. */
export function markAssertionsRuntimeSourceCaptureInterrupted(runtime: AssertionsRuntime<"pass" | "score">): void {
  const implementation = sourceCaptureRuntime(runtime);
  if (implementation === undefined) return;
  const capture = sourceCaptureByRuntime.get(implementation);
  if (capture === undefined) return;
  for (const entry of capture.entries) {
    for (const occurrence of entry.occurrences) {
      if (occurrence.role === "stop" && occurrence.outcome === undefined) {
        occurrence.outcome = "interrupted";
      }
    }
  }
}

/** Creates one Attempt-local assert-first authoring runtime. */
export function createAssertionsRuntime(input: {
  readonly evaluationKind: "pass";
  readonly executeStop: AssertionStopExecutor;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly signal: AbortSignal | undefined;
  readonly judgeUsage: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  readonly judgeTiming?: import("../runner/timing.ts").TimingRecorder | undefined;
  readonly judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  readonly redactEvidenceText?: RedactEvidenceText | undefined;
  readonly priorJudgeResults?: PriorJudgeResults | undefined;
}): AssertionsRuntime<"pass">;
export function createAssertionsRuntime(input: {
  readonly evaluationKind: "score";
  readonly executeStop: AssertionStopExecutor;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly signal: AbortSignal | undefined;
  readonly judgeUsage: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  readonly judgeTiming?: import("../runner/timing.ts").TimingRecorder | undefined;
  readonly judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  readonly redactEvidenceText?: RedactEvidenceText | undefined;
  readonly priorJudgeResults?: PriorJudgeResults | undefined;
}): AssertionsRuntime<"score">;
export function createAssertionsRuntime(input: {
  readonly evaluationKind: AssertionEvaluationKind;
  readonly executeStop: AssertionStopExecutor;
  readonly judge: ResolvedJudgeConfig | undefined;
  readonly signal: AbortSignal | undefined;
  readonly judgeUsage: import("../o11y/judge-usage.ts").JudgeCalls | undefined;
  readonly judgeTiming?: import("../runner/timing.ts").TimingRecorder | undefined;
  readonly judgePromptCache?: import("../judge/prompt-cache.ts").JudgePromptCache | undefined;
  readonly redactEvidenceText?: RedactEvidenceText | undefined;
  readonly priorJudgeResults?: PriorJudgeResults | undefined;
}): AssertionsRuntime<AssertionEvaluationKind> {
  if (input.evaluationKind !== "pass" && input.evaluationKind !== "score") {
    throw new TypeError('Assertions runtime evaluationKind must be "pass" or "score"');
  }
  const runtime = new AssertionsRuntimeImplementation(
    input.evaluationKind,
    input.executeStop,
    input.judge,
    input.signal,
    input.judgeUsage,
    input.judgeTiming,
    input.judgePromptCache,
    input.redactEvidenceText,
    input.priorJudgeResults,
  );
  return runtime as unknown as AssertionsRuntime<AssertionEvaluationKind>;
}

/** @internal Everything about a sealed Judge entry that its new result depends on. */
export interface SealedJudgeRegistration {
  readonly match: ScoreMatch<unknown>;
  readonly material: import("../judge/image.ts").JudgeMaterial;
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
  readonly contextual: boolean;
  readonly receipt: import("./api.ts").AssertionCollectionReceipt | undefined;
  readonly detail: AssertionSnapshotObject | undefined;
  readonly minimum: number | undefined;
  readonly points: number | undefined;
}

/** @internal */
export function registerSealedJudge(
  runtime: AssertionsRuntime<"pass"> | AssertionsRuntime<"score">,
  sealed: SealedJudgeRegistration,
): void {
  if (!(runtime instanceof AssertionsRuntimeImplementation)) throw new TypeError("Unknown Assertion runtime");
  runtime.registerSealedJudge(sealed);
}

/** @internal Core preset dispatch shares the exact owning runtime. */
const compiledMaterialQA = new WeakMap<
  object,
  { readonly selector: ContextualMatch; readonly question: string; readonly options: JudgePresetOptions | undefined }
>();
export function registerMaterialQA(
  check: object,
  selector: ContextualMatch,
  question: unknown,
  options?: JudgePresetOptions,
): unknown {
  const runtime = runtimeByCheck.get(check);
  if (runtime === undefined) throw new TypeError("judge() requires an Assertion runtime");
  if (!isContextualMatch(selector) || selector.kind !== "material")
    throw new TypeError('judge() evidence must be "history", a ToolMatch, an EventMatch or a MaterialMatch');
  validateMaterialQAInputs(question, options);
  const compiled = {};
  compiledMaterialQA.set(compiled, { selector, question, options });
  return Reflect.apply(check as (...args: readonly unknown[]) => unknown, undefined, [compiled]);
}
