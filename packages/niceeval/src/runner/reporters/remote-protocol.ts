// Canonical Remote HTTP reporter wire protocol: Effect Schemas, TypeScript
// types, HTTP header constants, and runtime decoders shared by the built-in
// `Remote()` reporter and external receivers (e.g. eval-center).

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** Protocol version advertised via {@link REMOTE_PROTOCOL_VERSION_HEADER} on all Remote HTTP requests. */
export const REMOTE_PROTOCOL_VERSION = "niceeval.remote/v1" as const;

/** HTTP header carrying the URL-encoded project display name on portable Record uploads. */
export const REMOTE_PROJECT_NAME_HEADER = "X-NiceEval-Project-Name" as const;

/** HTTP header identifying the Remote reporter wire protocol version on live and upload requests. */
export const REMOTE_PROTOCOL_VERSION_HEADER = "X-NiceEval-Remote-Protocol" as const;

const FiniteNumberSchema = Schema.Number.pipe(Schema.check(Schema.isFinite()));

const NonNegativeFiniteNumberSchema = Schema.Number.pipe(
  Schema.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
);

const NonNegativeIntegerSchema = Schema.Number.pipe(
  Schema.check(Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0)),
);

/** Schema for live score metrics attached to a completed scored Attempt event. */
export const RemoteEvalScoreSchema = Schema.Struct({
  earned: FiniteNumberSchema,
  rawEarned: Schema.optional(FiniteNumberSchema),
  possible: Schema.optional(NonNegativeFiniteNumberSchema),
  zeroedByGate: Schema.optional(Schema.Boolean),
});

/** Live score metrics attached to a completed scored Attempt event; `possible` is optional because live Attempt results do not always know rubric bounds before Record inspection. */
export type RemoteEvalScore = Schema.Schema.Type<typeof RemoteEvalScoreSchema>;

/** Schema for live token and request counters attached to a completed Attempt event. */
export const RemoteEvalTokensSchema = Schema.Struct({
  input: Schema.optional(NonNegativeIntegerSchema),
  output: Schema.optional(NonNegativeIntegerSchema),
  requests: Schema.optional(NonNegativeIntegerSchema),
});

/** Live token and request counters attached to a completed Attempt event. */
export type RemoteEvalTokens = Schema.Schema.Type<typeof RemoteEvalTokensSchema>;

const RemoteInvocationStartEventSchema = Schema.Struct({
  type: Schema.Literal("invocation:start"),
  invocationId: Schema.String,
  startedAt: Schema.String,
  evalIds: Schema.Array(Schema.String),
  totalAttempts: NonNegativeIntegerSchema,
  runIds: Schema.Record(Schema.String, Schema.String),
});

const RemoteEvalStartEventSchema = Schema.Struct({
  type: Schema.Literal("eval:start"),
  invocationId: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.optional(Schema.String),
  attempt: NonNegativeIntegerSchema,
  model: Schema.optional(Schema.String),
  at: Schema.String,
});

const RemoteAttemptPhaseEventSchema = Schema.Struct({
  type: Schema.Literal("attempt:phase"),
  invocationId: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.optional(Schema.String),
  attempt: NonNegativeIntegerSchema,
  phase: Schema.String,
  detail: Schema.optional(Schema.String),
  at: Schema.String,
});

const RemoteEvalCompleteEventSchema = Schema.Struct({
  type: Schema.Literal("eval:complete"),
  invocationId: Schema.String,
  evalId: Schema.String,
  experimentId: Schema.optional(Schema.String),
  attempt: NonNegativeIntegerSchema,
  model: Schema.optional(Schema.String),
  verdict: Schema.String,
  durationMs: Schema.optional(NonNegativeFiniteNumberSchema),
  costUSD: Schema.optional(NonNegativeFiniteNumberSchema),
  score: Schema.optional(RemoteEvalScoreSchema),
  tokens: Schema.optional(RemoteEvalTokensSchema),
  error: Schema.optional(Schema.String),
  at: Schema.String,
});

const RemoteHeartbeatEventSchema = Schema.Struct({
  type: Schema.Literal("heartbeat"),
  invocationId: Schema.String,
  at: Schema.String,
});

const RemoteInvocationCompleteEventSchema = Schema.Struct({
  type: Schema.Literal("invocation:complete"),
  invocationId: Schema.String,
  status: Schema.String,
  completedAt: Schema.String,
  uploadedRunIds: Schema.Array(Schema.String),
});

