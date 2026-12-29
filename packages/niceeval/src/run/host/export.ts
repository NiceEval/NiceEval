// Programmatic Promise-based helpers for exporting sealed Runs from a project
// Record into a portable `.niceeval` SQLite file or in-memory byte buffer.

import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { ProjectStateDatabaseLive } from "../../record/sqlite/project-state-database.ts";
import { exportRuns, type ExportRunsOptions } from "./transfer.ts";

/** Options for exporting one or more sealed Runs into a portable `.niceeval` SQLite Record file. */
export interface ExportRecordOptions {
  /** Project directory containing `.niceeval/` (used to resolve relative `outPath` and `envFile`). */
  readonly cwd: string;
  /** Destination file path for the exported portable Record (resolved against `cwd` when relative). */
  readonly outPath: string;
  /** Exact Run IDs to export; may be combined with `experimentPrefixes`. */
  readonly runIds?: readonly string[] | undefined;
  /** Experiment ID path prefixes whose sealed Runs should be exported; may be combined with `runIds`. */
  readonly experimentPrefixes?: readonly string[] | undefined;
  /** Prune oversized raw blobs, redact secrets and host paths, and re-seal as a public portable Record. */
  readonly public?: boolean | undefined;
  /** Optional `.env` path relative to `cwd` whose secrets are redacted when `public` is `true` (defaults to `.env`). */
  readonly envFile?: string | undefined;
  /** Optional explicit `.niceeval` store root directory (defaults to `<cwd>/.niceeval`). */
  readonly recordRoot?: string | undefined;
  /** Atomically replace an existing file at `outPath` instead of failing on conflict. */
  readonly overwrite?: boolean | undefined;
}

/** Options for exporting one or more sealed Runs directly into an in-memory portable Record byte buffer. */
export type ExportRecordBytesOptions = Omit<ExportRecordOptions, "outPath" | "overwrite">;

/** Receipt returned after exporting sealed Runs into a portable Record file. */
export interface ExportRecordReceipt {
  /** Exact Run IDs selected and written into the exported portable Record. */
  readonly runIds: readonly string[];
  /** Sorted Experiment IDs represented in the exported portable Record closure. */
  readonly experimentIds: readonly string[];
}

/** Result returned after exporting sealed Runs into an in-memory portable Record byte buffer. */
export interface ExportRecordBytesResult {
  /** Validated portable `.niceeval` SQLite Record bytes. */
  readonly bytes: Uint8Array;
  /** Exact Run IDs selected and written into the exported portable Record. */
  readonly runIds: readonly string[];
  /** Sorted Experiment IDs represented in the exported portable Record closure. */
  readonly experimentIds: readonly string[];
}

/**
 * Programmatically exports one or more sealed Runs from a project Record into a
 * validated, single-file portable `.niceeval` SQLite Record at `options.outPath`.
 */
export async function exportRecord(options: ExportRecordOptions): Promise<ExportRecordReceipt> {
  const transferOptions: ExportRunsOptions = {
    ...(options.public === undefined ? {} : { public: options.public }),
    ...(options.envFile === undefined ? {} : { envFile: options.envFile }),
    ...(options.recordRoot === undefined ? {} : { recordRoot: options.recordRoot }),
    ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
  };
  return Effect.runPromise(
    exportRuns(
      options.cwd,
      options.runIds ?? [],
      options.outPath,
      options.experimentPrefixes ?? [],
      transferOptions,
    ).pipe(Effect.provide(ProjectStateDatabaseLive, { local: true })),
  );
}

/**
 * Programmatically exports one or more sealed Runs into an in-memory `Uint8Array`
 * containing a validated portable `.niceeval` SQLite Record, using a scoped `0o700`
 * temporary directory that is always removed before returning.
 */
export async function exportRecordBytes(options: ExportRecordBytesOptions): Promise<ExportRecordBytesResult> {
  const tempDir = await mkdtemp(join(tmpdir(), "niceeval-export-bytes-"));
  try {
    await chmod(tempDir, 0o700);
    const outPath = join(tempDir, "runs.niceeval");
    const receipt = await exportRecord({
      ...options,
      outPath,
      overwrite: true,
    });
    const buffer = await readFile(outPath);
    const bytes = new Uint8Array(buffer);
    return {
      bytes,
      runIds: receipt.runIds,
      experimentIds: receipt.experimentIds,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
