import { compactAssertionSummary, stripControl, summaryText } from "../../assertions/display.ts";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import type { EvalResult, FailedAssertion, PrimaryFactSummary } from "../../types.ts";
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
  displayName: string | undefined,
): FailureDetail | undefined {
  const locator = result.locator;
  if (!locator || (result.verdict !== "failed" && result.verdict !== "errored")) {
    return undefined;
  }

  const fact = primaryAssertion(result.failedAssertions);
  // The runner error explains an errored Attempt only when no Assertion does.
  const fallbackError = attemptTerminalOf(result) === "errored" && fact === undefined ? result.error : undefined;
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

function primaryAssertion(failed: readonly FailedAssertion[]): PrimaryFactSummary | undefined {
  const [primary, ...others] = failed;
  if (primary === undefined) return undefined;
  const text = (value: string | undefined) => (value === undefined ? undefined : summaryText(value));
  return {
    title: summaryText(primary.title),
    matcher: text(primary.matcher),
    expected: text(primary.expected),
    received: text(primary.received),
    reason: text(primary.reason),
    additionalFailures: others.length,
  };
}

/**
 * A current Record reuse remains a readback ADT all the way to display. The
 * durable source identity is exact; display derives the current short alias.
 */
export function failureDetailFromCurrentReusedAttempt(
  readback: CurrentReusedAttemptReadback,
  failedAssertions: readonly FailedAssertion[],
  run: Pick<AgentRun, "adapter" | "model" | "experimentId" | "displayName">,
): FailureDetail | undefined {
  if (readback.verdict !== "failed") return undefined;
  const fact = primaryAssertion(failedAssertions);
  const diagnostic = readback.executionErrors.state === "available" ? readback.executionErrors.value[0] : undefined;
  function failureReason(): string {
    if (fact !== undefined) return compactAssertionSummary(fact);
    return diagnostic === undefined ? summaryText(readback.verdict) : executionErrorReason(diagnostic.summary);
  }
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
    reason: failureReason(),
    fact,
    phase: undefined,
    code: undefined,
    origin: undefined,
  };
}
