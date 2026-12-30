import { IdentityDeltaSchema, IdentityExplanationSchema } from "../../../runner/manifest.ts";
import { StateExecutionBindingSchema } from "../../../state/protocol.ts";
import { Schema } from "effect";
import { ExperimentOutputFields } from "./output-protocol.ts";

export const EXP_PLAN_FORMAT = "niceeval.exp-plan";
export const EXP_PLAN_VERSION = 6;

/** Shared strict comparison shape for every dry-plan projection. */
export const ExecutionComparisonSchema = Schema.Struct({
  attachment: Schema.Literals(["core", "niceeval.assertions", "niceeval.runner-activities"]),
  recordedClaim: Schema.Literals([
    "execution-identity",
    "grading-identity",
    "attempt-outcome",
    "assertion-verdict",
    "execution-duration",
  ]),
  sourceState: Schema.Literals(["available", "unavailable", "unsupported", "invalid"]),
  result: Schema.Literals(["match", "mismatch", "ineligible", "not-comparable"]),
  reason: Schema.String,
  explanation: Schema.optionalKey(IdentityExplanationSchema),
}).check(
  Schema.makeFilter(
    (comparison) =>
      (comparison.recordedClaim !== "execution-identity" && comparison.recordedClaim !== "grading-identity") ||
      comparison.result !== "mismatch" ||
      comparison.explanation !== undefined,
  ),
);

const attachmentRead = <S extends Schema.ConstraintDecoder<unknown>>(value: S) =>
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("available"), value }),
    Schema.Struct({ state: Schema.Literal("not-recorded") }),
    Schema.Struct({ state: Schema.Literal("unsupported"), family: Schema.String, revision: Schema.Number }),
    Schema.Struct({ state: Schema.Literal("invalid"), issues: Schema.Array(Schema.Unknown) }),
  ]);

const TargetSchema = Schema.Struct({
  runId: Schema.String,
  slotId: Schema.String,
  ...ExperimentOutputFields,
  evalId: Schema.String,
  executionIdentityDigest: Schema.optional(Schema.String),
  attempt: Schema.Number,
});
const SourceSchema = Schema.Struct({
  attemptId: Schema.String,
  locator: Schema.String,
  origin: Schema.Struct({ runId: Schema.String, slotId: Schema.String }),
  sourceBarrier: Schema.Struct({ runId: Schema.String, startedAt: Schema.Number }),
  evaluationKind: Schema.Literals(["pass", "score"]),
});
const ScoreSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("not-applicable") }),
  Schema.Struct({ state: Schema.Literal("applicable"), attachment: attachmentRead(Schema.Unknown) }),
]);
const ExecutionErrorsSchema = attachmentRead(
  Schema.Array(
    Schema.Struct({
      kind: Schema.Literal("execution-error"),
      code: Schema.String,
      phase: Schema.String,
      summary: Schema.String,
      causes: Schema.Array(Schema.Struct({ code: Schema.String, summary: Schema.String })),
    }),
  ),
);
const ReadbackSchema = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("reused"),
    target: TargetSchema,
    source: SourceSchema,
    verdict: Schema.Literals(["passed", "failed"]),
    score: ScoreSchema,
    executionErrors: ExecutionErrorsSchema,
  }),
  Schema.Struct({
    state: Schema.Literal("prior"),
    target: TargetSchema,
    source: SourceSchema,
    verdict: attachmentRead(Schema.Literals(["passed", "failed", "errored", "skipped"])),
    score: ScoreSchema,
    executionErrors: ExecutionErrorsSchema,
    sourceFiles: Schema.Union([
      attachmentRead(Schema.Array(Schema.Struct({ path: Schema.String, sha256: Schema.String }))),
      Schema.Struct({ state: Schema.Literal("origin-run-missing") }),
      Schema.Struct({ state: Schema.Literal("origin-run-invalid"), issues: Schema.Array(Schema.Unknown) }),
      Schema.Struct({ state: Schema.Literal("projection-invalid") }),
    ]),
  }),
]);

export const WorkspaceAccessPlanSchema = Schema.Struct({
  collection: Schema.Literals(["required", "best-effort"]),
  scope: Schema.Literal("agent-workspace"),
  phase: Schema.Literal("post-run"),
});

export const BeforeCacheDryWarningSchema = Schema.Struct({
  code: Schema.Literals([
    "before-cache-frequency-inversion",
    "before-cache-prefix-split",
    "before-cache-agent-install-fanout",
    "before-cache-replacement-conflict",
  ]),
  message: Schema.String,
});

export const BeforeCacheDrySummarySchema = Schema.Struct({
  nodes: Schema.Number,
  publicationPoints: Schema.Number,
  singlePairLeaves: Schema.Number,
  agentDerivedPublications: Schema.Number,
  warnings: Schema.Array(BeforeCacheDryWarningSchema),
});

