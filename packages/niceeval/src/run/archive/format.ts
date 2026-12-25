import { createHash } from "node:crypto";
import { Data, Result } from "effect";
import * as Schema from "effect/Schema";
import { GradingIdSchema } from "../../record/codec/identifiers.ts";
import { isPortableSegment, isRecordDomainIdentity, isSha256Digest } from "../../record/model/identifiers.ts";
import { parseAttemptLocator } from "../../attempt-locator.ts";
import type { JsonValue } from "../../types.ts";

/**
 * The published archive format. Every later version reads these files, so the
 * enums are listed here instead of following the current Record model. A new
 * enum value needs a new `archiveVersion`; a new fact needs an optional field.
 */
export const ARCHIVE_VERSION = 1;

/** Largest `run.json` and largest decompressed conversation that are read or written. */
export const MAX_ARCHIVE_DOCUMENT_BYTES = 256 * 1024 * 1024;
/** Deeper JSON is rejected before any recursive step can exhaust the stack. */
const MAX_JSON_DEPTH = 256;

export type RunArchiveInvalidReason =
  | "unreadable"
  | "not-regular-file"
  | "too-large"
  | "not-json"
  | "version-unsupported"
  | "digest-mismatch"
  | "shape-invalid"
  | "conversation-mismatch"
  | "reference-missing"
  | "duplicate-id";

export class RunArchiveInvalid extends Data.TaggedError("RunArchiveInvalid")<{
  readonly runId: string;
  readonly reason: RunArchiveInvalidReason;
  readonly message: string;
  /** Only for `reference-missing`: the Run whose archive is needed, unless only a grading ID is known. */
  readonly missingRunId?: string | undefined;
}> {}

const text = (identifier: string, accepts: (value: string) => boolean) =>
  Schema.String.check(Schema.makeFilter(accepts, { identifier }));
const number = (identifier: string, accepts: (value: number) => boolean) =>
  Schema.Number.check(Schema.makeFilter(accepts, { identifier }));

const Id = text("PortableId", isPortableSegment);
/** Short, because people type it after a locator. It is unique within one Attempt only. */
const GradingId = text("GradingId", Schema.is(GradingIdSchema));
const DomainId = text("DomainId", isRecordDomainIdentity);
const Digest = text("Sha256Digest", isSha256Digest);
const Instant = text("UtcInstant", (value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});
const Text = Schema.String.check(Schema.isMinLength(1));
const Locator = text("AttemptLocator", (value) => parseAttemptLocator(value).valid);
const Currency = text("CurrencyCode", (value) => /^[A-Z]{3}$/u.test(value));
const Finite = number("Finite", Number.isFinite);
const Amount = number("NonNegative", (value) => Number.isFinite(value) && value >= 0);
const Count = number("Count", (value) => Number.isSafeInteger(value) && value >= 0);
const Revision = number("Revision", (value) => Number.isSafeInteger(value) && value > 0);

/** Key order carries no meaning in open JSON, so it is sorted to keep the files stable. */
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => [key, sortJson(item)]),
  );
}

const Json = Schema.Unknown as unknown as Schema.Codec<JsonValue>;
const JsonObject = Schema.Record(Schema.String, Json);

const ArchivedCostSchema = Schema.Struct({
  currency: Currency,
  amount: Amount,
  basis: Schema.Literals(["reported", "estimated"]),
});

const ArchivedConditionsSchema = Schema.Struct({
  displayName: Schema.optionalKey(Schema.String),
  labels: JsonObject,
  /** Omitted when the Adapter did not declare an identity. */
  adapter: Schema.optionalKey(
    Schema.Struct({
      name: Text,
      contract: Text,
      /** Omitted when the author did not claim a stable behavior. */
      behaviorRevision: Schema.optionalKey(Text),
    }),
  ),
  /** Every named model of the application. `default` repeats `model` and `reasoningEffort`. */
  models: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ model: Schema.optionalKey(Schema.String), reasoningEffort: Schema.optionalKey(Schema.String) }),
    ),
  ),
  model: Schema.optionalKey(Schema.String),
  reasoningEffort: Schema.optionalKey(Schema.String),
  flags: JsonObject,
  /** Only a Run that had neither can prove that an accepted result differs by Experiment name alone. */
  experimentHooks: Schema.optionalKey(
    Schema.Struct({
      setup: Schema.Literals(["absent", "opaque"]),
      teardown: Schema.Literals(["absent", "opaque"]),
    }),
  ),
});

const ArchivedEvalSchema = Schema.Struct({
  evalId: DomainId,
  /** Omitted when neither the manifest nor a result says it. */
  evaluationKind: Schema.optionalKey(Schema.Literals(["pass", "score"])),
  identityManifest: Json,
});

