// @concord-file
// @concord-implements docs/feature/inspection/library.md
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { INSPECTION_BUNDLE_SCHEMA_VERSION, type InspectionBundleV1 } from "./bundle.ts";
import type { InspectionOperationFor, InspectionOperationId, InspectionSuccessDocumentFor } from "./protocol.ts";
import { decodeInspectionOperation, type InspectionQuery } from "./query.ts";
import { acquireInspectionSource, withInspectionReader, type WithInspectionReaderInput } from "./reader.ts";
import type {
  InspectionAttemptDetail,
  InspectionAttemptDetailOptions,
  InspectionRunFilter,
  InspectionRunSnapshot,
} from "./reader-types.ts";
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
