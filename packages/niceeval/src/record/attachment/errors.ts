import * as Schema from "effect/Schema";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";
import type { RecordAttachmentOwner } from "../model/core.ts";

/** Attachment-local data and closure failures for the closed fixed catalog. */
export const RecordAttachmentIssueCodeSchema = Schema.Literals([
  "record-attachment-owner-invalid",
  "record-attachment-schema-id-mismatch",
  "record-attachment-schema-invalid",
  "record-attachment-payload-invalid",
  "record-attachment-json-invalid",
  "record-attachment-blob-refs-invalid",
  "record-attachment-blob-ref-illegal",
  "record-attachment-blob-ref-missing",
  "record-attachment-blob-ref-extra",
  "record-attachment-blob-ref-duplicate",
  "record-attachment-closure-mismatch",
  "record-attachment-snapshot-bytes-invalid",
  "record-attachment-blob-budget-exceeded",
  "record-attachment-materialized-invalid",
  "record-attachment-family-invalid",
]);

export type RecordAttachmentIssueCode = Schema.Schema.Type<typeof RecordAttachmentIssueCodeSchema>;

export interface RecordAttachmentIssue {
  readonly code: RecordAttachmentIssueCode;
  readonly path: readonly string[];
}

export type NonEmptyRecordAttachmentIssues = readonly [RecordAttachmentIssue, ...RecordAttachmentIssue[]];

export function recordAttachmentIssue(
  code: RecordAttachmentIssueCode,
  path: readonly string[] = [],
): RecordAttachmentIssue {
  return { code, path };
}

export function nonEmptyRecordAttachmentIssues(
  issues: readonly RecordAttachmentIssue[],
): NonEmptyRecordAttachmentIssues | undefined {
  const [first, ...rest] = issues;
  return first === undefined ? undefined : [first, ...rest];
}

function nonEmptyOrInvariant(issues: readonly RecordAttachmentIssue[]): NonEmptyRecordAttachmentIssues {
  const result = nonEmptyRecordAttachmentIssues(issues);
  if (result === undefined) throw new Error("RecordAttachment error requires at least one issue");
  return result;
}

export interface RecordAttachmentPayloadInvalid {
  readonly code: "record-attachment-payload-invalid";
  readonly issues: NonEmptyRecordAttachmentIssues;
}

export interface RecordAttachmentClosureInvalid {
  readonly code: "record-attachment-closure-invalid";
  readonly issues: NonEmptyRecordAttachmentIssues;
}

/**
 * Stable failures of the registry-free Attachment SPI. Callback causes stay on
 * the in-memory failure and must not be serialized into a Record envelope.
 */
export type RecordAttachmentSpiFailure =
  | {
      readonly code: "invalid-family-definition";
    }
  | {
      readonly code: "duplicate-family";
      readonly owner: RecordAttachmentOwner;
      readonly family: string;
    }
  | {
      readonly code: "owner-mismatch";
      readonly expected: RecordAttachmentOwner;
      readonly actual: RecordAttachmentOwner;
    }
  | {
      readonly code: "exact-decode-failed";
    }
  | {
      readonly code: "invariant-failed";
      readonly issues: NonEmptyRecordAttachmentIssues;
    }
  | {
      readonly code: "content-closure-failed";
      readonly issues: NonEmptyRecordAttachmentIssues;
    }
  | {
      readonly code: "reference-closure-failed";
    }
  | {
      readonly code: "resource-budget-exceeded";
      readonly resource: "value" | "content" | "reference";
    };

/** Synchronous declaration factories fail before a catalog can gain authority. */
export class RecordAttachmentSpiDefinitionError extends Error {
  readonly cause: ExternalCause | undefined;
  readonly code: "invalid-family-definition";
  constructor(code: "invalid-family-definition" = "invalid-family-definition", cause?: unknown) {
    const normalized = cause === undefined ? undefined : normalizeExternalCause(cause);
    super("Invalid Record Attachment family definition", { cause: normalized });
    this.code = code;
    this.cause = normalized;
    this.name = "RecordAttachmentSpiDefinitionError";
  }
}

export function recordAttachmentPayloadInvalid(
  issues: readonly RecordAttachmentIssue[],
): RecordAttachmentPayloadInvalid {
  return {
    code: "record-attachment-payload-invalid",
    issues: nonEmptyOrInvariant(issues),
  };
}

export function recordAttachmentClosureInvalid(
  issues: readonly RecordAttachmentIssue[],
): RecordAttachmentClosureInvalid {
  return {
    code: "record-attachment-closure-invalid",
    issues: nonEmptyOrInvariant(issues),
  };
}