const ArchivedSlotSchema = Schema.Struct({
  slotId: Id,
  evalId: DomainId,
  attemptOrdinal: Count,
  executionIdentityDigest: Digest,
  gradingIdentityDigest: Digest,
  /** Present when the position was neither planned to start an Agent nor started one. */
  runsAgent: Schema.optionalKey(Schema.Literal(false)),
  result: Schema.Union([
    Schema.Struct({
      action: Schema.Literals(["executed", "regraded", "carried", "accepted"]),
      originRunId: Id,
      attemptId: Id,
      gradingId: GradingId,
      revision: Revision,
    }),
    Schema.Struct({
      absenceReason: Schema.Literals([
        "early-exit-satisfied",
        "budget-exhausted",
        "stopped-by-failure",
        "interrupted-before-publication",
        "dispatch-failed",
        "execution-not-requested",
      ]),
    }),
  ]),
});

const ArchivedAttemptSchema = Schema.Struct({
  attemptId: Id,
  locator: Locator,
  slotId: Id,
  outcome: Schema.Literals(["completed", "errored", "cancelled", "interrupted"]),
  durationMs: Schema.NullOr(Amount),
  inputTokens: Schema.NullOr(Count),
  outputTokens: Schema.NullOr(Count),
  costs: Schema.Array(ArchivedCostSchema),
  costComplete: Schema.Boolean,
  conversation: Schema.optionalKey(
    Schema.Struct({
      bytes: number("ConversationBytes", (value) => Number.isSafeInteger(value) && value > 0).check(
        Schema.isLessThanOrEqualTo(MAX_ARCHIVE_DOCUMENT_BYTES),
      ),
      sha256: Digest,
    }),
  ),
  /** Collected, but above the size limit. Neither field means that no conversation was collected. */
  conversationOmitted: Schema.optionalKey(Schema.Literal("too-large")),
});

const ArchivedAssertionSchema = Schema.Struct({
  entryId: Schema.String,
  label: Schema.String,
  result: Schema.Literals(["passed", "failed", "measured", "unavailable", "errored"]),
  measurement: Schema.optionalKey(Finite),
  points: Schema.optionalKey(Finite),
  gate: Schema.Boolean,
});

const ArchivedGradingSchema = Schema.Struct({
  gradingId: GradingId,
  originRunId: Id,
  attemptId: Id,
  cause: Schema.Literals(["executed", "replayed", "judge-only"]),
  baseGradingId: Schema.optionalKey(GradingId),
  verdict: Schema.Literals(["passed", "failed", "scored", "errored", "skipped"]),
  /** Present when the grading ran `t.skip(reason)`, whatever decided the Verdict. */
  skip: Schema.optionalKey(Schema.Struct({ reason: Schema.String, truncated: Schema.Boolean })),
  score: Schema.optionalKey(Finite),
  rawScore: Schema.optionalKey(Finite),
  zeroedByGate: Schema.optionalKey(Schema.Boolean),
  judgeCosts: Schema.Array(ArchivedCostSchema),
  judgeCostComplete: Schema.Boolean,
  assertions: Schema.Array(ArchivedAssertionSchema),
});

const contentFields = {
  niceevalVersion: Text,
  runId: Id,
  invocationId: Id,
  experimentId: DomainId,
  startedAt: Instant,
  completedAt: Instant,
  state: Schema.Literals(["completed", "interrupted", "failed"]),
  createdRevision: Revision,
  closeRevision: Revision,
  conditions: ArchivedConditionsSchema,
  evals: Schema.Array(ArchivedEvalSchema),
  slots: Schema.Array(ArchivedSlotSchema),
  attempts: Schema.Array(ArchivedAttemptSchema),
  gradings: Schema.Array(ArchivedGradingSchema),
};

const ArchivedRunContentSchema = Schema.Struct(contentFields);
/** Declaration order is the key order of `run.json`. */
const ArchivedRunSchema = Schema.Struct({
  archiveVersion: Schema.Literal(ARCHIVE_VERSION),
  ...contentFields,
  digest: Digest,
});

/** What a writer supplies. The version and digest belong to the codec. */
export type ArchivedRunContent = typeof ArchivedRunContentSchema.Type;
export type ArchivedRun = typeof ArchivedRunSchema.Type;
export type ArchivedSlot = ArchivedRun["slots"][number];
export type ArchivedAttempt = ArchivedRun["attempts"][number];
export type ArchivedGrading = ArchivedRun["gradings"][number];

