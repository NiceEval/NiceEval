import { expect, test } from "vitest";
import { renderReferences, renderRun } from "../../packages/niceeval/src/show/render.ts";

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/gu, "");
const unavailable = { state: "unavailable", value: undefined, samples: 0, total: 1, unit: "points" };
const none = { value: null, state: "unavailable", observationCount: 0 };

// @feature docs/feature/inspection/cli.md#当前-results
test("a Run numbers its Attempts from 1", () => {
  const run = {
    runId: "run", experimentId: "baseline", state: "completed", startedAt: 0, expected: 2, observed: 2,
    coverage: { state: "complete", observedMemberCount: 2, expectedMemberCount: 2, completeMemberCount: 2, factCount: 0, limitations: [] },
    usage: { state: "complete", observedMemberCount: 2, expectedMemberCount: 2, recordedAttemptCount: 0, totals: { inputTokens: none, outputTokens: none, requests: none }, limitations: [] },
    limitations: [], diagnostics: [],
    members: [0, 1].map((attemptOrdinal) => ({
      plannedAttemptId: `slot-${attemptOrdinal}`, evalId: "greet", attemptOrdinal, state: "executed", verdict: "passed", locator: undefined, score: unavailable,
    })),
  } as unknown as Parameters<typeof renderRun>[0];
  const numbers = [...plain(renderRun(run, { compact: true })).matchAll(/greet\s+(\d+)\s+passed/gu)].map(([, number]) => number);
  expect(numbers).toEqual(["1", "2"]);
});

// @feature docs/feature/inspection/cli.md#当前-results
test("historical references number their Attempts from 1", () => {
  const project = {
    plannedAttempts: [], cells: [], experiments: [], coverage: { expected: 0, covered: 0, gaps: 0 },
    history: [{ experimentId: "baseline", evalId: "greet", attemptOrdinal: 0, locator: "@PAST", sourceRunId: "run" }],
  } as unknown as Parameters<typeof renderReferences>[0];
  expect(plain(renderReferences(project))).toMatch(/baseline\s+greet\s+1\s+@PAST/u);
});
