import { ModelRolesWireSchema, type ModelRolesWire } from "../../model-roles.ts";
import { AdapterCleanupTimeoutMsSchema } from "../../shared/adapter-cleanup.ts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  defineRecordCore,
  type RecordJson,
  type RecordJsonObject,
  type RecordSchemaLimits,
} from "../definition/index.ts";
import type { RecordSchemaFailure } from "../definition/schema-codec.ts";
import { ExperimentIdSchema } from "../codec/identifiers.ts";
import {
  nonEmptyRecordIssues,
  recordIssue,
  type NonEmptyRecordIssues,
  type RecordIssue,
} from "../errors/record-errors.ts";
import type { ExperimentId } from "./identifiers.ts";

/** The complete budget for one immutable, self-explaining Run context. */
export const RunContextLimits: RecordSchemaLimits = Object.freeze({
  maximumJsonBytes: 256 * 1024,
  maximumDepth: 8,
  maximumNodes: 4_096,
  maximumObjectKeys: 64,
  maximumArrayItems: 256,
  maximumKeyUtf8Bytes: 256,
  maximumStringUtf8Bytes: 8 * 1024,
});

export type RunContextJsonValue = RecordJson;
export type RunContextJsonObject = RecordJsonObject;

/** Record JSON boundary: credential-free Adapter identity keeps historical omitted keys absent. */
export type AdapterIdentity = null | {
  readonly name: string;
  /** Descriptive contract name; pairing and capabilities use runtime construction evidence. */
  readonly contract: string;
  /** `null` means the author did not claim a stable behavior revision. */
  readonly behaviorRevision: string | null;
  /** Custom Adapter cleanup budget; absent when not applicable or not recorded. */
  readonly cleanupTimeoutMs?: number;
};

export interface RunPluginIdentity {
  readonly name: string;
  readonly key: string;
  readonly identity: RunContextJsonObject;
}

/** Record JSON boundary: historical missing identity claims remain omitted during encoding. */
export interface RunExecutionContext {
  readonly plugins?: readonly RunPluginIdentity[];
  readonly models?: ModelRolesWire;
  readonly adapter: AdapterIdentity;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  /** Secret-free author-declared JSON. Its meaning is deliberately not inferred. */
  readonly flags: RunContextJsonObject;
  /** Declared execution inputs; omission in historical data means unknown. */
  readonly experimentHooks?: {
    readonly setup: "absent" | "opaque";
    readonly teardown: "absent" | "opaque";
  };
}

/** Core history required to interpret the sealed Run without current configuration. */
export interface RunContext {
  readonly experimentId: ExperimentId;
  readonly execution: RunExecutionContext;
  readonly labels: Readonly<Record<string, string | number>>;
}

/**
 * `flags` is intentionally an open v1 JSON object. Keep its recursive exact
 * JSON shape in Schema rather than reducing it to an opaque runtime guard.
 */
const RunContextJsonValueSchema: Schema.Codec<RunContextJsonValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Number,
    Schema.String,
    Schema.Array(RunContextJsonValueSchema),
    Schema.Record(Schema.String, RunContextJsonValueSchema),
  ]),
);

const RunContextJsonObjectSchema: Schema.Codec<RunContextJsonObject> = Schema.Record(
  Schema.String,
  RunContextJsonValueSchema,
);

const NonEmptyStringSchema = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));

export const AdapterIdentitySchema = Schema.NullOr(
  Schema.Struct({
    name: NonEmptyStringSchema,
    contract: NonEmptyStringSchema,
    behaviorRevision: Schema.NullOr(NonEmptyStringSchema),
    cleanupTimeoutMs: Schema.optionalKey(AdapterCleanupTimeoutMsSchema),
  }),
);

export const RunPluginIdentitySchema: Schema.Codec<RunPluginIdentity> = Schema.Struct({
  name: NonEmptyStringSchema,
  key: NonEmptyStringSchema,
  identity: RunContextJsonObjectSchema,
});

const RunExecutionContextSchema: Schema.Codec<RunExecutionContext> = Schema.Struct({
  plugins: Schema.optionalKey(Schema.Array(RunPluginIdentitySchema)),
  models: Schema.optionalKey(ModelRolesWireSchema),
  adapter: AdapterIdentitySchema,
  model: Schema.NullOr(Schema.String),
  reasoningEffort: Schema.NullOr(Schema.String),
  flags: RunContextJsonObjectSchema,
  experimentHooks: Schema.optionalKey(
    Schema.Struct({
      setup: Schema.Literals(["absent", "opaque"]),
      teardown: Schema.Literals(["absent", "opaque"]),
    }),
  ),
}).check(
  Schema.makeFilter(
    (value) =>
      value.models === undefined ||
      (value.model === (value.models.default?.model ?? null) &&
        value.reasoningEffort === (value.models.default?.reasoningEffort ?? null)),
  ),
);

const RunLabelsSchema: Schema.Codec<Readonly<Record<string, string | number>>> = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number.check(Schema.isFinite())]),
);

const RunContextCurrentSchema = Schema.Struct({
  experimentId: ExperimentIdSchema,
  execution: RunExecutionContextSchema,
  labels: RunLabelsSchema,
});

/** Run Context is Core, not an Attachment. */
const RunContextDefinition = defineRecordCore({
  schema: RunContextCurrentSchema,
  limits: RunContextLimits,
});

export const RunContextSchema = RunContextDefinition.schema;

function issuesFromFailure(failure: RecordSchemaFailure): NonEmptyRecordIssues {
  const issue: RecordIssue =
    failure.kind === "canonical"
      ? recordIssue(
          failure.failure.code === "record-json-limit-exceeded"
            ? "record-run-context-size-exceeded"
            : "record-run-context-invalid",
          failure.failure.path,
        )
      : recordIssue("record-run-context-invalid");
  const issues = nonEmptyRecordIssues([issue]);
  if (issues === undefined) throw new Error("Run context failure must contain one issue");
  return issues;
}

/** Decode, canonicalize, validate exactly, and deep-freeze the current Context. */
export function canonicalizeRunContext(input: unknown): Result.Result<RunContext, NonEmptyRecordIssues> {
  const decoded = RunContextDefinition.decode(input);
  return Result.isFailure(decoded) ? Result.fail(issuesFromFailure(decoded.failure)) : Result.succeed(decoded.success);
}

/** The one canonical byte form a Run stores and seals. */
export function encodeRunContext(context: RunContext): Uint8Array {
  const encoded = RunContextDefinition.encode(context);
  if (Result.isFailure(encoded)) throw new Error("Run context cannot be encoded within its limits");
  return new TextEncoder().encode(JSON.stringify(encoded.success));
}

export function validateRunContext(input: unknown): readonly RecordIssue[] {
  const decoded = canonicalizeRunContext(input);
  return Result.isFailure(decoded) ? decoded.failure : [];
}
