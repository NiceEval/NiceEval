import { createRequire } from "node:module";
import { afterEach, expect, test, vi } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import {
  ArchivedParts,
  attemptDuration,
  attemptNumber,
} from "../../packages/niceeval/src/view/app/features/insight/attempt/details/summary.tsx";
import { assertionRows } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/assertions.ts";
import { attemptSources } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/sources.ts";
import { conversationTurns, toolCallCount } from "../../packages/niceeval/src/view/app/features/insight/attempt/model/trace.ts";
import { TurnTrace } from "../../packages/niceeval/src/view/app/features/insight/components/primitives/turn-trace.tsx";

const viewRequire = createRequire(new URL("../../packages/niceeval/package.json", import.meta.url));
const { createElement } = viewRequire("react") as {
  createElement(type: unknown, props: Record<string, unknown>): unknown;
};
const { renderToStaticMarkup } = viewRequire("react-dom/server") as { renderToStaticMarkup(element: unknown): string };

type Attempt = InspectionSuccessDocumentFor<"attempt.get">["attempt"];
type ListedAssertions = InspectionSuccessDocumentFor<"attempt.assertions">["assertions"];
type Sources = InspectionSuccessDocumentFor<"attempt.sources">["sources"];
type Timing = InspectionSuccessDocumentFor<"attempt.timing">["timing"];
type Trace = InspectionSuccessDocumentFor<"attempt.trace">["trace"];

afterEach(() => vi.unstubAllGlobals());

const entryId = (index: number) => `assert_${String(index).padStart(16, "0")}`;
const NO_LABELS = new Map<string, string>();

function compactAssertion(index: number, input: { readonly label: string; readonly reason?: string; readonly explanation?: unknown }) {
  return {
    projection: "compact",
    entryId: entryId(index),
    display: { label: input.label, groupPath: [] },
    entry: {
      decision: { gate: "failed", result: "mismatched" },
      contribution: { state: "not-scored" },
      evaluation: { kind: "ordinary", observed: { kind: "unavailable", reason: "not-recorded" } },
      explanationRetention:
        input.explanation === undefined
          ? { state: "not-recorded" }
          : { state: "retained", value: input.explanation },
    },
    check: { label: input.label, expected: null, observed: null, reason: input.reason ?? null, children: [] },
  };
}

const rowsOf = (...items: readonly unknown[]) => assertionRows(items as unknown as ListedAssertions, NO_LABELS);

// @feature docs/feature/insight/README.md#first-party-review
test("every Assertion that cannot be shown in full stays listed with its reason", () => {
  const rows = assertionRows(
    [
      { state: "not-recorded", entryId: entryId(1) },
      { state: "invalid", entryId: entryId(2) },
      { entryId: entryId(3), failure: { reason: "damaged detail" } },
    ] as unknown as ListedAssertions,
    new Map([[entryId(1), "sum"]]),
  );
  expect(rows.unread).toEqual([
    { entryId: entryId(1), name: "sum", state: "not-recorded", reason: undefined },
    { entryId: entryId(2), name: entryId(2), state: "invalid", reason: undefined },
    { entryId: entryId(3), name: entryId(3), state: "failed", reason: "damaged detail" },
  ]);
});

// @feature docs/feature/insight/README.md#first-party-review
test("a failed Assertion shows the received value, and its reason only when it adds something", () => {
  const explanation = {
    kind: "fields",
    fields: [
      { label: "expected", value: { kind: "value", value: '"4"' } },
      { label: "received", value: { kind: "value", value: '"5"' } },
    ],
  };
  const { attention } = rowsOf(
    compactAssertion(1, { label: "sum is right", reason: "Sum is right.", explanation }),
    compactAssertion(2, { label: "sum is right", reason: "off by one", explanation }),
  );
  expect(attention[0]).toMatchObject({
    expected: { kind: "text", text: "4" },
    actual: { kind: "text", text: "5" },
    reason: undefined,
  });
  expect(attention[1]?.reason).toBe("off by one");
});

// @feature docs/feature/insight/README.md#first-party-review
test("the Attempt's own Eval source comes first although the Run recorded other Evals", () => {
  const item = (name: string) => ({
    sourceItemId: `source-${name}`,
    path: `evals/${name}.eval.ts`,
    content: { state: "available", text: "one\ntwo\nthree" },
  });
  const sources = {
    items: [item("sum"), item("large")],
    omittedItemCount: 0,
    assertions: {
      sourceSites: [
        {
          entryId: entryId(1),
          role: "check",
          sourceOrder: 0,
          source: { state: "mapped", sourceItemId: "source-large" },
          start: { line: 2 },
          end: { line: 2 },
        },
      ],
    },
  } as unknown as Sources;
  const projected = attemptSources(sources, [], rowsOf(compactAssertion(1, { label: "size" })), "large");
  expect(projected.used.map(({ path }) => path)).toEqual(["evals/large.eval.ts"]);
  expect(projected.otherPaths).toEqual(["evals/sum.eval.ts"]);
  expect(projected.positions.get(entryId(1))).toEqual({
    sourceItemId: "source-large",
    path: "evals/large.eval.ts",
    line: 2,
  });
  expect(projected.used[0]?.lines?.map(({ tone }) => tone)).toEqual([undefined, "gate-fail", undefined]);
});

