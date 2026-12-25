import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, renameSync } from "node:fs";
import { lstat, mkdir, open, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzip } from "node:zlib";
import { Data, Effect, Result } from "effect";
import { isPortableSegment } from "../../record/model/identifiers.ts";
import {
  MAX_ARCHIVE_DOCUMENT_BYTES,
  RunArchiveInvalid,
  decodeArchivedConversation,
  decodeArchivedRun,
  encodeArchivedConversation,
  encodeArchivedRun,
  sha256,
  type ArchivedConversation,
  type ArchivedRun,
  type ArchivedRunContent,
  type RunArchiveInvalidReason,
} from "./format.ts";

const compress = promisify(gzip);

/** Writing or removing failed in the file system. The Run in the result store is unaffected. */
export class RunArchiveFileError extends Data.TaggedError("RunArchiveFileError")<{
  readonly runId: string;
  readonly operation: "write" | "delete";
  readonly path: string;
  /** The Node error code, such as EACCES or ENOSPC. */
  readonly code: string;
  readonly message: string;
}> {}

export interface ReadRunArchive {
  readonly run: ArchivedRun;
  /** The exact file, kept so that a loaded Run can write the same archive again. */
  readonly bytes: Uint8Array;
  /** Only the conversations that are present. A missing file is not an error. */
  readonly conversations: ReadonlyMap<string, { readonly value: ArchivedConversation; readonly bytes: Uint8Array }>;
}

const errorCode = (cause: unknown): string => {
  const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return typeof code === "string" ? code : "UNKNOWN";
};
const isMissing = (cause: unknown) => errorCode(cause) === "ENOENT" || errorCode(cause) === "ENOTDIR";

const conversationFile = (directory: string, attemptId: string) =>
  join(directory, "conversations", `${attemptId}.json.gz`);

/** `~` cannot occur in a Run ID, so an unfinished directory never looks like an archive. */
const stagePrefix = (runId: string) => `.${runId}~`;

const KEEP_RESULTS = "Delete this file to keep the results without the conversation";

