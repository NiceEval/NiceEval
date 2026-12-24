// @concord-file
// @concord-implements docs/feature/run/cli.md
import { link, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { collectEnvRedactionSecrets } from "../../inspection/reader.ts";
import { recordSqlitePath } from "../../record/sqlite/database.ts";
import { startExternalRecordImport } from "../../record/sqlite/external-record-import.ts";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { SqliteRecordError } from "../../record/sqlite/errors.ts";
import type { PublicExportConfig } from "../storage/transfer.ts";

export interface ExportRunsOptions {
  readonly public?: boolean;
  readonly envFile?: string;
  readonly recordRoot?: string;
  readonly overwrite?: boolean;
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = Reflect.get(cause, "code");
  return typeof code === "string" ? code : undefined;
}

function transferFailure(cause: unknown): SqliteRecordError {
  return cause instanceof SqliteRecordError
    ? cause
    : new SqliteRecordError(
        "record-sqlite-error",
        "transfer-runs",
        cause instanceof Error ? cause.message : "Run transfer failed",
        { cause },
      );
}

function alreadyExistsError(path: string, cause?: unknown): SqliteRecordError {
  return new SqliteRecordError(
    "record-command-conflict",
    "export-runs",
    `Export output file already exists: ${path}. Pass --overwrite to replace it.`,
    cause === undefined ? undefined : { cause },
  );
}

function directoryTargetError(path: string, cause?: unknown): SqliteRecordError {
  return new SqliteRecordError(
    "record-command-conflict",
    "export-runs",
    `Export output path is a directory: ${path}`,
    cause === undefined ? undefined : { cause },
  );
}

async function canonicalTargetPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    try {
      return join(await realpath(dirname(target)), basename(target));
    } catch {
      return resolve(target);
    }
  }
}

async function validateExportDestination(path: string, recordRoot: string, overwrite: boolean): Promise<void> {
  const sourceDatabasePath = recordSqlitePath(recordRoot);
  const [canonicalOut, canonicalSource] = await Promise.all([
    canonicalTargetPath(path),
    canonicalTargetPath(sourceDatabasePath),
  ]);
  if (
    canonicalOut === canonicalSource ||
    canonicalOut === `${canonicalSource}-wal` ||
    canonicalOut === `${canonicalSource}-shm` ||
    canonicalOut === `${canonicalSource}-journal`
  ) {
    throw new SqliteRecordError(
      "record-command-conflict",
      "export-runs",
      `Export output path cannot target the project Record database: ${path}`,
    );
  }

  let existing;
  try {
    existing = await lstat(path);
  } catch (cause) {
    if (errorCode(cause) !== "ENOENT") throw transferFailure(cause);
  }
  if (existing !== undefined) {
    if (existing.isDirectory()) throw directoryTargetError(path);
    if (!overwrite) throw alreadyExistsError(path);
  }
}

async function validateExplicitEnvFile(cwd: string, envFile: string): Promise<void> {
  const envPath = resolve(cwd, envFile);
  let stats;
  try {
    stats = await stat(envPath);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") {
      throw new SqliteRecordError(
        "record-content-invalid",
        "export-runs",
        `Export env file does not exist: ${envPath}`,
        {
          cause,
        },
      );
    }
    throw transferFailure(cause);
  }
  if (stats.isDirectory()) {
    throw new SqliteRecordError(
      "record-content-invalid",
      "export-runs",
      `Export env file path is a directory: ${envPath}`,
    );
  }
}

export const importRuns = Effect.fn("run.import")(function* (cwd: string, path: string) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const deadlineEpochMs = Date.now() + 60_000;
      const capture = yield* Effect.acquireRelease(
        Effect.try({
          try: () => startExternalRecordImport(resolve(cwd, path), deadlineEpochMs),
          catch: transferFailure,
        }),
        (handle) => Effect.promise(() => handle.close()),
      );
      const generation = yield* Effect.tryPromise({ try: () => capture.result, catch: transferFailure });
      const service = yield* ProjectStateDatabase;
      const facets = yield* service.bind(resolve(cwd, ".niceeval"));
      return yield* Effect.tryPromise({
        try: () =>
          facets.run.execute<{ imported: readonly string[]; alreadyPresent: readonly string[] }>({
            _tag: "run-import",
            path: generation.path,
            deadlineEpochMs,
          }),
        catch: transferFailure,
      });
    }),
  );
});

export const exportRuns = Effect.fn("run.export")(function* (
  cwd: string,
  runIds: readonly string[],
  out: string,
  experimentPrefixes: readonly string[] = [],
  options: ExportRunsOptions = {},
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const path = resolve(cwd, out);
      const recordRoot = options.recordRoot ?? resolve(cwd, ".niceeval");
      const overwrite = options.overwrite === true;

      if (options.public === true && options.envFile !== undefined) {
        yield* Effect.tryPromise({
          try: () => validateExplicitEnvFile(cwd, options.envFile!),
          catch: transferFailure,
        });
      }
      const publicExport: PublicExportConfig | undefined =
        options.public === true
          ? yield* Effect.try({
              try: () => ({
                secrets: collectEnvRedactionSecrets({
                  cwd,
                  envFile: options.envFile ?? ".env",
                }),
              }),
              catch: transferFailure,
            })
          : undefined;

      yield* Effect.tryPromise({
        try: () => validateExportDestination(path, recordRoot, overwrite),
        catch: transferFailure,
      });
      yield* Effect.tryPromise({
        try: () => mkdir(dirname(path), { recursive: true }),
        catch: transferFailure,
      });

      const root = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => mkdtemp(join(dirname(path), ".niceeval-export-")), catch: transferFailure }),
        (temporary) => Effect.promise(() => rm(temporary, { recursive: true, force: true }).catch(() => undefined)),
      );
      const service = yield* ProjectStateDatabase;
      const facets = yield* service.bind(recordRoot);
      const temporaryPath = join(root, "record.sqlite");
      const receipt = yield* Effect.tryPromise({
        try: () =>
          facets.run.execute<{ runIds: readonly string[]; experimentIds: readonly string[] }>({
            _tag: "run-export",
            path: temporaryPath,
            runIds,
            ...(experimentPrefixes.length === 0 ? {} : { experimentPrefixes }),
            ...(publicExport === undefined ? {} : { publicExport }),
            deadlineEpochMs: Date.now() + 5 * 60_000,
          }),
        catch: transferFailure,
      });
      if (overwrite) {
        // Atomic same-filesystem replacement after full validation, then clear any stale SQLite sidecars.
        yield* Effect.tryPromise({
          try: () => rename(temporaryPath, path),
          catch: (cause) =>
            errorCode(cause) === "EISDIR" || errorCode(cause) === "ENOTEMPTY"
              ? directoryTargetError(path, cause)
              : transferFailure(cause),
        });
        yield* Effect.promise(() =>
          Promise.all([
            rm(`${path}-wal`, { force: true }).catch(() => undefined),
            rm(`${path}-shm`, { force: true }).catch(() => undefined),
          ]),
        );
      } else {
        // Atomic no-clobber delivery on the destination filesystem, after validation.
        yield* Effect.tryPromise({
          try: () => link(temporaryPath, path),
          catch: (cause) => (errorCode(cause) === "EEXIST" ? alreadyExistsError(path, cause) : transferFailure(cause)),
        });
      }
      return receipt;
    }),
  );
});
