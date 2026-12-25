import {
  matcherRowNumber,
  type MatcherFilterDebuggerContent,
  type MatcherFilterFieldContent,
  type MatcherFilterNotice,
  type MatcherFilterRowContent,
} from "../../components/primitives/matcher-filter-debugger.tsx";
import { attemptRouteKey } from "../../shell/manifest.ts";
import type { FullAssertion, MatcherDebugger } from "./documents.ts";
import { factField, factText, type Fact } from "./facts.ts";

type Matcher = FullAssertion["matcher"];
type CurrentDebugger = Extract<MatcherDebugger, { readonly state: "current" }>;
type SourceCollection = MatcherDebugger["source"]["final"];
type SourceRow = SourceCollection["rows"][number];
type OrderResult = Extract<Matcher, { readonly state: "available" }>["result"];

const COMPLETENESS = {
  complete: { en: "Complete", "zh-CN": "完整" },
  partial: { en: "Partial", "zh-CN": "部分" },
  unavailable: { en: "Unavailable", "zh-CN": "不可用" },
} as const;

export function conversationAnchor(
  value:
    | { readonly kind: "tool-occurrence"; readonly toolOccurrenceId: string }
    | { readonly kind: "event"; readonly eventId: string },
): string {
  return value.kind === "tool-occurrence" ? `tool:${value.toolOccurrenceId}` : `event:${value.eventId}`;
}

export function matcherDebuggerContent(matcher: Matcher, locator: string): MatcherFilterDebuggerContent | undefined {
  const view = matcher.debugger;
  if (view === null) return undefined;
  if (view.state === "legacy") {
    return {
      state: view.state,
      queryKind: "unavailable",
      subject: view.subject,
      querySummary: "Matcher query was not retained",
      facts: [],
      steps: [],
      failureFrontier: undefined,
      overlayRetention: "unavailable",
      atEvaluation: {
        state: view.source.final.state,
        rows: view.source.final.rows.map((row) => rowContent(row, locator)),
        notices: [],
      },
      afterEvaluation: [],
      relationNotice: "historical-not-recorded",
    };
  }
  const { query, receipt } = view;
  const evaluated = view.source.atEvaluation;
  const rows = evaluated.rows.map((row) => rowContent(row, locator));
  const rowsById = new Map(rows.map((row) => [row.key, row]));
  const relationNotice: MatcherFilterNotice | undefined =
    view.identityRelation.state === "exact"
      ? undefined
      : view.identityRelation.reason === "ambiguous"
        ? "ambiguous-relation"
        : "source-unavailable";
  const notices: MatcherFilterNotice[] = [];
  if (evaluated.state === "partial") notices.push("source-partial");
  if (view.overlayRetention === "partial") notices.push("overlay-partial");
  if (evaluated.state === "unavailable") notices.push("source-unavailable");
  return {
    state: view.state,
    queryKind: query.kind,
    subject: view.subject,
    querySummary:
      query.kind === "collection-filter"
        ? collectionQueryText(query.summary)
        : query.summaries.map(orderQueryText).join(" → "),
    facts: [
      { kind: "observed", value: observedText(view) },
      { kind: "examined", value: examinedText(receipt) },
      { kind: "coverage", value: COMPLETENESS[evaluated.state] },
      { kind: "evaluation", value: receiptText(receipt) },
      {
        kind: "relation",
        value: relationNotice === undefined ? { en: "Exact", "zh-CN": "准确" } : COMPLETENESS.unavailable,
      },
      { kind: "retention", value: COMPLETENESS[view.overlayRetention] },
    ],
    steps: view.steps.map((step) => {
      const row = step.sourceRow === undefined ? undefined : rowsById.get(step.sourceRow);
      return {
        step: step.step,
        summary: factText(step.summary),
        state: step.state,
        sourceRow: row === undefined ? undefined : matcherRowNumber(row),
        conversationTarget: exactTarget(step.conversationTarget),
      };
    }),
    failureFrontier: failureFrontier(matcher.state === "available" ? matcher.result : null, rowsById),
    overlayRetention: view.overlayRetention,
    atEvaluation: {
      state: evaluated.state,
      rows,
      notices: notices.filter((notice) => notice !== relationNotice),
    },
    afterEvaluation: view.source.final.rows
      .filter((row) => row.phase === "outside-evaluation-snapshot")
      .map((row) => rowContent(row, locator)),
    relationNotice,
  };
}

function exactTarget(target: SourceRow["conversationTarget"] | undefined): { readonly anchor: string } | undefined {
  return target?.state === "exact" ? { anchor: target.anchor } : undefined;
}

function rowContent(row: SourceRow, locator: string): MatcherFilterRowContent {
  return {
    key: row.rowId,
    number: row.number,
    kind: row.kind,
    summary: row.summary,
    toolCall: row.kind === "tool" ? { tool: row.tool, command: toolCommand(row.command, locator) } : undefined,
    state: row.evaluation.result,
    fields: rowFields(row.detail),
    difference: row.evaluation.difference,
    conversationTarget: exactTarget(row.conversationTarget),
  };
}

