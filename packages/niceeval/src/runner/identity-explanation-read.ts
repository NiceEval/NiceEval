import { Effect } from "effect";
import { NiceEvalRecordAttachments } from "../record/family/current.ts";
import type { IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import type { ReadableRun, RecordReadSession } from "../record/host/types.ts";
import type { RecordReaderReadError } from "../record/reader/errors.ts";
import { archivedIdentityManifests } from "../run/archive/index.ts";
import { readArchivedRun } from "./archived-result.ts";
import type { RecordedIdentityInputs } from "./manifest.ts";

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
export const readRecordedIdentityInputs = Effect.fn("readRecordedIdentityInputs")(function* (input: {
  readonly reader: RecordReadSession;
  readonly run: ReadableRun;
  readonly evalId: string;
}): Effect.fn.Return<RecordedIdentityInputs, RecordReaderReadError> {
  const { reader, run } = input;
  let identity = runIdentity.get(run);
  if (identity?.reader !== reader) {
    const entries = yield* readIdentityManifests(reader, run);
    identity = { reader, entries: new Map(entries.map((entry) => [entry.evalId, entry])) };
    runIdentity.set(run, identity);
  }
  const manifest = identity.entries.get(input.evalId);
  if (manifest === undefined && identity.sourceHashes === undefined) {
    const sources = yield* reader.read(run.owner, NiceEvalRecordAttachments.sources);
    identity.sourceHashes =
      sources.state === "available"
        ? Object.fromEntries(sources.value.items.map((item) => [item.path, item.sha256]))
        : null;
  }
  return { manifest, context: run.document.context, sourceHashes: identity.sourceHashes ?? undefined };
});
