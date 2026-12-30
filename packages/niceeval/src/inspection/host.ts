// @concord-file
// @concord-implements docs/feature/inspection/library.md
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import { discoverEvals } from "../runner/discover.ts";
import { INSPECTION_BUNDLE_SCHEMA_VERSION, type InspectionBundleV1 } from "./bundle.ts";
import {
  PUBLIC_BUNDLE_SCHEMA_VERSION,
  projectPublicAttempt,
  publicAttemptKey,
  type ProjectPublicAttemptOptions,
  type PublicAttemptProjection,
  type PublicCellSummary,
  type PublicInspectionBundleV1,
  type PublicRunSummary,
} from "./public-projection.ts";
import type { InspectionOperationFor, InspectionOperationId, InspectionSuccessDocumentFor } from "./protocol.ts";
import { decodeInspectionOperation, type InspectionQuery } from "./query.ts";
import {
  acquireInspectionSource,
  collectEnvRedactionSecrets,
  withInspectionReader,
  type WithInspectionReaderInput,
} from "./reader.ts";
import type {
  InspectionAttemptDetail,
  InspectionAttemptDetailOptions,
  InspectionRunFilter,
  InspectionRunSnapshot,
} from "./reader-types.ts";
import {
  assertPublicTextSafe,
  redactPublicValue,
  type PublicForbiddenPattern,
  type PublicRedactionOptions,
} from "./redaction.ts";
import { InspectionOperationError, selectInspectionOperation } from "./select.ts";
import { openInspectionSource } from "./source.ts";

export {
  collectEnvRedactionSecrets,
  withInspectionReader,
  type CollectEnvRedactionSecretsOptions,
  type InspectionReaderRedactionConfig,
  type WithInspectionReaderInput,
} from "./reader.ts";
export {
  exportRecord,
  exportRecordBytes,
  type ExportRecordBytesOptions,
  type ExportRecordBytesResult,
  type ExportRecordOptions,
  type ExportRecordReceipt,
} from "../run/host/export.ts";

/** Options for discovering project Eval metadata without executing `test()` or starting sandboxes. */
export interface DiscoverProjectEvalsOptions {
  /** Project working directory. Defaults to `process.cwd()` when omitted. */
  readonly cwd?: string;
  /** Optional Eval ID prefix matching exact `evalId` or `${prefix}/...` (trailing slashes ignored). */
  readonly prefix?: string;
  /** Optional tag filter; only Evals declaring this exact tag are returned. */
  readonly tag?: string;
}

/** Lightweight display metadata for one discovered project Eval. */
export interface DiscoveredProjectEval {
  readonly evalId: string;
  readonly kind: "pass" | "score";
  readonly title?: string | null;
  readonly domain?: string | null;
  readonly description: string | null;
  readonly tags: readonly string[];
}

function matchesEvalPrefix(evalId: string, prefix: string): boolean {
  const normalized = prefix.replace(/\/+$/, "");
  return evalId === normalized || evalId.startsWith(`${normalized}/`);
}

/**
 * Discovers project Eval metadata (`evalId`, `kind`, `title`, `domain`, `description`, `tags`)
 * sorted deterministically by `evalId`, without executing `test()` functions or starting sandboxes.
 */
export async function discoverProjectEvals(
  options?: DiscoverProjectEvalsOptions,
): Promise<readonly DiscoveredProjectEval[]> {
  const cwd = options?.cwd ?? process.cwd();
  const discovered = await Effect.runPromise(discoverEvals(cwd));
  const prefix = options?.prefix;
  const tag = options?.tag;

  const result: DiscoveredProjectEval[] = [];
  for (const evalDef of discovered) {
    if (prefix !== undefined && prefix.length > 0 && !matchesEvalPrefix(evalDef.id, prefix)) {
      continue;
    }
    if (tag !== undefined && !evalDef.tags.includes(tag)) {
      continue;
    }
    result.push({
      evalId: evalDef.id,
      kind: evalDef.evaluationKind,
      title: evalDef.title ?? null,
      domain: evalDef.domain ?? null,
      description: evalDef.description ?? null,
      tags: [...evalDef.tags],
    });
  }

  result.sort((left, right) => compareCanonicalIdentity(left.evalId, right.evalId));
  return result;
}

