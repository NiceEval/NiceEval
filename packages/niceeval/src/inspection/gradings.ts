// @concord-file
// @concord-implements docs/feature/replayable-grading/cli.md
import { encodeAttemptLocator, encodeGradedLocator } from "../attempt-locator.ts";
import type { AssertionDecision, AssertionEntryOuter } from "../assertions/record/model.ts";
import { assertionTitle, builtInCriterion } from "../assertions/record/title.ts";
import { archivedGradingOf } from "./archived.ts";
import {
  attemptGradings,
  readInspectionAssertions,
  resolveInspectionAttempt,
  type ResolvedInspectionAttempt,
} from "./facts.ts";
import type { InspectionFactSource } from "./source.ts";
import type { InspectionAttemptResult } from "./results.ts";
import { summarizeAttempt } from "./verdict.ts";

type GradingFacts = Pick<InspectionAttemptResult, "grading" | "gradingChange" | "otherGradings">;
type AssertionChange = NonNullable<GradingFacts["gradingChange"]>["assertions"][number];

/** The grading that this one replaced, with the same Attempt. */
export function baseGradingOf(
  source: InspectionFactSource,
  resolved: ResolvedInspectionAttempt,
): ResolvedInspectionAttempt | undefined {
  const { cause, baseGradingId } = resolved.grading.document;
  if (cause === "executed" || baseGradingId === undefined) return undefined;
  // A member resolves only within its own Run; the locator index finds every Run that holds a grading.
  const complete = resolveInspectionAttempt(source, encodeAttemptLocator(resolved.attempt.attemptId)) ?? resolved;
  const grading = attemptGradings(complete).find(({ document }) => document.gradingId === baseGradingId);
  return grading && { ...complete, grading, locator: encodeGradedLocator(grading.document) };
}

export function attemptGradingFacts(source: InspectionFactSource, resolved: ResolvedInspectionAttempt): GradingFacts {
  const { gradingId, runId, cause, baseGradingId = null } = resolved.grading.document;
  const base = baseGradingOf(source, resolved);
  return {
    grading: { gradingId, runId, cause, baseGradingId },
    gradingChange: base === undefined ? null : gradingChange(base, resolved),
    otherGradings: attemptGradings(resolved)
      .filter(({ document }) => document.gradingId !== gradingId)
      .map((grading) => {
        const locator = encodeGradedLocator(grading.document);
        const { runId, cause } = grading.document;
        return { locator, runId, cause, ...summarizeAttempt({ ...resolved, grading, locator }) };
      }),
  };
}

function gradingChange(
  base: ResolvedInspectionAttempt,
  current: ResolvedInspectionAttempt,
): NonNullable<GradingFacts["gradingChange"]> {
  const from = summarizeAttempt(base);
  const to = summarizeAttempt(current);
  return {
    base: base.locator,
    verdict: { from: from.verdict, to: to.verdict },
    score: { from: from.score, to: to.score },
    assertions: changedAssertions(base, current),
  };
}

export interface GradedAssertion {
  /** Identifies the criterion across gradings; entry IDs are random in each of them. */
  readonly key: string;
  readonly groupPath: readonly string[];
  readonly title: string;
  readonly value: NonNullable<AssertionChange["to"]>;
}

const RESULTS = {
  matched: "passed",
  mismatched: "failed",
  unavailable: "unavailable",
  errored: "errored",
  "not-applicable": "unavailable",
} as const satisfies Record<AssertionDecision["result"], GradedAssertion["value"]["result"]>;

/** Thresholds may change between gradings, so an unlabelled Assertion is matched by its kind, not its title. */
function criterionKind({ criterion }: Pick<AssertionEntryOuter<unknown>, "criterion">): readonly string[] {
  if (criterion.state !== "available") return ["unknown"];
  const known = builtInCriterion(criterion.value);
  if (known === undefined) return ["custom", assertionTitle({ display: {}, criterion })];
  return known.id === "value-match" && known.data.matcher.state === "declared"
    ? [known.id, known.data.matcher.name]
    : [known.id];
}

function gradedAssertions(resolved: ResolvedInspectionAttempt, byTitle: boolean): readonly GradedAssertion[] {
  const archived = archivedGradingOf(resolved);
  if (archived !== undefined)
    return archived.assertions.map(({ entryId, label, result }) => ({
      key: label,
      groupPath: [],
      title: label,
      value: { entryId, result, earned: null },
    }));
  const read = readInspectionAssertions(resolved);
  if (read.state !== "available") return [];
  return read.value.entries.map((entry) => {
    const title = assertionTitle(entry);
    const { label, groupPath } = entry.display;
    const recordOnly =
      entry.policy.condition.state === "available" && entry.policy.condition.value.kind === "record-only";
    const result = recordOnly && entry.decision.result === "matched" ? "measured" : RESULTS[entry.decision.result];
    const criterion = label === undefined ? ["criterion", ...criterionKind(entry)] : ["label", label];
    return {
      key: byTitle ? title : JSON.stringify([groupPath, criterion]),
      groupPath: byTitle ? [] : groupPath,
      title,
      value: {
        entryId: entry.entryId,
        result,
        earned: entry.contribution.state === "earned" ? entry.contribution.earned : null,
      },
    };
  });
}

function byKey(assertions: readonly GradedAssertion[]): ReadonlyMap<string, readonly GradedAssertion[]> {
  const groups = new Map<string, GradedAssertion[]>();
  for (const assertion of assertions) {
    const group = groups.get(assertion.key);
    if (group === undefined) groups.set(assertion.key, [assertion]);
    else group.push(assertion);
  }
  return groups;
}

function changedAssertions(
  base: ResolvedInspectionAttempt,
  current: ResolvedInspectionAttempt,
): readonly AssertionChange[] {
  // An archive keeps titles but neither groups nor criteria.
  const byTitle = [base, current].some((resolved) => archivedGradingOf(resolved) !== undefined);
  return compareGradedAssertions(gradedAssertions(base, byTitle), gradedAssertions(current, byTitle));
}

/** Pairs equal criteria by order. When their number differs nothing tells which one is new, so all of them are listed. */
export function compareGradedAssertions(
  base: readonly GradedAssertion[],
  current: readonly GradedAssertion[],
): readonly AssertionChange[] {
  const before = byKey(base);
  const after = byKey(current);
  return [...new Set([...after.keys(), ...before.keys()])].flatMap((key): AssertionChange[] => {
    const from = before.get(key) ?? [];
    const to = after.get(key) ?? [];
    if (from.length === to.length)
      return to.flatMap(({ groupPath, title, value }, index) => {
        const old = from[index]!.value;
        return old.result === value.result && old.earned === value.earned
          ? []
          : [{ groupPath, title, change: "changed", from: old, to: value }];
      });
    return [
      ...from.map(({ groupPath, title, value }) => ({
        groupPath,
        title,
        change: "removed" as const,
        from: value,
        to: null,
      })),
      ...to.map(({ groupPath, title, value }) => ({
        groupPath,
        title,
        change: "added" as const,
        from: null,
        to: value,
      })),
    ];
  });
}
