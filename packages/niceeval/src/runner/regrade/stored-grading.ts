// What an earlier grading holds: its entries for copying, and its Judge results for reuse.
import { Effect, Result, Stream } from "effect";

import {
  decodeAgentJudgeEnvelope,
  decodeAgentJudgeTrace,
  readAgentJudgeAudit,
} from "../../assertions/agent-judge-audit.ts";
import type { PriorJudgeResult } from "../../assertions/prior-judge-results.ts";
import type { AssertionMaterialInput, AssertionsAttachmentEntryInput } from "../../assertions/record/attachment.ts";
import { readScoreMatchAudit, type ScoreMatchAuditImageContent } from "../../assertions/score-match-audit.ts";
import { observedMeasurement } from "../../inspection/assertions.ts";
import type { AttemptNote } from "../../record/family/attempt-note/schema.ts";
import type { AssertionsAttachment } from "../../record/family/assertions/definition.ts";
import { NiceEvalRecordAttachments } from "../../record/family/current.ts";
import type { RecordReadSession } from "../../record/host/index.ts";
import type { ReadableAttempt, ReadableRun } from "../../record/host/types.ts";
import { createSourcesAttachment, type SourcesAttachmentBuild } from "../../sources/attachment.ts";
import { projectSourcesAttachment } from "../../sources/projector.ts";
import type { SealedJudgeEntry } from "./judge-only.ts";

type StoredEntry = AssertionsAttachment["entries"][number];
export type CopiedEntry = AssertionsAttachmentEntryInput<never, never>;

export interface StoredGrading {
  readonly assertions: AssertionsAttachment;
  /** Every entry with its content, ready to be written into another grading. */
  readonly entries: readonly CopiedEntry[];
  /** By entry; undefined where no Judge evaluated it. */
  readonly judges: readonly (SealedJudgeEntry | undefined)[];
  readonly priorResults: readonly PriorJudgeResult[];
  readonly notes: readonly AttemptNote[];
}

/** Undefined when the grading was not kept in full, so nothing can be taken from it. */
export const readStoredGrading = (reader: RecordReadSession, attempt: ReadableAttempt) =>
  Effect.gen(function* () {
    const stored = yield* reader.read(attempt.grading.owner, NiceEvalRecordAttachments.assertions);
    const notes = yield* reader.read(attempt.grading.owner, NiceEvalRecordAttachments.attemptNotes);
    if (stored.state !== "available" || notes.state !== "available") return undefined;
    /** Evidence and subject of each entry as bytes; undefined where none were recorded. */
    const materials: {
      readonly source: Uint8Array | undefined;
      readonly evidence: readonly (Uint8Array | undefined)[];
    }[] = [];
    const bytesOf = (material: StoredEntry["materials"]["source"]) =>
      material.kind === "content" ? stored.content.bytes(material.content) : Effect.succeed(undefined);
    for (const { materials: entry } of stored.value.entries)
      materials.push({
        source: yield* bytesOf(entry.source),
        evidence: yield* Effect.forEach(entry.evidence, bytesOf),
      });
    const entries = stored.value.entries.map((entry, index): CopiedEntry => {
      const { entryId: _, materials: kept, ...rest } = entry;
      const { source, evidence } = materials[index]!;
      return {
        ...rest,
        materials: {
          ...kept,
          source: materialInput(kept.source, source),
          evidence: kept.evidence.map((material, at) => materialInput(material, evidence[at])),
        },
      } as CopiedEntry;
    });
    const evidence = materials.map((entry) => entry.evidence);
    const judges = stored.value.entries.map((_, index) => sealedJudge(stored.value.entries, evidence, index));
    const { gradingId } = attempt.grading.document;
    return {
      assertions: stored.value,
      entries,
      judges,
      priorResults: judges.flatMap((entry) =>
        entry?.judge.kind === "ordinary" && entry.judge.audit !== undefined
          ? [{ gradingId, name: entry.judge.name, audit: entry.judge.audit }]
          : [],
      ),
      notes: notes.value,
    } satisfies StoredGrading;
  });

