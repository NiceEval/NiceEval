import type { InspectionProjectResult } from "./project-result.ts";

const VERDICT_ORDER = ["errored", "failed", "passed", "scored", "skipped"] as const;

/**
 * Verdicts of the latest Attempts that `totals` leaves out because their position needs a run or
 * cannot be judged. Readers see these Attempts beside the totals, so both are stated together.
 */
export function uncountedVerdicts({ plannedAttempts }: Pick<InspectionProjectResult, "plannedAttempts">) {
  const latest = plannedAttempts.flatMap((slot) => (slot.state === "gap" ? (slot.latestAttempt?.verdict ?? []) : []));
  return VERDICT_ORDER.flatMap((verdict) => {
    const count = latest.filter((value) => value === verdict).length;
    return count === 0 ? [] : [{ verdict, count }];
  });
}
