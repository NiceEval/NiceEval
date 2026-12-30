// @concord-file
// @concord-implements docs/feature/assertions/library/value-assertions.md
// @concord-implements docs/feature/assertions/library/scoped-assertions.md
// @concord-implements docs/feature/judge/library.md
import { isQuantity, type Quantity, type Unit, formatNumericUnit } from "./quantity.ts";
// Match 内核：纯候选比较、三态结果与领域 matcher。
//
// 这里不登记 Assertion，也不决定 Verdict / Score。调用方先冻结 subject，再把同一
// candidate 交给本模块；因此组合 matcher 不会自行重读证据，也不会把 evaluator defect
// 折成 mismatch 或 unavailable。

import type { StandardSchemaV1 as StandardSchema } from "@standard-schema/spec";
import * as Effect from "effect/Effect";
import { isObject as isRecord } from "../shared/objects.ts";

import type { CommandProjection, LogicalToolOccurrence } from "../o11y/types.ts";
import { matchesJson } from "../shared/json-match.ts";
import type { JsonMatch, JsonValue } from "../shared/types.ts";
import type { JudgeMaterial } from "../judge/image.ts";
import { stripComments } from "../util.ts";
import { assertionRuntimeLimits } from "./limits.ts";
import { encodeAssertionSnapshotJson } from "./snapshot-json.ts";
import type { MaterialCollection, MaterialItem } from "./context-match.ts";

/** Separates value comparisons from managed tool and event comparisons; Boolean compositions must stay within one domain. */
export type MatchDomain = "value" | "tool" | "event";

type MatchPathSegment = string | number;

/** 可序列化的候选诊断；组合 matcher 用 children 保留声明顺序与嵌套位置。 */
export interface MatchDiagnostic {
  readonly code: string;
  readonly message: string;
  /** 相对当前 matcher 的路径；组合节点的 child index 也由 children 明确给出。 */
  readonly path: readonly MatchPathSegment[];
  readonly expected: string | undefined;
  readonly received: string | undefined;
  readonly reason: string | undefined;
  readonly locator:
    | { readonly kind: "json-pointer"; readonly pointer: string }
    | { readonly kind: "tool-occurrence"; readonly id: string }
    | undefined;
  readonly children: readonly MatchDiagnosticChild[] | undefined;
  /** Collection matchers retain only a bounded, representative candidate set. */
  readonly truncation:
    | {
        readonly code: "diagnostic-truncated";
        readonly reason: "sampled";
        readonly captured: number;
        readonly knownTotal: number;
      }
    | undefined;
}

export interface MatchDiagnosticChild {
  readonly index: number;
  readonly label: string | undefined;
  readonly state: MatchEvaluationState;
  readonly diagnostic: MatchDiagnostic | undefined;
}

export type MatchEvaluationState = "matched" | "mismatched" | "unavailable";

export interface CollectionEvaluationReceipt {
  readonly examined: number;
  readonly matched: number;
  readonly mismatched: number;
  readonly unavailable: number;
  readonly knownTotal: number | null;
  readonly complete: boolean;
  readonly exhaustive: boolean;
  readonly decisive: boolean;
}

/** 一个单候选 matcher 的内部三态结果。 */
export type BooleanMatchEvaluation<R> =
  | {
      readonly state: "matched";
      /** 永远是传入 candidate 本身，只是在类型层收窄。 */
      readonly value: R;
      readonly diagnostic: MatchDiagnostic | undefined;
      readonly receipt: CollectionEvaluationReceipt | undefined;
    }
  | {
      readonly state: "mismatched";
      readonly diagnostic: MatchDiagnostic;
      readonly receipt: CollectionEvaluationReceipt | undefined;
    }
  | {
      readonly state: "unavailable";
      readonly reason: string;
      readonly diagnostic: MatchDiagnostic;
      readonly receipt: CollectionEvaluationReceipt | undefined;
    };

// 这些 symbol 不导出。外部作者无法构造看似可消费的 Match；输入 variance 与 refinement
// variance 也保持分离，连续 measurement 不会伪造一个没有含义的输出 refinement。
const matchInputBrand: unique symbol = Symbol("niceeval.match.input");
const matchRefinementBrand: unique symbol = Symbol("niceeval.match.refinement");
const matchEvaluatorBrand: unique symbol = Symbol("niceeval.match.evaluator");
const positiveWitnessBrand: unique symbol = Symbol("niceeval.match.positive-witness");
const numericComparisonMatchBrand: unique symbol = Symbol("niceeval.numericComparisonMatch");
const assertionEventIdentityBrand: unique symbol = Symbol("niceeval.assertionEventIdentity");
const assertionEventPositionBrand: unique symbol = Symbol("niceeval.assertionEventPosition");
const toolOccurrenceIdentityBrand: unique symbol = Symbol("niceeval.toolOccurrenceIdentity");
const matchBrands = new WeakSet<object>();
const numericComparisons = new WeakMap<object, NumericComparison>();

export const NUMERIC_COMPARATORS = ["less-than", "at-most", "greater-than", "at-least", "between"] as const;
export type NumericComparator = (typeof NUMERIC_COMPARATORS)[number];

export type NumericComparison = {
  readonly threshold: number;
  readonly unit: Unit | undefined;
} & (
  | { readonly comparator: "between"; readonly upperThreshold: number }
  | { readonly comparator: Exclude<NumericComparator, "between"> }
);

/** Carries an exact number, a known lower bound or an unavailable reason; a lower bound must not be treated as an exact count. */
export type NumericMaterial<U extends Unit | undefined = undefined> =
  | (NumericMaterialFacts<U> & { readonly state: "exact"; readonly value: number })
  | (NumericMaterialFacts<U> & { readonly state: "lower-bound"; readonly value: number })
  | (Partial<NumericMaterialFacts<U>> & { readonly state: "unavailable"; readonly reason: string });

interface NumericMaterialFacts<U extends Unit | undefined> {
  readonly unit: U | undefined;
  readonly provenance:
    | { readonly source: string; readonly scope: string; readonly unit: string; readonly cut: string }
    | undefined;
}

/** Describes reusable value, tool or event comparison; it owns neither assertion policy nor the current receiver's material. */
export interface Match<in T, D extends MatchDomain> {
  readonly domain: D;
  readonly name: string;
  readonly [matchInputBrand]: (candidate: T) => void;
  readonly [matchEvaluatorBrand]: (candidate: T) => Promise<unknown>;
}

/** Compares a subject and optionally refines its type; unavailable evidence is distinct from a definite mismatch. */
export interface BooleanMatch<in T, out R extends T, D extends MatchDomain = "value"> extends Match<T, D> {
  readonly kind: "boolean";
  readonly [matchRefinementBrand]: () => R;
}

/** Compares numeric facts against a threshold with a matching unit; it is a Boolean Match rather than a continuous ScoreMatch. */
export interface NumericComparisonMatch<U extends Unit | undefined = undefined>
  extends BooleanMatch<U extends Unit ? Quantity<U> : number, U extends Unit ? Quantity<U> : number, "value"> {
  readonly [numericComparisonMatchBrand]: (unit: U) => U;
}

/** Measures a value on the finite [0,1] scale; set minimum quality on the assertion handle rather than on the Match. */
export interface ScoreMatch<in T> extends Match<T, "value"> {
  readonly kind: "score";
}

/** Associates an ordered [0,1] measurement with a rubric description; anchors describe scores rather than confidence. */
export interface ScoreMatchAnchor {
  readonly measurement: number;
  readonly description: string;
}
/** Distinguishes unavailable LLM evidence from an errored managed call; catching it cannot erase the assertion's latched failure. */
export type ScoreMatchLlmFailure =
  | { readonly _tag: "ScoreMatchLlmUnavailable"; readonly code: string; readonly message: string }
  | { readonly _tag: "ScoreMatchLlmErrored"; readonly code: string; readonly message: string };
/** Returns a finite [0,1] measurement or an explicit unavailable or errored outcome; missing evidence must not become zero. */
export type ScoreMatchResult =
  | number
  | {
      readonly state: "measured";
      readonly measurement: number;
      readonly rationale?: string | undefined;
      readonly citations?: readonly string[] | undefined;
    }
  | {
      readonly state: "unavailable";
      readonly reason: string;
      readonly rationale?: string | undefined;
      readonly citations?: readonly string[] | undefined;
    }
  | { readonly state: "errored"; readonly code: string; readonly message: string };
/** Provides managed LLM scoring, classification and extraction within one assertion; calls share its budgets, cancellation and audit. */
export interface ScoreMatchContext {
  readonly llm: {
    score(input: {
      readonly rubric: string;
      readonly anchors: readonly ScoreMatchAnchor[];
      readonly material: JudgeMaterial;
    }): Effect.Effect<{ readonly measurement: number; readonly rationale: string }, ScoreMatchLlmFailure>;
    classify(input: {
      readonly rubric: string;
      readonly choices: readonly string[];
      readonly evidenceIds?: readonly string[] | undefined;
      readonly material: JudgeMaterial;
    }): Effect.Effect<
      { readonly choice: string; readonly rationale: string; readonly citations?: readonly string[] },
      ScoreMatchLlmFailure
    >;
    extract(input: {
      readonly rubric: string;
      readonly maxItems?: number;
      readonly material: JudgeMaterial;
    }): Effect.Effect<
      { readonly items: readonly string[]; readonly rationale: string; readonly complete: boolean },
      ScoreMatchLlmFailure
    >;
    batchClassify(input: {
      readonly rubric: string;
      readonly choices: readonly string[];
      readonly items: readonly { readonly id: string; readonly text: string }[];
      readonly material: JudgeMaterial;
    }): Effect.Effect<
      { readonly items: readonly { readonly id: string; readonly choice: string; readonly rationale: string }[] },
      ScoreMatchLlmFailure
    >;
  };
}
/** Defines a versioned, explicitly configured scoring algorithm with managed LLM budgets; the callback must use the provided bounded primitives. */
export interface ManagedScoreMatchOptions<T, E = ScoreMatchLlmFailure> {
  readonly name: string;
  readonly version: string;
  readonly config: JsonValue;
  readonly llm: {
    readonly maxCalls?: number | undefined;
    readonly maxMaterialBytes?: number | undefined;
  };
  readonly score: (value: T, context: ScoreMatchContext) => Effect.Effect<ScoreMatchResult, E>;
}

/** @internal Canonical, deeply frozen definition consumed by identity and the managed gateway. */
export interface ManagedScoreMatchDefinition<T = unknown, E = unknown> {
  readonly name: string;
  readonly version: string;
  readonly config: JsonValue;
  readonly canonicalConfig: string;
  readonly llm: {
    readonly maxCalls: number | undefined;
    readonly maxMaterialBytes: number | undefined;
  };
  readonly score: (value: T, context: ScoreMatchContext) => Effect.Effect<ScoreMatchResult, E>;
}
const managedScoreMatches = new WeakMap<object, ManagedScoreMatchDefinition<unknown, unknown>>();
const scoreEvaluators = new WeakMap<object, (candidate: unknown) => Effect.Effect<number, unknown>>();
export function managedScoreMatchOf(value: unknown): ManagedScoreMatchDefinition<unknown, unknown> | undefined {
  return typeof value === "object" && value !== null ? managedScoreMatches.get(value) : undefined;
}

/** Accepts either a Boolean comparison or continuous measurement of an explicit value; only the assertion handle assigns gates and points. */
export type ValueMatch<T, R extends T = T> = BooleanMatch<T, R, "value"> | ScoreMatch<T>;

/** A logical tool occurrence with a parsed command projection; a tool name alone does not prove a shell command executed. */
export type LogicalCommandOccurrence = LogicalToolOccurrence & {
  readonly command: Extract<CommandProjection, { readonly kind: "command" }>;
};

/** Constrains counts of matching tools in a managed collection; exact counts and upper bounds need complete evidence. */
export interface ToolOccurrenceQuantifiers {
  atLeast(count: number): ToolOccurrenceMatch;
  lessThan(count: number): ToolUpperBoundOccurrenceMatch;
  atMost(count: number): ToolUpperBoundOccurrenceMatch;
  greaterThan(count: number): ToolOccurrenceMatch;
  exactly(count: number): ToolOccurrenceMatch;
}

/** Matches a logical tool occurrence and exposes count constraints; unavailable lifecycle or collection evidence is not proof of absence. */
export type ToolMatch<R extends LogicalToolOccurrence = LogicalToolOccurrence> = BooleanMatch<
  LogicalToolOccurrence,
  R,
  "tool"
> &
  ToolOccurrenceQuantifiers;

type BooleanMatchForDomain<T, R extends T, D extends MatchDomain> = BooleanMatch<T, R, D> &
  (D extends "tool" ? ToolOccurrenceQuantifiers : D extends "event" ? EventOccurrenceQuantifiers : object);

export type AssertionEventIdentity = string & { readonly [assertionEventIdentityBrand]: true };
export type ToolOccurrenceIdentity = string & { readonly [toolOccurrenceIdentityBrand]: true };

export interface AssertionEventPosition {
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly [assertionEventPositionBrand]: true;
}

export interface AssertionToolReference {
  readonly id: ToolOccurrenceIdentity;
  readonly name: string;
}

/** Public, identity-free projection exposed by managed eventOccurrences. */
export type EventOccurrenceView =
  | { readonly type: "message"; readonly role: "assistant" | "user"; readonly text: string }
  | { readonly type: "operation.started"; readonly tool: { readonly name: string } }
  | {
      readonly type: "operation.finished";
      readonly tool: { readonly name: string };
      readonly status: "completed" | "failed" | "rejected" | "cancelled";
    }
  | { readonly type: "skill.loaded"; readonly skill: string }
  | { readonly type: "context.injected"; readonly text: string; readonly source?: string }
  | { readonly type: "compaction"; readonly reason?: string }
  | { readonly type: "subagent"; readonly name: string; readonly state: "started" | "completed" | "failed" }
  | { readonly type: "input.requested"; readonly prompt?: string; readonly action?: string }
  | { readonly type: "error"; readonly message: string };

export type AssertionEvent =
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "message";
      readonly role: "assistant" | "user";
      readonly text: string;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "operation.started";
      readonly tool: AssertionToolReference;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "operation.finished";
      readonly tool: AssertionToolReference;
      readonly status: "completed" | "failed" | "rejected" | "cancelled";
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "skill.loaded";
      readonly skill: string;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "context.injected";
      readonly text: string;
      readonly source?: string;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "compaction";
      readonly reason?: string;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "subagent";
      readonly name: string;
      readonly state: "started" | "completed" | "failed";
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "input.requested";
      readonly prompt?: string;
      readonly action?: string;
    }
  | {
      readonly id: AssertionEventIdentity;
      readonly position: AssertionEventPosition;
      readonly type: "error";
      readonly message: string;
    };

export type MatchableEvent = AssertionEvent;
/** Constrains how many managed events match; upper bounds require sufficient collection completeness to prove absence. */
export interface EventOccurrenceQuantifiers {
  atLeast(count: number): EventOccurrenceMatch;
  lessThan(count: number): EventUpperBoundOccurrenceMatch;
  atMost(count: number): EventUpperBoundOccurrenceMatch;
  greaterThan(count: number): EventOccurrenceMatch;
  exactly(count: number): EventOccurrenceMatch;
}

/** Matches one managed event and exposes occurrence quantifiers; event counts are distinct from numeric value comparisons. */
export type EventMatch<R extends EventOccurrenceView = EventOccurrenceView> = BooleanMatch<
  EventOccurrenceView,
  R,
  "event"
> &
  EventOccurrenceQuantifiers;

const assertionEventOccurrences = new WeakMap<object, LogicalToolOccurrence>();

export type RefinementOf<M> = M extends BooleanMatch<infer _T, infer R, infer _D> ? R : never;
export type RefinementIntersection<M extends readonly unknown[]> = M extends readonly [infer Head, ...infer Tail]
  ? RefinementOf<Head> & RefinementIntersection<Tail>
  : unknown;

