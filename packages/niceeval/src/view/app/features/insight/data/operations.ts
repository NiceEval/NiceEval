import { Result, type Brand } from "effect";

import {
  decodeInspectionOperation,
  type InspectionOperationFor,
  type InspectionOperationId,
} from "../../../../../inspection/public.ts";

export class RouteInputError extends Error {
  readonly classification = "route-input" as const;
  readonly translationKey = "report.unableToLoad" as const;
}

export class SelectionMissingError extends Error {
  readonly classification = "selection" as const;
  readonly translationKey = "report.unableToLoad" as const;
}

function decoded(input: unknown) {
  const result = decodeInspectionOperation(input);
  if (Result.isFailure(result)) throw new RouteInputError("Invalid Insight route input.");
  return result.success;
}

export function overviewOperation(runIds: readonly string[] = []): InspectionOperationFor<"overview.get"> {
  const operation = decoded({ kind: "overview.get", ...(runIds.length === 0 ? {} : { runIds }) });
  if (operation.kind !== "overview.get") throw new RouteInputError("Invalid overview operation.");
  return operation;
}

export function projectOperation(experimentIds?: readonly string[]): InspectionOperationFor<"project.get"> {
  const operation = decoded({ kind: "project.get", ...(experimentIds === undefined ? {} : { experimentIds }) });
  if (operation.kind !== "project.get") throw new RouteInputError("Invalid current project operation.");
  return operation;
}

export function experimentOperation(experimentId: string): InspectionOperationFor<"experiment.get"> {
  const operation = decoded({ kind: "experiment.get", experimentId });
  if (operation.kind !== "experiment.get") throw new RouteInputError("Invalid experiment route.");
  return operation;
}

export function runOperation(runId: string): InspectionOperationFor<"run.get"> {
  const operation = decoded({ kind: "run.get", runId });
  if (operation.kind !== "run.get") throw new RouteInputError("Invalid run route.");
  return operation;
}

type AttemptOperationId = Extract<InspectionOperationId, `attempt.${string}`>;

/** The operation's own fields; an ID may still be plain address text because decoding checks it. */
type AttemptInput<Kind extends AttemptOperationId> = PlainIds<Omit<InspectionOperationFor<Kind>, "kind" | "locator">>;
type PlainIds<Fields> = {
  [Field in keyof Fields]:
    | Fields[Field]
    | (Fields[Field] extends infer Id extends Brand.Brand<string> ? Brand.Brand.Unbranded<Id> : never);
};

/** Decodes route text into one Attempt operation, so a malformed address fails before any request. */
export function attemptOperation<Kind extends AttemptOperationId>(
  kind: Kind,
  locator: string,
  ...[input]: Record<never, never> extends AttemptInput<Kind>
    ? [input?: AttemptInput<Kind>]
    : [input: AttemptInput<Kind>]
): InspectionOperationFor<Kind> {
  const operation = decoded({ kind, locator, ...input });
  if (operation.kind !== kind) throw new RouteInputError("Invalid Attempt operation.");
  return operation as InspectionOperationFor<Kind>;
}
