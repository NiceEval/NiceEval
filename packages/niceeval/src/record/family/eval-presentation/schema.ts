import * as Schema from "effect/Schema";
import { EvalIdSchema } from "../../codec/identifiers.ts";
import { recordAttachmentIssue, type RecordAttachmentIssue } from "../../attachment/index.ts";
import { isCanonicalIdentitySequence } from "../common.ts";

/** Run-owned Eval display snapshot; never enters execution identity, reuse or the source barrier. */
export const EvalPresentationEntrySchema = Schema.Struct({
  evalId: EvalIdSchema,
  description: Schema.optionalKey(Schema.String),
  tags: Schema.Array(Schema.String),
});
export type EvalPresentationEntry = Schema.Schema.Type<typeof EvalPresentationEntrySchema>;

export const EvalPresentationAttachmentSchema = Schema.Struct({
  entries: Schema.Array(EvalPresentationEntrySchema),
});
export type EvalPresentationAttachment = Schema.Schema.Type<typeof EvalPresentationAttachmentSchema>;

export function validateEvalPresentationAttachment(
  value: EvalPresentationAttachment,
): readonly RecordAttachmentIssue[] {
  if (!isCanonicalIdentitySequence(value.entries.map((entry) => entry.evalId))) {
    return [recordAttachmentIssue("record-attachment-schema-invalid", ["entries"])];
  }
  return [];
}
