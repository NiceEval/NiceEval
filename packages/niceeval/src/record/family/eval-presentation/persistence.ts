import { defineOfficialRecordAttachmentPersistence } from "../../attachment/protocol.ts";
import { evalPresentationRecordAttachment } from "./definition.ts";

export const evalPresentationRecordAttachmentPersistence = defineOfficialRecordAttachmentPersistence({
  attachment: evalPresentationRecordAttachment,
});
