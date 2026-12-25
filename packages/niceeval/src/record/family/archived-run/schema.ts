import * as Schema from "effect/Schema";
import { RecordTextContentSchema } from "../../attachment/index.ts";
import { AttemptIdSchema } from "../../codec/identifiers.ts";

/** The files of one Run archive, byte for byte, so that the same archive can be written again. */
export const ArchivedRunAttachmentSchema = Schema.Struct({
  run: RecordTextContentSchema,
  /** Only the conversations that were present when the archive was loaded. */
  conversations: Schema.Array(Schema.Struct({ attemptId: AttemptIdSchema, content: RecordTextContentSchema })),
});
export type ArchivedRunAttachment = Schema.Schema.Type<typeof ArchivedRunAttachmentSchema>;