/** Schema for the discriminated union of all live progress events sent by the Remote reporter. */
export const RemoteLiveEventSchema = Schema.Union([
  RemoteInvocationStartEventSchema,
  RemoteEvalStartEventSchema,
  RemoteAttemptPhaseEventSchema,
  RemoteEvalCompleteEventSchema,
  RemoteHeartbeatEventSchema,
  RemoteInvocationCompleteEventSchema,
]);

/** One live progress event emitted by the Remote reporter, discriminated by `type`. */
export type RemoteLiveEvent = Schema.Schema.Type<typeof RemoteLiveEventSchema>;

/** Schema for the batched live event envelope accepted by a Remote receiver's `/live` endpoint. */
export const RemoteLiveBatchPayloadSchema = Schema.Struct({
  events: Schema.Array(RemoteLiveEventSchema),
  projectName: Schema.optional(Schema.String),
});

/** Batched live event envelope carrying one or more {@link RemoteLiveEvent} items and an optional project display name. */
export type RemoteLiveBatchPayload = Schema.Schema.Type<typeof RemoteLiveBatchPayloadSchema>;

/** Schema for the `/live` HTTP request body: either a single live event or a batched event envelope. */
export const RemoteLivePayloadSchema = Schema.Union([RemoteLiveEventSchema, RemoteLiveBatchPayloadSchema]);

/** Wire payload accepted by a Remote receiver's `/live` endpoint: either a single event or a batch envelope. */
export type RemoteLivePayload = Schema.Schema.Type<typeof RemoteLivePayloadSchema>;

/** Schema for the JSON response returned by a Remote receiver's `/upload` endpoint after ingesting a portable Record. */
export const RemoteUploadResponseSchema = Schema.Struct({
  importedRunIds: Schema.optional(Schema.Array(Schema.String)),
  updatedRunIds: Schema.optional(Schema.Array(Schema.String)),
  url: Schema.optional(Schema.String),
});

/** Parsed response returned by a Remote receiver's `/upload` endpoint. */
export type RemoteUploadResponse = Schema.Schema.Type<typeof RemoteUploadResponseSchema>;

/** Returns a validated Remote protocol value or a rejection reason; check `success` before reading `value`. */
export type RemoteProtocolDecodeResult<Value> =
  | { readonly success: true; readonly value: Value }
  | { readonly success: false; readonly reason: string };

const decodeLiveEventUnknown = Schema.decodeUnknownResult(RemoteLiveEventSchema, { errors: "all" });
const decodeLivePayloadUnknown = Schema.decodeUnknownResult(RemoteLivePayloadSchema, { errors: "all" });
const decodeUploadResponseUnknown = Schema.decodeUnknownResult(RemoteUploadResponseSchema, { errors: "all" });

/** Decodes and validates a single Remote live progress event from untrusted JSON input. */
export function decodeRemoteLiveEvent(input: unknown): RemoteProtocolDecodeResult<RemoteLiveEvent> {
  const decoded = decodeLiveEventUnknown(input);
  return Result.isSuccess(decoded)
    ? { success: true, value: decoded.success }
    : { success: false, reason: String(decoded.failure) };
}

/**
 * Decodes a `/live` request payload (either a single {@link RemoteLiveEvent} or a
 * {@link RemoteLiveBatchPayload}) and normalizes it into a {@link RemoteLiveBatchPayload}.
 */
export function decodeRemoteLivePayload(input: unknown): RemoteProtocolDecodeResult<RemoteLiveBatchPayload> {
  const decoded = decodeLivePayloadUnknown(input);
  if (Result.isFailure(decoded)) {
    return { success: false, reason: String(decoded.failure) };
  }
  const value = decoded.success;
  return "events" in value ? { success: true, value } : { success: true, value: { events: [value] } };
}

/** Decodes and validates a JSON response body returned by a Remote receiver's `/upload` endpoint. */
export function decodeRemoteUploadResponse(input: unknown): RemoteProtocolDecodeResult<RemoteUploadResponse> {
  const decoded = decodeUploadResponseUnknown(input);
  return Result.isSuccess(decoded)
    ? { success: true, value: decoded.success }
    : { success: false, reason: String(decoded.failure) };
}
