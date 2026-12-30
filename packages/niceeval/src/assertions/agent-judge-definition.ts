// @concord-file
// @concord-implements docs/feature/judge/library.md
// @concord-implements docs/feature/judge/architecture.md

import { Predicate } from "effect";
import type { GradeAnchorsInput } from "./judge.ts";
import { judgeMaterialBudget, judgeRubricAndAnchors } from "./judge-definition.ts";

/** Configures one judge agent for conversational scoring in the Attempt's exclusive Sandbox. */
export interface JudgeAgentDefinition {
  readonly concurrent?: boolean | undefined;
  readonly instructions?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxMaterialBytes?: number | undefined;
}
/** Context target (`t`, `session`, or `turn`) that can instantiate a JudgeAgent review session. */
export interface JudgeAgentTarget<
  Kind extends import("./api.ts").AssertionEvaluationKind = import("./api.ts").AssertionEvaluationKind,
> {
  readonly evaluationKind: Kind;
}
declare const judgeAgentBrand: unique symbol;
/** Immutable callable judge agent created by defineJudgeAgent. Call `reviewer(t, options?)` to open a review session. */
export interface JudgeAgent {
  readonly [judgeAgentBrand]: true;
  <Kind extends import("./api.ts").AssertionEvaluationKind>(
    target: JudgeAgentTarget<Kind>,
    options?: import("./api.ts").JudgeAgentSessionOptions,
  ): JudgeAgentReview<Kind>;
}
/** Queues conversational messages and independently scored questions in author order. */
export interface JudgeAgentReview<Kind extends import("./api.ts").AssertionEvaluationKind = "pass" | "score"> {
  judge(criterion: string): import("./api.ts").MeasurementAssertionHandle<Kind>;
  grade(
    prompt: string,
    options: { readonly anchors: GradeAnchorsInput },
  ): import("./api.ts").MeasurementAssertionHandle<Kind>;
  grade(options: { readonly anchors: GradeAnchorsInput }): import("./api.ts").MeasurementAssertionHandle<Kind>;
  chat(message: string): void;
}
export interface NormalizedAgentJudge {
  readonly concurrent: boolean;
  readonly instructions: string;
  readonly maxTurns: number;
  readonly timeoutMs: number;
  readonly maxMaterialBytes: number | undefined;
}
/** @internal Bound opener stored per active Eval, Session, or Turn handle. */
export type JudgeAgentTargetOpener = (
  reviewer: JudgeAgent,
  options?: import("./api.ts").JudgeAgentSessionOptions,
) => JudgeAgentReview<import("./api.ts").AssertionEvaluationKind>;
const definitions = new WeakMap<object, NormalizedAgentJudge>();
const targetOpeners = new WeakMap<object, JudgeAgentTargetOpener>();
/** @internal Registers a target handle so a JudgeAgent can be called directly on it. */
export function registerJudgeAgentTarget(target: object, opener: JudgeAgentTargetOpener): void {
  targetOpeners.set(target, opener);
}
/** @internal Copies a registered JudgeAgent target opener from one context wrapper to another. */
export function forwardJudgeAgentTarget(from: object, to: object): void {
  const opener = targetOpeners.get(from);
  if (opener !== undefined) targetOpeners.set(to, opener);
}
/** @internal Validates the opaque judge agent without reading consumer properties. */
export function agentJudgeDefinitionOf(value: unknown): NormalizedAgentJudge {
  const isObjectOrFn = value !== null && (typeof value === "object" || typeof value === "function");
  const definition = isObjectOrFn ? definitions.get(value as object) : undefined;
  if (definition === undefined) throw new TypeError("JudgeAgent requires a reviewer created by defineJudgeAgent()");
  return definition;
}

function dataObject(value: unknown, label: string, allowed?: readonly string[]): Record<string, unknown> {
  if (!Predicate.isObject(value) || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (allowed !== undefined && !allowed.includes(key)))
      throw new TypeError(`${label} has unknown option ${String(key)}`);
    const property = Reflect.getOwnPropertyDescriptor(value, key);
    if (property === undefined || !("value" in property))
      throw new TypeError(`${label}.${key} must be a data property`);
    result[key] = property.value;
  }
  return result;
}

