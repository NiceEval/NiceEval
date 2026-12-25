import { Effect } from "effect";
import {
  decodeInteractionBody,
  INTERACTION_CAPTURE_BEHAVIOR,
  type InteractionBlock,
  type InteractionBody,
  type InteractionKind,
  type InteractionLogAttachment,
} from "../../record/family/interaction-log/definition.ts";
import { NiceEvalRecordAttachments } from "../../record/family/current.ts";
import type { RecordReadSession } from "../../record/host/index.ts";
import type { ReadableAttempt } from "../../record/host/types.ts";

type StoredInteraction = Omit<InteractionLogAttachment["interactions"][number], "body">;

/** Reasons that only reading can find; everything else was sealed with the execution. */
export type InteractionReadBlock =
  | InteractionBlock
  | {
      readonly code: "recording-incomplete";
      /**
       * `source-check`: the execution was never checked, or by a version of the check that no longer counts.
       * `capture-version`: another version of the capture recorded it.
       */
      readonly detail: "not-recorded" | "unreadable" | "source-check" | "capture-version";
      readonly interactions: readonly number[];
    };

export type RecordedInteraction = StoredInteraction & { readonly body: InteractionBody };

export type InteractionLogRead =
  | { readonly state: "replayable"; readonly interactions: readonly RecordedInteraction[] }
  | {
      readonly state: "not-replayable";
      readonly blocks: readonly [InteractionReadBlock, ...InteractionReadBlock[]];
      /** Order, kinds and the model behind each simulated-user reply; never parameters or results. */
      readonly interactions: readonly StoredInteraction[];
    };

/**
 * Reads the interactions of one execution in their order. `sourceCheckBehavior` is the current version of the source
 * check: a log sealed by another version, or without a check, never counts as replayable.
 */
export const readInteractionLog = (
  reader: RecordReadSession,
  attempt: ReadableAttempt,
  { sourceCheckBehavior }: { readonly sourceCheckBehavior: number },
) =>
  Effect.gen(function* () {
    const unavailable = (detail: "not-recorded" | "unreadable"): InteractionLogRead => ({
      state: "not-replayable",
      blocks: [{ code: "recording-incomplete", detail, interactions: [] }],
      interactions: [],
    });
    const log = yield* reader.read(attempt.owner, NiceEvalRecordAttachments.interactionLog);
    if (log.state !== "available") return unavailable(log.state === "not-recorded" ? "not-recorded" : "unreadable");
    const { replay, sourceCheck, captureBehavior } = log.value;
    const interactions = log.value.interactions.map(({ body: _, ...entry }): StoredInteraction => entry);
    const blocks: InteractionReadBlock[] = replay.state === "replayable" ? [] : [...replay.blocks];
    if (captureBehavior !== INTERACTION_CAPTURE_BEHAVIOR)
      blocks.push({ code: "recording-incomplete", detail: "capture-version", interactions: [] });
    if (sourceCheck?.behavior !== sourceCheckBehavior)
      blocks.push({ code: "recording-incomplete", detail: "source-check", interactions: [] });
    const recorded: RecordedInteraction[] = [];
    if (blocks.length === 0) {
      for (const [index, { body }] of log.value.interactions.entries()) {
        const entry = interactions[index]!;
        const kind: InteractionKind = entry.kind;
        const decoded = body === null ? undefined : decodeInteractionBody(kind, yield* log.content.bytes(body));
        if (decoded?.state === "available") recorded.push({ ...entry, body: decoded.body });
        else {
          blocks.push({ code: "recording-incomplete", detail: "unreadable", interactions: [entry.sequence] });
          break;
        }
      }
    }
    const [first, ...rest] = blocks;
    return first === undefined
      ? ({ state: "replayable", interactions: recorded } satisfies InteractionLogRead)
      : ({ state: "not-replayable", blocks: [first, ...rest], interactions } satisfies InteractionLogRead);
  }) satisfies Effect.Effect<InteractionLogRead, unknown, unknown>;
