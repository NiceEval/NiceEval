import { defineRecordAttachment, RecordOwner } from "../../attachment/index.ts";
import { EvalPresentationAttachmentSchema, validateEvalPresentationAttachment } from "./schema.ts";

export * from "./schema.ts";

/** `niceeval.eval-presentation/v1`: Eval display metadata (description, tags) sealed with a Run. */
export const evalPresentationRecordAttachment = defineRecordAttachment({
  owner: RecordOwner.run,
  family: "niceeval.eval-presentation",
  schema: EvalPresentationAttachmentSchema,
  validate: validateEvalPresentationAttachment,
});
