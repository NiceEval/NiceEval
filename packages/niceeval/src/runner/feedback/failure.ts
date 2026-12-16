import { compactAssertionSummary, stripControl, summaryText } from "../../assertions/display.ts";
import type {
  AssertionCriterion,
  AssertionSnapshotObject,
  SealedAssertionEntry,
  SealedAttemptAssertions,
} from "../../assertions/api.ts";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import type {
  EvaluationFactResult,
  EvalResult,
  PrimaryFactSummary,
  ScoreFactUseResult,
  VerdictFactUseResult,
} from "../../types.ts";
import { firstLine } from "../../util.ts";
import { attemptTerminalOf } from "../../shared/verdict.ts";
import { runWho, type AgentRun, type FailureDetail } from "../types.ts";
import type { CurrentReusedAttemptReadback } from "../reuse-readback.ts";

/**
 * Fresh results and current Record readbacks use separate projections so the
 * latter never has to impersonate an EvalResult at the feedback boundary.
 */
export function failureDetailFromResult(
  result: EvalResult,
  sealed: SealedAttemptAssertions | undefined,
  displayName: string | undefined,
): FailureDetail | undefined {
  const locator = result.locator;
  if (!locator || (result.verdict !== "failed" && result.verdict !== "errored")) {
    return undefined;
  }

  const terminal = failureSummaryTerminal(result);
  const fact =
    terminal === undefined
      ? undefined
      : (primaryFactSummary(result, terminal) ?? primaryAssertionSummary(result, sealed, terminal));
  // An errored terminal can only fall back to the runner error after every
  // evaluator-originated Fact cause has been considered.
  const fallbackError = terminal === "errored" && fact === undefined ? result.error : undefined;
  // 执行错误只给一层可行动摘要(docs/feature/experiments/cli/README.md「运行反馈」):message 取首行
  // ——多行 message 的后续行(如 diagnose 的 output tail)归固定 query result 或 View detail 展开,不进
  // scrollback;剥控制字节但保留整条安全首行。Human renderer 自己按首尾预算收口，
  // JSON 保留原因；不能先套 Assertion 的前缀摘要而丢失 provider request ID。
  // 超时的那条 reason 后面直接接归属:哪层时限、上限多少、值从哪来。一行里说清「谁把它掐的」,
  // 不让人先读 `attempt.get` / `attempt.trace` 或 View detail 才知道自己撞的是哪条线(见 docs/feature/sandbox/architecture/README.md
  // 「时限归属」)。
  const timeout = fallbackError?.timeout;
  const attribution = timeout ? ` (${timeout.trigger} · limit ${timeout.limitMs}ms · from ${timeout.source})` : "";
  function failureReason(): string {
    if (fallbackError !== undefined) return `${executionErrorReason(fallbackError.message)}${attribution}`;
    if (fact !== undefined) return compactAssertionSummary(fact);
    return summaryText(result.verdict);
  }
  const origin = fallbackError?.origin;
  const phase = origin?.scope === "attempt" ? origin.phase : undefined;
  // 只在真正的结构化执行错误（没有主 Fact 摘要）上携带 `code`。Fact unavailable/errored
  // 已经有更具体的结构化摘要，不需要也没有这个字段。
  const code = result.verdict === "errored" && fact === undefined ? fallbackError?.code : undefined;

  return {
    locator,
    identity: {
      experimentId: result.experimentId,
      evalId: result.id,
      attempt: result.attempt,
    },
    who: runWho({
      agentName: result.adapter?.name ?? "",
      model: result.model,
      experimentId: result.experimentId,
      displayName,
    }),
    verdict: result.verdict,
    reason: failureReason(),
    fact,
    phase,
    code,
    origin,
  };
}

function executionErrorReason(message: string): string {
  return stripControl(firstLine(message)).replace(/\s+/gu, " ").trim();
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : undefined;
}

function criterionTitle(criterion: AssertionCriterion): string {
  switch (criterion.kind) {
    case "scope-status":
      return criterion.assertion === "succeeded"
        ? `${criterion.scope} succeeded`
        : `${criterion.scope} had no failed actions`;
    case "value-match":
      return "value matched";
    case "occurrence":
      return `${criterion.scope} ${criterion.occurrence} ${criterion.assertion}`;
    case "judge-measurement":
    case "managed-score-measurement":
    case "agent-judge-measurement":
      return criterion.name;
    case "sandbox-change-scope":
      return "changes stayed within allowed paths";
    case "sandbox-unchanged-within":
      return "protected paths stayed unchanged";
    case "sandbox-diff-paths":
      return criterion.operation === "in-diff"
        ? "pattern appeared in changed paths"
        : "pattern absent from changed paths";
    case "sandbox-in-diff":
      return "pattern appeared in agent changes";
    case "sandbox-workspace-access":
      return criterion.polarity === "accessed"
        ? `accessed workspace (${criterion.summary})`
        : `did not access workspace (${criterion.summary})`;
    case "sandbox-result":
      return criterion.operation.replaceAll("-", " ");
    case "direct-score":
      return "direct score";
    case "third-party":
      return criterion.name;
  }
}

