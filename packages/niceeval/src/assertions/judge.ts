// @concord-file
// @concord-implements docs/feature/judge/README.md
// @concord-implements docs/feature/judge/library.md
// @concord-implements docs/feature/judge/use-case/verify-judge.md
// @concord-implements docs/feature/judge/use-case/binary-criteria.md
// @concord-implements docs/feature/eval/use-case/judge-quality.md
import { defineBuiltinScoreMatch } from "./builtin-score-match.ts";
import { binaryJudgeRubric } from "./judge-presets.prompt.ts";
import * as Effect from "effect/Effect";
import { type ScoreMatch } from "./match.ts";
import type { JudgeMaterial } from "../judge/image.ts";
import {
  requiredJudgeText,
  exactDataObject,
  judgeMaterialBudget,
  judgeRubricAndAnchors,
  positiveInteger,
} from "./judge-definition.ts";

/** Describes a rubric measurement anchor in [0,1]; model measurements may fall between anchors and are not confidence values. */
export interface JudgeAnchor {
  readonly measurement: number;
  readonly description: string;
}
/** Defines a reusable rubric and resource budgets; explicit anchors must increase strictly and include both 0 and 1. */
export interface JudgeOptions {
  readonly rubric: string;
  readonly anchors?: readonly JudgeAnchor[] | undefined;
  readonly maxMaterialBytes?: number | undefined;
  readonly maxCalls?: number | undefined;
}
/** A reusable rubric-backed ScoreMatch; gate thresholds and point contributions belong on its assertion handle. */
export type JudgeDefinition = ScoreMatch<unknown>;

/** Configure a binary rubric and Judge budgets; anchors are not accepted. */
export type BinaryJudgeOptions = Omit<JudgeOptions, "anchors">;

export {
  snapshotScoreMatchMaterial,
  snapshotJudgeMaterial,
  projectJudgeMaterial,
  chunkUtf8,
  type CapturedImageReference,
} from "./judge-material-capture.ts";
export {
  errorSummary,
  retryAfterMs,
  isTransportFailure,
  isTransientJudgeFailure,
  interruptibleByCaller,
  responseByteCap,
  requestScoreMatchProvider,
} from "./judge-transport.ts";

/** Defines one immutable scoring standard and returns the managed Match itself. */
export function defineJudge(rubric: string, options?: Omit<JudgeOptions, "rubric">): JudgeDefinition;
export function defineJudge(options: JudgeOptions): JudgeDefinition;
export function defineJudge(
  rubricOrOptions: string | JudgeOptions,
  maybeOptions?: Omit<JudgeOptions, "rubric">,
  ...extra: readonly unknown[]
): JudgeDefinition {
  if (extra.length > 0) throw new TypeError("defineJudge() accepts (rubric, options?) or (options)");
  let normalizedInput: unknown;
  if (typeof rubricOrOptions === "string") {
    const extraOptions =
      maybeOptions === undefined
        ? {}
        : exactDataObject(maybeOptions, "defineJudge() options", ["anchors", "maxMaterialBytes", "maxCalls"]);
    normalizedInput = { ...extraOptions, rubric: rubricOrOptions };
  } else {
    if (maybeOptions !== undefined) throw new TypeError("defineJudge(options) accepts one argument");
    normalizedInput = rubricOrOptions;
  }
  const input = exactDataObject(normalizedInput, "defineJudge() options", [
    "rubric",
    "anchors",
    "maxMaterialBytes",
    "maxCalls",
  ]);
  const { rubric, anchors } = judgeRubricAndAnchors(input.rubric, input.anchors);
  const maxMaterialBytes = judgeMaterialBudget(input.maxMaterialBytes);
  const definition = defineBuiltinScoreMatch<unknown>({
    name: "rubric-judge",
    config: { rubric, anchors: anchors.map((anchor) => ({ ...anchor })) },
    llm: {
      maxMaterialBytes,
      maxCalls: input.maxCalls === undefined ? undefined : positiveInteger(input.maxCalls, "Judge maxCalls"),
    },
    score: (material, context) =>
      context.llm
        .score({ rubric, anchors, material: material as JudgeMaterial })
        .pipe(Effect.map((result) => ({ state: "measured" as const, ...result }))),
  });
  return definition;
}
/** Classify explicit material as satisfied (1) or not-satisfied (0); use .gate(1) for a required criterion. */
export function binaryJudge(rubric: string, options?: Omit<BinaryJudgeOptions, "rubric">): JudgeDefinition;
export function binaryJudge(options: BinaryJudgeOptions): JudgeDefinition;
export function binaryJudge(
  rubricOrOptions: string | BinaryJudgeOptions,
  maybeOptions?: Omit<BinaryJudgeOptions, "rubric">,
  ...extra: readonly unknown[]
): JudgeDefinition {
  if (extra.length > 0) throw new TypeError("binaryJudge() accepts (rubric, options?) or (options)");
  let normalizedInput: unknown;
  if (typeof rubricOrOptions === "string") {
    const extraOptions =
      maybeOptions === undefined
        ? {}
        : exactDataObject(maybeOptions, "binaryJudge() options", ["maxMaterialBytes", "maxCalls"]);
    normalizedInput = { ...extraOptions, rubric: rubricOrOptions };
  } else {
    if (maybeOptions !== undefined) throw new TypeError("binaryJudge(options) accepts one argument");
    normalizedInput = rubricOrOptions;
  }
  const input = exactDataObject(normalizedInput, "binaryJudge() options", ["rubric", "maxMaterialBytes", "maxCalls"]);
  const rubric = requiredJudgeText(input.rubric, "Judge rubric");
  const maxMaterialBytes = judgeMaterialBudget(input.maxMaterialBytes);
  const choices = ["satisfied", "not-satisfied"] as const;
  return defineBuiltinScoreMatch<unknown>({
    name: "binary-judge",
    config: {
      algorithm: "binary-classification",
      rubric,
      choices: [...choices],
      scores: { satisfied: 1, "not-satisfied": 0 },
    },
    llm: {
      maxMaterialBytes,
      maxCalls: input.maxCalls === undefined ? undefined : positiveInteger(input.maxCalls, "Judge maxCalls"),
    },
    score: (material, context) =>
      context.llm.classify({ rubric: binaryJudgeRubric(rubric), choices, material: material as JudgeMaterial }).pipe(
        Effect.map((result) => ({
          state: "measured" as const,
          measurement: result.choice === "satisfied" ? 1 : 0,
          rationale: result.rationale,
        })),
      ),
  });
}
