// @concord-file
// @concord-implements docs/feature/inspection/cli.md
import { Result, Schema } from "effect";
import { AssertionEntryIdSchema } from "../assertions/record/codec.ts";
import { ArtifactIdSchema, ExperimentIdSchema, RunIdSchema } from "../record/codec/identifiers.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";
import { inspectionTraceSelector, type InspectionAddress, type InspectionSelectionKind } from "./addressing.ts";
import { inspectionProtocolRegistry, type InspectionOperation, type InspectionOperationFor } from "./protocol.ts";

const EVIDENCE_PAGE_BYTES = 256 * 1024;

export interface InspectionReadOptions {
  readonly includeHistory?: boolean | undefined;
  readonly full?: boolean | undefined;
  readonly continuation?: string | undefined;
  readonly trace?: string | undefined;
  readonly from?: string | undefined;
  readonly keys?: readonly string[] | undefined;
  readonly actor?: string | undefined;
  readonly type?: string | undefined;
  readonly outcome?: InspectionOperationFor<"attempt.trace">["outcome"];
  readonly evalIdPrefix?: string | undefined;
  readonly pricing?: InspectionOperationFor<"attempt.reprice">["pricing"] | undefined;
}

function decodeId<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  id: string | undefined,
  name: string,
  input: unknown = id,
): S["Type"] {
  const decoded = Schema.decodeUnknownResult(schema)(input);
  if (Result.isFailure(decoded)) throw new Error(`Invalid ${name} ${JSON.stringify(id)}.`);
  return decoded.success;
}

export const decodeRunIds = (ids: readonly string[]) =>
  ids.map((id) => decodeId(RunIdSchema, id, "Run ID")).sort(compareIdentity);
export const decodeExperimentIds = (ids: readonly string[]) =>
  ids.map((id) => decodeId(ExperimentIdSchema, id, "Experiment ID")).sort(compareIdentity);

function compareIdentity(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The operations one address reads, in output order. `show` text, `--json`, `--explain` and View validation share it.
 * Throws when an ID cannot be valid.
 */
export function inspectionOperations(
  address: InspectionAddress,
  kind: InspectionSelectionKind,
  options: InspectionReadOptions = {},
): readonly InspectionOperation[] {
  const { continuation, ...read } = options;
  const history = read.includeHistory === true ? { includeHistory: true } : {};
  // Attempt selections always carry a locator; the others never read it.
  const locator = address.locator!;
  const page = omitUndefined({ continuation });
  const projection = read.full === true ? "full" : "compact";
  switch (kind) {
    case "current":
      return [{ kind: "project.get", ...history }];
    case "record":
      return [{ kind: "overview.get", ...history }];
    case "runs":
      return [{ kind: "run.list", ...history, ...page }];
    case "run":
      return decodeRunIds(address.runIds).map((runId) => ({ kind: "run.get", runId }));
    case "experiment":
      return decodeExperimentIds(address.experimentIds).map((experimentId) => ({
        kind: "experiment.get",
        experimentId,
        ...history,
        ...page,
      }));
    case "matrix":
      return [
        {
          kind: "experiments.assertions",
          ...history,
          experimentIds: decodeExperimentIds(address.experimentIds),
          ...omitUndefined({ evalIdPrefix: read.evalIdPrefix }),
          ...page,
        },
      ];
    case "attempt":
      return [
        { kind: "attempt.get", locator },
        { kind: "attempt.usage", locator },
      ];
    case "assertions":
      return [{ kind: "attempt.assertions", locator, projection }];
    case "assertion":
      return [
        {
          kind: "attempt.assertion.detail",
          locator,
          entryId: decodeId(AssertionEntryIdSchema, address.id, "Assertion ID"),
          projection,
          ...page,
        },
      ];
    case "image":
      return [
        {
          kind: "attempt.assertion.image",
          locator,
          entryId: decodeId(AssertionEntryIdSchema, address.id, "Assertion ID"),
          imageId: address.imageId!,
        },
      ];
    case "source":
      return [{ kind: "attempt.sources", locator }];
    case "execution":
      return [
        omitUndefined({
          kind: "attempt.trace" as const,
          locator,
          traceId: read.trace,
          fromEventId: read.from,
          actorId: read.actor,
          eventType: read.type,
          outcome: read.outcome,
          continuation,
        }),
      ];
    case "keys":
      return [
        {
          kind: "attempt.trace.keys",
          locator,
          traceId: read.trace!,
          ...omitUndefined({ keys: read.keys }),
          ...page,
        },
      ];
    case "item":
    case "evidence": {
      const selector = inspectionTraceSelector(address.id!);
      return [
        decodeId(inspectionProtocolRegistry["attempt.trace.detail"].request, address.id, "execution ID", {
          kind: "attempt.trace.detail",
          locator,
          selector: selector.kind === "execution-evidence" ? { ...selector, limit: EVIDENCE_PAGE_BYTES } : selector,
        }),
      ];
    }
    case "timing":
      return [{ kind: "attempt.timing", locator, ...page }];
    case "usage":
      return [
        read.pricing === undefined
          ? { kind: "attempt.usage", locator, ...page }
          : { kind: "attempt.reprice", locator, pricing: read.pricing, ...page },
      ];
    case "diff":
      return [{ kind: "attempt.diff", locator, ...page }];
    case "change":
      return [{ kind: "attempt.diff", locator, ...omitUndefined({ changeId: address.id }), ...page }];
    case "artifacts":
      return [{ kind: "attempt.artifacts", locator }];
    case "artifact":
      return [{ kind: "attempt.artifact", locator, artifactId: decodeId(ArtifactIdSchema, address.id, "artifact ID") }];
    default:
      return kind satisfies never;
  }
}

/** Selections whose continuation is a byte or item offset bound to the opened cutoff. */
export function continuesByOffset(kind: InspectionSelectionKind): boolean {
  return kind === "evidence" || kind === "artifacts" || kind === "artifact";
}

export function atOffset(operation: InspectionOperation, offset: number): InspectionOperation {
  if (operation.kind === "attempt.artifacts" || operation.kind === "attempt.artifact") return { ...operation, offset };
  if (operation.kind === "attempt.trace.detail" && operation.selector.kind === "execution-evidence")
    return { ...operation, selector: { ...operation.selector, offset } };
  return operation;
}
