import { expect, test } from "vitest";
import { assertionTitle } from "../../packages/niceeval/src/assertions/record/title.ts";

type Input = Parameters<typeof assertionTitle>[0];

const titled = (id: string, data: unknown, label?: string) =>
  assertionTitle({ display: { label }, criterion: { state: "available", value: { kind: "builtin", id, data } } } as unknown as Input);
const tool = (assertion: string, quantifier: object | undefined, matcher: string | undefined = 'toolMatch("search")') =>
  titled("occurrence", { scope: "turn", occurrence: "tool", assertion, matcher, quantifier });

// @feature docs/feature/assertions/library/README.md#默认名称
test("an Assertion without a label is named after its kind and key arguments", () => {
  expect([
    titled("scope-status", { scope: "turn", assertion: "succeeded" }),
    titled("value-match", { subject: "explicit-value", matcher: { state: "declared", name: 'includes("4")' } }),
    titled("numeric-comparison", { comparator: "at-most", threshold: 1000, unit: "tokens", subject: { kind: "scope-metric", metric: "tokens", scope: "session", unit: "tokens" } }),
    titled("numeric-comparison", { comparator: "between", threshold: 1, upperThreshold: 3, subject: { kind: "explicit-value" } }),
    tool("present", { kind: "at-least", count: 1 }),
    tool("count", { kind: "at-least", count: 2 }),
    tool("absent", { kind: "absent" }),
    titled("occurrence", { scope: "attempt", occurrence: "tool", assertion: "absent" }),
    titled("sandbox-change-scope", { paths: ["src/**", "test/**", "docs/**"] }),
    titled("sandbox-result", { operation: "file-changed", path: "a.ts", status: "added" }),
  ]).toEqual([
    "turn succeeded",
    'includes("4")',
    "session tokens at most 1000",
    "value between 1 and 3",
    'turn called toolMatch("search")',
    'turn called toolMatch("search") at least 2 times',
    'turn did not call toolMatch("search")',
    "attempt did not call any tool",
    "changes stayed within src/**, test/** and 1 more",
    "a.ts added",
  ]);
});

// @feature docs/feature/assertions/library/README.md#默认名称
test("the author's label wins, and a long derived name is cut", () => {
  expect(titled("scope-status", { scope: "turn", assertion: "succeeded" }, "Finished")).toBe("Finished");
  const long = titled("value-match", { subject: "explicit-value", matcher: { state: "declared", name: "x".repeat(500) } });
  expect([...long]).toHaveLength(120);
  expect(long.endsWith("…")).toBe(true);
});