const ArchivedConversationSchema = Schema.Struct({
  coverage: Schema.Literals(["complete", "partial"]),
  turns: Schema.Array(
    Schema.Struct({
      session: Schema.String,
      status: Schema.Literals(["completed", "failed", "waiting", "unknown"]),
      items: Schema.Array(
        Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("message"),
            role: Schema.Literals(["user", "assistant"]),
            text: Schema.String,
          }),
          Schema.Struct({
            kind: Schema.Literal("tool"),
            name: Schema.String,
            outcome: Schema.Literals(["completed", "rejected", "failed", "cancelled", "unknown"]),
            inputSummary: Schema.String,
            outputSummary: Schema.String,
          }),
          Schema.Struct({ kind: Schema.Literal("other"), type: Schema.String, summary: Schema.String }),
        ]),
      ),
    }),
  ),
});
export type ArchivedConversation = typeof ArchivedConversationSchema.Type;

export const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const encodeText = (value: string): Uint8Array => new TextEncoder().encode(value);

const invalid = (runId: string, reason: RunArchiveInvalidReason, message: string) =>
  Result.fail(new RunArchiveInvalid({ runId, reason, message }));

function compareCodeUnits(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Sorted keys, no whitespace. Undefined when the value is not plain bounded JSON. */
function canonicalJson(value: unknown, depth = 0): string | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH) return undefined;
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const part = canonicalJson(item, depth + 1);
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return `[${parts.join(",")}]`;
  }
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    // Assigning this key would change a prototype instead of adding a value.
    if (key === "__proto__") return undefined;
    const part = canonicalJson((value as Record<string, unknown>)[key], depth + 1);
    if (part === undefined) return undefined;
    parts.push(`${JSON.stringify(key)}:${part}`);
  }
  return `{${parts.join(",")}}`;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

const decodeRunShape = Schema.decodeUnknownResult(ArchivedRunSchema);
const decodeContentShape = Schema.decodeUnknownResult(ArchivedRunContentSchema);
const decodeConversationShape = Schema.decodeUnknownResult(ArchivedConversationSchema);

const gradingKey = ({ attemptId, gradingId }: { readonly attemptId: string; readonly gradingId: string }) =>
  `${attemptId}/${gradingId}`;

/** References inside one Run. Whether another Run exists is decided when archives are loaded. */
function contradiction(run: ArchivedRunContent): string | undefined {
  const evals = new Set(run.evals.map(({ evalId }) => evalId));
  const slots = new Map(run.slots.map((slot) => [slot.slotId, slot]));
  const attempts = new Map(run.attempts.map((attempt) => [attempt.attemptId, attempt]));
  const gradings = new Map(run.gradings.map((grading) => [gradingKey(grading), grading]));
  if (evals.size !== run.evals.length) return "an Eval is listed twice";
  if (slots.size !== run.slots.length) return "a Slot is listed twice";
  if (attempts.size !== run.attempts.length) return "an Attempt is listed twice";
  if (gradings.size !== run.gradings.length) return "a grading is listed twice";
  if (run.closeRevision <= run.createdRevision) return "the Run closes before it was created";
  const boundAttempts = new Set<string>();
  const boundGradings = new Set<string>();
  for (const { slotId, evalId, result } of run.slots) {
    if (!evals.has(evalId)) return `Slot ${slotId} has an unknown Eval`;
    if ("absenceReason" in result) continue;
    if (result.revision <= run.createdRevision || result.revision >= run.closeRevision)
      return `Slot ${slotId} has a revision outside the Run`;
    const attempt = attempts.get(result.attemptId);
    const grading = gradings.get(gradingKey(result));
    if ((result.action === "executed") !== (result.originRunId === run.runId))
      return `Slot ${slotId} has an origin that does not match its action`;
    if (result.action === "executed" ? attempt?.slotId !== slotId : attempt !== undefined)
      return `Slot ${slotId} does not match its Attempt`;
    const publishes = result.action === "executed" || result.action === "regraded";
    if (publishes !== (grading !== undefined)) return `Slot ${slotId} does not match its grading`;
    if (grading === undefined) continue;
    if (grading.originRunId !== result.originRunId) return `Slot ${slotId} has a grading of another Attempt`;
    if ((grading.cause === "executed") !== (result.action === "executed"))
      return `Slot ${slotId} has a grading with another cause`;
    if (boundGradings.has(gradingKey(grading))) return `grading ${gradingKey(grading)} is used twice`;
    boundGradings.add(gradingKey(grading));
    if (attempt !== undefined) boundAttempts.add(attempt.attemptId);
  }
  if (boundAttempts.size !== attempts.size) return "an Attempt has no Slot result";
  if (boundGradings.size !== gradings.size) return "a grading has no Slot result";
  for (const { attemptId, conversation, conversationOmitted } of run.attempts) {
    if (conversation !== undefined && conversationOmitted !== undefined)
      return `Attempt ${attemptId} has a conversation that is also marked as omitted`;
  }
  for (const { gradingId, cause, baseGradingId } of run.gradings) {
    if ((cause === "executed") !== (baseGradingId === undefined))
      return `grading ${gradingId} has an unexpected previous grading`;
  }
  return undefined;
}