interface InternalMatch {
  readonly domain: MatchDomain;
  readonly name: string;
  readonly kind: "boolean" | "score";
  readonly [matchEvaluatorBrand]: (candidate: unknown) => Promise<unknown>;
  /** Key-enumeration boundary: the private witness capability is observed by presence. */
  readonly [positiveWitnessBrand]?: true;
}

interface CreateBooleanMatchOptions {
  readonly positiveWitness: boolean;
}

function diagnostic(code: string, message: string): MatchDiagnostic {
  return createMatchDiagnostic(code, message);
}

/** Normalize independently retained diagnostic facts at their construction boundary. */
export function createMatchDiagnostic(
  code: string,
  message: string,
  path: readonly MatchPathSegment[] = [],
  expected?: string,
  received?: string,
  reason?: string,
  locator?: MatchDiagnostic["locator"],
  children?: readonly MatchDiagnosticChild[],
  truncation?: MatchDiagnostic["truncation"],
): MatchDiagnostic {
  return {
    code,
    message,
    path,
    expected,
    received,
    reason,
    locator,
    children,
    truncation,
  };
}

function matched<R>(value: R, detail?: MatchDiagnostic): BooleanMatchEvaluation<R> {
  return {
    state: "matched" as const,
    value,
    diagnostic: detail,
    receipt: undefined,
  };
}

function mismatched<R = never>(detail: MatchDiagnostic): BooleanMatchEvaluation<R> {
  return {
    state: "mismatched" as const,
    diagnostic: detail,
    receipt: undefined,
  };
}

function unavailable<R = never>(reason: string, detail: MatchDiagnostic): BooleanMatchEvaluation<R> {
  return {
    state: "unavailable" as const,
    reason,
    diagnostic: detail,
    receipt: undefined,
  };
}

function assertDiagnostic(value: unknown, label: string): asserts value is MatchDiagnostic {
  if (
    !isRecord(value) ||
    typeof value.code !== "string" ||
    typeof value.message !== "string" ||
    !Array.isArray(value.path)
  ) {
    throw new TypeError(`${label} returned an invalid diagnostic`);
  }
}

function assertBooleanEvaluation<R>(value: unknown, label: string): BooleanMatchEvaluation<R> {
  if (!isRecord(value) || typeof value.state !== "string") {
    throw new TypeError(`${label} returned an invalid boolean matcher result`);
  }

  if (value.state === "matched") {
    if (!("value" in value)) throw new TypeError(`${label} returned a matched result without the original candidate`);
    return value as BooleanMatchEvaluation<R>;
  }

  if (value.state === "mismatched") {
    assertDiagnostic(value.diagnostic, label);
    return value as BooleanMatchEvaluation<R>;
  }

  if (value.state === "unavailable") {
    if (typeof value.reason !== "string" || value.reason.length === 0) {
      throw new TypeError(`${label} returned unavailable without a reason`);
    }
    assertDiagnostic(value.diagnostic, label);
    return value as BooleanMatchEvaluation<R>;
  }

  throw new TypeError(`${label} returned an unknown matcher state`);
}

function internalMatchOf(value: unknown, label: string): InternalMatch {
  if (!isRecord(value) || !matchBrands.has(value)) {
    throw new TypeError(`${label} must be a Match created by niceeval/expect`);
  }
  const match = value as unknown as InternalMatch;
  if (
    (match.domain !== "value" && match.domain !== "tool" && match.domain !== "event") ||
    (match.kind !== "boolean" && match.kind !== "score") ||
    typeof match.name !== "string" ||
    typeof match[matchEvaluatorBrand] !== "function"
  ) {
    throw new TypeError(`${label} must be a Match created by niceeval/expect`);
  }
  return match;
}

/** @internal Runtime brand guard used by the context overload dispatcher. */
export function isManagedMatch(value: unknown): boolean {
  return isRecord(value) && matchBrands.has(value);
}

/** @internal Reject Match-shaped raw subjects instead of silently treating them as ordinary values. */
export function looksLikeMatch(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    (value.domain === "value" || value.domain === "tool" || value.domain === "event") &&
    (value.kind === "boolean" || value.kind === "score") &&
    typeof value.name === "string"
  );
}

/** @internal Returns the durable numeric identity of a managed matcher, when present. */
export function numericComparisonOf(value: unknown): NumericComparison | undefined {
  return isRecord(value) ? numericComparisons.get(value) : undefined;
}

/** @internal Nominal guard backed by the private managed-match registry. */
export function isNumericComparisonMatch(value: unknown): value is NumericComparisonMatch {
  return numericComparisonOf(value) !== undefined;
}

/** @internal The value-side consumer accepts only a real, value-domain Match. */
export function assertManagedValueMatch(
  value: unknown,
  label = "match",
): BooleanMatch<unknown, unknown, "value"> | ScoreMatch<unknown> {
  const match = internalMatchOf(value, label);
  if (match.domain !== "value") throw new TypeError(`${label} must be a value-domain Match`);
  return value as BooleanMatch<unknown, unknown, "value"> | ScoreMatch<unknown>;
}

function assertBooleanMatch(value: unknown, label: string, domain?: MatchDomain): InternalMatch {
  const match = internalMatchOf(value, label);
  if (match.kind !== "boolean") throw new TypeError(`${label} must be a BooleanMatch`);
  if (domain !== undefined && match.domain !== domain) {
    throw new TypeError(`${label} must have ${domain} domain, received ${match.domain}`);
  }
  return match;
}

function createBooleanMatch<T, R extends T, D extends MatchDomain>(
  domain: D,
  name: string,
  evaluate: (candidate: T) => BooleanMatchEvaluation<R> | Promise<BooleanMatchEvaluation<R>>,
  options: CreateBooleanMatchOptions = { positiveWitness: false },
): BooleanMatchForDomain<T, R, D> {
  let match: BooleanMatchForDomain<T, R, D>;
  const result = {
    domain,
    name,
    kind: "boolean" as const,
    [matchInputBrand]: (_candidate: T) => undefined,
    [matchRefinementBrand]: () => undefined as unknown as R,
    [matchEvaluatorBrand]: async (candidate: T) => evaluate(candidate),
    ...(options.positiveWitness === true ? { [positiveWitnessBrand]: true as const } : {}),
    ...(domain === "tool" || domain === "event"
      ? {
          atLeast: (count: number) =>
            quantifiedOccurrenceMatch(match as unknown as ToolMatch | EventMatch, "at-least", count),
          lessThan: (count: number) =>
            quantifiedOccurrenceMatch(match as unknown as ToolMatch | EventMatch, "less-than", count),
          atMost: (count: number) =>
            quantifiedOccurrenceMatch(match as unknown as ToolMatch | EventMatch, "at-most", count),
          greaterThan: (count: number) =>
            quantifiedOccurrenceMatch(match as unknown as ToolMatch | EventMatch, "greater-than", count),
          exactly: (count: number) =>
            quantifiedOccurrenceMatch(match as unknown as ToolMatch | EventMatch, "exact", count),
        }
      : {}),
  };
  match = Object.freeze(result) as BooleanMatchForDomain<T, R, D>;
  matchBrands.add(match);
  return match;
}

function numericDiagnostic(
  comparison: NumericComparison,
  material: NumericMaterial<Unit | undefined>,
  code: string,
  message: string,
): MatchDiagnostic {
  return createMatchDiagnostic(
    code,
    message,
    [],
    `${comparison.comparator} ${formatNumericUnit(comparison.threshold, comparison.unit)}${comparison.comparator === "between" ? ` … ${formatNumericUnit(comparison.upperThreshold, comparison.unit)}` : ""}`,
    material.state === "unavailable" ? material.reason : formatNumericUnit(material.value, material.unit),
    material.state === "unavailable" ? material.reason : undefined,
  );
}

function compareExact(value: number, comparison: NumericComparison): boolean {
  switch (comparison.comparator) {
    case "less-than":
      return value < comparison.threshold;
    case "at-most":
      return value <= comparison.threshold;
    case "greater-than":
      return value > comparison.threshold;
    case "at-least":
      return value >= comparison.threshold;
    case "between":
      return value >= comparison.threshold && value <= comparison.upperThreshold;
  }
}

/**
 * The sole numeric comparison evaluator. A lower bound can only decide a
 * monotone result; all other partial observations remain unavailable.
 */
export function evaluateNumericComparison(
  material: NumericMaterial<Unit | undefined>,
  comparison: NumericComparison,
): BooleanMatchEvaluation<number> {
  if (material.state === "unavailable") {
    return unavailable(
      material.reason,
      numericDiagnostic(comparison, material, "numeric-value-unavailable", "the numeric value is unavailable"),
    );
  }
  if (material.unit !== comparison.unit) {
    return unavailable(
      "numeric-unit-mismatch",
      numericDiagnostic(
        comparison,
        material,
        "numeric-unit-mismatch",
        `numeric units differ: ${material.unit ?? "unitless"} and ${comparison.unit ?? "unitless"}`,
      ),
    );
  }
  if (!Number.isFinite(material.value)) {
    const unavailableMaterial = {
      state: "unavailable" as const,
      reason: "non-finite-number",
      unit: undefined,
      provenance: undefined,
    };
    return unavailable(
      unavailableMaterial.reason,
      numericDiagnostic(comparison, unavailableMaterial, "numeric-value-non-finite", "the numeric value is not finite"),
    );
  }
  if (material.state === "exact") {
    return compareExact(material.value, comparison)
      ? matched(material.value)
      : mismatched(
          numericDiagnostic(comparison, material, "numeric-comparison-failed", "the numeric comparison did not match"),
        );
  }

  function lowerBoundDecision(value: number): "matched" | "mismatched" | undefined {
    switch (comparison.comparator) {
      case "between":
        if (value > comparison.upperThreshold) return "mismatched";
        return undefined;
      case "at-most":
        if (value > comparison.threshold) return "mismatched";
        return undefined;
      case "less-than":
        if (value >= comparison.threshold) return "mismatched";
        return undefined;
      case "at-least":
        if (value >= comparison.threshold) return "matched";
        return undefined;
      case "greater-than":
        if (value > comparison.threshold) return "matched";
        return undefined;
    }
    const exhaustive: never = comparison;
    return exhaustive;
  }
  const decided = lowerBoundDecision(material.value);
  if (decided === "matched") return matched(material.value);
  if (decided === "mismatched") {
    return mismatched(
      numericDiagnostic(
        comparison,
        material,
        "numeric-lower-bound-exceeded",
        "the known lower bound decides the numeric comparison",
      ),
    );
  }
  return unavailable(
    "partial-numeric-material",
    numericDiagnostic(
      comparison,
      material,
      "numeric-lower-bound-inconclusive",
      "the known lower bound cannot decide the numeric comparison",
    ),
  );
}

function numericMatch<U extends Unit | undefined>(
  comparator: NumericComparator,
  input: number | Quantity,
  upper?: number | Quantity,
): NumericComparisonMatch<U> {
  const threshold = isQuantity(input) ? input.value : input;
  const unit = isQuantity(input) ? input.unit : undefined;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)) {
    throw new TypeError(`${comparator} threshold must be a finite number`);
  }
  const upperThreshold = isQuantity(upper) ? upper.value : upper;
  let comparison: NumericComparison;
  if (comparator === "between") {
    if ((isQuantity(upper) ? upper.unit : undefined) !== unit)
      throw new TypeError("between() bounds must have the same unit.");
    if (typeof upperThreshold !== "number" || !Number.isFinite(upperThreshold) || upperThreshold < threshold) {
      throw new RangeError("between() requires finite, ordered inclusive bounds.");
    }
    comparison = { comparator, threshold, upperThreshold, unit };
  } else {
    comparison = { comparator, threshold, unit };
  }
  const match = createBooleanMatch<number | Quantity, number | Quantity, "value">(
    "value",
    `${comparator}(${formatNumericUnit(threshold, unit)}${upperThreshold === undefined ? "" : `, ${formatNumericUnit(upperThreshold, unit)}`})`,
    (candidate) => {
      function candidateMaterial(): NumericMaterial<Unit | undefined> {
        if (isQuantity(candidate))
          return {
            state: "exact" as const,
            value: candidate.value,
            unit: candidate.unit,
            provenance: undefined,
          };
        if (typeof candidate === "number" && Number.isFinite(candidate))
          return {
            state: "exact",
            value: candidate,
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
      const result = evaluateNumericComparison(candidateMaterial(), comparison);
      return result.state === "matched" ? matched(candidate) : result;
    },
  ) as unknown as NumericComparisonMatch<U>;
  numericComparisons.set(match, comparison);
  return match;
}

/** Checks a strict numeric upper threshold. Use atMost when equality should pass, and match the candidate's unit. */
export function lessThan<U extends Unit>(threshold: Quantity<U>): NumericComparisonMatch<U>;
/** Checks a strict numeric upper threshold. Use atMost when equality should pass, and match the candidate's unit. */
export function lessThan(threshold: number): NumericComparisonMatch;
/** Checks a strict numeric upper threshold. Use atMost when equality should pass, and match the candidate's unit. */
export function lessThan(threshold: number | Quantity): NumericComparisonMatch<any> {
  return numericMatch("less-than", threshold);
}

/** Checks an inclusive numeric upper threshold. A lower-bound observation cannot prove an upper bound without sufficient evidence. */
export function atMost<U extends Unit>(threshold: Quantity<U>): NumericComparisonMatch<U>;
/** Checks an inclusive numeric upper threshold. A lower-bound observation cannot prove an upper bound without sufficient evidence. */
export function atMost(threshold: number): NumericComparisonMatch;
/** Checks an inclusive numeric upper threshold. A lower-bound observation cannot prove an upper bound without sufficient evidence. */
export function atMost(threshold: number | Quantity): NumericComparisonMatch<any> {
  return numericMatch("at-most", threshold);
}

/** Checks a strict numeric lower threshold. Use atLeast when equality should pass, and match the candidate's unit. */
export function greaterThan<U extends Unit>(threshold: Quantity<U>): NumericComparisonMatch<U>;
/** Checks a strict numeric lower threshold. Use atLeast when equality should pass, and match the candidate's unit. */
export function greaterThan(threshold: number): NumericComparisonMatch;
/** Checks a strict numeric lower threshold. Use atLeast when equality should pass, and match the candidate's unit. */
export function greaterThan(threshold: number | Quantity): NumericComparisonMatch<any> {
  return numericMatch("greater-than", threshold);
}

/** Checks an inclusive numeric lower threshold. Quantity thresholds must use the candidate's unit; invalid thresholds throw at definition time. */
export function atLeast<U extends Unit>(threshold: Quantity<U>): NumericComparisonMatch<U>;
/** Checks an inclusive numeric lower threshold. Quantity thresholds must use the candidate's unit; invalid thresholds throw at definition time. */
export function atLeast(threshold: number): NumericComparisonMatch;
/** Checks an inclusive numeric lower threshold. Quantity thresholds must use the candidate's unit; invalid thresholds throw at definition time. */
export function atLeast(threshold: number | Quantity): NumericComparisonMatch<any> {
  return numericMatch("at-least", threshold);
}

/** Match a value inside inclusive bounds with the same unit. */
export function between<U extends Unit>(minimum: Quantity<U>, maximum: Quantity<NoInfer<U>>): NumericComparisonMatch<U>;
export function between(minimum: number, maximum: number): NumericComparisonMatch;
export function between(minimum: number | Quantity, maximum: number | Quantity): NumericComparisonMatch<any> {
  return numericMatch("between", minimum, maximum);
}

function createScoreMatch<T>(name: string, evaluate: (candidate: T) => number | Promise<number>): ScoreMatch<T> {
  const result = {
    domain: "value" as const,
    name,
    kind: "score" as const,
    [matchInputBrand]: (_candidate: T) => undefined,
    [matchEvaluatorBrand]: async (candidate: T) => evaluate(candidate),
  };
  const match = Object.freeze(result) as ScoreMatch<T>;
  matchBrands.add(match);
  scoreEvaluators.set(match, (candidate) =>
    Effect.tryPromise({
      try: () => Promise.resolve(evaluate(candidate as T)),
      catch: (cause) => cause,
    }),
  );
  return match;
}

function freezeEventPosition(turnOrdinal: number, eventOrdinal: number): AssertionEventPosition {
  return Object.freeze({ turnOrdinal, eventOrdinal }) as AssertionEventPosition;
}

/** @internal Project a raw message into the closed assertion-event surface. */
export function makeAssertionMessageEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly role: "assistant" | "user";
  readonly text: string;
}): Extract<AssertionEvent, { readonly type: "message" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "message" as const,
    role: input.role,
    text: input.text,
  });
}