/** Options for exporting a schema-versioned, SQLite-independent `InspectionBundleV1` from a Record. */
export interface ExportInspectionBundleOptions extends WithInspectionReaderInput {
  /** Optional Run filter selecting which Runs are exported into the bundle. */
  readonly filter?: InspectionRunFilter;
  /** Optional Attempt detail options applied when reading published cell locators. */
  readonly attemptOptions?: InspectionAttemptDetailOptions;
  /** Optional NiceEval version label stamped into bundle metadata. */
  readonly niceevalVersion?: string | null;
}

/** Reads matching Runs and their published Attempt details into a portable `InspectionBundleV1` snapshot. */
export async function exportInspectionBundle(options: ExportInspectionBundleOptions): Promise<InspectionBundleV1> {
  return withInspectionReader(options, async (reader) => {
    const headers = await reader.listRuns(options.filter);
    const runs: InspectionRunSnapshot[] = [];
    const attempts: Record<string, InspectionAttemptDetail> = {};
    for (const header of headers) {
      const snapshot = await reader.readRunSnapshot(header.runId);
      runs.push(snapshot);
      for (const cell of snapshot.cells) {
        if (cell.locator === null || cell.locator in attempts) continue;
        attempts[cell.locator] = await reader.readAttemptDetail(cell.locator, options.attemptOptions);
      }
    }
    return {
      schemaVersion: INSPECTION_BUNDLE_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      ...(options.niceevalVersion === undefined ? {} : { niceevalVersion: options.niceevalVersion }),
      runs,
      attempts,
    };
  });
}

/** Options for exporting a locator-free, fail-closed `PublicInspectionBundleV1` for public websites. */
export interface ExportPublicBundleOptions extends WithInspectionReaderInput {
  /** Optional Run filter selecting which Runs are exported into the public bundle. */
  readonly filter?: InspectionRunFilter;
  /** Optional Attempt detail options applied when reading published cell locators. */
  readonly attemptOptions?: InspectionAttemptDetailOptions;
  /** Optional projection controls (`includeNotes`, `includeDiff`, `redaction`) applied to each Attempt. */
  readonly projection?: ProjectPublicAttemptOptions;
  /** Extra forbidden patterns rejected during the final fail-closed safety scan. */
  readonly extraForbiddenPatterns?: readonly PublicForbiddenPattern[];
  /** Check built-in credential patterns during the final fail-closed safety scan. Defaults to `true`. */
  readonly checkCredentialPatterns?: boolean;
  /** Check host home-directory paths during the final fail-closed safety scan. Defaults to `true`. */
  readonly checkHomePaths?: boolean;
  /** Optional target label reported if fail-closed verification fails. */
  readonly targetLabel?: string;
  /** Optional NiceEval version label stamped into bundle metadata. */
  readonly niceevalVersion?: string | null;
}

/**
 * Exports matching Runs and projected public Attempt details into a locator-free `PublicInspectionBundleV1`.
 * Strips raw locators, diagnostics, agent install details, and non-public trace items, redacts all text fields,
 * and enforces a fail-closed `assertPublicTextSafe` gate before returning.
 */