export function encodeArchivedRun(content: ArchivedRunContent): Result.Result<Uint8Array, RunArchiveInvalid> {
  const { runId } = content;
  const shaped = decodeContentShape(content);
  if (Result.isFailure(shaped)) return invalid(runId, "shape-invalid", String(shaped.failure));
  const problem = contradiction(shaped.success);
  if (problem !== undefined) return invalid(runId, "shape-invalid", problem);
  const run = shaped.success;
  const ordered = {
    archiveVersion: ARCHIVE_VERSION,
    ...run,
    conditions: {
      ...run.conditions,
      labels: sortJson(run.conditions.labels),
      flags: sortJson(run.conditions.flags),
    },
    evals: run.evals.map((item) => ({ ...item, identityManifest: sortJson(item.identityManifest) })),
  };
  const tooLarge = () => invalid(runId, "too-large", `run.json would exceed ${MAX_ARCHIVE_DOCUMENT_BYTES} bytes`);
  try {
    const canonical = canonicalJson(ordered);
    if (canonical === undefined) return invalid(runId, "not-json", "the Run contains a value that JSON cannot keep");
    const bytes = encodeText(`${JSON.stringify({ ...ordered, digest: sha256(canonical) }, null, 2)}\n`);
    return bytes.byteLength > MAX_ARCHIVE_DOCUMENT_BYTES ? tooLarge() : Result.succeed(bytes);
  } catch (cause) {
    // The longest possible string is above the limit as well.
    if (cause instanceof RangeError) return tooLarge();
    throw cause;
  }
}

export function decodeArchivedRun(runId: string, bytes: Uint8Array): Result.Result<ArchivedRun, RunArchiveInvalid> {
  const value = parseJson(bytes);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return invalid(runId, "not-json", "run.json is not a complete JSON object");
  const { digest, ...content } = value as Record<string, unknown>;
  // A later version may change every other rule, including the digest.
  if (content.archiveVersion !== ARCHIVE_VERSION)
    return invalid(
      runId,
      "version-unsupported",
      `archiveVersion ${JSON.stringify(content.archiveVersion) ?? "is missing"} is not supported`,
    );
  const canonical = canonicalJson(content);
  if (canonical === undefined) return invalid(runId, "not-json", "run.json has unsupported nesting or values");
  if (sha256(canonical) !== digest)
    return invalid(runId, "digest-mismatch", "run.json does not match its digest; it was changed or damaged");
  const run = decodeRunShape(value);
  if (Result.isFailure(run)) return invalid(runId, "shape-invalid", String(run.failure));
  if (run.success.runId !== runId)
    return invalid(runId, "shape-invalid", `run.json belongs to Run ${run.success.runId}`);
  const problem = contradiction(run.success);
  return problem === undefined ? Result.succeed(run.success) : invalid(runId, "shape-invalid", problem);
}

/** Undefined when the conversation is above the limit. */
export function encodeArchivedConversation(value: ArchivedConversation, maximumBytes: number): Uint8Array | undefined {
  const shaped = Schema.decodeUnknownSync(ArchivedConversationSchema)(value);
  try {
    const bytes = encodeText(JSON.stringify(shaped));
    return bytes.byteLength > maximumBytes ? undefined : bytes;
  } catch (cause) {
    if (cause instanceof RangeError) return undefined;
    throw cause;
  }
}

export function decodeArchivedConversation(
  runId: string,
  attempt: ArchivedAttempt,
  bytes: Uint8Array,
): Result.Result<ArchivedConversation, RunArchiveInvalid> {
  const mismatch = (why: string) =>
    invalid(runId, "conversation-mismatch", `the conversation of Attempt ${attempt.attemptId} ${why}`);
  const expected = attempt.conversation;
  if (expected === undefined || bytes.byteLength !== expected.bytes || sha256(bytes) !== expected.sha256)
    return mismatch("does not match run.json");
  const value = decodeConversationShape(parseJson(bytes));
  return Result.isFailure(value) ? mismatch("has an unknown shape") : Result.succeed(value.success);
}