export const ExpPlanWarningSchema = Schema.Struct({
  code: Schema.Literals(["self-judge", "experiment-timeout-shorter-than-eval"]),
  experimentId: Schema.String,
  evalId: Schema.optional(Schema.String),
  message: Schema.String,
});

/** Pre-execution planning warning emitted for configuration risks such as self-judging or truncated timeouts. */
export type ExpPlanWarning = Schema.Schema.Type<typeof ExpPlanWarningSchema>;

const RegradeBlockedSchema = Schema.Struct({
  code: Schema.String,
  summary: Schema.String,
  source: Schema.optional(Schema.Struct({ path: Schema.String, line: Schema.Number })),
});

const PlannedActionSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("reuse") }),
  Schema.Struct({
    state: Schema.Literal("regrade"),
    method: Schema.Literals(["replay", "judge-only"]),
    judgeCalls: Schema.Struct({ atMost: Schema.NullOr(Schema.Number) }),
    mayNeedRun: Schema.Boolean,
    deltas: Schema.Array(IdentityDeltaSchema),
  }),
  Schema.Struct({ state: Schema.Literal("execute"), regradeBlocked: Schema.optional(RegradeBlockedSchema) }),
]);

const RegradeJudgeCallsSchema = Schema.Struct({
  atMost: Schema.NullOr(Schema.Number),
  unbounded: Schema.Array(
    Schema.Struct({
      evalId: Schema.String,
      assertions: Schema.Array(
        Schema.Struct({ ordinal: Schema.Number, label: Schema.optional(Schema.String), criterion: Schema.String }),
      ),
    }),
  ),
});

/** The complete machine document emitted by `niceeval exp --dry --json`. */
export const ExpPlanDocumentSchema = Schema.Struct({
  format: Schema.Literal(EXP_PLAN_FORMAT),
  schemaVersion: Schema.Literal(EXP_PLAN_VERSION),
  total: Schema.Number,
  evals: Schema.Number,
  configs: Schema.Number,
  attempts: Schema.Number,
  reused: Schema.Number,
  regradeJudgeCalls: RegradeJudgeCallsSchema,
  matrix: Schema.Array(
    Schema.Struct({
      ...ExperimentOutputFields,
      evalId: Schema.String,
      workspaceAccess: Schema.optional(WorkspaceAccessPlanSchema),
      evalGroupId: Schema.optional(Schema.String),
      evalGroupIndex: Schema.optional(Schema.Number),
      slots: Schema.Array(
        Schema.Struct({
          runId: Schema.String,
          slotId: Schema.String,
          ...ExperimentOutputFields,
          evalId: Schema.String,
          executionIdentityDigest: Schema.String,
          identity: Schema.Struct({ execution: Schema.String, grading: Schema.String }),
          attempt: Schema.Number,
          evalGroupId: Schema.optional(Schema.String),
          evalGroupIndex: Schema.optional(Schema.Number),
          state: Schema.Literals(["reused", "gap"]),
          action: PlannedActionSchema,
          /** Every reason that prevents a new grading; `action.regradeBlocked` is the first. */
          regradeBlocks: Schema.optional(Schema.Array(RegradeBlockedSchema)),
          comparisons: Schema.Array(ExecutionComparisonSchema),
          issues: Schema.optional(
            Schema.Array(
              Schema.Struct({
                code: Schema.Literal("dynamic-module-unresolved"),
                path: Schema.Array(Schema.String),
                file: Schema.String,
                line: Schema.Number,
                column: Schema.Number,
              }),
            ),
          ),
          reason: Schema.optional(Schema.String),
          scope: Schema.optional(Schema.String),
        }),
      ),
      readbacks: Schema.Array(ReadbackSchema),
      locked: Schema.optional(Schema.Literal(true)),
    }),
  ),
  plugins: Schema.Array(Schema.Unknown),
  groups: Schema.Array(
    Schema.Struct({
      ...ExperimentOutputFields,
      evalGroupId: Schema.String,
      state: Schema.Array(StateExecutionBindingSchema),
    }),
  ),
  beforeCache: Schema.optional(BeforeCacheDrySummarySchema),
  warnings: Schema.optional(Schema.Array(ExpPlanWarningSchema)),
});

/** Describes an exp invocation plan for machine consumers; reading a plan does not execute it or publish Attempt results. */
export type ExpPlanDocument = Schema.Schema.Type<typeof ExpPlanDocumentSchema>;

/** Strictly decode the single document written by `niceeval exp --dry --json`. */
export function decodeExpPlanDocument(input: unknown): ExpPlanDocument {
  return Schema.decodeUnknownSync(ExpPlanDocumentSchema, { errors: "all", onExcessProperty: "error" })(input);
}

/** Strict decoder for comparisons printed by accept preflight diagnostics. */
export function decodeExecutionComparisons(input: unknown) {
  return Schema.decodeUnknownSync(Schema.Array(ExecutionComparisonSchema), {
    errors: "all",
    onExcessProperty: "error",
  })(input);
}
