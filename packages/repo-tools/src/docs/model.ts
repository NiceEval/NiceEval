import { Schema } from "effect";

const NonEmptyTrimmedString = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1));

export const CommandReceiptSchema = Schema.Struct({
  command: NonEmptyTrimmedString,
  status: Schema.Literal("completed"),
  changedPaths: Schema.Array(Schema.String),
  summary: Schema.String,
});
export type CommandReceipt = typeof CommandReceiptSchema.Type;

export type DocsReceipt = CommandReceipt;
