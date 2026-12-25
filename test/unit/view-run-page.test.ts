import { expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { closeRun } from "../../packages/niceeval/src/view/app/features/insight/run/model.ts";

type RunDocument = InspectionSuccessDocumentFor<"run.get">;

const metric = { value: null, state: "unavailable", samples: 0, total: 1, basis: "attempt", issues: [], refs: [], unit: "ms" };

// @feature docs/feature/insight/README.md#first-party-review
test("a Run lists failures first and names the Run that executed a reused Attempt", () => {
  const published = (originRunId: string, action: string) => ({ state: "published", action, attemptLocator: "@A", originRunId });
  const member = (evalId: string, attemptOrdinal: number, verdict: string | null, state: string, publication: object) => ({
    plannedAttemptId: `${evalId}-${attemptOrdinal}`, evalId, attemptOrdinal, verdict, state, publication,
    score: metric, durationMs: metric, costUSD: metric,
  });
  const document = {
    selection: {},
    run: {
      value: { runId: "run-2", experimentId: "baseline", state: "completed", startedAt: 0 },
      diagnostics: [],
      plannedAttempts: [
        member("greet", 0, "passed", "carried", published("run-1", "carried")),
        member("late", 0, null, "not-dispatched", { state: "absent", reason: "not-dispatched" }),
        member("sum", 1, "failed", "executed", published("run-2", "executed")),
        member("sum", 0, "errored", "executed", published("run-2", "executed")),
      ],
    },
  } as unknown as RunDocument;
  expect(closeRun(document).members.map(({ evalId, attemptNumber, sourceRunId }) => [evalId, attemptNumber, sourceRunId])).toEqual([
    ["sum", 1, undefined],
    ["sum", 2, undefined],
    ["late", 1, undefined],
    ["greet", 1, "run-1"],
  ]);
});