function diagnosticFields(diagnostic: AssertionSnapshotObject | undefined): {
  readonly matcher: string | undefined;
  readonly expected: string | undefined;
  readonly received: string | undefined;
  readonly reason: string | undefined;
} {
  const value = record(diagnostic);
  if (value === undefined)
    return {
      matcher: undefined,
      expected: undefined,
      received: undefined,
      reason: undefined,
    };
  const string = (key: string): string | undefined => (typeof value[key] === "string" ? value[key] : undefined);
  const matcher = string("message");
  const expected = string("expected");
  const received = string("received");
  const reason = string("reason");
  return {
    matcher,
    expected,
    received,
    reason,
  };
}

function assertionCandidate(
  entry: SealedAssertionEntry,
  result: EvalResult,
): Omit<PrimaryFactSummary, "additionalFailures"> {
  const diagnostic = { ...diagnosticFields(entry.result.diagnostic) };
  const subject = entry.subject.kind === "snapshot" ? record(entry.subject.value) : undefined;
  const errorReason = [...(result.events ?? [])].reverse().find((event) => event.type === "error")?.message;
  if (entry.criterion.kind === "scope-status") {
    diagnostic.expected = undefined;
    diagnostic.received = undefined;
    if (entry.criterion.assertion === "succeeded") diagnostic.expected = "completed";
    if (typeof subject?.status === "string") diagnostic.received = subject.status;
  }
  return {
    title: entry.display.label ?? criterionTitle(entry.criterion),
    ...diagnostic,
    reason: errorReason,
  };
}

function primaryAssertionSummary(
  result: EvalResult,
  sealed: SealedAttemptAssertions | undefined,
  terminal: FailureSummaryTerminal,
): PrimaryFactSummary | undefined {
  if (sealed === undefined) return undefined;
  const failures = sealed.entries.filter((entry) =>
    terminal === "failed"
      ? entry.result.gate === "failed"
      : entry.result.state === "errored" || entry.result.gate === "unavailable",
  );
  const primary = failures[0];
  if (primary === undefined) return undefined;
  const candidate = assertionCandidate(primary, result);
  return {
    title: summaryText(candidate.title),
    matcher: candidate.matcher === undefined ? undefined : summaryText(candidate.matcher),
    expected: candidate.expected === undefined ? undefined : summaryText(candidate.expected),
    received: candidate.received === undefined ? undefined : summaryText(candidate.received),
    reason: candidate.reason === undefined ? undefined : summaryText(candidate.reason),
    additionalFailures: failures.length - 1,
  };
}

/**
 * A current Record reuse remains a readback ADT all the way to display. The
 * durable source identity is exact; display derives the current short alias.
 */
export function failureDetailFromCurrentReusedAttempt(
  readback: CurrentReusedAttemptReadback,
  run: Pick<AgentRun, "adapter" | "model" | "experimentId" | "displayName">,
): FailureDetail | undefined {
  if (readback.verdict !== "failed") return undefined;
  const diagnostic = readback.executionErrors.state === "available" ? readback.executionErrors.value[0] : undefined;
  return {
    locator: encodeAttemptLocator(readback.source.attemptId),
    identity: {
      experimentId: readback.target.experimentId,
      evalId: readback.target.evalId,
      attempt: readback.target.attempt,
    },
    who: runWho({
      agentName: run.adapter?.name ?? "",
      model: run.model,
      experimentId: run.experimentId,
      displayName: run.displayName,
    }),
    verdict: "failed",
    reason: diagnostic === undefined ? summaryText(readback.verdict) : executionErrorReason(diagnostic.summary),

    fact: undefined,
    phase: undefined,
    code: undefined,
    origin: undefined,
  };
}

/**
 * 反馈行只投影已经落定的 Fact/use。
 * 只选择真正参与当前失败终态的 use；同一 Fact 同时用于 verdict 与 score 时只显示一次。
 * 反馈只投影 Fact/use 的因果关系，不重建另一套判定等级。
 */
type FailureSummaryTerminal = "failed" | "errored";