/** @internal Project a correlated tool lifecycle row without exposing raw adapter fields. */
export function makeAssertionToolEvent(
  input: {
    readonly eventId: string;
    readonly toolOccurrenceId: string;
    readonly turnOrdinal: number;
    readonly eventOrdinal: number;
    readonly occurrence: LogicalToolOccurrence;
  } & (
    | { readonly type: "operation.started" }
    | { readonly type: "operation.finished"; readonly status: "completed" | "failed" | "rejected" | "cancelled" }
  ),
): Extract<AssertionEvent, { readonly type: "operation.started" | "operation.finished" }> {
  const base = {
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    tool: Object.freeze({
      id: input.toolOccurrenceId as ToolOccurrenceIdentity,
      name: input.occurrence.name.canonical ?? input.occurrence.name.original,
    }),
  };
  const event =
    input.type === "operation.started"
      ? Object.freeze({ ...base, type: "operation.started" as const })
      : Object.freeze({
          ...base,
          type: "operation.finished" as const,
          status: input.status,
        });
  assertionEventOccurrences.set(event, input.occurrence);
  return event;
}

/** @internal Project a raw skill-load event into the closed assertion-event surface. */
export function makeAssertionSkillEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly skill: string;
}): Extract<AssertionEvent, { readonly type: "skill.loaded" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "skill.loaded" as const,
    skill: input.skill,
  });
}

/** @internal Project a raw context-injection event into the closed assertion-event surface. */
export function makeAssertionContextInjectedEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly text: string;
  readonly source?: string | undefined;
}): Extract<AssertionEvent, { readonly type: "context.injected" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "context.injected" as const,
    text: input.text,
    ...(input.source === undefined ? {} : { source: input.source }),
  });
}

/** @internal Project a raw compaction event into the closed assertion-event surface. */
export function makeAssertionCompactionEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly reason?: string | undefined;
}): Extract<AssertionEvent, { readonly type: "compaction" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "compaction" as const,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  });
}

/** @internal Project a raw subagent event into the closed assertion-event surface. */
export function makeAssertionSubagentEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly name: string;
  readonly state: "started" | "completed" | "failed";
}): Extract<AssertionEvent, { readonly type: "subagent" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "subagent" as const,
    name: input.name,
    state: input.state,
  });
}

/** @internal Project a raw input-request event into the closed assertion-event surface. */
export function makeAssertionInputRequestedEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly prompt?: string | undefined;
  readonly action?: string | undefined;
}): Extract<AssertionEvent, { readonly type: "input.requested" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "input.requested" as const,
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.action === undefined ? {} : { action: input.action }),
  });
}

/** @internal Project a raw error event into the closed assertion-event surface. */
export function makeAssertionErrorEvent(input: {
  readonly eventId: string;
  readonly turnOrdinal: number;
  readonly eventOrdinal: number;
  readonly message: string;
}): Extract<AssertionEvent, { readonly type: "error" }> {
  return Object.freeze({
    id: input.eventId as AssertionEventIdentity,
    position: freezeEventPosition(input.turnOrdinal, input.eventOrdinal),
    type: "error" as const,
    message: input.message,
  });
}

/** @internal Retrieve the correlated occurrence for eventMatch(tool). */
export function assertionEventOccurrence(event: EventOccurrenceView): LogicalToolOccurrence | undefined {
  return assertionEventOccurrences.get(event);
}

/** 供 Assertion runtime / scope owner 消费 BooleanMatch；普通作者面不会导出此 evaluator。 */
export async function evaluateBooleanMatch<T, R extends T, D extends MatchDomain>(
  match: BooleanMatch<T, R, D>,
  candidate: T,
): Promise<BooleanMatchEvaluation<R>> {
  const internal = assertBooleanMatch(match, "match");
  const result = await internal[matchEvaluatorBrand](candidate);
  return assertBooleanEvaluation<R>(result, `matcher ${internal.name}`);
}

/** 供 Assertion runtime 消费 ScoreMatch。范围非法是 evaluator defect，绝不 clamp。 */
export function evaluateScoreMatch<T>(match: ScoreMatch<T>, candidate: T): Effect.Effect<number, unknown> {
  const internal = internalMatchOf(match, "match");
  if (internal.kind !== "score" || internal.domain !== "value") {
    throw new TypeError("match must be a value-domain ScoreMatch");
  }
  const evaluate = scoreEvaluators.get(match);
  if (evaluate === undefined) throw new TypeError("match must be a managed ScoreMatch");
  return evaluate(candidate).pipe(
    Effect.map((score) => {
      if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
        throw new TypeError(`matcher ${internal.name} returned a score outside finite [0, 1]`);
      }
      return score;
    }),
  );
}

function hasPositiveWitnessCapability(match: BooleanMatch<unknown, unknown, "value">): boolean {
  return (internalMatchOf(match, "input matcher") as InternalMatch)[positiveWitnessBrand] === true;
}

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertPlainOptions(
  value: unknown,
  label: string,
  allowed: readonly string[],
): globalThis.Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError(`${label} must be an options object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${label} does not support option ${JSON.stringify(key)}`);
  }
  return value as globalThis.Record<string, unknown>;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function jsonPreview(value: JsonValue): string {
  const serialized = JSON.stringify(value);
  const characters = Array.from(serialized);
  const limit = assertionRuntimeLimits.displayCodePoints;
  return characters.length <= limit ? serialized : `${characters.slice(0, limit - 1).join("")}…`;
}

function resultChild(result: BooleanMatchEvaluation<unknown>, index: number, label?: string): MatchDiagnosticChild {
  return {
    index,
    label,
    state: result.state,
    diagnostic: result.diagnostic,
  };
}

function combineConjunction<T, R extends T>(
  candidate: T,
  name: string,
  fields: readonly { readonly label: string; readonly result: BooleanMatchEvaluation<unknown> }[],
): BooleanMatchEvaluation<R> {
  const children = fields.map((field, index) => resultChild(field.result, index, field.label));
  const mismatch = fields.find((field) => field.result.state === "mismatched");
  if (mismatch !== undefined) {
    return mismatched(
      createMatchDiagnostic(
        "all-of-mismatch",
        `${name} had a definite mismatch`,
        [],
        "all matcher fields matched",
        undefined,
        undefined,
        undefined,
        children,
      ),
    );
  }

  const missing = fields.find((field) => field.result.state === "unavailable");
  if (missing !== undefined) {
    const reason = (missing.result as Extract<BooleanMatchEvaluation<unknown>, { readonly state: "unavailable" }>)
      .reason;
    return unavailable(
      reason,
      createMatchDiagnostic(
        "all-of-unavailable",
        `${name} could not be decided from available evidence`,
        [],
        "all matcher fields matched",
        undefined,
        reason,
        undefined,
        children,
      ),
    );
  }

  return matched(
    candidate as R,
    createMatchDiagnostic(
      "all-of-match",
      `${name} matched all fields`,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      children,
    ),
  );
}

async function evaluateFields(
  fields: readonly {
    readonly label: string;
    readonly evaluate: () => Promise<BooleanMatchEvaluation<unknown>>;
  }[],
): Promise<readonly { readonly label: string; readonly result: BooleanMatchEvaluation<unknown> }[]> {
  const results: { label: string; result: BooleanMatchEvaluation<unknown> }[] = [];
  let hasDefect = false;
  let firstDefect: unknown;

  // 不短路：组合的结构化诊断必须保留每个 child；defect 在所有可执行 child 完成后原样抛出。
  for (const field of fields) {
    try {
      results.push({ label: field.label, result: await field.evaluate() });
    } catch (error) {
      if (!hasDefect) {
        hasDefect = true;
        firstDefect = error;
      }
    }
  }

  if (hasDefect) throw firstDefect;
  return results;
}

function booleanCompositionName(operator: "and" | "or", matches: readonly { readonly name: string }[]): string {
  return `${operator}(${matches.map((match) => match.name).join(", ")})`;
}

function assertComposableMatches(
  first: unknown,
  rest: readonly unknown[],
  operator: "and" | "or",
): { readonly domain: MatchDomain; readonly matches: readonly BooleanMatch<unknown, unknown, MatchDomain>[] } {
  if (rest.length === 0) throw new TypeError(`${operator}() requires at least two BooleanMatch values`);
  const firstInternal = assertBooleanMatch(first, `${operator}() first argument`);
  const matches: BooleanMatch<unknown, unknown, MatchDomain>[] = [first as BooleanMatch<unknown, unknown, MatchDomain>];
  for (const [index, match] of rest.entries()) {
    const internal = assertBooleanMatch(match, `${operator}() argument ${index + 2}`);
    if (internal.domain !== firstInternal.domain) {
      throw new TypeError(
        `${operator}() cannot combine ${firstInternal.domain}-domain and ${internal.domain}-domain matchers`,
      );
    }
    matches.push(match as BooleanMatch<unknown, unknown, MatchDomain>);
  }
  return { domain: firstInternal.domain, matches };
}

/** Requires every Boolean Match to hold for the same candidate. All operands must belong to the same domain. */
export function and<
  T,
  R extends T,
  D extends MatchDomain,
  const Rest extends readonly [
    Match<NoInfer<T>, NoInfer<D>> & { readonly kind: "boolean" },
    ...(Match<NoInfer<T>, NoInfer<D>> & { readonly kind: "boolean" })[],
  ],
>(first: BooleanMatch<T, R, D>, ...rest: Rest): BooleanMatchForDomain<T, T & R & RefinementIntersection<Rest>, D>;
/** Requires every Boolean Match to hold for the same candidate. All operands must belong to the same domain. */
export function and(
  first: BooleanMatch<unknown, unknown, MatchDomain>,
  ...rest: readonly BooleanMatch<unknown, unknown, MatchDomain>[]
): BooleanMatch<unknown, unknown, MatchDomain> {
  const composition = assertComposableMatches(first, rest, "and");
  const name = booleanCompositionName("and", composition.matches);
  return createBooleanMatch(composition.domain, name, async (candidate: unknown) => {
    const fields = await evaluateFields(
      composition.matches.map((match, index) => ({
        label: match.name || `matcher ${index}`,
        evaluate: () => evaluateBooleanMatch(match, candidate),
      })),
    );
    return combineConjunction(candidate, name, fields);
  });
}

/** Accepts a candidate when any Boolean Match holds. All operands must belong to the same domain, and unknown evidence is not a definite mismatch. */
export function or<
  T,
  R extends T,
  D extends MatchDomain,
  const Rest extends readonly [
    Match<NoInfer<T>, NoInfer<D>> & { readonly kind: "boolean" },
    ...(Match<NoInfer<T>, NoInfer<D>> & { readonly kind: "boolean" })[],
  ],
>(first: BooleanMatch<T, R, D>, ...rest: Rest): BooleanMatchForDomain<T, T & (R | RefinementOf<Rest[number]>), D>;
/** Accepts a candidate when any Boolean Match holds. All operands must belong to the same domain, and unknown evidence is not a definite mismatch. */
export function or(
  first: BooleanMatch<unknown, unknown, MatchDomain>,
  ...rest: readonly BooleanMatch<unknown, unknown, MatchDomain>[]
): BooleanMatch<unknown, unknown, MatchDomain> {
  const composition = assertComposableMatches(first, rest, "or");
  const name = booleanCompositionName("or", composition.matches);
  return createBooleanMatch(composition.domain, name, async (candidate: unknown) => {
    const fields = await evaluateFields(
      composition.matches.map((match, index) => ({
        label: match.name || `matcher ${index}`,
        evaluate: () => evaluateBooleanMatch(match, candidate),
      })),
    );
    const children = fields.map((field, index) => resultChild(field.result, index, field.label));
    if (fields.some((field) => field.result.state === "matched")) {
      return matched(
        candidate,
        createMatchDiagnostic(
          "any-of-match",
          `${name} matched at least one child`,
          [],
          undefined,
          undefined,
          undefined,
          undefined,
          children,
        ),
      );
    }

    const missing = fields.find((field) => field.result.state === "unavailable");
    if (missing !== undefined) {
      const reason = (missing.result as Extract<BooleanMatchEvaluation<unknown>, { readonly state: "unavailable" }>)
        .reason;
      return unavailable(
        reason,
        createMatchDiagnostic(
          "any-of-unavailable",
          `${name} had no definite match and incomplete evidence`,
          [],
          "at least one matcher matched",
          undefined,
          reason,
          undefined,
          children,
        ),
      );
    }

    return mismatched(
      createMatchDiagnostic(
        "any-of-mismatch",
        `${name} had no matching child`,
        [],
        "at least one matcher matched",
        undefined,
        undefined,
        undefined,
        children,
      ),
    );
  });
}

/** Negates a Boolean Match within its domain. Unavailable evidence remains unavailable rather than becoming a successful negation. */
export function not<T, R extends T>(match: BooleanMatch<T, R, "value">): BooleanMatch<T, T, "value"> {
  assertBooleanMatch(match, "not() argument", "value");
  return createBooleanMatch("value", `not(${match.name})`, async (candidate) => {
    const result = await evaluateBooleanMatch(match, candidate);
    if (result.state === "matched") {
      return mismatched(
        createMatchDiagnostic(
          "not-mismatch",
          `not(${match.name}) failed because its child matched`,
          [],
          `not ${match.name}`,
          undefined,
          undefined,
          undefined,
          [resultChild(result, 0, match.name)],
        ),
      );
    }
    if (result.state === "mismatched") {
      return matched(
        candidate,
        createMatchDiagnostic(
          "not-match",
          `not(${match.name}) matched`,
          [],
          undefined,
          undefined,
          undefined,
          undefined,
          [resultChild(result, 0, match.name)],
        ),
      );
    }
    return unavailable(
      result.reason,
      createMatchDiagnostic(
        "not-unavailable",
        `not(${match.name}) could not decide its child`,
        [],
        `not ${match.name}`,
        undefined,
        result.reason,
        undefined,
        [resultChild(result, 0, match.name)],
      ),
    );
  });
}

/** Controls text normalization before matching; comment stripping is opt-in and changes the text being compared. */
export interface TextMatchOptions {
  readonly stripComments?: boolean | undefined;
}

function normalizeTextOptions(value: unknown, label: string): Readonly<TextMatchOptions> {
  const options = assertPlainOptions(value, label, ["stripComments"]);
  if (options.stripComments !== undefined && typeof options.stripComments !== "boolean") {
    throw new TypeError(`${label}.stripComments must be a boolean`);
  }
  return options as TextMatchOptions;
}

function textCandidate(value: unknown, options: TextMatchOptions): string | undefined {
  if (typeof value !== "string") return undefined;
  return options.stripComments === true ? stripComments(value) : value;
}

// @concord-code
// @concord-implements docs/feature/assertions/library/value-assertions.md
// @concord-implements docs/feature/eval/use-case/first-single-turn.md

/** Checks that text contains a substring. Comment stripping is opt-in, and an empty expected string is rejected. */
export function includes(text: string, options?: TextMatchOptions): BooleanMatch<string, string> {
  assertNonEmptyString(text, "includes() text");
  const normalizedOptions = normalizeTextOptions(options, "includes() options");
  const name = `includes(${quoted(text)})`;
  return createBooleanMatch("value", name, (value) => {
    const candidate = textCandidate(value, normalizedOptions);
    if (candidate === undefined) {
      return mismatched(
        createMatchDiagnostic("text-candidate-type", `${name} only accepts string candidates`, [], "string"),
      );
    }
    if (candidate.includes(text)) {
      return matched(
        value,
        createMatchDiagnostic("text-includes-match", `${name} found the literal text`, [], quoted(text)),
      );
    }
    return mismatched(
      createMatchDiagnostic("text-includes-mismatch", `${name} did not find the literal text`, [], quoted(text)),
    );
  });
}