export async function exportPublicBundle(options: ExportPublicBundleOptions): Promise<PublicInspectionBundleV1> {
  const cwd = options.cwd ?? process.cwd();
  const readerRedaction = options.redaction ?? {};
  const fromEnv =
    readerRedaction.envFile !== undefined || readerRedaction.includeProcessEnv === true
      ? collectEnvRedactionSecrets({
          cwd,
          ...(readerRedaction.envFile === undefined ? {} : { envFile: readerRedaction.envFile }),
          includeProcessEnv: readerRedaction.includeProcessEnv ?? false,
        })
      : [];
  const combinedSecrets = [
    ...fromEnv,
    ...(readerRedaction.secrets ?? []),
    ...(readerRedaction.extraSecrets ?? []),
    ...(options.projection?.redaction?.secrets ?? []),
  ];
  const placeholder = options.projection?.redaction?.placeholder ?? readerRedaction.placeholder;
  const effectiveRedaction: PublicRedactionOptions = {
    secrets: combinedSecrets,
    ...(options.projection?.redaction?.redactHomePaths !== undefined
      ? { redactHomePaths: options.projection.redaction.redactHomePaths }
      : readerRedaction.redactHomePaths !== undefined
        ? { redactHomePaths: readerRedaction.redactHomePaths }
        : {}),
    ...(readerRedaction.extraPatterns !== undefined || options.projection?.redaction?.extraPatterns !== undefined
      ? {
          extraPatterns: [
            ...(readerRedaction.extraPatterns ?? []),
            ...(options.projection?.redaction?.extraPatterns ?? []),
          ],
        }
      : {}),
    ...(placeholder === undefined ? {} : { placeholder }),
  };

  const bundle = await withInspectionReader({ ...options, redaction: readerRedaction }, async (reader) => {
    const headers = await reader.listRuns(options.filter);
    const runs: PublicRunSummary[] = [];
    const attempts: Record<string, PublicAttemptProjection> = {};
    const projectedByLocator = new Map<string, PublicAttemptProjection>();

    for (const header of headers) {
      const snapshot = await reader.readRunSnapshot(header.runId);
      const cells: PublicCellSummary[] = [];
      for (const cell of snapshot.cells) {
        let attemptKey: string | null = null;
        if (cell.locator !== null) {
          attemptKey = publicAttemptKey(snapshot.runId, cell.evalId, cell.attemptOrdinal);
          let projected = projectedByLocator.get(cell.locator);
          if (projected === undefined) {
            const detail = await reader.readAttemptDetail(cell.locator, options.attemptOptions);
            projected = projectPublicAttempt(detail, {
              ...options.projection,
              redaction: effectiveRedaction,
            });
            projectedByLocator.set(cell.locator, projected);
          }
          attempts[attemptKey] = projected;
        }
        const { locator: _locator, originRunId: _originRunId, ...rest } = cell;
        cells.push({ attemptKey, ...rest });
      }
      runs.push({
        ...snapshot,
        cells,
      });
    }

    const rawBundle: PublicInspectionBundleV1 = {
      schemaVersion: PUBLIC_BUNDLE_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      ...(options.niceevalVersion === undefined ? {} : { niceevalVersion: options.niceevalVersion }),
      runs,
      attempts,
    };
    return redactPublicValue(rawBundle, effectiveRedaction);
  });

  assertPublicTextSafe(JSON.stringify(bundle), {
    secrets: combinedSecrets,
    ...(options.checkCredentialPatterns === undefined
      ? {}
      : { checkCredentialPatterns: options.checkCredentialPatterns }),
    ...(options.checkHomePaths === undefined ? {} : { checkHomePaths: options.checkHomePaths }),
    ...(options.extraForbiddenPatterns === undefined ? {} : { extraForbiddenPatterns: options.extraForbiddenPatterns }),
    ...(placeholder === undefined ? {} : { placeholder }),
    targetLabel: options.targetLabel ?? "exportPublicBundle",
  });

  return bundle;
}

/** Runs fixed Inspection operations against one pinned Node.js reader and closes it when the callback settles. */
export function withInspectionQuery<A>(
  input: { readonly cwd?: string; readonly recordPath?: string; readonly recordBytes?: Uint8Array },
  read: (query: InspectionQuery) => A | Promise<A>,
): Promise<A> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* acquireInspectionSource(input);
        const opened = yield* openInspectionSource(source);
        let active = true;
        const query: InspectionQuery = {
          async inspect<Kind extends InspectionOperationId>(
            operation: InspectionOperationFor<Kind>,
          ): Promise<InspectionSuccessDocumentFor<Kind>> {
            if (!active) {
              throw new InspectionOperationError({
                code: "inspection-operation-failed",
                operation: operation.kind,
                reason: "Inspection query closed when its callback settled.",
              });
            }
            const decoded = decodeInspectionOperation(operation);
            if (Result.isFailure(decoded)) throw decoded.failure;
            return selectInspectionOperation<Kind>(opened, decoded.success as InspectionOperationFor<Kind>);
          },
        };
        return yield* Effect.tryPromise({
          try: async () => {
            try {
              return await read(query);
            } finally {
              active = false;
            }
          },
          catch: (cause) => cause,
        });
      }),
    ),
  );
}
