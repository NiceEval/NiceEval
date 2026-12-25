import { expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { projectAssertions } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/assemble.ts";
import { closeAttemptPage } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/page.ts";

type AssertionDocument = InspectionSuccessDocumentFor<"attempt.assertion.detail">;
type TimingDocument = InspectionSuccessDocumentFor<"attempt.timing">;

const entryId = (index: number) => `assert_${String(index).padStart(16, "0")}`;

// @feature docs/feature/insight/README.md#first-party-review
test("every Assertion that cannot be shown in full stays listed with its reason", () => {
  const documents = [
    { assertion: { state: "paged", entryId: entryId(1), fields: [], continuation: "next" } },
    { assertion: { state: "invalid", entryId: entryId(2), sourceSites: [], check: {}, matcher: { state: "missing" } } },
    { assertion: { entryId: entryId(3), display: { groupPath: [] }, entry: {} } },
  ] as unknown as readonly AssertionDocument[];
  const slice = projectAssertions(documents, "@A1");
  if (slice.state !== "available") throw new Error("Expected Assertions data");
  expect(slice.data.unresolved.map(({ entryId, state }) => [entryId, state])).toEqual([
    [entryId(1), "paged"],
    [entryId(2), "invalid"],
    [entryId(3), "unreadable"],
  ]);
});

function attemptPage(timing: Partial<TimingDocument["timing"]>) {
  const attempt = {
    attempt: {
      locator: "@A1",
      verdict: "failed",
      score: { state: "unavailable" },
      core: { plannedAttemptId: "slot-1", evalId: "math" },
      originRun: {
        runId: "run-1",
        experimentId: "pilot",
        startedAt: 0,
        plannedAttempts: [],
        context: { execution: { adapter: { name: "fixture", contract: "agent/v1" } } },
      },
      assertions: { state: "available", entries: [{ entryId: entryId(1), display: { label: "sum", groupPath: [] } }] },
      sections: { sources: {}, trace: {}, timing: {}, diff: {} },
    },
  } as unknown as InspectionSuccessDocumentFor<"attempt.get">;
  const trace = {
    trace: { identityIndex: { itemIds: [], toolOccurrenceIds: { ids: [] }, commandIds: [] } },
  } as unknown as InspectionSuccessDocumentFor<"attempt.trace">;
  return closeAttemptPage(attempt, trace, {
    timing: { state: "complete", hasMore: false, activities: [], ...timing },
  } as unknown as TimingDocument);
}

// @feature docs/feature/insight/README.md#first-party-review
test("the Attempt duration spans its recorded activities and marks incomplete timing", () => {
  const activities = [
    { startOffsetMs: 0, durationMs: 900 },
    { startOffsetMs: 700, durationMs: 1300 },
  ] as unknown as TimingDocument["timing"]["activities"];
  expect(attemptPage({ activities }).summary.durationMs).toEqual({ state: "available", value: 2000 });
  expect(attemptPage({ activities, hasMore: true }).summary.durationMs).toEqual({ state: "partial", value: 2000 });
  expect(attemptPage({ activities, state: "partial" }).summary.durationMs).toEqual({ state: "partial", value: 2000 });
  expect(attemptPage({ state: "not-recorded" }).summary.durationMs).toEqual({ state: "unavailable" });
});
