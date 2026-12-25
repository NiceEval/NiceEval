import { defineOfficialRecordAttachmentPersistence } from "../../attachment/protocol.ts";
import { interactionLogRecordAttachment } from "./definition.ts";

export const interactionLogRecordAttachmentPersistence = defineOfficialRecordAttachmentPersistence({
  attachment: interactionLogRecordAttachment,
});
