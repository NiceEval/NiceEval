import type { CompactAssertion, FullAssertion, UnreadAssertion } from "./documents.ts";
import { factField, factText, jsonFact, readerFact, type Fact } from "./facts.ts";

export type AssertionResult = CompactAssertion["entry"]["decision"]["result"];

export interface AssertionRow {
  readonly entryId: string;
  readonly name: string;
  readonly groupPath: readonly string[];
  readonly result: AssertionResult;
  readonly gate: CompactAssertion["entry"]["decision"]["gate"];
  readonly score: { readonly points: number; readonly earned: number | undefined } | undefined;
  readonly expected: Fact | undefined;
  /** Undefined when the matcher did not retain it; the full detail still has the checked input. */
  readonly actual: Fact | undefined;
  /** Undefined when the recorded reason only repeats the name or the verdict. */
  readonly reason: string | undefined;
}

interface UnreadAssertionRow {
  readonly entryId: string;
  readonly name: string;
  readonly state: "not-recorded" | "not-archived" | "invalid" | "failed";
  readonly reason: string | undefined;
  /** An archive keeps this without the evidence behind it. */
  readonly conclusion: ArchivedConclusion | undefined;
}

export type ArchivedConclusion = NonNullable<Extract<UnreadAssertion, { readonly state: unknown }>["conclusion"]>;

export interface AssertionRows {
  readonly attention: readonly AssertionRow[];
  readonly settled: readonly AssertionRow[];
  readonly unread: readonly UnreadAssertionRow[];
}

/** Splits recorded Assertions into those needing review and those that hold; none disappears. */
export function assertionRows(
  listed: readonly (CompactAssertion | UnreadAssertion | FullAssertion)[],
  labels: ReadonlyMap<string, string>,
): AssertionRows {
  const rows: AssertionRow[] = [];
  const unread: UnreadAssertionRow[] = [];
  for (const item of listed) {
    if ("entry" in item) {
      rows.push(assertionRow(item));
      continue;
    }
    const failed = "failure" in item;
    unread.push({
      entryId: item.entryId,
      name: labels.get(item.entryId) ?? item.entryId,
      state: failed ? "failed" : item.state,
      reason: failed ? item.failure.reason : undefined,
      conclusion: failed ? undefined : item.conclusion,
    });
  }
  const settled = (row: AssertionRow) => row.result === "matched" || row.result === "not-applicable";
  const rank = (row: AssertionRow) => (row.gate === "failed" ? 0 : row.result === "mismatched" ? 1 : 2);
  return {
    attention: rows.filter((row) => !settled(row)).sort((left, right) => rank(left) - rank(right)),
    settled: rows.filter(settled),
    unread,
  };
}

function assertionRow(item: CompactAssertion | FullAssertion): AssertionRow {
  const { entry, display } = item;
  const retained = entry.explanationRetention.state === "retained" ? entry.explanationRetention.value : undefined;
  const name = item.check.label;
  const contribution = entry.contribution;
  return {
    entryId: item.entryId,
    name,
    groupPath: display.groupPath,
    result: entry.decision.result,
    gate: entry.decision.gate,
    score:
      contribution.state === "not-scored"
        ? undefined
        : { points: contribution.points, earned: contribution.state === "earned" ? contribution.earned : undefined },
    expected: unquoted(readerFact(factField(retained, "expected")) ?? thresholdFact(item.check.expected)),
    actual: unquoted(readerFact(factField(retained, "received")) ?? readerFact(entry.evaluation.observed)),
    reason: assertionReason(item, retained, name),
  };
}

function thresholdFact(expected: CompactAssertion["check"]["expected"]): Fact | undefined {
  return expected !== null && "threshold" in expected && typeof expected.threshold === "number"
    ? { kind: "text", text: `≥ ${expected.threshold}` }
    : undefined;
}

/** Matchers retain string operands as JSON text; readers want the string itself. */
function unquoted(fact: Fact | undefined): Fact | undefined {
  if (fact?.kind !== "value" || typeof fact.value !== "string" || !/^".*"$/su.test(fact.value)) return fact;
  try {
    const text: unknown = JSON.parse(fact.value);
    return typeof text === "string" ? { kind: "text", text } : fact;
  } catch {
    return fact;
  }
}

function assertionReason(
  item: CompactAssertion | FullAssertion,
  retained: Fact | undefined,
  name: string,
): string | undefined {
  const failure = item.entry.evaluatorFailure;
  if (failure?.state === "recorded") return `${failure.name}: ${failure.message}`;
  const recorded = ["rationale", "message", "reason"].map((label) => factField(retained, label)).find(Boolean);
  const reason = recorded === undefined ? item.check.reason : factText(recorded);
  if (reason === null || reason === "condition-not-met") return undefined;
  const plain = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return plain(reason) === plain(name) ? undefined : reason;
}

/** The value the matcher checked, for matchers that retain only what they expected. */
export function checkedInput(assertion: FullAssertion): Fact | undefined {
  const material = assertion.entry.materials.source;
  if (material.kind === "unavailable") return undefined;
  const input = materialFact(material);
  return input.kind === "value" && typeof input.value === "string" ? { kind: "text", text: input.value } : input;
}

type Material = FullAssertion["entry"]["materials"]["source"];

export function materialFact(material: Material): Fact {
  if (material.kind === "unavailable") return { kind: "unavailable", reason: "not-recorded" };
  const content = material.content;
  if (!("base64" in content) || typeof content.base64 !== "string")
    return { kind: "unavailable", reason: "not-recorded" };
  const text = decodeUtf8(content.base64);
  if (material.encoding === "json") return jsonFact(JSON.parse(text));
  return { kind: "text", text };
}

function decodeUtf8(base64: string): string {
  const bytes = Uint8Array.from(globalThis.atob(base64), (character) => character.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