/** Checks text against a regular expression. Each evaluation starts with a fresh cursor and leaves the supplied expression unchanged. */
export function pattern(expression: RegExp, options?: TextMatchOptions): BooleanMatch<string, string> {
  if (!(expression instanceof RegExp)) throw new TypeError("pattern() expression must be a RegExp");
  const normalizedOptions = normalizeTextOptions(options, "pattern() options");
  const name = `pattern(${expression.toString()})`;
  return createBooleanMatch("value", name, (value) => {
    const candidate = textCandidate(value, normalizedOptions);
    if (candidate === undefined) {
      return mismatched(
        createMatchDiagnostic("text-candidate-type", `${name} only accepts string candidates`, [], "string"),
      );
    }

    // 新 clone 的 lastIndex 从零开始，既满足 g/y 每次独立求值，也完全不修改作者实例。
    const isolatedExpression = new RegExp(expression.source, expression.flags);
    isolatedExpression.lastIndex = 0;
    if (isolatedExpression.test(candidate)) {
      return matched(value, createMatchDiagnostic("pattern-match", `${name} matched`, [], expression.toString()));
    }
    return mismatched(createMatchDiagnostic("pattern-mismatch", `${name} did not match`, [], expression.toString()));
  });
}

function optionalLabel(label: string | undefined, factory: string): string {
  if (label !== undefined && typeof label !== "string") throw new TypeError(`${factory}() label must be a string`);
  return label === undefined || label.length === 0 ? `${factory}()` : `${factory}(${label})`;
}

/** 非 null / undefined 的 value matcher；泛型调用可保留原 candidate 的非空收窄。 */
export function isDefined(label?: string): BooleanMatch<unknown, {}>;
export function isDefined<T>(label?: string): BooleanMatch<T, Exclude<T, null | undefined>>;
export function isDefined<T = unknown>(label?: string): BooleanMatch<T, Exclude<T, null | undefined>> {
  const name = optionalLabel(label, "isDefined");
  return createBooleanMatch("value", name, (value) => {
    if (value !== null && value !== undefined) {
      return matched(
        value as Exclude<T, null | undefined>,
        createMatchDiagnostic("defined-match", `${name} matched`, [], "defined"),
      );
    }
    return mismatched(createMatchDiagnostic("defined-mismatch", `${name} did not match`, [], "defined"));
  });
}

/** CommandResult-like candidate 的 exitCode === 0 matcher；不读取 stdout / stderr。 */
export function commandSucceeded<T = unknown>(): BooleanMatch<T, T & { readonly exitCode: 0 }> {
  const name = "commandSucceeded()";
  return createBooleanMatch("value", name, (value) => {
    if (value !== null && typeof value === "object" && (value as { readonly exitCode?: unknown }).exitCode === 0) {
      return matched(
        value as T & { readonly exitCode: 0 },
        createMatchDiagnostic("command-succeeded", `${name} matched`, [], "exit 0"),
      );
    }
    return mismatched(createMatchDiagnostic("command-failed", `${name} did not match`, [], "exit 0"));
  });
}

/** 小而稳定的深相等：基本值、NaN、Array、Date 与 enumerable object properties。 */
export function deepEqual(a: unknown, b: unknown): boolean {
  return deepEqualInner(a, b, new Map<object, object>());
}

function deepEqualInner(a: unknown, b: unknown, seen: Map<object, object>): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Date || b instanceof Date)
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();

  const seenB = seen.get(a);
  if (seenB !== undefined) return seenB === b;
  seen.set(a, b);

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) return false;
  if (aIsArray && bIsArray) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqualInner(a[index], b[index], seen)) return false;
    }
    return true;
  }

  const aObject = a as globalThis.Record<string, unknown>;
  const bObject = b as globalThis.Record<string, unknown>;
  const aKeys = Object.keys(aObject);
  const bKeys = Object.keys(bObject);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObject, key) || !deepEqualInner(aObject[key], bObject[key], seen)) {
      return false;
    }
  }
  return true;
}

const equalityOperands = new WeakMap<MatchDiagnostic, { readonly expected: unknown; readonly received: unknown }>();

/** @internal Raw operands are available only to the Assertion evidence producer. */
export function equalityOperandsOf(detail: MatchDiagnostic) {
  return equalityOperands.get(detail);
}

/** Checks deep value equality against the supplied reference. It compares structure rather than object identity. */
export function equals<const T>(expected: T): BooleanMatch<unknown, T> {
  const name = "equals(value)";
  return createBooleanMatch<unknown, T, "value">("value", name, (candidate) => {
    if (deepEqual(candidate, expected)) return matched(expected, diagnostic("equals-match", `${name} matched`));
    const detail = diagnostic("equals-mismatch", `${name} did not match`);
    equalityOperands.set(detail, { expected, received: candidate });
    return mismatched(detail);
  });
}

function isStandardSchema(value: unknown): value is StandardSchema {
  if (!isRecord(value)) return false;
  const standard = value["~standard"];
  return isRecord(standard) && typeof standard.validate === "function";
}

function standardIssuePath(value: unknown, label: string): readonly MatchPathSegment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} returned a schema issue with an invalid path`);
  return value.map((segment) => {
    const key = isRecord(segment) && "key" in segment ? segment.key : segment;
    if (typeof key === "string" || typeof key === "number") return key;
    if (typeof key === "symbol") return String(key);
    throw new TypeError(`${label} returned a schema issue with an invalid path segment`);
  });
}

/** Validates a value using Standard Schema v1. Refinement preserves the original candidate and ignores schema transforms. */
export function matches<S extends StandardSchema>(
  schema: S,
): BooleanMatch<unknown, StandardSchema.InferInput<S>, "value"> {
  if (!isStandardSchema(schema)) throw new TypeError("matches() schema must implement Standard Schema v1");
  const name = "matches(schema)";
  return createBooleanMatch("value", name, async (candidate) => {
    const result = await schema["~standard"].validate(candidate);
    if (!isRecord(result)) throw new TypeError(`${name} schema returned an invalid result`);

    if (result.issues === undefined) {
      // Standard Schema output (including transforms) is intentionally ignored: Match refines the original candidate.
      return matched(
        candidate as StandardSchema.InferInput<S>,
        diagnostic("schema-match", `${name} validated the original candidate`),
      );
    }
    if (!Array.isArray(result.issues)) throw new TypeError(`${name} schema returned invalid issues`);

    const children = result.issues.map((issue, index) => {
      if (!isRecord(issue) || typeof issue.message !== "string") {
        throw new TypeError(`${name} schema returned an invalid issue`);
      }
      const path = standardIssuePath(issue.path, name);
      return {
        index,
        state: "mismatched" as const,
        label: undefined,
        diagnostic: createMatchDiagnostic("schema-issue", issue.message, path),
      };
    });
    return mismatched(
      createMatchDiagnostic(
        "schema-mismatch",
        `${name} rejected the candidate`,
        [],
        "Standard Schema validation success",
        undefined,
        undefined,
        undefined,
        children,
      ),
    );
  });
}

/**
 * 旧 context 接线还会调用这一个内部 helper。它不再接受 Zod-style fallback；新的公共 matches()
 * 使用上面的严格 Standard Schema 入口，异常则由 evaluator 作为 defect 处理。
 */
export async function validateSchema(value: unknown, schema: unknown): Promise<boolean> {
  if (!isStandardSchema(schema)) return false;
  try {
    const result = await schema["~standard"].validate(value);
    return isRecord(result) && result.issues === undefined;
  } catch {
    return false;
  }
}

/** Wraps a named synchronous or asynchronous Boolean predicate as a value Match. Return `{ state: "unavailable", reason }` when evidence is unknown rather than returning false. */
export function satisfies<T, R extends T>(label: string, predicate: (value: T) => value is R): BooleanMatch<T, R>;
/** Wraps a named synchronous or asynchronous Boolean predicate as a value Match. Return `{ state: "unavailable", reason }` when evidence is unknown rather than returning false. */
export function satisfies<T>(
  label: string,
  predicate: (
    value: T,
  ) =>
    | boolean
    | { readonly state: "unavailable"; readonly reason: string }
    | Promise<boolean | { readonly state: "unavailable"; readonly reason: string }>,
): BooleanMatch<T, T>;
// @concord-code
// @concord-implements docs/feature/assertions/library/value-assertions.md

/** Wraps a named synchronous or asynchronous Boolean predicate as a value Match. Return `{ state: "unavailable", reason }` when evidence is unknown rather than returning false. */
export function satisfies<T, R extends T = T>(
  label: string,
  predicate: (
    value: T,
  ) =>
    | boolean
    | { readonly state: "unavailable"; readonly reason: string }
    | Promise<boolean | { readonly state: "unavailable"; readonly reason: string }>,
): BooleanMatch<T, R> | BooleanMatch<T, T> {
  assertNonEmptyString(label, "satisfies() label");
  if (typeof predicate !== "function") throw new TypeError("satisfies() predicate must be a function");
  return createBooleanMatch<T, R, "value">("value", `satisfies(${label})`, async (candidate) => {
    const value = await predicate(candidate);
    if (
      typeof value === "object" &&
      value !== null &&
      value.state === "unavailable" &&
      typeof value.reason === "string" &&
      value.reason.trim() !== ""
    ) {
      return unavailable(value.reason, diagnostic("value-unavailable", value.reason));
    }
    if (typeof value !== "boolean") throw new TypeError(`matcher satisfies(${label}) returned a non-boolean result`);
    if (value) return matched(candidate as R, diagnostic("value-match", `satisfies(${label}) matched`));
    return mismatched(diagnostic("value-mismatch", `satisfies(${label}) did not match`));
  });
}

/** Defines a reusable finite [0,1] measurement, optionally using managed LLM primitives. Apply thresholds through the assertion handle, not inside Match configuration. */
export function defineScoreMatch<T, E = ScoreMatchLlmFailure>(spec: ManagedScoreMatchOptions<T, E>): ScoreMatch<T>;
/** Defines a reusable finite [0,1] measurement, optionally using managed LLM primitives. Apply thresholds through the assertion handle, not inside Match configuration. */
export function defineScoreMatch<T>(spec: {
  readonly name: string;
  readonly score: (value: T) => number | Promise<number>;
  // Without these, a variable of type `{}` passed as `llm` selects this overload and types the context as any.
  readonly version?: undefined;
  readonly config?: undefined;
  readonly llm?: undefined;
}): ScoreMatch<T>;
/** Defines a reusable finite [0,1] measurement, optionally using managed LLM primitives. Apply thresholds through the assertion handle, not inside Match configuration. */
export function defineScoreMatch<T, E = ScoreMatchLlmFailure>(
  spec:
    | ManagedScoreMatchOptions<T, E>
    | {
        readonly name: string;
        readonly score: (value: T) => number | Promise<number>;
      },
): ScoreMatch<T> {
  return defineScoreMatchWithDefaultCallBudget(spec, true);
}

/** @internal Faithfulness can opt out of the common default call budget. */
export function defineScoreMatchWithDefaultCallBudget<T, E>(
  spec:
    | ManagedScoreMatchOptions<T, E>
    | { readonly name: string; readonly score: (value: T) => number | Promise<number> },
  hasDefaultCallBudget: boolean,
): ScoreMatch<T> {
  const input = exactScoreMatchOptions(spec);
  assertNonEmptyString(input.name, "defineScoreMatch() spec.name");
  if (typeof input.score !== "function") throw new TypeError("defineScoreMatch() spec.score must be a function");
  const managed = Object.hasOwn(input, "llm");
  const match = createScoreMatch<T>(input.name, async (candidate) => {
    if (managed) throw new TypeError("managed ScoreMatch must be evaluated by the Assertion runtime");
    const score = await (input.score as (value: T) => number | Promise<number>)(candidate);
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
      throw new TypeError(`matcher ${input.name} returned a score outside finite [0, 1]`);
    }
    return score;
  });
  if (managed) {
    assertNonEmptyString(input.version, "defineScoreMatch() spec.version");
    if (!Object.hasOwn(input, "config")) throw new TypeError("defineScoreMatch() managed spec requires config");
    const config = snapshotScoreMatchJson(input.config, "defineScoreMatch() spec.config");
    const llm = exactLlmOptions(input.llm, hasDefaultCallBudget);
    const definition: ManagedScoreMatchDefinition<unknown, unknown> = {
      name: input.name,
      version: input.version,
      config,
      canonicalConfig: canonicalScoreMatchJson(config),
      llm,
      score: input.score as ManagedScoreMatchDefinition<unknown, unknown>["score"],
    };
    managedScoreMatches.set(match, definition);
  }
  return match;
}

function exactScoreMatchOptions(value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError("defineScoreMatch() spec must be an object");
  const managed = Object.hasOwn(value, "llm") || Object.hasOwn(value, "version") || Object.hasOwn(value, "config");
  const allowed = managed ? ["name", "version", "config", "llm", "score"] : ["name", "score"];
  const output: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      throw new TypeError(`defineScoreMatch() spec has unknown option ${String(key)}`);
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`defineScoreMatch() spec.${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  if (!Object.hasOwn(output, "name") || !Object.hasOwn(output, "score")) {
    throw new TypeError("defineScoreMatch() spec requires name and score");
  }
  if (
    managed &&
    (!Object.hasOwn(output, "version") || !Object.hasOwn(output, "config") || !Object.hasOwn(output, "llm"))
  ) {
    throw new TypeError("defineScoreMatch() managed spec requires version, config, and llm");
  }
  return output;
}

/** @internal Shared managed-model budget validation. */
export function exactLlmOptions(value: unknown, hasDefaultCallBudget = true): ManagedScoreMatchDefinition["llm"] {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError("defineScoreMatch() spec.llm must be an object");
  const allowed = ["maxCalls", "maxMaterialBytes"];
  const output: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new TypeError(`defineScoreMatch() spec.llm has unknown option ${String(key)}`);
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor))
      throw new TypeError(`defineScoreMatch() spec.llm.${key} must be an enumerable data property`);
    output[key] = descriptor.value;
  }
  const maxCalls = output.maxCalls ?? (hasDefaultCallBudget ? 4 : undefined);
  const maxMaterialBytes = output.maxMaterialBytes;
  for (const [key, limit] of Object.entries({ maxCalls, maxMaterialBytes })) {
    if (limit !== undefined && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)) {
      throw new TypeError(`defineScoreMatch() spec.llm.${key} must be a positive safe integer`);
    }
  }
  return { maxCalls: maxCalls as number | undefined, maxMaterialBytes: maxMaterialBytes as number | undefined };
}

