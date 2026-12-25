import { Effect } from "effect";
import { NiceEvalRecordAttachments } from "../record/family/current.ts";
import type { IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import type { ReadableRun, RecordReadSession } from "../record/host/types.ts";
import type { RecordReaderReadError } from "../record/reader/errors.ts";
import { archivedIdentityManifests } from "../run/archive/index.ts";
import { readArchivedRun } from "./archived-result.ts";
import { explainIdentityMismatch, type IdentityExplanation } from "./manifest.ts";

const runIdentity = new WeakMap<
  ReadableRun,
  {
    readonly reader: RecordReadSession;
    readonly entries: ReadonlyMap<string, IdentityManifestEntry>;
    sourceHashes?: Readonly<Record<string, string>> | null;
  }
>();

/** Empty when the Run recorded none. */
export const readIdentityManifests = Effect.fn("readIdentityManifests")(function* (
  reader: RecordReadSession,
  run: Pick<ReadableRun, "owner" | "document">,
): Effect.fn.Return<readonly IdentityManifestEntry[], RecordReaderReadError> {
  const manifest = yield* reader.read(run.owner, NiceEvalRecordAttachments.identityManifests);
  if (manifest.state === "available") return manifest.value.entries;
  const archived = yield* readArchivedRun(reader, { owner: run.owner, runId: run.document.runId });
  return archived === undefined ? [] : archivedIdentityManifests(archived);
});

/** The caller owns the frozen reader; no handle or lazy read escapes this operation. */
export const readIdentityExplanation = Effect.fn("readIdentityExplanation")(function* (input: {
  readonly reader: RecordReadSession;
  readonly historical: ReadableRun;
  readonly evalId: string;
  readonly current: IdentityManifestEntry | undefined;
}) {
  let identity = runIdentity.get(input.historical);
  if (identity?.reader !== input.reader) {
    const entries = yield* readIdentityManifests(input.reader, input.historical);
    identity = { reader: input.reader, entries: new Map(entries.map((entry) => [entry.evalId, entry])) };
    runIdentity.set(input.historical, identity);
  }
  const entry = identity.entries.get(input.evalId);
  if (entry === undefined && identity.sourceHashes === undefined) {
    const sources = yield* input.reader.read(input.historical.owner, NiceEvalRecordAttachments.sources);
    identity.sourceHashes =
      sources.state === "available"
        ? Object.fromEntries(sources.value.items.map((item) => [item.path, item.sha256]))
        : null;
  }
  return {
    historical: entry,
    explanation: explainIdentityMismatch({
      historical: entry,
      current: input.current,
      context: input.historical.document.context,
      source: entry === undefined ? (identity.sourceHashes ?? undefined) : undefined,
    }),
  };
});
export interface HistoricalIdentityComparison {
  readonly historical: IdentityManifestEntry | undefined;
  readonly explanation: IdentityExplanation;
}
