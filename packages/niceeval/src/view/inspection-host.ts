// @concord-file
// @concord-implements docs/feature/inspection/architecture.md
// @concord-implements docs/feature/inspection/architecture.md#run-inspection-insight
import { Effect, Result } from "effect";

import { decodeBase64Bytes } from "../inspection/bytes.ts";
import { decodeInspectionRequest } from "../inspection/codec.ts";
import { decodeInspectionOperation } from "../inspection/query.ts";
import { openHostOwnedInspectionSource } from "../inspection/source.ts";
import { InspectionOperationError, selectInspectionOperation } from "../inspection/select.ts";
import { bindProjectInput } from "../inspection/project-input.ts";
import { loadSelectedInspectionRuns } from "../inspection/facts.ts";
import type { InspectionDocument, InspectionOperationFor } from "../inspection/protocol.ts";
import type { ViewGeneration } from "./revision.ts";

export type ViewAssertionImageReadResult =
  | {
      readonly kind: "found";
      readonly mediaType: "image/png" | "image/jpeg";
      readonly byteLength: number;
      readonly bytes: Uint8Array;
    }
  | { readonly kind: "invalid-request"; readonly reason: string }
  | { readonly kind: "not-found" };

/** Reads one validated Judge image from a pinned View generation without mutating Record state. */
export function readViewAssertionImage(
  generation: ViewGeneration,
  input: { readonly locator: string; readonly assertionId: string; readonly imageId: string },
): Effect.Effect<ViewAssertionImageReadResult, unknown> {
  return Effect.suspend(() => {
    const initial = decodeInspectionOperation({
      kind: "attempt.assertion.image",
      locator: input.locator,
      entryId: input.assertionId,
      imageId: input.imageId,
      offset: 0,
      limit: 256 * 1024,
    });
    if (Result.isFailure(initial) || initial.success.kind !== "attempt.assertion.image") {
      return Effect.succeed({
        kind: "invalid-request",
        reason: Result.isFailure(initial) ? initial.failure.reason : "Invalid assertion image operation.",
      } satisfies ViewAssertionImageReadResult);
    }
    const baseOperation: InspectionOperationFor<"attempt.assertion.image"> = initial.success;
    return Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openHostOwnedInspectionSource(generation.recordPath);
        const cutoff = opened.cutoff();
        if (cutoff.identity !== generation.sourceCutoffIdentity) {
          return yield* Effect.fail(new Error("Pinned generation cutoff did not match its descriptor"));
        }
        return yield* Effect.try({
          try: (): ViewAssertionImageReadResult => {
            const chunks: Uint8Array[] = [];
            let totalLength = 0;
            let offset: number | null = 0;
            let mediaType: "image/png" | "image/jpeg" | undefined;
            let byteLength = 0;
            while (offset !== null) {
              const currentOffset: number = offset;
              const doc = selectInspectionOperation(opened, {
                ...baseOperation,
                offset: currentOffset,
                limit: 256 * 1024,
              });
              if (doc.image.state !== "available") return { kind: "not-found" };
              if (mediaType === undefined) {
                mediaType = doc.image.mediaType;
                byteLength = doc.image.byteLength;
              }
              const chunk = decodeBase64Bytes(doc.image.base64);
              chunks.push(chunk);
              totalLength += chunk.byteLength;
              if (doc.image.nextOffset !== null && doc.image.nextOffset <= offset) return { kind: "not-found" };
              offset = doc.image.nextOffset;
            }
            if (mediaType === undefined || totalLength !== byteLength) return { kind: "not-found" };
            const bytes = new Uint8Array(totalLength);
            let cursor = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, cursor);
              cursor += chunk.byteLength;
            }
            return { kind: "found", mediaType, byteLength, bytes };
          },
          catch: (cause) => cause,
        });
      }),
    ).pipe(
      Effect.catch((cause) => {
        if (cause instanceof InspectionOperationError && cause.code === "inspection-selection-missing") {
          return Effect.succeed({ kind: "not-found" } satisfies ViewAssertionImageReadResult);
        }
        return Effect.fail(cause);
      }),
    );
  });
}

// @concord-code
// @concord-implements docs/feature/inspection/architecture.md
export function inspectViewGeneration(generation: ViewGeneration, input: unknown) {
  return Effect.suspend(() => {
    const decoded = decodeInspectionRequest(input);
    if (Result.isFailure(decoded)) return Effect.fail(decoded.failure);
    return Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openHostOwnedInspectionSource(generation.recordPath);
        const { operation } = decoded.success;
        const current =
          generation.target.kind === "current" &&
          (operation.kind === "project.get" ||
            (operation.kind === "experiments.assertions" && !operation.includeHistory));
        const facts = current ? { ...opened, kind: "project-record" as const } : opened;
        const cutoff = facts.cutoff();
        if (cutoff.identity !== generation.sourceCutoffIdentity) {
          return yield* Effect.fail(new Error("Pinned generation cutoff did not match its descriptor"));
        }
        if (current) {
          if (
            generation.target.input.cutoffIdentity !== cutoff.identity ||
            generation.target.input.target.identity !== generation.target.identity
          ) {
            return yield* Effect.fail(new Error("Pinned current target did not match its descriptor"));
          }
          // Prepared Runs contain lazy attachment readers owned by preparation's
          // closed Scope. Rebind their exact identities to this request's reader
          // at the already verified generation cutoff; keep the frozen target.
          bindProjectInput(facts, {
            ...generation.target.input,
            runs: loadSelectedInspectionRuns(
              facts,
              generation.target.input.runs.map((run) => run.run.runId),
            ),
          });
        }
        return yield* Effect.try({
          try: () => selectInspectionOperation(facts, decoded.success.operation),
          catch: (cause) => cause,
        });
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.succeed({
          outcome: "failure" as const,
          operation: decoded.success.operation.kind,
          failure:
            cause instanceof InspectionOperationError && cause.code === "inspection-read-deadline-exceeded"
              ? {
                  code: cause.code,
                  reason: cause.reason,
                  correction: cause.correction ?? "upgrade-or-report",
                }
              : {
                  code: "inspection-operation-failed" as const,
                  reason: "Inspection could not be completed for this generation.",
                  correction: "retry" as const,
                },
        } satisfies InspectionDocument),
      ),
    );
  });
}
