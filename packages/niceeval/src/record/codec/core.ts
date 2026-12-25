import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type RecordJson, type RecordJsonObject } from "../definition/canonical.ts";
import {
  RecordSchemaParseOptions,
  type RecordSchemaCodec,
  type RecordSchemaFailure,
} from "../definition/schema-codec.ts";
import {
  nonEmptyRecordIssues,
  RecordIssueCodeSchema,
  recordCodecError,
  recordIssue,
  type RecordCodecDocument,
  type RecordCodecError,
  type RecordIssue,
} from "../errors/record-errors.ts";
import {
  AttemptDocumentDefinition,
  AttemptDocumentSchema as CurrentAttemptDocumentSchema,
  MemberDocumentDefinition,
  MemberDocumentSchema as CurrentMemberDocumentSchema,
  RecordSlotIdentitySchema as CurrentRecordSlotIdentitySchema,
  RunDocumentDefinition,
  RunDocumentSchema as CurrentRunDocumentSchema,
} from "../model/definition.ts";
import type { AttemptDocument, MemberDocument, RunDocument } from "../model/core.ts";

/** Kept as the one exact Schema options object for nearby non-Core codecs. */
export const RecordExactParseOptions = RecordSchemaParseOptions;

export type RunDocumentEncoded = RecordJsonObject;
export type MemberDocumentEncoded = RecordJsonObject;
export type AttemptDocumentEncoded = RecordJsonObject;
export const RecordSlotIdentitySchema = CurrentRecordSlotIdentitySchema;
export const RunDocumentSchema = CurrentRunDocumentSchema;
export const MemberDocumentSchema = CurrentMemberDocumentSchema;
export const AttemptDocumentSchema = CurrentAttemptDocumentSchema;

function schemaFailure(document: RecordCodecDocument): RecordCodecError {
  return recordCodecError({
    code: "record-schema-invalid",
    document,
    issues: [recordIssue("record-schema-invalid")],
  });
}

function invariantFailure(document: RecordCodecDocument, issues: readonly RecordIssue[]): RecordCodecError {
  const nonEmpty = nonEmptyRecordIssues(issues);
  if (nonEmpty === undefined) {
    throw new Error("Record codec invariant failure requires at least one issue");
  }
  return recordCodecError({
    code: "record-invariant-invalid",
    document,
    issues: nonEmpty,
  });
}

function failureFromSchemaCodec(document: RecordCodecDocument, failure: RecordSchemaFailure): RecordCodecError {
  if (failure.kind === "schema") {
    const isIssueCode = Schema.is(RecordIssueCodeSchema);
    const issues = failure.issues.flatMap((issue): readonly RecordIssue[] => {
      if (
        issue.message === "record-schema-invalid" ||
        !isIssueCode(issue.message) ||
        issue.path.some((segment) => typeof segment === "symbol")
      ) {
        return [];
      }
      return [recordIssue(issue.message, issue.path.map(String))];
    });
    if (issues.length > 0) return invariantFailure(document, issues);
  }
  return schemaFailure(document);
}

function decodeDefinition<Value>(
  document: RecordCodecDocument,
  definition: Pick<RecordSchemaCodec<Value>, "decode">,
  input: unknown,
): Result.Result<Value, RecordCodecError> {
  const decoded = definition.decode(input);
  return Result.isFailure(decoded)
    ? Result.fail(failureFromSchemaCodec(document, decoded.failure))
    : Result.succeed(decoded.success);
}

function isRecordJsonObject(value: RecordJson): value is RecordJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeDefinition<Value>(
  document: RecordCodecDocument,
  definition: Pick<RecordSchemaCodec<Value>, "encode">,
  value: Value,
): Result.Result<RecordJsonObject, RecordCodecError> {
  const encoded = definition.encode(value);
  if (Result.isFailure(encoded)) return Result.fail(failureFromSchemaCodec(document, encoded.failure));
  return isRecordJsonObject(encoded.success) ? Result.succeed(encoded.success) : Result.fail(schemaFailure(document));
}

/** Current Core codecs are thin adapters over the current definition declarations. */
export function decodeRunDocument(input: unknown): Result.Result<RunDocument, RecordCodecError> {
  return decodeDefinition("run", RunDocumentDefinition, input);
}

export function encodeRunDocument(value: RunDocument): Result.Result<RunDocumentEncoded, RecordCodecError> {
  return encodeDefinition("run", RunDocumentDefinition, value);
}

export function decodeMemberDocument(input: unknown): Result.Result<MemberDocument, RecordCodecError> {
  return Result.map(decodeDefinition("member", MemberDocumentDefinition, input), (value) => value as MemberDocument);
}

export function encodeMemberDocument(value: MemberDocument): Result.Result<MemberDocumentEncoded, RecordCodecError> {
  return encodeDefinition("member", MemberDocumentDefinition, value);
}

export function decodeAttemptDocument(input: unknown): Result.Result<AttemptDocument, RecordCodecError> {
  return decodeDefinition("attempt", AttemptDocumentDefinition, input);
}

export function encodeAttemptDocument(value: AttemptDocument): Result.Result<AttemptDocumentEncoded, RecordCodecError> {
  return encodeDefinition("attempt", AttemptDocumentDefinition, value);
}
