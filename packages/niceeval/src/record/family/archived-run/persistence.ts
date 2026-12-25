import { defineOfficialRecordAttachmentPersistence } from "../../attachment/protocol.ts";
import { archivedRunRecordAttachment } from "./definition.ts";

export const archivedRunRecordAttachmentPersistence = defineOfficialRecordAttachmentPersistence({
  attachment: archivedRunRecordAttachment,
});
