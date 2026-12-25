import * as Schema from "effect/Schema";
import { defineRecordCore, type RecordSchemaLimits } from "../definition/index.ts";
import {
  AttemptIdSchema,
  EvalIdSchema,
  ExecutionIdentityDigestSchema,
  ExperimentIdSchema,
  GradingIdSchema,
  Sha256DigestSchema,
  RunIdSchema,
  SlotIdSchema,
  UtcMillisSchema,
} from "../codec/identifiers.ts";
import {
  ATTEMPT_OUTCOMES,
  GRADING_CAUSES,
  MEMBERSHIP_ACTIONS_WITH_ATTEMPT,
  MEMBERSHIP_ACTIONS_WITHOUT_ATTEMPT,
} from "./core.ts";
import { RunAbsenceReasonSchema } from "../../run/protocol.ts";
import { RunContextSchema } from "./run-context.ts";
import { validateMemberDocument, validateRunDocument } from "./validation.ts";
import type { RecordIssue } from "../errors/record-errors.ts";
import { boundedSafeTextSchema } from "../family/source-receipt/codec.ts";
import { MAX_DIAGNOSTIC_SUMMARY_BYTES } from "../family/source-receipt/limits.ts";

/** Full durable-document budget; Host separately caps each read at 1 MiB. */
export const RecordCoreDocumentLimits: RecordSchemaLimits = Object.freeze({
  maximumJsonBytes: 1024 * 1024,
  maximumDepth: 8,
  maximumNodes: 4_096,
  maximumObjectKeys: 64,
  maximumArrayItems: 256,
  maximumKeyUtf8Bytes: 256,
  maximumStringUtf8Bytes: 8 * 1024,
});

function schemaFilterIssues(issues: readonly RecordIssue[]): readonly Schema.FilterIssue[] | undefined {
  return issues.length === 0
    ? undefined
    : issues.map((issue) => ({
        path: issue.path,
        issue: issue.code,
      }));
}

export const AttemptOutcomeSchema = Schema.Literals(ATTEMPT_OUTCOMES);

/** Durable Slot ordinals are zero-based JSON-safe integers, not array indexes. */
const AttemptOrdinalSchema = Schema.Number.pipe(
  Schema.check(
    Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0, {
      identifier: "RecordAttemptOrdinal",
      description: "a zero-based non-negative JSON-safe attempt ordinal",
    }),
  ),
);

const RecordAttemptRefCurrentSchema = Schema.Struct({
  originRunId: RunIdSchema,
  attemptId: AttemptIdSchema,
});

export const RecordAttemptRefDefinition = defineRecordCore({
  schema: RecordAttemptRefCurrentSchema,
  limits: RecordCoreDocumentLimits,
});

export const RecordAttemptRefSchema = RecordAttemptRefDefinition.schema;

const RecordGradingRefSchema = Schema.Struct({ runId: RunIdSchema, gradingId: GradingIdSchema });

const RecordSlotIdentityCurrentSchema = Schema.Struct({
  slotId: SlotIdSchema,
  evalId: EvalIdSchema,
  attemptOrdinal: AttemptOrdinalSchema,
  executionIdentityDigest: ExecutionIdentityDigestSchema,
});

export const RecordSlotIdentityDefinition = defineRecordCore({
  schema: RecordSlotIdentityCurrentSchema,
  limits: RecordCoreDocumentLimits,
});

export const RecordSlotIdentitySchema = RecordSlotIdentityDefinition.schema;

const RunDocumentCurrentSchema = Schema.Struct({
  runId: RunIdSchema,
  experimentId: ExperimentIdSchema,
  context: RunContextSchema,
  startedAt: UtcMillisSchema,
  completedAt: Schema.optionalKey(UtcMillisSchema),
  expectedSlots: Schema.Array(RecordSlotIdentitySchema),
}).pipe(
  Schema.check(
    Schema.makeFilter((value) => schemaFilterIssues(validateRunDocument(value)), {
      identifier: "RecordRunDocumentInvariant",
      description: "a Run document with valid chronology, context, and expected Slots",
    }),
  ),
);

/** Contextual and ordering axioms live in this Schema. */
export const RunDocumentDefinition = defineRecordCore({
  schema: RunDocumentCurrentSchema,
  limits: {
    ...RecordCoreDocumentLimits,
    maximumJsonBytes: Number.MAX_SAFE_INTEGER,
    maximumNodes: Number.MAX_SAFE_INTEGER,
    maximumArrayItems: Number.MAX_SAFE_INTEGER,
  },
});

export const RunDocumentSchema = RunDocumentDefinition.schema;

const MemberDocumentCurrentSchema = Schema.Union([
  Schema.Struct({
    slotId: SlotIdSchema,
    action: Schema.Literals(MEMBERSHIP_ACTIONS_WITH_ATTEMPT),
    attempt: RecordAttemptRefSchema,
    grading: RecordGradingRefSchema,
  }),
  Schema.Struct({
    slotId: SlotIdSchema,
    action: Schema.Literals(MEMBERSHIP_ACTIONS_WITHOUT_ATTEMPT),
    attempt: Schema.Null,
    absenceReason: RunAbsenceReasonSchema,
  }),
]).pipe(
  Schema.check(
    Schema.makeFilter((value) => schemaFilterIssues(validateMemberDocument(value)), {
      identifier: "RecordMemberDocumentInvariant",
      description: "a Member action paired with its required Attempt reference",
    }),
  ),
);

/** Action/reference coupling lives in this Schema. */
export const MemberDocumentDefinition = defineRecordCore({
  schema: MemberDocumentCurrentSchema,
  limits: RecordCoreDocumentLimits,
});

export const MemberDocumentSchema = MemberDocumentDefinition.schema;

const AttemptDocumentCurrentSchema = Schema.Struct({
  attemptId: AttemptIdSchema,
  originRunId: RunIdSchema,
  slotId: SlotIdSchema,
  evalId: EvalIdSchema,
  executionIdentityDigest: ExecutionIdentityDigestSchema,
  outcome: AttemptOutcomeSchema,
});

/** Aggregate ownership is checked where the Run is read. */
export const AttemptDocumentDefinition = defineRecordCore({
  schema: AttemptDocumentCurrentSchema,
  limits: RecordCoreDocumentLimits,
});

export const AttemptDocumentSchema = AttemptDocumentDefinition.schema;

export const GradingDocumentSchema = Schema.Struct({
  attemptId: AttemptIdSchema,
  gradingId: GradingIdSchema,
  runId: RunIdSchema,
  gradingIdentityDigest: Sha256DigestSchema,
  cause: Schema.Literals(GRADING_CAUSES),
  baseGradingId: Schema.UndefinedOr(GradingIdSchema),
  skip: Schema.UndefinedOr(
    Schema.Struct({ reason: boundedSafeTextSchema(MAX_DIAGNOSTIC_SUMMARY_BYTES), truncated: Schema.Boolean }),
  ),
});