function snapshotScoreMatchJson(value: unknown, label: string, ancestors = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${label} numbers must be finite`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object" || value === null) throw new TypeError(`${label} must contain only JSON values`);
  if (ancestors.has(value)) throw new TypeError(`${label} cannot contain cycles`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const keys = Reflect.ownKeys(value);
      if (
        keys.some(
          (key) =>
            key !== "length" &&
            !(typeof key === "string" && /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < value.length),
        )
      ) {
        throw new TypeError(`${label} arrays cannot contain custom properties`);
      }
      const output: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !("value" in descriptor) || descriptor.value === undefined)
          throw new TypeError(`${label} arrays cannot contain holes, accessors, or undefined`);
        output.push(snapshotScoreMatchJson(descriptor.value, `${label}[${index}]`, ancestors));
      }
      return Object.freeze(output) as unknown as JsonValue;
    }
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError(`${label} objects must be plain objects`);
    const entries: Array<readonly [string, JsonValue]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new TypeError(`${label} cannot contain symbol keys`);
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable) continue;
      if (!("value" in descriptor) || descriptor.value === undefined)
        throw new TypeError(`${label}.${key} must be a JSON data property`);
      entries.push([key, snapshotScoreMatchJson(descriptor.value, `${label}.${key}`, ancestors)]);
    }
    return Object.freeze(
      Object.fromEntries(
        entries.sort(function compareKeys([left], [right]) {
          if (left < right) return -1;
          if (left > right) return 1;
          return 0;
        }),
      ),
    ) as JsonValue;
  } finally {
    ancestors.delete(value);
  }
}

function canonicalScoreMatchJson(value: JsonValue): string {
  return encodeAssertionSnapshotJson(value, true);
}

interface ReferencePathPattern {
  readonly original: string;
  readonly components: readonly string[];
  readonly matcher: RegExp;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function normalizeReferencePath(value: unknown, label: string): readonly string[] {
  assertNonEmptyString(value, label);
  if (/[*?]/u.test(value))
    throw new TypeError(
      `${label} does not support glob patterns; use the directory name directly for a directory prefix`,
    );
  const components = value.split(/[\\/]+/u).filter((component) => component.length > 0 && component !== ".");
  if (components.length === 0) throw new TypeError(`${label} normalizes to an empty path`);
  return components;
}

function pathPattern(components: readonly string[], ignoreCase = false): RegExp {
  // Pure path-component boundary text match across JSON string leaves; does not interpret shell syntax.
  const componentChar = "\\p{L}\\p{N}_.-";
  const betweenComponents = "[\\\\/]+(?:\\.[\\\\/]+)*";
  const source = components.map(escapeRegExp).join(betweenComponents);
  return new RegExp(`(?<![${componentChar}])${source}(?![${componentChar}])`, ignoreCase ? "iu" : "u");
}

function normalizeReferencePatterns(
  paths: readonly [string, ...string[]],
  ignoreCase = false,
): readonly ReferencePathPattern[] {
  if (!Array.isArray(paths) || paths.length === 0)
    throw new TypeError("jsonMentionsAnyPath() requires at least one path");
  const seen = new Set<string>();
  const seenComponents: (readonly string[])[] = [];
  const patterns = paths.map((path, index) => {
    const components = normalizeReferencePath(path, `jsonMentionsAnyPath() paths[${index}]`);
    const identity = components.join("\u0000");
    if (seen.has(identity)) throw new TypeError(`jsonMentionsAnyPath() has duplicate normalized path ${quoted(path)}`);
    if (
      ignoreCase &&
      seenComponents.some(
        (prior) =>
          prior.length === components.length &&
          prior.every((part, index) => new RegExp(`^${escapeRegExp(part)}$`, "iu").test(components[index]!)),
      )
    ) {
      throw new TypeError(`jsonMentionsAnyPath() has duplicate normalized path ${quoted(path)}`);
    }
    seen.add(identity);
    seenComponents.push(components);
    return { original: path, components, matcher: pathPattern(components, ignoreCase) };
  });
  return patterns;
}

interface PathWitness {
  readonly pointer: string;
  readonly pattern: ReferencePathPattern;
}

function jsonPointerSegment(value: string | number): string {
  return String(value).replace(/~/g, "~0").replace(/\//g, "~1");
}

function isPlainJsonObject(value: object): value is globalThis.Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function findReferencedPath(
  value: unknown,
  patterns: readonly ReferencePathPattern[],
  pointer = "",
  ancestors = new WeakSet<object>(),
): PathWitness | undefined {
  if (typeof value === "string") {
    const pattern = patterns.find((candidate) => {
      candidate.matcher.lastIndex = 0;
      return candidate.matcher.test(value);
    });
    return pattern === undefined ? undefined : { pointer, pattern };
  }
  if (value === null || typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("jsonMentionsAnyPath() received a non-JSON number");
    return undefined;
  }
  if (typeof value !== "object") throw new TypeError("jsonMentionsAnyPath() received a non-JSON value");
  if (ancestors.has(value)) throw new TypeError("jsonMentionsAnyPath() received a cyclic JSON value");
  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (!isArrayIndexKey(key, value.length)) {
          throw new TypeError("jsonMentionsAnyPath() received a non-JSON array property");
        }
      }
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !("value" in descriptor)) {
          throw new TypeError("jsonMentionsAnyPath() received a sparse array or accessor");
        }
        const witness = findReferencedPath(descriptor.value, patterns, `${pointer}/${index}`, ancestors);
        if (witness !== undefined) return witness;
      }
      return undefined;
    }

    if (!isPlainJsonObject(value)) throw new TypeError("jsonMentionsAnyPath() received a non-plain JSON object");
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new TypeError("jsonMentionsAnyPath() received an accessor property");
      }
      const witness = findReferencedPath(
        descriptor.value,
        patterns,
        `${pointer}/${jsonPointerSegment(key)}`,
        ancestors,
      );
      if (witness !== undefined) return witness;
    }
    return undefined;
  } finally {
    ancestors.delete(value);
  }
}

// @concord-code
// @concord-implements docs/feature/assertions/README.md
/** 在 JSON 数组与普通对象的字符串叶子中按路径分量边界搜索文本提及。不解释 shell，不证明真实文件访问。不支持 glob。 */
export function jsonMentionsAnyPath(
  paths: readonly [string, ...string[]],
  options?: { readonly ignoreCase?: boolean },
): BooleanMatch<JsonValue, JsonValue, "value"> {
  if (options !== undefined) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      throw new TypeError("jsonMentionsAnyPath() options must be an object");
    for (const key of Reflect.ownKeys(options)) {
      if (key !== "ignoreCase") throw new TypeError(`jsonMentionsAnyPath() has unknown option ${String(key)}`);
    }
    if (options.ignoreCase !== undefined && typeof options.ignoreCase !== "boolean")
      throw new TypeError("jsonMentionsAnyPath() ignoreCase must be a boolean");
  }
  const ignoreCase = options?.ignoreCase === true;
  const patterns = normalizeReferencePatterns(paths, ignoreCase);
  const name = `jsonMentionsAnyPath(${patterns.length} paths${ignoreCase ? ", ignoreCase: true" : ""})`;
  return createBooleanMatch(
    "value",
    name,
    (candidate) => {
      const witness = findReferencedPath(candidate, patterns);
      if (witness !== undefined) {
        return matched(
          candidate,
          createMatchDiagnostic(
            "path-mention-match",
            `${name} found a mentioned path`,
            [],
            witness.pattern.components.join("/"),
            undefined,
            undefined,
            { kind: "json-pointer", pointer: witness.pointer },
          ),
        );
      }
      return mismatched(
        createMatchDiagnostic(
          "path-mention-mismatch",
          `${name} found no mentioned path`,
          [],
          patterns.map((pattern) => pattern.components.join("/")).join(" | "),
        ),
      );
    },
    { positiveWitness: true },
  );
}

/** Selects an available logical tool lifecycle status; pending is distinct from completed, failed and rejected. */
export type ToolStatus = Extract<LogicalToolOccurrence["lifecycle"], { readonly state: "available" }>["status"];

/** Constrains parsed command tokens and lifecycle status; argsStart matches an argument prefix and excludes lists forbidden tokens. */
export interface CommandMatchOptions {
  readonly argsStart?: readonly string[] | undefined;
  readonly excludes?: readonly string[] | undefined;
  readonly status?: ToolStatus | undefined;
}

/** Filters a tool's JSON input, output and lifecycle status; input and output filters must be Boolean value Matches. */
export interface ToolMatchOptions {
  readonly input?: BooleanMatch<JsonValue, JsonValue, "value"> | undefined;
  readonly output?: BooleanMatch<JsonValue, JsonValue, "value"> | undefined;
  readonly status?: ToolStatus | undefined;
}

/**
 * Turns the recursive JsonMatch language into a managed value Match.  Raw
 * JsonMatch stays at this explicit bridge; tool assertions consume only the
 * branded Match so every tool field follows the same evaluator path.
 */
export function jsonMatch(expected: JsonMatch): BooleanMatch<JsonValue, JsonValue, "value"> {
  const normalized = normalizeJsonMatch(expected, "jsonMatch() expected");
  const name = "jsonMatch(...)";
  return createBooleanMatch("value", name, (candidate) => {
    if (matchesJson(candidate, normalized)) {
      return matched(candidate, diagnostic("json-match", `${name} matched`));
    }
    return mismatched(
      createMatchDiagnostic(
        "json-mismatch",
        `${name} did not match`,
        [],
        "the supplied JsonMatch pattern",
        "the candidate JSON value",
      ),
    );
  });
}

function normalizeJsonMatch(value: unknown, label: string, active = new WeakSet<object>()): JsonMatch {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError(`${label} must not contain a non-finite number`);
    }
    return value;
  }
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (typeof value === "function") return value as (candidate: unknown) => boolean;
  if (typeof value !== "object") throw new TypeError(`${label} must be a JsonMatch value`);
  if (active.has(value)) throw new TypeError(`${label} must not be cyclic`);
  active.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => normalizeJsonMatch(item, `${label}[${index}]`, active));
    }
    if (!isPlainJsonObject(value)) throw new TypeError(`${label} must use a plain object`);
    const entries: [string, JsonMatch][] = [];
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new TypeError(`${label}.${key} must not be an accessor`);
      }
      entries.push([key, normalizeJsonMatch(descriptor.value, `${label}.${key}`, active)]);
    }
    return Object.fromEntries(entries);
  } finally {
    active.delete(value);
  }
}

function normalizeStatus(value: unknown, label: string): ToolStatus | undefined {
  if (value === undefined) return undefined;
  if (value === "pending" || value === "completed" || value === "failed" || value === "rejected") return value;
  throw new TypeError(`${label} must be pending, completed, failed, or rejected`);
}

function normalizeTokens(value: unknown, label: string, unique: boolean): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of command tokens`);
  const tokens = value.map((token, index) => {
    assertNonEmptyString(token, `${label}[${index}]`);
    return token;
  });
  if (unique && new Set(tokens).size !== tokens.length)
    throw new TypeError(`${label} must not contain duplicate tokens`);
  return tokens;
}