/** The source files that the positions of a grading point into, for the Run that will own a copy of it. */
export const copySources = (reader: RecordReadSession, run: ReadableRun, { sourceSites }: AssertionsAttachment) =>
  Effect.gen(function* (): Effect.fn.Return<SourcesAttachmentBuild | undefined, unknown> {
    const used = new Set<string>(sourceSites.map((site) => site.source.value.sourceItemId));
    if (used.size === 0) return undefined;
    const stored = yield* reader.read(run.owner, NiceEvalRecordAttachments.sources);
    if (stored.state !== "available") return yield* Effect.fail(new Error("The graded source was not kept"));
    const { items } = yield* projectSourcesAttachment(stored.value, stored.content);
    const copy = createSourcesAttachment({
      items: items.flatMap(({ sourceItemId, path, text }) =>
        used.has(sourceItemId) ? [{ sourceItemId, path, text }] : [],
      ),
    });
    return Result.isFailure(copy) ? yield* Effect.fail(copy.failure) : copy.success.value;
  });

function materialInput(
  material: StoredEntry["materials"]["source"],
  bytes: Uint8Array | undefined,
): AssertionMaterialInput<never, never> {
  if (material.kind !== "content" || bytes === undefined) return { kind: "unavailable", reason: "not-recorded" };
  const { encoding, byteLength, preview } = material;
  return { kind: "content", source: Stream.succeed(bytes), encoding, byteLength, preview };
}

type Evidence = readonly (Uint8Array | undefined)[];

function builtinCriterion({ criterion }: Pick<StoredEntry, "criterion">) {
  if (criterion.state !== "available" || criterion.value.kind !== "builtin") return undefined;
  return criterion.value as { readonly id?: unknown; readonly data?: { readonly name?: unknown } };
}

export function isJudgeEntry(entry: Pick<StoredEntry, "criterion">): boolean {
  const id = builtinCriterion(entry)?.id;
  return id === "llm-measurement" || id === "agent-judge-measurement";
}

function sealedJudge(
  entries: readonly StoredEntry[],
  evidence: readonly Evidence[],
  index: number,
): SealedJudgeEntry | undefined {
  const entry = entries[index]!;
  if (!isJudgeEntry(entry)) return undefined;
  const { id, data } = builtinCriterion(entry)!;
  const { condition } = entry.policy;
  return {
    condition: condition.state === "available" ? condition.value : { kind: "none" },
    contribution: entry.contribution,
    control: entry.control,
    coverage: entry.materials.coverage,
    limitations: entry.materials.limitations,
    receipt: entry.evaluation.kind === "ordinary" ? entry.evaluation.receipt : undefined,
    judge:
      id === "llm-measurement"
        ? ordinaryJudge(String(data?.name), entry, evidence[index]!)
        : agentJudge(entry, evidence, index),
  } as SealedJudgeEntry;
}

function ordinaryJudge(name: string, entry: StoredEntry, evidence: Evidence): SealedJudgeEntry["judge"] {
  const imageBytes = evidence.slice(0, -1).flatMap((bytes) => (bytes === undefined ? [] : [bytes]));
  try {
    const raw = parse(evidence.at(-1));
    const described = imageBytes.length === 0 ? undefined : JSON.parse(raw.content.join(""))?.images;
    const images = imageBytes.map(
      (bytes, evidenceIndex) =>
        ({ evidenceIndex, mediaType: described?.[evidenceIndex]?.mediaType, bytes }) as ScoreMatchAuditImageContent,
    );
    const measured = observedMeasurement(entry.evaluation.observed);
    const read = readScoreMatchAudit(raw, measured, images.length === 0 ? undefined : images);
    return { kind: "ordinary", name, audit: read.state === "available" ? read.audit : undefined, imageBytes };
  } catch {
    return { kind: "ordinary", name, audit: undefined, imageBytes };
  }
}

/** The entries of one Agent Judge share the trajectory that the first of them holds. */
function agentJudge(entry: StoredEntry, evidence: readonly Evidence[], index: number): SealedJudgeEntry["judge"] {
  try {
    const raw = parse(evidence[index]!.at(-1));
    const root = evidence[decodeAgentJudgeEnvelope(raw).trace.entryIndex]!;
    const trace = decodeAgentJudgeTrace(parse(root.at(-2)));
    const images: { readonly mediaType: string; readonly bytes: Uint8Array }[] = [];
    for (const { evidenceIndex, mediaType } of trace.images)
      images[evidenceIndex] = { mediaType, bytes: root[evidenceIndex]! };
    const read = readAgentJudgeAudit(raw, observedMeasurement(entry.evaluation.observed), () => trace, images);
    if (read.state === "available") return { kind: "agent", audit: read.audit, definition: read.trace.definition };
  } catch {
    // An unreadable audit counts as no result.
  }
  return { kind: "agent", audit: undefined, definition: undefined };
}

const parse = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
