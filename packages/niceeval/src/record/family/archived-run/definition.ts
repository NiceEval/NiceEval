import { defineRecordAttachment, RecordOwner } from "../../attachment/index.ts";
import { ArchivedRunAttachmentSchema } from "./schema.ts";

export * from "./schema.ts";

/** The only Attachment of a Run whose source is `archive`. No other Run has it. */
export const archivedRunRecordAttachment = defineRecordAttachment({
  owner: RecordOwner.run,
  family: "niceeval.archived-run",
  schema: ArchivedRunAttachmentSchema,
});
