import type { NonEmptyRecordAttachmentIssues, RecordAttachmentPayloadInvalid } from "../attachment/errors.ts";
import type { ExternalCause } from "../../shared/external-cause.ts";
import type { RecordAttachmentOwner } from "../model/core.ts";

/** A scoped write session or a draft escaped after its owning Scope closed. */
export interface RecordWriterClosed {
  readonly code: "record-writer-closed";
}

export type RecordDraftOperation = "record" | "create-attempt" | "reference" | "publish";

export type RecordDraftLifecycleState = "open" | "publishing" | "published" | "failed";

/** A draft was consumed, is publishing, or a concurrent write already failed. */
export interface RecordDraftStateError {
  readonly code: "record-draft-state-invalid" | "record-draft-write-failed";
  readonly operation: RecordDraftOperation;
  readonly state: RecordDraftLifecycleState;
}

/** Schema encoding failed before an Attachment could become durable bytes. */
export interface RecordAttachmentEncodeError {
  readonly code: "record-attachment-encode-error";
  readonly family: string;
  readonly issues: NonEmptyRecordAttachmentIssues;
  readonly schemaIssues: readonly RecordAttachmentSchemaIssue[];
}

export interface RecordAttachmentSchemaIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/** A synchronous session builder callback threw before any physical write. */
export interface RecordAttachmentCallbackFailed {
  readonly code: "record-attachment-callback-failed";
  readonly cause: ExternalCause;
}

/** A writer was paired with a definition for the other owner kind. */
export interface RecordOwnerDefinitionMismatch {
  readonly code: "record-owner-definition-mismatch";
  readonly expected: RecordAttachmentOwner;
  readonly actual: RecordAttachmentOwner;
}

/** A create-once owner/family already has a reserved write. */
export interface RecordAlreadyWritten {
  readonly code: "record-already-written";
  readonly owner: RecordAttachmentOwner;
  readonly family: string;
}

/** A forged value or an ordinary Record definition was supplied to collection start. */
export interface RecordCollectionDefinitionInvalid {
  readonly code: "record-collection-definition-invalid";
}

/** A forged value or an ordinary Record write command was supplied to append. */
export interface RecordAppendCommandInvalid {
  readonly code: "record-append-command-invalid";
}

/** Attempt completion cannot invent a collection's domain completion state. */
export interface RecordCollectionNotClosed {
  readonly code: "record-collection-not-closed";
  readonly family: string;
}

const writerClosed: RecordWriterClosed = Object.freeze({
  code: "record-writer-closed",
});

const collectionDefinitionInvalid: RecordCollectionDefinitionInvalid = Object.freeze({
  code: "record-collection-definition-invalid",
});

const appendCommandInvalid: RecordAppendCommandInvalid = Object.freeze({
  code: "record-append-command-invalid",
});

export function recordWriterClosed(): RecordWriterClosed {
  return writerClosed;
}

export function recordCollectionDefinitionInvalid(): RecordCollectionDefinitionInvalid {
  return collectionDefinitionInvalid;
}

export function recordAppendCommandInvalid(): RecordAppendCommandInvalid {
  return appendCommandInvalid;
}

export function recordCollectionNotClosed(family: string): RecordCollectionNotClosed {
  return { code: "record-collection-not-closed", family };
}

export function recordDraftStateError(input: {
  readonly code: RecordDraftStateError["code"];
  readonly operation: RecordDraftOperation;
  readonly state: RecordDraftLifecycleState;
}): RecordDraftStateError {
  return input;
}

export function recordAttachmentEncodeError(
  source: RecordAttachmentPayloadInvalid,
  family: string,
  schemaIssues: readonly RecordAttachmentSchemaIssue[] = [],
): RecordAttachmentEncodeError {
  return {
    code: "record-attachment-encode-error",
    family,
    issues: source.issues,
    schemaIssues,
  };
}

export function recordOwnerDefinitionMismatch(input: {
  readonly expected: RecordAttachmentOwner;
  readonly actual: RecordAttachmentOwner;
}): RecordOwnerDefinitionMismatch {
  return { code: "record-owner-definition-mismatch", ...input };
}

export function recordAlreadyWritten(input: {
  readonly owner: RecordAttachmentOwner;
  readonly family: string;
}): RecordAlreadyWritten {
  return { code: "record-already-written", ...input };
}