function lifecycleResult(
  occurrence: LogicalToolOccurrence,
  expected: ToolStatus | undefined,
): BooleanMatchEvaluation<unknown> {
  const lifecycle = occurrence.lifecycle;
  if (!isRecord(lifecycle) || (lifecycle.state !== "available" && lifecycle.state !== "opaque")) {
    throw new TypeError("tool occurrence has an invalid lifecycle envelope");
  }
  if (lifecycle.state === "opaque") {
    if (typeof lifecycle.reason !== "string" || lifecycle.reason.length === 0) {
      throw new TypeError("tool occurrence has an opaque lifecycle without a reason");
    }
    return unavailable(
      lifecycle.reason,
      createMatchDiagnostic(
        "tool-lifecycle-unavailable",
        "tool lifecycle is not fully observed",
        [],
        expected,
        undefined,
        lifecycle.reason,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  if (expected === undefined) {
    return matched(
      occurrence,
      createMatchDiagnostic(
        "lifecycle-unrestricted",
        "lifecycle is unrestricted",
        [],
        undefined,
        lifecycle.status,
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  if (lifecycle.status !== expected) {
    return mismatched(
      createMatchDiagnostic(
        "tool-status-mismatch",
        "tool lifecycle status did not match",
        [],
        expected,
        typeof lifecycle.status === "string" ? lifecycle.status : undefined,
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  return matched(
    occurrence,
    createMatchDiagnostic(
      "tool-status-match",
      "tool lifecycle status matched",
      [],
      expected,
      lifecycle.status,
      undefined,
      { kind: "tool-occurrence", id: occurrence.id },
    ),
  );
}

function occurrenceNameResult(occurrence: LogicalToolOccurrence, expected: string): BooleanMatchEvaluation<unknown> {
  if (!isRecord(occurrence.name) || typeof occurrence.name.original !== "string") {
    throw new TypeError("tool occurrence has an invalid name envelope");
  }
  // `unknown` means the adapter could not map this domain-specific tool onto
  // NiceEval's canonical vocabulary. It must not hide the original name that
  // the author can still check exactly.
  const observed =
    occurrence.name.canonical === undefined || occurrence.name.canonical === "unknown"
      ? occurrence.name.original
      : occurrence.name.canonical;
  if (observed !== expected) {
    return mismatched(
      createMatchDiagnostic(
        "tool-name-mismatch",
        "tool name did not match",
        [],
        quoted(expected),
        quoted(observed),
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  return matched(
    occurrence,
    createMatchDiagnostic(
      "tool-name-match",
      "tool name matched exactly",
      [],
      quoted(expected),
      quoted(observed),
      undefined,
      { kind: "tool-occurrence", id: occurrence.id },
    ),
  );
}

async function toolEvidenceResult(
  occurrence: LogicalToolOccurrence,
  field: "input" | "output",
  match: BooleanMatch<JsonValue, JsonValue, "value">,
): Promise<BooleanMatchEvaluation<unknown>> {
  const evidence = occurrence[field];
  if (
    !isRecord(evidence) ||
    (evidence.state !== "complete" && evidence.state !== "partial" && evidence.state !== "unavailable")
  ) {
    throw new TypeError(`tool occurrence has an invalid ${field} envelope`);
  }
  if (evidence.state === "unavailable") {
    if (typeof evidence.reason !== "string" || evidence.reason.length === 0) {
      throw new TypeError(`tool occurrence has unavailable ${field} without a reason`);
    }
    return unavailable(
      evidence.reason,
      createMatchDiagnostic(
        `tool-${field}-unavailable`,
        `tool ${field} is unavailable`,
        [],
        undefined,
        undefined,
        evidence.reason,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }

  const result = await evaluateBooleanMatch(match, evidence.value);
  const base = result.diagnostic;
  const observedResult = {
    ...result,
    diagnostic: createMatchDiagnostic(
      base?.code ?? `tool-${field}-${result.state}`,
      base?.message ?? `tool ${field} ${result.state}`,
      base?.path,
      base?.expected ?? match.name,
      jsonPreview(evidence.value),
      base?.reason,
      base?.locator ?? { kind: "tool-occurrence", id: occurrence.id },
      base?.children,
      base?.truncation,
    ),
  } as BooleanMatchEvaluation<unknown>;
  if (evidence.state === "complete") return observedResult;

  // partial input can only produce a positive result when the matcher itself carries the narrowed witness
  // capability. A visible reference hit survives hidden leaves; general predicates / schema checks do not.
  if (result.state === "matched" && hasPositiveWitnessCapability(match as BooleanMatch<unknown, unknown, "value">)) {
    return observedResult;
  }

  return unavailable(
    `tool-${field}-coverage-partial`,
    createMatchDiagnostic(
      `tool-${field}-coverage-partial`,
      `tool ${field} is partial without a decisive positive witness`,
      [],
      undefined,
      Array.isArray(evidence.opaquePointers) ? evidence.opaquePointers.join(",") : undefined,
      `tool-${field}-coverage-partial`,
      { kind: "tool-occurrence", id: occurrence.id },
    ),
  );
}

/** Matches logical tool name, JSON fields or status. Omitting a name allows any tool; occurrence counts belong on its quantifiers. */
export function toolMatch(name: string, options?: ToolMatchOptions): ToolMatch;
/** Matches logical tool name, JSON fields or status. Omitting a name allows any tool; occurrence counts belong on its quantifiers. */
export function toolMatch(options: ToolMatchOptions | Record<string, never>): ToolMatch;
/** Matches logical tool name, JSON fields or status. Omitting a name allows any tool; occurrence counts belong on its quantifiers. */
export function toolMatch(nameOrOptions: string | ToolMatchOptions, options?: ToolMatchOptions): ToolMatch {
  let expectedName: string | undefined;
  let input: BooleanMatch<JsonValue, JsonValue, "value"> | undefined;
  let output: BooleanMatch<JsonValue, JsonValue, "value"> | undefined;
  let status: ToolStatus | undefined;

  if (typeof nameOrOptions === "string") {
    assertNonEmptyString(nameOrOptions, "toolMatch() name");
    expectedName = nameOrOptions;
    const normalized = assertPlainOptions(options, "toolMatch() options", ["input", "output", "status"]);
    if (normalized.input !== undefined) {
      assertBooleanMatch(normalized.input, "toolMatch() options.input", "value");
      input = normalized.input as BooleanMatch<JsonValue, JsonValue, "value">;
    }
    if (normalized.output !== undefined) {
      assertBooleanMatch(normalized.output, "toolMatch() options.output", "value");
      output = normalized.output as BooleanMatch<JsonValue, JsonValue, "value">;
    }
    status = normalizeStatus(normalized.status, "toolMatch() options.status");
  } else {
    if (options !== undefined) throw new TypeError("toolMatch(options) does not accept a second argument");
    const normalized = assertPlainOptions(nameOrOptions, "toolMatch() options", ["input", "output", "status"]);
    if (normalized.input !== undefined) {
      assertBooleanMatch(normalized.input, "toolMatch() options.input", "value");
      input = normalized.input as BooleanMatch<JsonValue, JsonValue, "value">;
    }
    if (normalized.output !== undefined) {
      assertBooleanMatch(normalized.output, "toolMatch() options.output", "value");
      output = normalized.output as BooleanMatch<JsonValue, JsonValue, "value">;
    }
    status = normalizeStatus(normalized.status, "toolMatch() options.status");
  }

  const unconstrained =
    expectedName === undefined && input === undefined && output === undefined && status === undefined;
  function toolMatchName(): string {
    if (expectedName !== undefined) return `toolMatch(${quoted(expectedName)})`;
    if (unconstrained) return "toolMatch({})";
    const fields: string[] = [];
    if (input !== undefined) fields.push(`input=${input.name}`);
    if (output !== undefined) fields.push(`output=${output.name}`);
    if (status !== undefined) fields.push(`status=${status}`);
    return `toolMatch(${fields.join(", ")})`;
  }
  const name = toolMatchName();
  if (unconstrained) {
    return createBooleanMatch("tool", name, (occurrence) => matched(occurrence));
  }
  return createBooleanMatch("tool", name, async (occurrence) => {
    const fields = await evaluateFields([
      ...(expectedName === undefined
        ? []
        : [{ label: "name", evaluate: async () => occurrenceNameResult(occurrence, expectedName!) }]),
      ...(input === undefined
        ? []
        : [{ label: "input", evaluate: () => toolEvidenceResult(occurrence, "input", input!) }]),
      ...(output === undefined
        ? []
        : [{ label: "output", evaluate: () => toolEvidenceResult(occurrence, "output", output!) }]),
      { label: "status", evaluate: async () => lifecycleResult(occurrence, status) },
    ]);
    return combineConjunction(occurrence, name, fields);
  });
}

/** @internal Assert-first accepts only branded tool-domain matches. */
export function assertManagedToolMatch(value: unknown, label = "match"): ToolMatch {
  assertBooleanMatch(value, label, "tool");
  return value as ToolMatch;
}

/** @internal Nominal guard for a managed tool-domain item predicate. */
export function isManagedToolMatch(value: unknown): value is ToolMatch {
  if (!isRecord(value) || !matchBrands.has(value)) return false;
  return value.domain === "tool" && value.kind === "boolean";
}

/** @internal Assert-first accepts only branded event-domain matches. */
export function assertManagedEventMatch(value: unknown, label = "match"): EventMatch {
  assertBooleanMatch(value, label, "event");
  return value as EventMatch;
}

/** @internal Nominal guard for a managed event-domain item predicate. */
export function isManagedEventMatch(value: unknown): value is EventMatch {
  if (!isRecord(value) || !matchBrands.has(value)) return false;
  return value.domain === "event" && value.kind === "boolean";
}

export type ToolMatchQuantifier =
  | { readonly kind: "at-least"; readonly count: number }
  | { readonly kind: "less-than"; readonly count: number }
  | { readonly kind: "at-most"; readonly count: number }
  | { readonly kind: "greater-than"; readonly count: number }
  | { readonly kind: "exact"; readonly count: number }
  | { readonly kind: "absent" };

function commandResult(
  occurrence: LogicalToolOccurrence,
  executable: string,
  argsStart: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
): BooleanMatchEvaluation<unknown> {
  const projection = occurrence.command;
  if (projection === undefined) {
    return unavailable(
      "logical-command-unavailable",
      createMatchDiagnostic(
        "logical-command-unavailable",
        "tool occurrence has no durable command projection",
        [],
        undefined,
        undefined,
        "logical-command-unavailable",
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  if (!isRecord(projection) || (projection.kind !== "command" && projection.kind !== "not-command")) {
    throw new TypeError("tool occurrence has an invalid command projection");
  }
  if (projection.kind === "not-command") {
    return mismatched(
      createMatchDiagnostic(
        "not-command",
        "tool occurrence is not a command",
        [],
        quoted(executable),
        undefined,
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }

  const logical = projection.logical;
  if (!isRecord(logical) || (logical.state !== "available" && logical.state !== "opaque")) {
    throw new TypeError("command projection has an invalid logical envelope");
  }
  if (logical.normalizer !== "logical-command/v1") {
    throw new TypeError("command projection does not use logical-command/v1");
  }
  if (logical.state === "opaque") {
    if (typeof logical.reason !== "string" || logical.reason.length === 0) {
      throw new TypeError("opaque logical command has no reason");
    }
    return unavailable(
      `logical-command-opaque:${logical.reason}`,
      createMatchDiagnostic(
        "logical-command-opaque",
        "logical command is opaque",
        [],
        undefined,
        undefined,
        logical.reason,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }

  if (
    typeof logical.executable !== "string" ||
    !Array.isArray(logical.args) ||
    !logical.args.every((arg) => typeof arg === "string")
  ) {
    throw new TypeError("available logical command has an invalid argv envelope");
  }
  if (logical.executable !== executable) {
    return mismatched(
      createMatchDiagnostic(
        "logical-executable-mismatch",
        "logical executable did not match exactly",
        [],
        quoted(executable),
        quoted(logical.executable),
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  if (argsStart !== undefined && !argsStart.every((token, index) => logical.args[index] === token)) {
    return mismatched(
      createMatchDiagnostic(
        "logical-args-prefix-mismatch",
        "logical argv did not start with the expected exact tokens",
        [],
        argsStart.map(quoted).join(" "),
        undefined,
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  if (excludes !== undefined && excludes.some((token) => logical.args.includes(token))) {
    return mismatched(
      createMatchDiagnostic(
        "logical-args-excluded-token",
        "logical argv contained an excluded exact token",
        [],
        `without ${excludes.map(quoted).join(", ")}`,
        undefined,
        undefined,
        { kind: "tool-occurrence", id: occurrence.id },
      ),
    );
  }
  return matched(
    occurrence,
    createMatchDiagnostic(
      "logical-command-match",
      "logical command matched exact executable and token rules",
      [],
      quoted(executable),
      undefined,
      undefined,
      { kind: "tool-occurrence", id: occurrence.id },
    ),
  );
}

/** Matches a parsed executable and optional argument and status constraints. It compares command tokens rather than searching raw shell text. */
export function commandMatch(executable: string, options?: CommandMatchOptions): ToolMatch<LogicalCommandOccurrence> {
  assertNonEmptyString(executable, "commandMatch() executable");
  const normalized = assertPlainOptions(options, "commandMatch() options", ["argsStart", "excludes", "status"]);
  const argsStart = normalizeTokens(normalized.argsStart, "commandMatch() options.argsStart", false);
  const excludes = normalizeTokens(normalized.excludes, "commandMatch() options.excludes", true);
  const status = normalizeStatus(normalized.status, "commandMatch() options.status");
  const details = [
    argsStart === undefined ? undefined : `argsStart=[${argsStart.map(quoted).join(", ")}]`,
    excludes === undefined ? undefined : `excludes=[${excludes.map(quoted).join(", ")}]`,
    status === undefined ? undefined : `status=${status}`,
  ]
    .filter((detail): detail is string => detail !== undefined)
    .join(", ");
  const name = `commandMatch(${quoted(executable)}${details.length === 0 ? "" : `, ${details}`})`;

  return createBooleanMatch("tool", name, async (occurrence) => {
    const fields = await evaluateFields([
      { label: "command", evaluate: async () => commandResult(occurrence, executable, argsStart, excludes) },
      { label: "status", evaluate: async () => lifecycleResult(occurrence, status) },
    ]);
    return combineConjunction<LogicalToolOccurrence, LogicalCommandOccurrence>(occurrence, name, fields);
  });
}

/** Defines filters for supported events; string and text fields accept value Matches, while operation filters take tool Matches. */
export interface EventOptionsByType {
  readonly message: {
    readonly role?: "assistant" | "user" | undefined;
    readonly text?: BooleanMatch<string, string, "value"> | undefined;
  };
  readonly "operation.started": { readonly tool?: ToolMatch | undefined };
  readonly "operation.finished": { readonly tool?: ToolMatch | undefined };
  readonly "skill.loaded": { readonly skill?: string | BooleanMatch<string, string, "value"> | undefined };
  readonly "context.injected": {
    readonly source?: string | BooleanMatch<string, string, "value"> | undefined;
    readonly text?: BooleanMatch<string, string, "value"> | undefined;
  };
  readonly compaction: {
    readonly reason?: string | BooleanMatch<string, string, "value"> | undefined;
  };
  readonly subagent: {
    readonly name?: string | BooleanMatch<string, string, "value"> | undefined;
    readonly state?: "started" | "completed" | "failed" | undefined;
  };
  readonly "input.requested": {
    readonly prompt?: BooleanMatch<string, string, "value"> | undefined;
    readonly action?: string | BooleanMatch<string, string, "value"> | undefined;
  };
  readonly error: {
    readonly message?: BooleanMatch<string, string, "value"> | undefined;
  };
}

type MatchableEventType = keyof EventOptionsByType;

function isMatchableEventType(value: unknown): value is MatchableEventType {
  return (
    value === "message" ||
    value === "operation.started" ||
    value === "operation.finished" ||
    value === "skill.loaded" ||
    value === "context.injected" ||
    value === "compaction" ||
    value === "subagent" ||
    value === "input.requested" ||
    value === "error"
  );
}

const skillEventMatches = new WeakSet<object>();

/** @internal Identifies an EventMatch created specifically for `skill.loaded` events. */
export function isSkillEventMatch(match: EventMatch): boolean {
  return skillEventMatches.has(match);
}

function normalizeStringOrValueMatch(
  raw: unknown,
  label: string,
): string | BooleanMatch<string, string, "value"> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    assertNonEmptyString(raw, label);
    return raw;
  }
  assertBooleanMatch(raw, label, "value");
  return raw as BooleanMatch<string, string, "value">;
}

function normalizeValueMatch(raw: unknown, label: string): BooleanMatch<string, string, "value"> | undefined {
  if (raw === undefined) return undefined;
  assertBooleanMatch(raw, label, "value");
  return raw as BooleanMatch<string, string, "value">;
}

function eventMatchName(
  type: MatchableEventType,
  fields: readonly (readonly [string, string | BooleanMatch<string, string, "value"> | undefined, boolean?])[],
): string {
  const details: string[] = [];
  for (const [key, value, rawLiteral] of fields) {
    if (value === undefined) continue;
    const formatted = typeof value === "string" ? (rawLiteral === true ? value : quoted(value)) : value.name;
    details.push(`${key}=${formatted}`);
  }
  return details.length === 0 ? `eventMatch(${type})` : `eventMatch(${type}, ${details.join(", ")})`;
}

async function stringFieldResult(
  event: EventOccurrenceView,
  eventType: string,
  field: string,
  actual: string | undefined,
  expected: string | BooleanMatch<string, string, "value">,
): Promise<BooleanMatchEvaluation<unknown>> {
  const prefix = eventType.replaceAll(".", "-");
  if (actual === undefined) {
    return mismatched(
      createMatchDiagnostic(
        `${prefix}-${field}-missing`,
        `${eventType} event has no ${field}`,
        [],
        typeof expected === "string" ? quoted(expected) : expected.name,
        undefined,
      ),
    );
  }
  if (typeof expected === "string") {
    return actual === expected
      ? matched(
          event,
          createMatchDiagnostic(`${prefix}-${field}-match`, `${eventType} ${field} matched`, [], expected, actual),
        )
      : mismatched(
          createMatchDiagnostic(
            `${prefix}-${field}-mismatch`,
            `${eventType} ${field} did not match`,
            [],
            expected,
            actual,
          ),
        );
  }
  return evaluateBooleanMatch(expected, actual);
}

function skillEventResult(
  event: Extract<EventOccurrenceView, { readonly type: "skill.loaded" }>,
  skill: string | BooleanMatch<string, string, "value"> | undefined,
  name: string,
): Promise<BooleanMatchEvaluation<unknown>> {
  if (skill === undefined) {
    return Promise.resolve(
      matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "skill.loaded")),
    );
  }
  if (typeof skill === "string") {
    return Promise.resolve(
      event.skill === skill
        ? matched(event, createMatchDiagnostic("skill-match", "skill matched", [], skill, event.skill))
        : mismatched(createMatchDiagnostic("skill-mismatch", "skill did not match", [], skill, event.skill)),
    );
  }
  return evaluateFields([{ label: "skill", evaluate: () => evaluateBooleanMatch(skill, event.skill) }]).then((fields) =>
    combineConjunction(event, name, fields),
  );
}

function messageEventResult(
  event: Extract<EventOccurrenceView, { readonly type: "message" }>,
  role: "assistant" | "user" | undefined,
  text: BooleanMatch<string, string, "value"> | undefined,
): Promise<BooleanMatchEvaluation<unknown>> {
  return evaluateFields([
    ...(role === undefined
      ? []
      : [
          {
            label: "role",
            evaluate: async () =>
              event.role === role
                ? matched(event, createMatchDiagnostic("message-role-match", "message role matched", [], role))
                : mismatched(
                    createMatchDiagnostic("message-role-mismatch", "message role did not match", [], role, event.role),
                  ),
          },
        ]),
    ...(text === undefined ? [] : [{ label: "text", evaluate: () => evaluateBooleanMatch(text, event.text) }]),
  ]).then((fields) => combineConjunction(event, "eventMatch(message)", fields));
}

async function toolEventResult(
  event: EventOccurrenceView,
  match: ToolMatch | undefined,
): Promise<BooleanMatchEvaluation<unknown>> {
  if (match === undefined) return matched(event, diagnostic("event-type-match", "event type matched"));
  const occurrence = assertionEventOccurrence(event);
  if (occurrence === undefined) {
    return unavailable(
      "event-tool-occurrence-unavailable",
      createMatchDiagnostic(
        "event-tool-occurrence-unavailable",
        "operation event has no associated logical tool occurrence",
        [],
        undefined,
        undefined,
        "event-tool-occurrence-unavailable",
      ),
    );
  }
  return evaluateBooleanMatch(match, occurrence);
}

/** Matches a supported first-class stream event. Use event-specific filters; tool filters belong on operation events. */
export function eventMatch<K extends keyof EventOptionsByType>(
  type: K,
  options?: EventOptionsByType[K],
): EventMatch<Extract<EventOccurrenceView, { readonly type: K }>> {
  if (!isMatchableEventType(type)) throw new TypeError("eventMatch() type is not supported");

  if (type === "message") {
    const normalized = assertPlainOptions(options, "eventMatch(message) options", ["role", "text"]);
    const role = normalized.role;
    if (role !== undefined && role !== "assistant" && role !== "user") {
      throw new TypeError("eventMatch(message) options.role must be assistant or user");
    }
    const text = normalizeValueMatch(normalized.text, "eventMatch(message) options.text");
    const name = "eventMatch(message)";
    return createBooleanMatch("event", name, async (event) => {
      if (event.type !== "message") {
        return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "message"));
      }
      return messageEventResult(event, role as "assistant" | "user" | undefined, text) as Promise<
        BooleanMatchEvaluation<Extract<EventOccurrenceView, { readonly type: K }>>
      >;
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  if (type === "skill.loaded") {
    const normalized = assertPlainOptions(options, "eventMatch(skill.loaded) options", ["skill"]);
    const skill = normalizeStringOrValueMatch(normalized.skill, "eventMatch(skill.loaded) options.skill");
    const name =
      skill === undefined
        ? "eventMatch(skill.loaded)"
        : typeof skill === "string"
          ? `eventMatch(skill.loaded, ${quoted(skill)})`
          : `eventMatch(skill.loaded, skill=${skill.name})`;
    const match = createBooleanMatch("event", name, async (event) => {
      if (event.type !== "skill.loaded") {
        return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "skill.loaded"));
      }
      return skillEventResult(event, skill, name) as Promise<
        BooleanMatchEvaluation<Extract<EventOccurrenceView, { readonly type: K }>>
      >;
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
    skillEventMatches.add(match);
    return match;
  }

  if (type === "context.injected") {
    const normalized = assertPlainOptions(options, "eventMatch(context.injected) options", ["source", "text"]);
    const source = normalizeStringOrValueMatch(normalized.source, "eventMatch(context.injected) options.source");
    const text = normalizeValueMatch(normalized.text, "eventMatch(context.injected) options.text");
    const name = eventMatchName("context.injected", [
      ["source", source],
      ["text", text],
    ]);
    return createBooleanMatch<
      EventOccurrenceView,
      Extract<EventOccurrenceView, { readonly type: "context.injected" }>,
      "event"
    >("event", name, async (event) => {
      if (event.type !== "context.injected") {
        return mismatched(
          createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "context.injected"),
        );
      }
      if (source === undefined && text === undefined) {
        return matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "context.injected"));
      }
      const fields = await evaluateFields([
        ...(source === undefined
          ? []
          : [
              {
                label: "source",
                evaluate: () => stringFieldResult(event, "context.injected", "source", event.source, source),
              },
            ]),
        ...(text === undefined ? [] : [{ label: "text", evaluate: () => evaluateBooleanMatch(text, event.text) }]),
      ]);
      return combineConjunction(event, name, fields);
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  if (type === "compaction") {
    const normalized = assertPlainOptions(options, "eventMatch(compaction) options", ["reason"]);
    const reason = normalizeStringOrValueMatch(normalized.reason, "eventMatch(compaction) options.reason");
    const name = eventMatchName("compaction", [["reason", reason]]);
    return createBooleanMatch<
      EventOccurrenceView,
      Extract<EventOccurrenceView, { readonly type: "compaction" }>,
      "event"
    >("event", name, async (event) => {
      if (event.type !== "compaction") {
        return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "compaction"));
      }
      if (reason === undefined) {
        return matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "compaction"));
      }
      const fields = await evaluateFields([
        {
          label: "reason",
          evaluate: () => stringFieldResult(event, "compaction", "reason", event.reason, reason),
        },
      ]);
      return combineConjunction(event, name, fields);
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  if (type === "subagent") {
    const normalized = assertPlainOptions(options, "eventMatch(subagent) options", ["name", "state"]);
    const subagentName = normalizeStringOrValueMatch(normalized.name, "eventMatch(subagent) options.name");
    const state = normalized.state;
    if (state !== undefined && state !== "started" && state !== "completed" && state !== "failed") {
      throw new TypeError("eventMatch(subagent) options.state must be started, completed, or failed");
    }
    const name = eventMatchName("subagent", [
      ["name", subagentName],
      ["state", state, true],
    ]);
    return createBooleanMatch<
      EventOccurrenceView,
      Extract<EventOccurrenceView, { readonly type: "subagent" }>,
      "event"
    >("event", name, async (event) => {
      if (event.type !== "subagent") {
        return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "subagent"));
      }
      if (subagentName === undefined && state === undefined) {
        return matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "subagent"));
      }
      const fields = await evaluateFields([
        ...(subagentName === undefined
          ? []
          : [
              {
                label: "name",
                evaluate: () => stringFieldResult(event, "subagent", "name", event.name, subagentName),
              },
            ]),
        ...(state === undefined
          ? []
          : [
              {
                label: "state",
                evaluate: async () =>
                  event.state === state
                    ? matched(
                        event,
                        createMatchDiagnostic("subagent-state-match", "subagent state matched", [], state, event.state),
                      )
                    : mismatched(
                        createMatchDiagnostic(
                          "subagent-state-mismatch",
                          "subagent state did not match",
                          [],
                          state,
                          event.state,
                        ),
                      ),
              },
            ]),
      ]);
      return combineConjunction(event, name, fields);
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  if (type === "input.requested") {
    const normalized = assertPlainOptions(options, "eventMatch(input.requested) options", ["prompt", "action"]);
    const prompt = normalizeValueMatch(normalized.prompt, "eventMatch(input.requested) options.prompt");
    const action = normalizeStringOrValueMatch(normalized.action, "eventMatch(input.requested) options.action");
    const name = eventMatchName("input.requested", [
      ["prompt", prompt],
      ["action", action],
    ]);
    return createBooleanMatch<
      EventOccurrenceView,
      Extract<EventOccurrenceView, { readonly type: "input.requested" }>,
      "event"
    >("event", name, async (event) => {
      if (event.type !== "input.requested") {
        return mismatched(
          createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "input.requested"),
        );
      }
      if (prompt === undefined && action === undefined) {
        return matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "input.requested"));
      }
      const fields = await evaluateFields([
        ...(prompt === undefined
          ? []
          : [
              {
                label: "prompt",
                evaluate: () => stringFieldResult(event, "input.requested", "prompt", event.prompt, prompt),
              },
            ]),
        ...(action === undefined
          ? []
          : [
              {
                label: "action",
                evaluate: () => stringFieldResult(event, "input.requested", "action", event.action, action),
              },
            ]),
      ]);
      return combineConjunction(event, name, fields);
    }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  if (type === "error") {
    const normalized = assertPlainOptions(options, "eventMatch(error) options", ["message"]);
    const message = normalizeValueMatch(normalized.message, "eventMatch(error) options.message");
    const name = eventMatchName("error", [["message", message]]);
    return createBooleanMatch<EventOccurrenceView, Extract<EventOccurrenceView, { readonly type: "error" }>, "event">(
      "event",
      name,
      async (event) => {
        if (event.type !== "error") {
          return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], "error"));
        }
        if (message === undefined) {
          return matched(event, createMatchDiagnostic("event-type-match", "event type matched", [], "error"));
        }
        const fields = await evaluateFields([
          { label: "message", evaluate: () => evaluateBooleanMatch(message, event.message) },
        ]);
        return combineConjunction(event, name, fields);
      },
    ) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
  }

  const normalized = assertPlainOptions(options, `eventMatch(${type}) options`, ["tool"]);
  const tool = normalized.tool;
  if (tool !== undefined) assertBooleanMatch(tool, `eventMatch(${type}) options.tool`, "tool");
  const name = `eventMatch(${type})`;
  return createBooleanMatch("event", name, async (event) => {
    if (event.type !== type) {
      return mismatched(createMatchDiagnostic("event-type-mismatch", "event type did not match", [], type));
    }
    const fields = await evaluateFields([
      { label: "tool", evaluate: () => toolEventResult(event, tool as ToolMatch | undefined) },
    ]);
    return combineConjunction<EventOccurrenceView, Extract<EventOccurrenceView, { readonly type: K }>>(
      event,
      name,
      fields,
    );
  }) as EventMatch<Extract<EventOccurrenceView, { readonly type: K }>>;
}

const collectionInputBrand: unique symbol = Symbol("niceeval.collection-match.input");
const managedToolCallsBrand: unique symbol = Symbol("niceeval.managed-tool-calls");
const managedEventOccurrencesBrand: unique symbol = Symbol("niceeval.managed-event-occurrences");
const occurrenceMatchBrand: unique symbol = Symbol("niceeval.occurrence-match");
const collectionMatches = new WeakMap<object, CollectionMatchSpec>();

/** Describes a managed collection comparison; use a framework-provided collection rather than fabricating its scope or completeness. */
export interface CollectionMatch<in T> {
  readonly kind: "collection-match";
  readonly [collectionInputBrand]: (candidate: T) => void;
}

/** Enumerable snapshot boundary: missing tool evidence must remain absent from captured facts. */
export interface ToolOccurrenceView {
  readonly name: string;
  readonly input?: JsonValue;
  readonly output?: JsonValue;
  readonly status?: "pending" | "completed" | "failed" | "rejected";
}

/** A scope-branded tool collection captured by NiceEval; ordinary arrays cannot substitute for its ownership and completeness evidence. */
export type ManagedToolCalls<S extends "turn" | "session" | "attempt" = "turn" | "session" | "attempt"> =
  readonly ToolOccurrenceView[] & {
    readonly [managedToolCallsBrand]: S;
  };

/** Identity-free event projection with an Attempt-owned matcher sidecar. */
export type ManagedEventOccurrences<S extends "turn" | "session" | "attempt" = "turn" | "session" | "attempt"> =
  readonly EventOccurrenceView[] & { readonly [managedEventOccurrencesBrand]: S };

/** Positive tool-occurrence query produced by atLeast, exactly, or greaterThan. */
export interface ToolOccurrenceMatch extends CollectionMatch<ManagedToolCalls> {
  readonly [occurrenceMatchBrand]: "tool-positive";
}
/** Upper-bound tool-occurrence query produced by atMost or lessThan. */
export interface ToolUpperBoundOccurrenceMatch extends CollectionMatch<ManagedToolCalls> {
  readonly [occurrenceMatchBrand]: "tool-upper-bound";
}
/** Ordered tool sequence accepted only by turn and session subjects. */
export interface ToolSequenceMatch extends CollectionMatch<ManagedToolCalls<"turn" | "session">> {
  readonly [occurrenceMatchBrand]: "tool-sequence";
}
/** Positive event-occurrence query produced by atLeast, exactly, or greaterThan. */
export interface EventOccurrenceMatch extends CollectionMatch<ManagedEventOccurrences> {
  readonly [occurrenceMatchBrand]: "event-positive";
}
/** Upper-bound event-occurrence query produced by atMost or lessThan. */
export interface EventUpperBoundOccurrenceMatch extends CollectionMatch<ManagedEventOccurrences> {
  readonly [occurrenceMatchBrand]: "event-upper-bound";
}
/** Ordered event sequence accepted only by turn and session subjects. */
export interface EventSequenceMatch extends CollectionMatch<ManagedEventOccurrences<"turn" | "session">> {
  readonly [occurrenceMatchBrand]: "event-sequence";
}

export type CollectionMatchSpec =
  | {
      readonly kind: "occurrence";
      readonly domain: "tool" | "event";
      readonly item: ToolMatch | EventMatch;
      readonly quantifier: ToolMatchQuantifier;
    }
  | {
      readonly kind: "in-order";
      readonly domain: "tool" | "event";
      readonly matches: readonly (ToolMatch | EventMatch)[];
    };

function createCollectionMatch<T>(spec: CollectionMatchSpec, brand: string): CollectionMatch<T> {
  const match = Object.freeze({
    kind: "collection-match" as const,
    [collectionInputBrand]: (_candidate: T) => undefined,
    [occurrenceMatchBrand]: brand,
  }) as CollectionMatch<T>;
  collectionMatches.set(match, spec);
  return match;
}

function assertNonNegativeSafeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
}

function quantifiedOccurrenceMatch(
  item: ToolMatch | EventMatch,
  kind: Exclude<ToolMatchQuantifier["kind"], "absent">,
  count: number,
): ToolOccurrenceMatch | ToolUpperBoundOccurrenceMatch | EventOccurrenceMatch | EventUpperBoundOccurrenceMatch {
  function quantifierMethod(): string {
    switch (kind) {
      case "at-least":
        return "atLeast";
      case "less-than":
        return "lessThan";
      case "at-most":
        return "atMost";
      case "greater-than":
        return "greaterThan";
      default:
        return "exactly";
    }
  }
  const method = quantifierMethod();
  const domain = internalMatchOf(
    item,
    `${item.domain === "event" ? "EventMatch" : "ToolMatch"}.${method}() item`,
  ).domain;
  if (domain !== "tool" && domain !== "event") throw new TypeError(`${method}() requires a ToolMatch or EventMatch`);
  assertNonNegativeSafeInteger(count, `${domain === "tool" ? "ToolMatch" : "EventMatch"}.${method}() count`);
  const match =
    domain === "tool"
      ? assertManagedToolMatch(item, `ToolMatch.${method}() item`)
      : assertManagedEventMatch(item, `EventMatch.${method}() item`);
  const upperBound = kind === "less-than" || kind === "at-most";
  return createCollectionMatch(
    {
      kind: "occurrence",
      domain,
      item: match,
      quantifier: kind === "exact" && count === 0 ? { kind: "absent" as const } : { kind, count },
    },
    `${domain}-${upperBound ? "upper-bound" : "positive"}`,
  ) as ToolOccurrenceMatch | ToolUpperBoundOccurrenceMatch | EventOccurrenceMatch | EventUpperBoundOccurrenceMatch;
}

/** Checks an ordered subsequence with distinct occurrences, without requiring adjacency. Do not mix value, tool and event steps. */
export function inOrder(matches: readonly [EventMatch, EventMatch, ...EventMatch[]]): EventSequenceMatch;
/** Checks an ordered subsequence with distinct occurrences, without requiring adjacency. Do not mix value, tool and event steps. */
export function inOrder(matches: readonly [ToolMatch, ToolMatch, ...ToolMatch[]]): ToolSequenceMatch;
/** Checks an ordered subsequence with distinct occurrences, without requiring adjacency. Do not mix value, tool and event steps. */
export function inOrder<T, Subject extends CollectionValue<T>>(
  matches: readonly [BooleanMatch<T, NoInfer<T>>, BooleanMatch<T, NoInfer<T>>, ...BooleanMatch<T, NoInfer<T>>[]],
): SubjectSequenceMatch<Subject>;
/** Checks an ordered subsequence with distinct occurrences, without requiring adjacency. Do not mix value, tool and event steps. */
export function inOrder(
  matches: readonly unknown[],
): ToolSequenceMatch | EventSequenceMatch | BooleanMatch<CollectionValue<unknown>, CollectionValue<unknown>> {
  if (!Array.isArray(matches) || matches.length < 2) {
    throw new TypeError("inOrder() requires at least two BooleanMatch values");
  }
  const first = internalMatchOf(matches[0], "inOrder() match 1");
  if (first.domain === "value") {
    const steps = Array.from(matches, (match, index) => {
      assertBooleanMatch(match, `inOrder() match ${index + 1}`, "value");
      return match as BooleanMatch<unknown, unknown>;
    });
    return valueSequenceMatch(steps);
  }
  const domain = first.domain;
  const normalized = matches.map((match, index) =>
    domain === "tool"
      ? assertManagedToolMatch(match, `inOrder() match ${index + 1}`)
      : assertManagedEventMatch(match, `inOrder() match ${index + 1}`),
  );
  return createCollectionMatch(
    {
      kind: "in-order",
      domain,
      matches: normalized,
    },
    `${domain}-sequence`,
  ) as ToolSequenceMatch | EventSequenceMatch;
}

// A sequence always refines to its input, including when nested under a NoInfer
// composition argument. Keep that relationship available for contextual instantiation.
interface SubjectSequenceMatch<Subject> extends BooleanMatch<Subject, Subject> {
  readonly [matchRefinementBrand]: <Original extends Subject>() => Original;
}

function valueSequenceMatch(
  steps: readonly BooleanMatch<unknown, unknown>[],
): BooleanMatch<CollectionValue<unknown>, CollectionValue<unknown>> {
  const name = `inOrder(${steps.map((step) => step.name).join(", ")})`;
  return createBooleanMatch("value", name, async (subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const certain = new Array<boolean>(steps.length + 1).fill(false);
    const possible = new Array<boolean>(steps.length + 1).fill(false);
    certain[0] = possible[0] = true;
    const children: MatchDiagnosticChild[] = [];
    let unknownReason: string | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const value = collection.values[index];
      // Descending updates only consume prefixes reached by earlier items.
      for (let step = steps.length - 1; step >= 0; step -= 1) {
        if (!possible[step] || certain[step + 1]) continue;
        const result =
          !Object.hasOwn(collection.values, index) || compositionUnknown(value)
            ? compositionMissing(name)
            : await evaluateBooleanMatch(steps[step], value);
        children.push(
          resultChild(
            {
              ...result,
              diagnostic: createMatchDiagnostic(
                "composition-order-item",
                `${name} evaluated original item ${index}, step ${step}`,
                ["items", index],
                undefined,
                undefined,
                undefined,
                undefined,
                [resultChild(result, step, steps[step].name)],
              ),
            },
            index,
            collection.items?.[index]?.id,
          ),
        );
        if (result.state !== "mismatched") possible[step + 1] = true;
        if (result.state === "matched" && certain[step]) certain[step + 1] = true;
        if (result.state === "unavailable") unknownReason ??= result.reason;
      }
      if (certain[steps.length]) return compositionResult(subject, name, children, matched(subject));
    }
    const result = possible[steps.length]
      ? unavailable(
          unknownReason ?? "unknown-composition-value",
          diagnostic("composition-order-unavailable", "Only an unknown sequence can satisfy the order"),
        )
      : mismatched(diagnostic("composition-order-mismatched", "No increasing sequence can satisfy the order"));
    return compositionResult(subject, name, children, result);
  });
}

export function isManagedCollectionMatch(value: unknown): value is CollectionMatch<unknown> {
  return isRecord(value) && collectionMatches.has(value);
}

export function looksLikeCollectionMatch(value: unknown): boolean {
  return isRecord(value) && value.kind === "collection-match";
}

export function collectionMatchSpecOf(value: unknown): CollectionMatchSpec {
  const spec = isRecord(value) ? collectionMatches.get(value) : undefined;
  if (spec === undefined) {
    throw new TypeError("match must be a collection Match created by niceeval/expect");
  }
  return spec;
}

/** Ordinary arrays are complete; material collections carry explicit source coverage. */
export type CollectionValue<T> = readonly T[] | MaterialCollection<T>;

// Only input variance matters: a child's refinement never replaces the outer subject.
type CompositionValueMatch<T> = Match<T, "value"> & { readonly kind: "boolean" };

async function compositionEvaluate<T>(match: CompositionValueMatch<T>, value: T): Promise<BooleanMatchEvaluation<T>> {
  return evaluateBooleanMatch(match as BooleanMatch<T, T>, value);
}

function compositionUnknown(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "number" && !Number.isFinite(value));
}

function compositionMissing(name: string, path: readonly MatchPathSegment[] = []): BooleanMatchEvaluation<never> {
  return unavailable(
    "unknown-composition-value",
    createMatchDiagnostic(
      "composition-value-unavailable",
      `${name} requires a known, finite value`,
      path,
      undefined,
      undefined,
      "unknown-composition-value",
    ),
  );
}

function compositionProject<T, U>(name: string, project: (value: T) => U, value: T): U {
  const projected = project(value);
  if (
    projected !== null &&
    (typeof projected === "object" || typeof projected === "function") &&
    typeof (projected as { readonly then?: unknown }).then === "function"
  ) {
    throw new TypeError(`${name} projection must return a synchronous value`);
  }
  return projected;
}

function compositionResult<T>(
  subject: T,
  name: string,
  children: readonly MatchDiagnosticChild[],
  result: BooleanMatchEvaluation<unknown>,
): BooleanMatchEvaluation<T> {
  const detail = createMatchDiagnostic(
    `composition-${result.state}`,
    `${name} ${result.state}`,
    [],
    undefined,
    undefined,
    result.state === "unavailable" ? result.reason : undefined,
    undefined,
    children,
  );
  if (result.state === "unavailable") return unavailable(result.reason, detail);
  if (result.state === "mismatched") return mismatched(detail);
  return matched(subject, detail);
}

function compositionCollection<T>(
  subject: CollectionValue<T>,
  name: string,
):
  | {
      readonly state: "complete";
      readonly values: readonly T[];
      readonly items: readonly MaterialItem<T>[] | undefined;
    }
  | Extract<BooleanMatchEvaluation<never>, { readonly state: "unavailable" }> {
  if (Array.isArray(subject)) {
    return {
      state: "complete",
      values: subject,
      items: undefined,
    };
  }
  if (!isRecord(subject) || !["complete", "partial", "unavailable"].includes(String(subject.state))) {
    throw new TypeError(`${name} subject must be an array or MaterialCollection`);
  }
  if (subject.state !== "complete") {
    if (typeof subject.reason !== "string" || subject.reason.trim() === "") {
      throw new TypeError(`${name} incomplete collection requires a reason`);
    }
    return unavailable(
      subject.reason,
      createMatchDiagnostic(
        "composition-collection-unavailable",
        `${name} requires a complete collection`,
        [],
        undefined,
        undefined,
        subject.reason,
      ),
    ) as Extract<BooleanMatchEvaluation<never>, { readonly state: "unavailable" }>;
  }
  if (!Array.isArray(subject.items)) throw new TypeError(`${name} material items must be an array`);
  const items = subject.items as readonly MaterialItem<T>[];
  const ids = new Set<string>();
  const values: T[] = new Array(items.length);
  for (let index = 0; index < items.length; index += 1) {
    if (!Object.hasOwn(items, index) || compositionUnknown(items[index])) continue;
    const item = items[index];
    if (!isRecord(item) || typeof item.id !== "string" || item.id.trim() === "" || ids.has(item.id)) {
      throw new TypeError(`${name} material items require unique nonempty IDs`);
    }
    ids.add(item.id);
    if (Object.hasOwn(item, "value")) values[index] = item.value as T;
  }
  return { state: "complete", values, items };
}

function compositionItemChild(
  result: BooleanMatchEvaluation<unknown>,
  index: number,
  id: string | undefined,
  label: string,
): MatchDiagnosticChild {
  return resultChild(
    {
      ...result,
      diagnostic: createMatchDiagnostic(
        "composition-item",
        `${label} evaluated original item ${index}`,
        ["items", index],
        undefined,
        undefined,
        undefined,
        undefined,
        [resultChild(result, 0, label)],
      ),
    },
    index,
    id === undefined ? label : id,
  );
}

function compositionSubset<T>(
  values: readonly T[],
  indices: readonly number[],
  items?: readonly MaterialItem<unknown>[],
): CollectionValue<T> {
  if (items === undefined) return values;
  return {
    state: "complete",
    items: values.map((value, index) => ({
      id: items[indices[index]].id,
      value,
    })),
  };
}

/** Project a single value without replacing the original subject's refinement. */
export function mapValue<T, U>(
  label: string,
  project: (value: T) => U,
  match: Match<NoInfer<U>, "value"> & { readonly kind: "boolean" },
): BooleanMatch<T, T> {
  assertNonEmptyString(label, "mapValue() label");
  if (typeof project !== "function") throw new TypeError("mapValue() project must be a function");
  assertBooleanMatch(match, "mapValue() match", "value");
  const name = `mapValue(${label}, ${match.name})`;
  return createBooleanMatch("value", name, async (subject: T) => {
    if (compositionUnknown(subject)) return compositionMissing(name);
    const value = compositionProject(name, project, subject);
    const result = compositionUnknown(value) ? compositionMissing(name) : await compositionEvaluate(match, value);
    return compositionResult(subject, name, [resultChild(result, 0, label)], result);
  });
}

/** Project each complete item, retaining its material identity and order. */
export function mapEach<T, U, Subject extends CollectionValue<T>>(
  project: (value: T) => U,
  aggregate: Match<CollectionValue<NoInfer<U>>, "value"> & { readonly kind: "boolean" },
): BooleanMatch<Subject & CollectionValue<T>, Subject> {
  if (typeof project !== "function") throw new TypeError("mapEach() project must be a function");
  assertBooleanMatch(aggregate, "mapEach() aggregate", "value");
  const name = `mapEach(${aggregate.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const values: U[] = [];
    const indices: number[] = [];
    const children: MatchDiagnosticChild[] = [];
    let unknown: BooleanMatchEvaluation<unknown> | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const item = collection.values[index];
      const value =
        !Object.hasOwn(collection.values, index) || compositionUnknown(item)
          ? undefined
          : compositionProject(name, project, item);
      const result = compositionUnknown(value) ? compositionMissing(name) : matched(value);
      if (result.state === "unavailable") unknown ??= result;
      values.push(value as U);
      indices.push(index);
      children.push(compositionItemChild(result, index, collection.items?.[index]?.id, "projection"));
    }
    if (unknown !== undefined) return compositionResult(subject, name, children, unknown);
    const result = await compositionEvaluate(aggregate, compositionSubset(values, indices, collection.items));
    children.push(resultChild(result, collection.values.length, "aggregate"));
    return compositionResult(subject, name, children, result);
  });
}

/** Select only definite matches; an unknown selector makes the aggregate unavailable. */
export function filterWhere<T, R extends T, Subject extends CollectionValue<T>>(
  selector: BooleanMatch<T, R>,
  aggregate: BooleanMatch<CollectionValue<R>, CollectionValue<R>>,
): BooleanMatch<Subject, Subject> {
  assertBooleanMatch(selector, "filterWhere() selector", "value");
  assertBooleanMatch(aggregate, "filterWhere() aggregate", "value");
  const name = `filterWhere(${selector.name}, ${aggregate.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const values: R[] = [];
    const indices: number[] = [];
    const children: MatchDiagnosticChild[] = [];
    let unknown: BooleanMatchEvaluation<unknown> | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const value = collection.values[index];
      const result =
        !Object.hasOwn(collection.values, index) || compositionUnknown(value)
          ? compositionMissing(name)
          : await evaluateBooleanMatch(selector, value);
      if (result.state === "matched") {
        values.push(value as R);
        indices.push(index);
      }
      if (result.state === "unavailable") unknown ??= result;
      children.push(compositionItemChild(result, index, collection.items?.[index]?.id, selector.name));
    }
    if (unknown !== undefined) return compositionResult(subject, name, children, unknown);
    const result = await compositionEvaluate(aggregate, compositionSubset(values, indices, collection.items));
    children.push(resultChild(result, collection.values.length, "aggregate"));
    return compositionResult(subject, name, children, result);
  });
}

/** Compare an exact match count only after every item in a complete collection is known. */
export function countWhere<T, Subject extends CollectionValue<T>>(
  item: BooleanMatch<T, NoInfer<T>>,
  count: Match<number, "value"> & { readonly kind: "boolean" },
): BooleanMatch<Subject, Subject> {
  assertBooleanMatch(item, "countWhere() item", "value");
  assertBooleanMatch(count, "countWhere() count", "value");
  const name = `countWhere(${item.name}, ${count.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    let total = 0;
    const children: MatchDiagnosticChild[] = [];
    let unknown: BooleanMatchEvaluation<unknown> | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const value = collection.values[index];
      const result =
        !Object.hasOwn(collection.values, index) || compositionUnknown(value)
          ? compositionMissing(name)
          : await evaluateBooleanMatch(item, value);
      if (result.state === "matched") total += 1;
      if (result.state === "unavailable") unknown ??= result;
      children.push(compositionItemChild(result, index, collection.items?.[index]?.id, item.name));
    }
    if (unknown !== undefined) return compositionResult(subject, name, children, unknown);
    const result = await compositionEvaluate(count, total);
    children.push(resultChild(result, collection.values.length, "count"));
    return compositionResult(subject, name, children, result);
  });
}

/** Checks that a complete collection contains at least one item; incomplete collections stay unavailable. */
export function nonEmpty<T = unknown, Subject extends CollectionValue<T> = CollectionValue<T>>(): BooleanMatch<
  Subject,
  Subject
> {
  const name = "nonEmpty()";
  return createBooleanMatch("value", name, (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    if (collection.values.length > 0) {
      return matched(subject, createMatchDiagnostic("collection-non-empty-match", `${name} matched`, [], ">= 1 items"));
    }
    return mismatched(
      createMatchDiagnostic(
        "collection-non-empty-mismatch",
        `${name} received an empty collection`,
        [],
        ">= 1 items",
        "0 items",
      ),
    );
  });
}

/** Checks the length of a complete collection against a non-negative integer or numeric Match; incomplete collections stay unavailable. */
export function hasLength<T = unknown, Subject extends CollectionValue<T> = CollectionValue<T>>(
  expected: number | (Match<number, "value"> & { readonly kind: "boolean" }),
): BooleanMatch<Subject, Subject> {
  if (typeof expected === "number") {
    if (!Number.isSafeInteger(expected) || expected < 0) {
      throw new RangeError(`hasLength() expected must be a non-negative safe integer, got ${expected}`);
    }
    const name = `hasLength(${expected})`;
    return createBooleanMatch("value", name, (subject: Subject) => {
      const collection = compositionCollection(subject, name);
      if (collection.state === "unavailable") return collection;
      const actual = collection.values.length;
      if (actual === expected) {
        return matched(
          subject,
          createMatchDiagnostic(
            "collection-length-match",
            `${name} matched`,
            [],
            `${expected} items`,
            `${actual} items`,
          ),
        );
      }
      return mismatched(
        createMatchDiagnostic(
          "collection-length-mismatch",
          `${name} expected ${expected} items, received ${actual}`,
          [],
          `${expected} items`,
          `${actual} items`,
        ),
      );
    });
  }
  assertBooleanMatch(expected, "hasLength() expected", "value");
  const name = `hasLength(${expected.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const actual = collection.values.length;
    const result = await compositionEvaluate(expected, actual);
    const children: MatchDiagnosticChild[] = [resultChild(result, 0, "length")];
    return compositionResult(subject, name, children, result);
  });
}

/** Requires every item in a complete collection to match; a definite mismatch fails even if another item is unknown. */
export function every<T, Subject extends CollectionValue<T>>(
  item: BooleanMatch<T, NoInfer<T>>,
): BooleanMatch<Subject, Subject> {
  assertBooleanMatch(item, "every() item", "value");
  const name = `every(${item.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const children: MatchDiagnosticChild[] = [];
    let failure: BooleanMatchEvaluation<unknown> | undefined;
    let unknown: BooleanMatchEvaluation<unknown> | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const value = collection.values[index];
      const result =
        !Object.hasOwn(collection.values, index) || compositionUnknown(value)
          ? compositionMissing(name)
          : await evaluateBooleanMatch(item, value);
      if (result.state === "mismatched") failure ??= result;
      if (result.state === "unavailable") unknown ??= result;
      children.push(compositionItemChild(result, index, collection.items?.[index]?.id, item.name));
    }
    if (failure !== undefined) return compositionResult(subject, name, children, failure);
    if (unknown !== undefined) return compositionResult(subject, name, children, unknown);
    return compositionResult(subject, name, children, matched(subject));
  });
}

/** Requires at least one item in a complete collection to match; a definite match succeeds even if another item is unknown. */
export function some<T, Subject extends CollectionValue<T>>(
  item: BooleanMatch<T, NoInfer<T>>,
): BooleanMatch<Subject, Subject> {
  assertBooleanMatch(item, "some() item", "value");
  const name = `some(${item.name})`;
  return createBooleanMatch("value", name, async (subject: Subject) => {
    const collection = compositionCollection(subject, name);
    if (collection.state === "unavailable") return collection;
    const children: MatchDiagnosticChild[] = [];
    let witness: BooleanMatchEvaluation<unknown> | undefined;
    let unknown: BooleanMatchEvaluation<unknown> | undefined;
    for (let index = 0; index < collection.values.length; index += 1) {
      const value = collection.values[index];
      const result =
        !Object.hasOwn(collection.values, index) || compositionUnknown(value)
          ? compositionMissing(name)
          : await evaluateBooleanMatch(item, value);
      if (result.state === "matched") witness ??= result;
      if (result.state === "unavailable") unknown ??= result;
      children.push(compositionItemChild(result, index, collection.items?.[index]?.id, item.name));
    }
    if (witness !== undefined) return compositionResult(subject, name, children, matched(subject));
    if (unknown !== undefined) return compositionResult(subject, name, children, unknown);
    return compositionResult(
      subject,
      name,
      children,
      mismatched(createMatchDiagnostic("collection-some-mismatch", `${name} had no matching item`, [])),
    );
  });
}
