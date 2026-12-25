import * as Schema from "effect/Schema";
import { RecordBytesContentSchema, recordAttachmentIssue, type RecordAttachmentIssue } from "../../attachment/index.ts";
import { PositiveSafeIntegerSchema, SafeTextSchema } from "../common.ts";
import {
  INTERACTION_BLOCK_DETAILS,
  INTERACTION_KINDS,
  type InteractionBlockCode,
  type SourceBlockDetail,
} from "./kinds.ts";

const SourcePositionSchema = Schema.Struct({ path: SafeTextSchema, line: PositiveSafeIntegerSchema });
const blockSchema = <const Code extends Exclude<InteractionBlockCode, "source-not-closed" | "state-shared-with-agent">>(
  code: Code,
) =>
  Schema.Struct({
    code: Schema.Literal(code),
    detail: Schema.Literals(INTERACTION_BLOCK_DETAILS[code]),
    interactions: Schema.Array(PositiveSafeIntegerSchema),
  });
const sourceBlockSchema = <const Code extends InteractionBlockCode, const Detail extends SourceBlockDetail>(
  code: Code,
  detail: Detail,
) =>
  Schema.Struct({
    code: Schema.Literal(code),
    detail: Schema.Literal(detail),
    interactions: Schema.Array(PositiveSafeIntegerSchema),
    summary: SafeTextSchema,
    source: SourcePositionSchema,
  });

export const InteractionBlockSchema = Schema.Union([
  blockSchema("interaction-overlapped"),
  blockSchema("interaction-not-replayable"),
  blockSchema("agent-judges-overlapped"),
  sourceBlockSchema("source-not-closed", "source"),
  sourceBlockSchema("state-shared-with-agent", "shared-module"),
  Schema.Struct({
    code: Schema.Literal("state-shared-with-agent"),
    detail: Schema.Literal("business-object"),
    interactions: Schema.Array(PositiveSafeIntegerSchema),
  }),
  blockSchema("recording-incomplete"),
]);

export const InteractionReplaySchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("replayable") }),
  Schema.Struct({ state: Schema.Literal("not-replayable"), blocks: Schema.NonEmptyArray(InteractionBlockSchema) }),
]);

/**
 * `startedAt` and `endedAt` are positions in one shared order of starts and ends, not times.
 * `body` holds the exact parameters and result; a log that cannot be replayed keeps none.
 * `modelDigest` identifies the model configuration behind a simulated user's reply. It stays outside the body
 * because a changed Judge model requires a new execution even when nothing is replayed.
 */
export const InteractionEntrySchema = Schema.Struct({
  sequence: PositiveSafeIntegerSchema,
  kind: Schema.Literals(INTERACTION_KINDS),
  startedAt: PositiveSafeIntegerSchema,
  endedAt: Schema.NullOr(PositiveSafeIntegerSchema),
  source: Schema.NullOr(SourcePositionSchema),
  modelDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u))),
  body: Schema.NullOr(RecordBytesContentSchema),
});

/**
 * `captureBehavior` is the `INTERACTION_CAPTURE_BEHAVIOR` that recorded the log.
 * `sourceCheck` is the check of the Eval source made during this execution, also when it found nothing.
 * Null means no check was made, which never counts as a passed one.
 */
export const InteractionLogAttachmentSchema = Schema.Struct({
  captureBehavior: PositiveSafeIntegerSchema,
  sourceCheck: Schema.NullOr(Schema.Struct({ behavior: PositiveSafeIntegerSchema })),
  replay: InteractionReplaySchema,
  interactions: Schema.Array(InteractionEntrySchema),
});
export type InteractionLogAttachment = Schema.Schema.Type<typeof InteractionLogAttachmentSchema>;

export function validateInteractionLogAttachment(value: InteractionLogAttachment): readonly RecordAttachmentIssue[] {
  const invalid = (path: readonly string[]) => recordAttachmentIssue("record-attachment-schema-invalid", path);
  const issues: RecordAttachmentIssue[] = [];
  const replayable = value.replay.state === "replayable";
  const positions = new Set<number>();
  let previous = 0;
  for (const [index, entry] of value.interactions.entries()) {
    const at = ["interactions", String(index)];
    if (entry.sequence !== index + 1) issues.push(invalid([...at, "sequence"]));
    if (entry.startedAt <= previous || positions.has(entry.startedAt)) issues.push(invalid([...at, "startedAt"]));
    previous = entry.startedAt;
    positions.add(entry.startedAt);
    if (entry.endedAt !== null) {
      if (entry.endedAt <= entry.startedAt || positions.has(entry.endedAt)) issues.push(invalid([...at, "endedAt"]));
      positions.add(entry.endedAt);
    } else if (replayable) issues.push(invalid([...at, "endedAt"]));
    if (entry.modelDigest !== null && entry.kind !== "simulatedUserReply") issues.push(invalid([...at, "modelDigest"]));
    if (replayable !== (entry.body !== null)) issues.push(invalid([...at, "body"]));
  }
  if (value.replay.state === "not-replayable") {
    for (const [index, block] of value.replay.blocks.entries()) {
      if ("source" in block && value.sourceCheck === null)
        issues.push(invalid(["replay", "blocks", String(index), "source"]));
      if (block.interactions.some((sequence) => sequence > value.interactions.length))
        issues.push(invalid(["replay", "blocks", String(index), "interactions"]));
    }
  }
  return issues;
}
