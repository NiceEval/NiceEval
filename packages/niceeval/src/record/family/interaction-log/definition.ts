import { defineRecordAttachment, RecordOwner } from "../../attachment/index.ts";
import { InteractionLogAttachmentSchema, validateInteractionLogAttachment } from "./schema.ts";

export * from "./kinds.ts";
export * from "./schema.ts";
export * from "./body.ts";

/** Everything `test(t)` exchanged with the Agent and the Sandbox, exact enough to grade again without either. */
export const interactionLogRecordAttachment = defineRecordAttachment({
  owner: RecordOwner.attempt,
  family: "niceeval.interaction-log",
  schema: InteractionLogAttachmentSchema,
  validate: validateInteractionLogAttachment,
});