// @feature docs/feature/insight/README.md#first-party-review
test("tool calls beyond the outline are still counted", () => {
  const trace = {
    conversation: { items: Array.from({ length: 32 }, () => ({ kind: "tool-call" })) },
    identityIndex: { toolOccurrenceIds: { ids: Array.from({ length: 256 }, String), omittedIdCount: 44 } },
  } as unknown as Trace;
  expect(toolCallCount(trace)).toBe(300);
});

// @feature docs/feature/insight/README.md#first-party-review
test("a Turn counts finished and unfinished calls once each, and says when more events follow", () => {
  const call = (id: string) => ({ itemId: `${id}-start`, kind: "tool-call", tool: "search", input: "{}", toolOccurrenceId: id });
  const result = (id: string) => ({ itemId: `${id}-end`, kind: "tool-result", outcome: "completed", output: "ok", toolOccurrenceId: id });
  const items = [call("a"), result("a"), call("b"), result("b"), call("c")] as unknown as Trace["conversation"]["items"];
  const turns = [{ turnId: "turn", sequence: 1, outcome: "completed" }] as unknown as Trace["conversation"]["turns"];
  const facts = (cut: boolean) => {
    const html = renderToStaticMarkup(
      createElement(TurnTrace, {
        turns: conversationTurns(turns, () => items, () => cut),
        locale: "en",
        renderItem: () => null,
        renderRest: () => null,
      }),
    );
    return /niceeval-trace-turn-facts">(.*?)<\/span><\/span>/.exec(html)?.[1]?.replace(/<[^>]*>/g, " ").trim().split(/\s+/).join(" ");
  };
  expect(facts(false)).toBe("3 events 3 calls");
  expect(facts(true)).toBe("3+ events 3+ calls");
});

// @feature docs/feature/insight/README.md#first-party-review
test("the Attempt duration spans its recorded activities and marks incomplete timing", () => {
  const timing = (value: Partial<Timing>) =>
    ({ state: "complete", hasMore: false, activities: [], ...value }) as unknown as Timing;
  const activities = [
    { startOffsetMs: 0, durationMs: 900 },
    { startOffsetMs: 700, durationMs: 1300 },
  ] as unknown as Timing["activities"];
  expect(attemptDuration(timing({ activities }))).toEqual({ ms: 2000, partial: false });
  expect(attemptDuration(timing({ activities, hasMore: true }))).toEqual({ ms: 2000, partial: true });
  expect(attemptDuration(timing({ activities, state: "partial" }))).toEqual({ ms: 2000, partial: true });
  expect(attemptDuration(timing({ activities, totalDurationMs: 1700, hasMore: true }))).toEqual({ ms: 1700, partial: false });
  expect(attemptDuration(timing({ activities, totalDurationMs: 1700, state: "partial" }))).toEqual({ ms: 1700, partial: true });
  expect(attemptDuration(timing({ activities, totalDurationMs: null }))).toBeUndefined();
  expect(attemptDuration(timing({ state: "not-recorded" }))).toBeUndefined();
});

// @feature docs/feature/insight/README.md#first-party-review
test("Attempt numbers start at 1", () => {
  const attempt = {
    core: { plannedAttemptId: "slot-1" },
    originRun: { plannedAttempts: [{ plannedAttemptId: "slot-1", attemptOrdinal: 0 }] },
  } as unknown as Attempt;
  expect(attemptNumber(attempt)).toBe(1);
});

// @feature docs/feature/insight/README.md#first-party-review
test("an archived Attempt names what is not archived in one sentence, and a recorded one says nothing", async () => {
  const sections = {
    conversation: { state: "available" },
    commands: { state: "not-recorded" },
    diff: { state: "not-archived" },
    timing: { state: "not-archived" },
  };
  vi.stubGlobal("document", { documentElement: {} });
  const { default: i18n } = await import("../../packages/niceeval/src/view/app/i18n.ts");
  const text = (language: string, source?: "archive") => {
    void i18n.changeLanguage(language);
    return renderToStaticMarkup(createElement(ArchivedParts, { attempt: { source, sections } })).replace(/<[^>]*>/g, "");
  };
  expect(text("en")).toBe("");
  expect(text("en", "archive")).toBe("This result was read from an archive. Not archived: file changes, step timing");
  expect(text("zh-CN", "archive")).toBe("这个结果读自归档。未归档：文件改动、分步耗时");
});

// @feature docs/feature/insight/README.md#first-party-review
test("an archived Attempt keeps its total duration without activities", () => {
  const timing = { state: "not-archived", totalDurationMs: 1500.5, activities: [], hasMore: false } as unknown as Timing;
  expect(attemptDuration(timing)).toEqual({ ms: 1500.5, partial: false });
});
