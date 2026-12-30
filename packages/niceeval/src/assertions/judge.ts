// @concord-file
// @concord-implements docs/feature/judge/README.md
// @concord-implements docs/feature/judge/library.md
// @concord-implements docs/feature/judge/use-case/verify-judge.md
// @concord-implements docs/feature/judge/use-case/binary-criteria.md
// @concord-implements docs/feature/eval/use-case/judge-quality.md
import { defineBuiltinScoreMatch } from "./builtin-score-match.ts";
import { binaryJudgeRubric } from "./judge-presets.prompt.ts";
import { CHECKLIST_RUBRIC } from "./judge-checklist.prompt.ts";
import * as Effect from "effect/Effect";
import { type ScoreMatch } from "./match.ts";
import type { JudgeMaterial } from "../judge/image.ts";
import {
  requiredJudgeText,
  exactDataObject,
  judgeMaterialBudget,
  judgeRubricAndAnchors,
  normalizeJudgeCriteria,
  positiveInteger,
} from "./judge-definition.ts";

/** Describes a rubric measurement anchor in [0,1]; model measurements may fall between anchors and are not confidence values. */
export interface GradeAnchor {
  readonly measurement: number;
  readonly description: string;
}
/** Compact score-keyed map of measurements in [0, 1] to anchor descriptions (must include 0 and 1). */
export type GradeAnchorScale = Readonly<Record<number, string>>;
/** Accepts either the canonical anchor array or a compact score-keyed map. */
export type GradeAnchorsInput = readonly GradeAnchor[] | GradeAnchorScale;

/** One independently checked checklist criterion; string shorthand defaults to weight 1. */
export type GradeCriterion =
  | string
  | {
      readonly point: string;
      readonly weight?: number | undefined;
    };

/** Checklist of at least two independently checked criteria; use defineJudge() or judge() for a single binary criterion. */
export type GradeChecklist = readonly [GradeCriterion, GradeCriterion, ...GradeCriterion[]];

/** Defines a reusable rubric and resource budgets; explicit anchors must increase strictly and include both 0 and 1. */
export interface GradeOptions {
  readonly rubric: string;
  readonly anchors?: GradeAnchorsInput | undefined;
  readonly maxMaterialBytes?: number | undefined;
  readonly maxCalls?: number | undefined;
}
/** Defines an anchor-only scoring scale without repeating a separate rubric prose line. */
export interface AnchorGradeOptions {
  readonly anchors: GradeAnchorsInput;
  readonly maxMaterialBytes?: number | undefined;
  readonly maxCalls?: number | undefined;
}
/** Configures resource budgets for checklist grading; anchors are not accepted because criteria are evaluated independently. */
export interface ChecklistGradeOptions {
  readonly maxMaterialBytes?: number | undefined;
  readonly maxCalls?: number | undefined;
}
/** A reusable rubric-backed ScoreMatch; gate thresholds and point contributions belong on its assertion handle. */
export type JudgeDefinition = ScoreMatch<unknown>;

/** Defines a reusable 0/1 rubric and resource budgets; a continuous scale belongs to defineGrade(). */
export type JudgeOptions = Omit<GradeOptions, "anchors">;

const CHECKLIST_BATCH_SIZE = 32;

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

function buildChecklistGrade(
  rawCriteria: readonly GradeCriterion[],
  maybeOptions?: ChecklistGradeOptions,
): JudgeDefinition {
  const options =
    maybeOptions === undefined
      ? {}
      : exactDataObject(maybeOptions, "defineGrade() options", ["maxMaterialBytes", "maxCalls"]);
  const criteria = normalizeJudgeCriteria(rawCriteria);
  const maxMaterialBytes = judgeMaterialBudget(options.maxMaterialBytes);
  const maxCalls = options.maxCalls === undefined ? undefined : positiveInteger(options.maxCalls, "Judge maxCalls");
  const choices = ["satisfied", "not-satisfied"] as const;
  const totalWeight = criteria.reduce((sum, entry) => sum + entry.weight, 0);
  const items = criteria.map((entry, index) => ({ id: String(index + 1), text: entry.point }));
  return defineBuiltinScoreMatch<unknown>({
    name: "checklist-judge",
    config: {
      algorithm: "checklist-classification",
      rubric: CHECKLIST_RUBRIC,
      criteria: criteria.map((entry) => ({ ...entry })),
      choices: [...choices],
      scores: { satisfied: 1, "not-satisfied": 0 },
      aggregation: "weighted-mean",
      batchSize: CHECKLIST_BATCH_SIZE,
    },
    llm: { maxMaterialBytes, maxCalls },
    score: (material, context) =>
      Effect.gen(function* () {
        let satisfiedCount = 0;
        let satisfiedWeight = 0;
        const missed: string[] = [];
        const byId = new Map(criteria.map((entry, index) => [String(index + 1), entry]));
        for (let start = 0; start < items.length; start += CHECKLIST_BATCH_SIZE) {
          const batch = items.slice(start, start + CHECKLIST_BATCH_SIZE);
          const result = yield* context.llm.batchClassify({
            rubric: CHECKLIST_RUBRIC,
            choices,
            items: batch,
            material: material as JudgeMaterial,
          });
          for (const decision of result.items) {
            const entry = byId.get(decision.id);
            if (entry === undefined) continue;
            if (decision.choice === "satisfied") {
              satisfiedCount += 1;
              satisfiedWeight += entry.weight;
            } else {
              missed.push(`#${decision.id}`);
            }
          }
        }
        const rationale =
          missed.length === 0
            ? `${satisfiedCount}/${criteria.length} criteria satisfied.`
            : `${satisfiedCount}/${criteria.length} criteria satisfied (missed: ${missed.join(", ")}).`;
        return {
          state: "measured" as const,
          measurement: satisfiedWeight / totalWeight,
          rationale,
        };
      }),
  });
}

