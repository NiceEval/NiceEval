// Entry IDs differ in every grading, so the change list depends on how Assertions are paired.
import { expect, test } from "vitest";
import { compareGradedAssertions, type GradedAssertion } from "../../packages/niceeval/src/inspection/gradings.ts";

const graded = (key: string, result: GradedAssertion["value"]["result"], earned: number | null = null, title = key): GradedAssertion => ({
  key,
  groupPath: [],
  title,
  value: { entryId: `${key}-${title}-${result}`, result, earned },
});
const changes = (base: readonly GradedAssertion[], current: readonly GradedAssertion[]) =>
  compareGradedAssertions(base, current).map(({ title, change, from, to }) => [title, change, from?.result, to?.result]);

// @feature docs/feature/replayable-grading/cli.md
test("equal criteria are paired in order and only another result or other points count as a change", () => {
  expect(
    changes(
      [graded("limit", "passed", null, "at least 1"), graded("limit", "failed", null, "at least 5")],
      [graded("limit", "passed", null, "at least 2"), graded("limit", "passed", null, "at least 3")],
    ),
  ).toEqual([["at least 3", "changed", "failed", "passed"]]);
  expect(changes([graded("quality", "passed", 1)], [graded("quality", "passed", 2)])).toEqual([
    ["quality", "changed", "passed", "passed"],
  ]);
});

// @feature docs/feature/replayable-grading/cli.md
test("a renamed Assertion and a different number of equal ones are listed as removed and added", () => {
  expect(changes([graded("old name", "passed")], [graded("new name", "passed")])).toEqual([
    ["new name", "added", undefined, "passed"],
    ["old name", "removed", "passed", undefined],
  ]);
  expect(changes([graded("limit", "passed")], [graded("limit", "passed"), graded("limit", "failed")])).toEqual([
    ["limit", "removed", "passed", undefined],
    ["limit", "added", undefined, "passed"],
    ["limit", "added", undefined, "failed"],
  ]);
});