function positive(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new TypeError(`${label} must be a positive safe integer`);
  return value;
}

/** Defines an immutable callable judge agent; questions and score policies are registered at the call site. */
export function defineJudgeAgent(definition: string | JudgeAgentDefinition): JudgeAgent {
  const raw = typeof definition === "string" ? { instructions: definition } : definition;
  const input = dataObject(raw, "defineJudgeAgent() options", [
    "instructions",
    "concurrent",
    "maxTurns",
    "timeoutMs",
    "maxMaterialBytes",
  ]);
  judgeMaterialBudget(input.maxMaterialBytes);
  if (input.concurrent !== undefined && typeof input.concurrent !== "boolean")
    throw new TypeError("Judge Agent concurrent must be a boolean");
  if (
    input.instructions !== undefined &&
    (typeof input.instructions !== "string" ||
      input.instructions.trim() === "" ||
      new TextEncoder().encode(input.instructions).byteLength > 8192)
  ) {
    throw new TypeError("Judge Agent instructions must be non-empty and at most 8192 UTF-8 bytes");
  }
  const normalized: NormalizedAgentJudge = {
    concurrent: input.concurrent === true,
    instructions: (input.instructions as string | undefined) ?? "",
    maxTurns: positive(input.maxTurns, 40, "Judge Agent maxTurns"),
    timeoutMs: positive(input.timeoutMs, 600_000, "Judge Agent timeoutMs"),
    maxMaterialBytes:
      input.maxMaterialBytes === undefined
        ? undefined
        : positive(input.maxMaterialBytes, 1, "Judge Agent maxMaterialBytes"),
  };
  const reviewer = (<Kind extends import("./api.ts").AssertionEvaluationKind>(
    target: JudgeAgentTarget<Kind>,
    options?: import("./api.ts").JudgeAgentSessionOptions,
  ): JudgeAgentReview<Kind> => {
    if (target === null || (typeof target !== "object" && typeof target !== "function")) {
      throw new TypeError("JudgeAgent must be called with an active Eval, Session, or Turn context");
    }
    const opener = targetOpeners.get(target as object);
    if (opener === undefined) {
      throw new TypeError("JudgeAgent must be called with an active Eval, Session, or Turn context");
    }
    return opener(reviewer, options) as JudgeAgentReview<Kind>;
  }) as JudgeAgent;
  definitions.set(reviewer, normalized);
  return Object.freeze(reviewer);
}
/** @internal Validates the question and snapshots explicit grade anchors. */
export function agentJudgeQuestion(
  kind: "judge" | "grade",
  promptOrOptions: string | { readonly anchors: GradeAnchorsInput },
  options?: { readonly anchors: GradeAnchorsInput },
) {
  if (kind === "judge") {
    if (options !== undefined) throw new TypeError("Agent Judge judge accepts only a criterion");
    const question = judgeRubricAndAnchors(promptOrOptions, undefined);
    return { kind, rubric: question.rubric };
  }
  let rubricValue: unknown;
  let rawOptions: unknown;
  if (typeof promptOrOptions === "string") {
    rubricValue = promptOrOptions;
    rawOptions = options;
  } else if (options !== undefined) {
    if (Predicate.isObject(promptOrOptions) && !Array.isArray(promptOrOptions)) {
      throw new TypeError("Agent Judge grade(options) accepts one argument");
    }
    throw new TypeError("Judge rubric must be non-empty");
  } else {
    rubricValue = undefined;
    rawOptions = promptOrOptions;
  }
  const input = rawOptions === undefined ? {} : dataObject(rawOptions, "Agent Judge question options", ["anchors"]);
  if (input.anchors === undefined) throw new TypeError("Agent Judge grade requires anchors");
  const question = judgeRubricAndAnchors(rubricValue, input.anchors);
  // Match config capture sorts object keys; preserve that observable anchor order.
  const anchors = question.anchors.map(({ description, measurement }) => ({
    description,
    measurement: Object.is(measurement, -0) ? 0 : measurement,
  }));
  return { kind, rubric: question.rubric, anchors };
}
