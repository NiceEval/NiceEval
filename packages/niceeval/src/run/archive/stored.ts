import { Option, Result, Schema } from "effect";
import { archivedRunRecordAttachment } from "../../record/family/archived-run/definition.ts";
import {
  IdentityManifestEntrySchema,
  type IdentityManifestEntry,
} from "../../record/family/identity-manifests/schema.ts";
import { sqliteError } from "../../record/sqlite/errors.ts";
import { RECORD_SQLITE_MAX_PAGE_ROWS, type ContentChunkPage } from "../../record/sqlite/types.ts";
import type { ReadRunArchive } from "./files.ts";
import {
  decodeArchivedConversation,
  decodeArchivedRun,
  type ArchivedAttempt,
  type ArchivedConversation,
  type ArchivedRun,
} from "./format.ts";

export const RUN_HANDLE = "run";
export const conversationHandle = (attemptId: string): string => `conversation:${attemptId}`;

/** The Contents of a loaded Run's `niceeval.archived-run` Attachment, however the caller reaches the store. */
export interface StoredRunArchiveSource {
  readonly contents: readonly { readonly contentId: string; readonly logicalHandle: string }[];
  readonly readPage: (contentId: string, afterOrdinal: number, pageSize: number) => ContentChunkPage;
}

interface StoredFile<Value> {
  readonly value: Value;
  readonly bytes: Uint8Array;
}

export const isArchivedRunFamily = (family: string): boolean => family === archivedRunRecordAttachment.family;

function readHandle({ contents, readPage }: StoredRunArchiveSource, handle: string): Uint8Array | undefined {
  const content = contents.find(({ logicalHandle }) => logicalHandle === handle);
  if (content === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let ordinal: number | null = -1;
  while (ordinal !== null) {
    const page: ContentChunkPage = readPage(content.contentId, ordinal, RECORD_SQLITE_MAX_PAGE_ROWS);
    chunks.push(...page.chunks.map(({ bytes }) => bytes));
    ordinal = page.nextOrdinal;
  }
  return Buffer.concat(chunks);
}

const invalid = (runId: string, message: string) =>
  sqliteError("record-content-invalid", "read-archived-run", `Run ${runId} has an invalid stored archive: ${message}`);

/** Conclusions are returned as the version that ran the Attempt decided them; they are never folded again. */
export function readStoredArchivedRun(source: StoredRunArchiveSource, runId: string): StoredFile<ArchivedRun> {
  const bytes = readHandle(source, RUN_HANDLE);
  if (bytes === undefined) throw invalid(runId, "it has no run.json");
  return { value: decodeStoredArchivedRun(runId, bytes), bytes };
}

/** For readers that already have the bytes of `run.json` from the store. */
export function decodeStoredArchivedRun(runId: string, bytes: Uint8Array): ArchivedRun {
  const run = decodeArchivedRun(runId, bytes);
  if (Result.isFailure(run)) throw invalid(runId, run.failure.message);
  return run.success;
}

const decodeManifest = Schema.decodeUnknownOption(Schema.toType(IdentityManifestEntrySchema));

/** An entry in a form this version does not know explains nothing, but the digests still decide about reuse. */
export const archivedIdentityManifests = ({ evals }: ArchivedRun): readonly IdentityManifestEntry[] =>
  evals.flatMap(({ identityManifest }) => {
    const entry = decodeManifest(identityManifest);
    return Option.isSome(entry) ? [entry.value] : [];
  });

/** Undefined when the file was absent as the archive was loaded. */
export function readStoredArchivedConversation(
  source: StoredRunArchiveSource,
  runId: string,
  attempt: ArchivedAttempt,
): StoredFile<ArchivedConversation> | undefined {
  const bytes = readHandle(source, conversationHandle(attempt.attemptId));
  if (bytes === undefined) return undefined;
  const value = decodeArchivedConversation(runId, attempt, bytes);
  if (Result.isFailure(value)) throw invalid(runId, value.failure.message);
  return { value: value.success, bytes };
}

/** Everything needed to write the same archive again. */
export function readStoredRunArchive(source: StoredRunArchiveSource, runId: string): ReadRunArchive {
  const { value: run, bytes } = readStoredArchivedRun(source, runId);
  const conversations = new Map<string, StoredFile<ArchivedConversation>>();
  for (const attempt of run.attempts) {
    const conversation = readStoredArchivedConversation(source, runId, attempt);
    if (conversation !== undefined) conversations.set(attempt.attemptId, conversation);
  }
  return { run, bytes, conversations };
}
