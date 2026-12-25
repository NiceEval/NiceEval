// Names an Assertion for readers. A name chosen with `.label()` wins; otherwise the recorded
// criterion supplies its kind and key arguments. Nothing here is stored or enters an identity.

import type {
  AssertionCriterionRecord,
  AssertionCriterionRecordOuter,
  AssertionEntryOuter,
  BoundedJsonObject,
  BuiltInCriterion,
  WritableCriterionEnvelope,
} from "./model.ts";

export type Criterion = WritableCriterionEnvelope | BoundedJsonObject;

const TITLE_LENGTH = 120;
const LISTED_PATHS = 2;

export function assertionTitle({
  display,
  criterion,
}: {
  readonly display: Pick<AssertionEntryOuter<unknown>["display"], "label">;
  readonly criterion: AssertionCriterionRecord | AssertionCriterionRecordOuter;
}): string {
  if (display.label !== undefined) return display.label;
  if (criterion.state !== "available") return "Assertion";
  const title = [...criterionTitle(criterion.value)];
  return title.length <= TITLE_LENGTH ? title.join("") : `${title.slice(0, TITLE_LENGTH - 1).join("")}…`;
}

export function builtInCriterion(criterion: Criterion | undefined): BuiltInCriterion | undefined {
  // The Record codec has already checked the data of every built-in criterion.
  return criterion !== undefined && "kind" in criterion && criterion.kind === "builtin"
    ? (criterion as unknown as BuiltInCriterion)
    : undefined;
}

type DataOf<Id extends BuiltInCriterion["id"]> = Extract<BuiltInCriterion, { readonly id: Id }>["data"];

function criterionTitle(criterion: Criterion): string {
  const known = builtInCriterion(criterion);
  if (known === undefined)
    return "name" in criterion && typeof criterion.name === "string" ? criterion.name : "Assertion";
  switch (known.id) {
    case "scope-status":
      return known.data.assertion === "succeeded"
        ? `${known.data.scope} succeeded`
        : `${known.data.scope} had no failed actions`;
    case "value-match":
      return known.data.matcher.state === "declared" ? known.data.matcher.name : "value matched";
    case "numeric-comparison":
      return numericTitle(known.data);
    case "occurrence":
      return occurrenceTitle(known.data);
    case "judge-measurement":
    case "llm-measurement":
    case "agent-judge-measurement":
      return known.data.name;
    case "sandbox-change-scope":
      return `changes stayed within ${pathList(known.data.paths)}`;
    case "sandbox-unchanged-within":
      return `${pathList(known.data.paths)} stayed unchanged`;
    case "sandbox-diff-paths":
      return known.data.operation === "in-diff"
        ? `changed paths include ${pattern(known.data)}`
        : `changed paths exclude ${pattern(known.data)}`;
    case "sandbox-in-diff":
      return `diff includes ${pattern(known.data)}`;
    case "sandbox-workspace-access":
      return known.data.polarity === "accessed"
        ? `accessed workspace (${known.data.summary})`
        : `did not access workspace (${known.data.summary})`;
    case "sandbox-result":
      return sandboxResultTitle(known.data);
    case "direct-score":
      return "direct score";
  }
}

function numericTitle(data: DataOf<"numeric-comparison">): string {
  const { subject } = data;
  function measured(): string {
    if (subject.kind === "explicit-value") return "value";
    return subject.kind === "scope-metric" ? `${subject.scope} ${subject.metric}` : `${subject.scope} tool calls`;
  }
  const limit =
    data.upperThreshold === undefined ? `${data.threshold}` : `${data.threshold} and ${data.upperThreshold}`;
  const repeated = subject.kind === "scope-metric" && subject.metric === data.unit;
  const unit = data.unit === undefined || repeated ? "" : ` ${data.unit}`;
  return `${measured()} ${data.comparator.replaceAll("-", " ")} ${limit}${unit}`;
}

const OCCURRENCE_VERBS = {
  tool: { past: "called", base: "call", any: "any tool" },
  skill: { past: "loaded", base: "load", any: "any skill" },
  event: { past: "emitted", base: "emit", any: "any event" },
} as const;

function occurrenceTitle({ scope, occurrence, assertion, matcher, quantifier }: DataOf<"occurrence">): string {
  const verb = OCCURRENCE_VERBS[occurrence];
  const target = matcher ?? verb.any;
  if (assertion === "order") return `${scope} ${verb.past} in order: ${target}`;
  if (assertion === "absent" || quantifier?.kind === "absent") return `${scope} did not ${verb.base} ${target}`;
  if (quantifier === undefined || (quantifier.kind === "at-least" && quantifier.count === 1))
    return `${scope} ${verb.past} ${target}`;
  const bound = quantifier.kind === "exact" ? "exactly" : quantifier.kind.replaceAll("-", " ");
  return `${scope} ${verb.past} ${target} ${bound} ${quantifier.count} ${quantifier.count === 1 ? "time" : "times"}`;
}

function sandboxResultTitle(data: DataOf<"sandbox-result">): string {
  switch (data.operation) {
    case "changed-paths":
      return `changed exactly ${pathList(data.paths)}`;
    case "no-changes":
      return "no files changed";
    case "file-changed":
      return `${data.path} ${data.status ?? "changed"}`;
    case "file-deleted":
      return `${data.path} deleted`;
    case "not-in-diff":
      return `diff excludes ${pattern(data)}`;
  }
}

function pathList(paths: readonly string[]): string {
  const omitted = paths.length - LISTED_PATHS;
  return `${paths.slice(0, LISTED_PATHS).join(", ")}${omitted > 0 ? ` and ${omitted} more` : ""}`;
}

function pattern({ pattern, flags }: { readonly pattern: string; readonly flags: string }): string {
  return `/${pattern}/${flags}`;
}