/** Defines a reusable score from 0 to 1: a rubric, a checklist, or anchors. Register it with check(). */
export function defineGrade(rubric: string, options?: Omit<GradeOptions, "rubric">): JudgeDefinition;
export function defineGrade(criteria: GradeChecklist, options?: ChecklistGradeOptions): JudgeDefinition;
export function defineGrade(options: GradeOptions | AnchorGradeOptions): JudgeDefinition;
export function defineGrade(
  rubricOrOptions: string | GradeChecklist | GradeOptions | AnchorGradeOptions,
  maybeOptions?: Omit<GradeOptions, "rubric"> | ChecklistGradeOptions,
  ...extra: readonly unknown[]
): JudgeDefinition {
  if (extra.length > 0) throw new TypeError("defineGrade() accepts (rubric | criteria, options?) or (options)");
  if (Array.isArray(rubricOrOptions)) {
    return buildChecklistGrade(rubricOrOptions, maybeOptions as ChecklistGradeOptions | undefined);
  }
  let normalizedInput: unknown;
  if (typeof rubricOrOptions === "string") {
    const extraOptions =
      maybeOptions === undefined
        ? {}
        : exactDataObject(maybeOptions, "defineGrade() options", ["anchors", "maxMaterialBytes", "maxCalls"]);
    normalizedInput = { ...extraOptions, rubric: rubricOrOptions };
  } else {
    if (maybeOptions !== undefined) throw new TypeError("defineGrade(options) accepts one argument");
    normalizedInput = rubricOrOptions;
  }
  const input = exactDataObject(normalizedInput, "defineGrade() options", [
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
/** `defineJudge()` used to build a continuous scale, so its old options must not silently become 0/1. */
function assertBinaryJudgeInput(rubricOrOptions: unknown, maybeOptions: unknown): void {
  const continuous =
    Array.isArray(rubricOrOptions) ||
    [rubricOrOptions, maybeOptions].some((value) => typeof value === "object" && value !== null && "anchors" in value);
  if (continuous) {
    throw new TypeError("defineJudge() returns 0 or 1. Use defineGrade() for anchors or a list of criteria.");
  }
}

/** Defines a reusable 0/1 decision: satisfied is 1, not-satisfied is 0. Register it with check(). */
export function defineJudge(rubric: string, options?: Omit<JudgeOptions, "rubric">): JudgeDefinition;
export function defineJudge(options: JudgeOptions): JudgeDefinition;
export function defineJudge(
  rubricOrOptions: string | JudgeOptions,
  maybeOptions?: Omit<JudgeOptions, "rubric">,
  ...extra: readonly unknown[]
): JudgeDefinition {
  assertBinaryJudgeInput(rubricOrOptions, maybeOptions);
  if (extra.length > 0) throw new TypeError("defineJudge() accepts (rubric, options?) or (options)");
  let normalizedInput: unknown;
  if (typeof rubricOrOptions === "string") {
    const extraOptions =
      maybeOptions === undefined
        ? {}
        : exactDataObject(maybeOptions, "defineJudge() options", ["maxMaterialBytes", "maxCalls"]);
    normalizedInput = { ...extraOptions, rubric: rubricOrOptions };
  } else {
    if (maybeOptions !== undefined) throw new TypeError("defineJudge(options) accepts one argument");
    normalizedInput = rubricOrOptions;
  }
  const input = exactDataObject(normalizedInput, "defineJudge() options", ["rubric", "maxMaterialBytes", "maxCalls"]);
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