function failureSummaryTerminal(result: EvalResult): FailureSummaryTerminal | undefined {
  const terminal = attemptTerminalOf(result);
  return terminal === "failed" || terminal === "errored" ? terminal : undefined;
}

function primaryFactSummary(result: EvalResult, terminal: FailureSummaryTerminal): PrimaryFactSummary | undefined {
  const facts = new Map<string, EvaluationFactResult>(result.factResults.map((fact) => [fact.factId, fact]));
  const candidates = new Map<string, FactFailureCandidate>();
  for (const use of result.factUses) {
    const candidate = useCandidate(use, facts, terminal);
    if (candidate === undefined) continue;
    const identity = candidate.factId === undefined ? `use:${candidate.sourceOrder}` : `fact:${candidate.factId}`;
    const existing = candidates.get(identity);
    if (existing === undefined || candidate.sourceOrder < existing.sourceOrder) candidates.set(identity, candidate);
  }
  // A dependency Fact can be the evaluator root cause even when no use points
  // to it directly. Uses keep their labels when present; these rows fill only
  // the otherwise invisible roots.
  if (terminal === "errored") {
    for (const fact of result.factResults) {
      const candidate = factCandidate(fact, result.factUses, terminal);
      if (candidate !== undefined && !candidates.has(`fact:${fact.factId}`)) {
        candidates.set(`fact:${fact.factId}`, candidate);
      }
    }
  }
  const ordered = [...candidates.values()].sort((left, right) => left.sourceOrder - right.sourceOrder);
  const primary = ordered[0];
  if (primary === undefined) return undefined;
  return {
    title: summaryText(primary.title),
    matcher: primary.matcher === undefined ? undefined : summaryText(primary.matcher),
    expected: primary.expected === undefined ? undefined : summaryText(primary.expected),
    received: primary.received === undefined ? undefined : summaryText(primary.received),
    reason: primary.reason === undefined ? undefined : summaryText(primary.reason),
    additionalFailures: ordered.length - 1,
  };
}

interface FactFailureCandidate {
  readonly sourceOrder: number;
  readonly factId: string | undefined;
  readonly title: string;
  readonly matcher: string | undefined;
  readonly expected: string | undefined;
  readonly received: string | undefined;
  readonly reason: string | undefined;
}

function useCandidate(
  use: VerdictFactUseResult | ScoreFactUseResult,
  facts: ReadonlyMap<string, EvaluationFactResult>,
  terminal: FailureSummaryTerminal,
): FactFailureCandidate | undefined {
  const isFailure =
    terminal === "failed"
      ? use.useKind === "verdict" && use.outcome === "failed"
      : use.outcome === "errored" || use.outcome === "unavailable";
  if (!isFailure) return undefined;
  function usedFactId(): string | undefined {
    if (use.useKind === "verdict") return use.target.factId;
    if (use.input.kind === "fact") return use.input.factId;
    return undefined;
  }
  const factId = usedFactId();
  if (factId === undefined) return undefined;
  const fact = facts.get(factId);
  const label = use.label;
  const title = label ?? use.key ?? fact?.name ?? factId;
  const matcher = fact?.name === undefined || fact.name === title ? undefined : fact.name;
  function useReason(): string | undefined {
    if (use.outcome === "unavailable") return use.reason;
    if (use.outcome === "errored") return use.error.message;
    return undefined;
  }
  return {
    sourceOrder: use.sourceOrder,
    factId,
    title,
    matcher,
    expected: fact?.expected,
    received: fact?.received,
    reason: useReason(),
  };
}

function factCandidate(
  fact: EvaluationFactResult,
  uses: readonly (VerdictFactUseResult | ScoreFactUseResult)[],
  terminal: Extract<FailureSummaryTerminal, "errored">,
): FactFailureCandidate | undefined {
  if (terminal === "errored" && fact.outcome === "errored") {
    return {
      sourceOrder: fact.sourceOrder,
      factId: fact.factId,
      title: fact.name,
      reason: fact.error.message,

      matcher: undefined,
      expected: undefined,
      received: undefined,
    };
  }
  if (fact.outcome !== "unavailable") return undefined;
  const consumers = uses.filter((use) =>
    use.useKind === "verdict"
      ? use.target.factId === fact.factId
      : use.input.kind === "fact" && use.input.factId === fact.factId,
  );
  if (consumers.length > 0 && consumers.every((use) => use.outcome !== "unavailable")) return undefined;
  return {
    sourceOrder: fact.sourceOrder,
    factId: fact.factId,
    title: fact.name,
    reason: fact.reason,

    matcher: undefined,
    expected: undefined,
    received: undefined,
  };
}
