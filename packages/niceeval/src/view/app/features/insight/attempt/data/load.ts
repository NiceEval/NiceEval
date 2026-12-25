import type { InspectionOperationFor, InspectionOperationId } from "@niceeval/inspection/public.ts";
import { inspectionQueryOptions, type ViewGenerationBinding } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";

export function attemptQueryOptions(generation: ViewGenerationBinding, locator: string) {
  return inspectionQueryOptions(generation, attemptOperation("attempt.get", locator));
}

/** The page needs only the Attempt itself; every other section reports its own failure. */
export async function prepareAttempt(generation: ViewGenerationBinding, locator: string): Promise<void> {
  const section = <Kind extends InspectionOperationId>(operation: InspectionOperationFor<Kind>) =>
    generation.queryClient.prefetchQuery(inspectionQueryOptions(generation, operation));
  await Promise.all([
    generation.queryClient.fetchQuery(attemptQueryOptions(generation, locator)),
    section(attemptOperation("attempt.assertions", locator, { projection: "compact" })),
    section(attemptOperation("attempt.trace", locator)),
    section(attemptOperation("attempt.sources", locator)),
    section(attemptOperation("attempt.timing", locator)),
    section(attemptOperation("attempt.usage", locator)),
  ]);
}