function toolCommand(
  command: Extract<SourceRow, { readonly kind: "tool" }>["command"],
  locator: string,
): NonNullable<MatcherFilterRowContent["toolCall"]>["command"] {
  if (command.kind !== "command") return { kind: command.kind };
  if (command.state === "opaque") return { kind: "opaque", reason: command.reason };
  const { argv, normalization } = command;
  return {
    kind: "available",
    normalization,
    omittedBytes: argv.omittedBytes,
    evidenceHref:
      argv.evidenceId === undefined
        ? undefined
        : `#/attempt/${attemptRouteKey(locator)}?aspect=execution&id=${encodeURIComponent(argv.evidenceId)}`,
  };
}

function rowFields(value: Fact): readonly MatcherFilterFieldContent[] {
  if (value.kind === "fields")
    return value.fields.map((field) => ({ label: field.label, value: factText(field.value) }));
  if (value.kind === "list")
    return value.items.map((item, index) => ({ label: String(index + 1), value: factText(item) }));
  return [{ label: "value", value: factText(value) }];
}

function failureFrontier(
  result: OrderResult,
  rowsById: ReadonlyMap<string, MatcherFilterRowContent>,
): MatcherFilterDebuggerContent["failureFrontier"] {
  if (result?.state !== "mismatched") return undefined;
  const frontier = result.failureFrontier;
  return {
    definite: frontier.longestDefinitePrefix.length,
    possible: frontier.longestPossiblePrefix.length,
    blockingStep: frontier.firstBlockingStep,
    suffix: {
      examined: frontier.suffixChecked.examined,
      mismatched: frontier.suffixChecked.mismatched,
      unavailable: frontier.suffixChecked.unavailable,
    },
    representatives: frontier.representatives.flatMap(({ locator }) => {
      const row = rowsById.get(conversationAnchor(locator));
      return row?.difference === undefined ? [] : [row];
    }),
  };
}

const QUANTIFIERS: Readonly<Record<string, string>> = {
  exact: "exactly",
  "at-least": "at least",
  "less-than": "less than",
  "at-most": "at most",
  "greater-than": "greater than",
};

function collectionQueryText(value: Fact): string {
  const matcher = factField(value, "matcher");
  const quantifier = factField(value, "quantifier");
  const kind = factField(quantifier, "kind");
  const count = factField(quantifier, "count");
  const summary = matcher === undefined ? "" : factText(matcher);
  if (summary === "" || kind?.kind !== "value") return factText(value);
  if (kind.value === "absent") return `none × ${summary}`;
  const words = QUANTIFIERS[String(kind.value)];
  return words === undefined || count?.kind !== "value" || typeof count.value !== "number"
    ? factText(value)
    : `${words} ${count.value} × ${summary}`;
}

function orderQueryText(value: Fact): string {
  const matcher = factField(value, "matcher");
  return (matcher === undefined ? "" : factText(matcher)) || factText(value);
}

type Receipt = CurrentDebugger["receipt"];

function observedText({ query, receipt }: CurrentDebugger): { readonly en: string; readonly "zh-CN": string } {
  if ("matched" in receipt)
    return {
      en: `${receipt.matched} matched · ${receipt.mismatched} not matched · ${receipt.unavailable} unknown`,
      "zh-CN": `${receipt.matched} 条命中 · ${receipt.mismatched} 条未命中 · ${receipt.unavailable} 条无法判断`,
    };
  const total = query.kind === "ordered-sequence" ? query.summaries.length : 1;
  return {
    en: `${receipt.definitePrefixLength}/${total} definite · ${receipt.possiblePrefixLength}/${total} possible`,
    "zh-CN": `${receipt.definitePrefixLength}/${total} 步确定 · ${receipt.possiblePrefixLength}/${total} 步可能`,
  };
}

function examinedText(receipt: Receipt): { readonly en: string; readonly "zh-CN": string } {
  if ("examined" in receipt) {
    const total = receipt.knownTotal ?? "?";
    return { en: `${receipt.examined}/${total} rows`, "zh-CN": `${receipt.examined}/${total} 条记录` };
  }
  return {
    en: `${receipt.sourceRows} rows · ${receipt.comparisons} comparisons`,
    "zh-CN": `${receipt.sourceRows} 条记录 · ${receipt.comparisons} 次比较`,
  };
}

function receiptText(receipt: Receipt): { readonly en: string; readonly "zh-CN": string } {
  const parts = [
    COMPLETENESS[receipt.complete ? "complete" : "partial"],
    receipt.decisive ? { en: "Decisive", "zh-CN": "可确定结论" } : { en: "Inconclusive", "zh-CN": "无法确定结论" },
    receipt.exhaustive ? { en: "Exhaustive", "zh-CN": "已穷尽" } : { en: "Stopped early", "zh-CN": "提前停止" },
  ];
  return {
    en: parts.map((part) => part.en).join(" · "),
    "zh-CN": parts.map((part) => part["zh-CN"]).join(" · "),
  };
}