/** A failure of the two readers below, turned into a RunArchiveInvalid by their caller. */
class Rejected extends Error {
  readonly reason: RunArchiveInvalidReason;
  constructor(reason: RunArchiveInvalidReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

function requireDirectory(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new Rejected("not-regular-file", `${path} is not a directory`);
}

/** Reads a file that anyone could have placed there: no links, no devices, no unbounded size. */
function readBounded(path: string, maximumBytes: number): Uint8Array {
  if (!lstatSync(path).isFile()) throw new Rejected("not-regular-file", `${path} is not a regular file`);
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (cause) {
    if (errorCode(cause) === "ELOOP") throw new Rejected("not-regular-file", `${path} is a link`);
    throw cause;
  }
  try {
    const state = fstatSync(descriptor);
    const { size } = state;
    if (!state.isFile()) throw new Rejected("not-regular-file", `${path} is not a regular file`);
    if (size > maximumBytes) throw new Rejected("too-large", `${path} has ${size} bytes`);
    const bytes = new Uint8Array(size);
    let length = 0;
    while (length < size) {
      const count = readSync(descriptor, bytes, length, size - length, null);
      if (count === 0) break;
      length += count;
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

/** Expands at most the declared size. More output means the file is not the one that was written. */
function decompress(path: string, bytes: number): Uint8Array {
  const compressed = readBounded(path, bytes + Math.ceil(bytes / 1000) + 1024);
  try {
    return gunzipSync(compressed, { maxOutputLength: bytes });
  } catch {
    throw new Rejected("conversation-mismatch", `${path} is damaged or larger than run.json declares. ${KEEP_RESULTS}`);
  }
}

function readDirectory(directory: string, runId: string): ReadRunArchive {
  requireDirectory(directory);
  const bytes = readBounded(join(directory, "run.json"), MAX_ARCHIVE_DOCUMENT_BYTES);
  const run = Result.getOrThrow(decodeArchivedRun(runId, bytes));
  const conversations = new Map<string, { value: ArchivedConversation; bytes: Uint8Array }>();
  for (const attempt of run.attempts) {
    if (attempt.conversation === undefined) continue;
    try {
      requireDirectory(join(directory, "conversations"));
      const content = decompress(conversationFile(directory, attempt.attemptId), attempt.conversation.bytes);
      const decoded = decodeArchivedConversation(runId, attempt, content);
      if (Result.isFailure(decoded))
        throw new Rejected(
          decoded.failure.reason,
          `${conversationFile(directory, attempt.attemptId)}: ${decoded.failure.message}. ${KEEP_RESULTS}`,
        );
      const value = decoded.success;
      conversations.set(attempt.attemptId, { value, bytes: content });
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
    }
  }
  return { run, bytes, conversations };
}

function verifyDirectory(directory: string, runId: string): Result.Result<ReadRunArchive, RunArchiveInvalid> {
  try {
    return Result.succeed(readDirectory(directory, runId));
  } catch (cause) {
    if (cause instanceof RunArchiveInvalid) return Result.fail(cause);
    const reason = cause instanceof Rejected ? cause.reason : "unreadable";
    return Result.fail(new RunArchiveInvalid({ runId, reason, message: String((cause as Error).message) }));
  }
}

/** Reads and verifies one archive. Synchronous because stores are created inside one SQLite transaction. */
export const readRunArchive = (root: string, runId: string) => verifyDirectory(join(root, runId), runId);

/**
 * The check of every write open: `run.json` alone, so its cost does not grow
 * with the conversations. A conversation that the user removed for privacy
 * stays removed, because its absence does not make the archive incomplete.
 */
export function isRunArchiveReady(root: string, runId: string): boolean {
  try {
    const directory = join(root, runId);
    requireDirectory(directory);
    const bytes = readBounded(join(directory, "run.json"), MAX_ARCHIVE_DOCUMENT_BYTES);
    return Result.isSuccess(decodeArchivedRun(runId, bytes));
  } catch {
    return false;
  }
}

/** Removes what interrupted writes left behind, once the archive itself is in place. */
export const removeUnfinishedRunArchives = Effect.fnUntraced(function* (
  root: string,
  runId: string,
): Effect.fn.Return<void, RunArchiveFileError> {
  if (isRunArchiveReady(root, runId)) yield* attempt(runId, "delete")(root, () => removeStages(root, runId));
});

/** Run IDs of every directory that has a `run.json`, valid or not. */
export function listRunArchives(root: string): readonly string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (cause) {
    if (isMissing(cause)) return [];
    throw cause;
  }
  return names
    .filter((name) => {
      if (!isPortableSegment(name)) return false;
      try {
        lstatSync(join(root, name, "run.json"));
        return true;
      } catch (cause) {
        if (isMissing(cause)) return false;
        // An unreadable directory is reported when it is read, not hidden here.
        return true;
      }
    })
    .sort();
}

const attempt =
  (runId: string, operation: "write" | "delete") =>
  <A>(path: string, run: () => Promise<A>): Effect.Effect<A, RunArchiveFileError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new RunArchiveFileError({ runId, operation, path, code: errorCode(cause), message: String(cause) }),
    });

async function writePrivate(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Without `run.json` the directory is no longer an archive, so an interrupted removal cannot be loaded. */
async function removeDirectory(directory: string): Promise<void> {
  let state;
  try {
    state = await lstat(directory);
  } catch (cause) {
    if (isMissing(cause)) return;
    throw cause;
  }
  if (!state.isDirectory()) return unlink(directory);
  await rm(join(directory, "run.json"), { recursive: true, force: true });
  await rm(directory, { recursive: true, force: true });
}

/**
 * Gives a finished staging directory the name of the archive. It decides whether the Run still exists and must keep
 * a deletion out until the rename is done; `placeRunArchive` does the rename.
 */
export type RunArchivePlacement<E, R> = (stage: string) => Effect.Effect<"placed" | "run-deleted", E, R>;

/**
 * Fills a private staging directory, reads it back and has it placed. An existing valid archive with the same
 * content stays untouched. Leftovers of interrupted writes are removed after delivery, because one of them can
 * belong to another process that is writing the same Run; that process then finds a valid archive and is done.
 * Undefined when the Run was deleted meanwhile.
 */
const deliver = Effect.fnUntraced(function* <E, R, E2, R2>(
  root: string,
  runId: string,
  fill: (stage: string) => Effect.Effect<void, E | RunArchiveFileError | RunArchiveInvalid, R>,
  place: RunArchivePlacement<E2, R2>,
): Effect.fn.Return<ArchivedRun | undefined, E | E2 | RunArchiveFileError | RunArchiveInvalid, R | R2> {
  const file = attempt(runId, "write");
  if (!isPortableSegment(runId))
    return yield* new RunArchiveInvalid({ runId, reason: "shape-invalid", message: "the Run ID is not a file name" });
  yield* file(root, () => mkdir(root, { recursive: true, mode: 0o700 }));
  return yield* Effect.acquireUseRelease(
    file(root, async () => {
      const stage = join(root, `${stagePrefix(runId)}${randomBytes(8).toString("hex")}`);
      await mkdir(stage, { mode: 0o700 });
      return stage;
    }),
    (stage) =>
      Effect.gen(function* () {
        const directory = join(stage, "conversations");
        yield* file(directory, () => mkdir(directory, { mode: 0o700 }));
        yield* fill(stage);
        yield* file(stage, async () => {
          await syncDirectory(directory);
          await syncDirectory(stage);
        });
        const { run } = yield* Effect.fromResult(verifyDirectory(stage, runId));
        const existing = readRunArchive(root, runId);
        if (Result.isSuccess(existing) && existing.success.run.digest === run.digest) return run;
        if ((yield* place(stage)) === "run-deleted") return undefined;
        yield* file(root, () => syncDirectory(root));
        return run;
      }).pipe(
        Effect.catch((failure) => {
          const existing = readRunArchive(root, runId);
          return Result.isSuccess(existing) ? Effect.succeed(existing.success.run) : Effect.fail(failure);
        }),
      ),
    (stage) =>
      Effect.promise(async () => {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
        if (isRunArchiveReady(root, runId)) await removeStages(root, runId).catch(() => {});
      }),
  );
});

/** Synchronous, and throws `RunArchiveFileError`, because it runs inside a transaction. */
export function placeRunArchive(root: string, runId: string, stage: string): void {
  const target = join(root, runId);
  // Only an invalid archive is replaced. A directory cannot be renamed over another one that has files.
  const replaced = withdrawRunArchive(root, runId);
  try {
    renameSync(stage, target);
  } catch (cause) {
    replaced.restore();
    const facts = { runId, operation: "write", path: target, code: errorCode(cause), message: String(cause) } as const;
    throw new RunArchiveFileError(facts);
  }
}

export interface RunArchiveReceipt {
  /** Attempts whose conversation was collected but is above the size limit. */
  readonly omittedConversations: readonly string[];
}

/**
 * Writes the archive of one terminal Run. `conversationOf` is asked for one Attempt at a time, so only one
 * conversation is held in memory; undefined means that none was collected.
 */
export const writeRunArchive = <E, R, E2, R2>(
  root: string,
  content: ArchivedRunContent,
  conversationOf: (attemptId: string) => Effect.Effect<ArchivedConversation | undefined, E, R>,
  place: RunArchivePlacement<E2, R2>,
  { maximumConversationBytes = MAX_ARCHIVE_DOCUMENT_BYTES }: { readonly maximumConversationBytes?: number } = {},
): Effect.Effect<RunArchiveReceipt, E | E2 | RunArchiveFileError | RunArchiveInvalid, R | R2> =>
  deliver(
    root,
    content.runId,
    Effect.fnUntraced(function* (stage) {
      const attempts: ArchivedRunContent["attempts"][number][] = [];
      for (const { conversation: _, conversationOmitted: __, ...facts } of content.attempts) {
        const value = yield* conversationOf(facts.attemptId);
        if (value === undefined) {
          attempts.push(facts);
          continue;
        }
        const bytes = encodeArchivedConversation(value, maximumConversationBytes);
        if (bytes === undefined) {
          attempts.push({ ...facts, conversationOmitted: "too-large" });
          continue;
        }
        yield* writeConversation(stage, content.runId, facts.attemptId, bytes);
        attempts.push({ ...facts, conversation: { bytes: bytes.byteLength, sha256: sha256(bytes) } });
      }
      yield* writeRunJson(stage, content.runId, yield* Effect.fromResult(encodeArchivedRun({ ...content, attempts })));
    }),
    place,
  ).pipe(
    Effect.map((run) => ({
      omittedConversations: (run?.attempts ?? []).flatMap((item) => (item.conversationOmitted ? [item.attemptId] : [])),
    })),
  );

/** Writes a loaded archive again from its original bytes, including fields this version does not know. */
export const restoreRunArchive = <E, R>(
  root: string,
  { run: { runId }, bytes, conversations }: ReadRunArchive,
  place: RunArchivePlacement<E, R>,
): Effect.Effect<void, E | RunArchiveFileError | RunArchiveInvalid, R> =>
  deliver(
    root,
    runId,
    Effect.fnUntraced(function* (stage) {
      for (const [attemptId, conversation] of conversations)
        yield* writeConversation(stage, runId, attemptId, conversation.bytes);
      yield* writeRunJson(stage, runId, bytes);
    }),
    place,
  ).pipe(Effect.asVoid);

const writeConversation = (stage: string, runId: string, attemptId: string, bytes: Uint8Array) => {
  const path = conversationFile(stage, attemptId);
  return attempt(runId, "write")(path, async () => writePrivate(path, await compress(bytes)));
};

const writeRunJson = (stage: string, runId: string, bytes: Uint8Array) => {
  const path = join(stage, "run.json");
  return attempt(runId, "write")(path, () => writePrivate(path, bytes));
};

export interface WithdrawnRunArchive {
  /** Puts the archive back when the deletion did not commit. */
  readonly restore: () => void;
}

/**
 * Takes an archive out of loading before its Run is deleted. From here on no crash can bring a deleted Run
 * back: the directory has an unfinished name, and while the Run still exists the next write open writes it again.
 * Synchronous, and throws `RunArchiveFileError`, because it runs inside the deletion transaction. After the commit
 * `removeRunArchive` deletes the withdrawn directory.
 */
export function withdrawRunArchive(root: string, runId: string): WithdrawnRunArchive {
  if (!isPortableSegment(runId)) return { restore: () => {} };
  const target = join(root, runId);
  const withdrawn = join(root, `${stagePrefix(runId)}${randomBytes(8).toString("hex")}`);
  const move = (from: string, to: string) => {
    try {
      renameSync(from, to);
      return true;
    } catch (cause) {
      if (from === target && isMissing(cause)) return false;
      const facts = { runId, operation: "delete", path: from, code: errorCode(cause), message: String(cause) } as const;
      throw new RunArchiveFileError(facts);
    }
  };
  const existed = move(target, withdrawn);
  return { restore: () => void (existed && move(withdrawn, target)) };
}

/** The Runs that have an archive, finished or not. */
export function runsWithArchiveFiles(root: string): ReadonlySet<string> {
  try {
    return new Set(
      readdirSync(root).map((name) => (name.startsWith(".") ? name.slice(1).replace(/~[^~]*$/u, "") : name)),
    );
  } catch (cause) {
    if (isMissing(cause)) return new Set();
    throw cause;
  }
}

/** Removes the archive of a deleted Run and any unfinished copy of it. Repeating it is safe. */
export const removeRunArchive = Effect.fnUntraced(function* (
  root: string,
  runId: string,
): Effect.fn.Return<void, RunArchiveFileError> {
  // The ID becomes a path that is deleted recursively.
  if (!isPortableSegment(runId)) return;
  const file = attempt(runId, "delete");
  const target = join(root, runId);
  yield* file(target, () => removeDirectory(target));
  yield* file(root, () => removeStages(root, runId));
});

async function removeStages(root: string, runId: string): Promise<void> {
  const names = await readdir(root).catch((cause: unknown) => {
    if (isMissing(cause)) return [];
    throw cause;
  });
  for (const name of names) if (name.startsWith(stagePrefix(runId))) await removeDirectory(join(root, name));
}
