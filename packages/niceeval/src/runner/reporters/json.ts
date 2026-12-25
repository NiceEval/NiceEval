// JSON / JUnit 报告器:把运行结果落成机器可读 artifact,接 CI 或下游 dashboard。
// 两者都是「整次运行结束时写一份聚合文件」,见
// docs/feature/experiments/cli/README.md「输出流和落盘节奏」——一旦开始写就必须原子替换目标:
// 半途失败(磁盘满、权限问题、进程被杀)不能把上一次成功的 JSON/JUnit 覆盖成截断文件,
// 那会让 CI 读到一份看似存在、实际损坏的报告,比「文件不存在」更危险。

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { compactAssertionSummary, stripControl } from "../../assertions/display.ts";
import type { FailedAssertion } from "../../assertions/types.ts";
import type { SourceLoc } from "../../shared/types.ts";
import { encodeGradedLocator } from "../../attempt-locator.ts";
import type { EvalResult, InvocationSummary, Reporter } from "../../types.ts";
import type { ReusedAttemptResult } from "../types.ts";
import { attemptTerminalOf, scoreOutcomeOf, verdictForTerminal } from "../../record/fact-record.ts";

/**
 * 同目录 temp → write → rename 的原子替换:内容先整体写进同目录下的临时文件,写完才
 * `rename()` 覆盖真正的目标路径——`rename()` 在同一文件系统内是单一原子操作,读者不可能
 * 观察到「文件存在但内容只写了一半」的中间态。同目录是必须的,跨目录/跨文件系统的
 * rename 不保证原子性(可能退化成先复制再删除)。
 *
 * 失败路径:临时文件写入或 rename 本身抛错时,`rename()` 还没被调用或没有成功,旧目标文件
 * (如果之前存在)完全没被触碰;没有旧目标文件时目录里也不会凭空出现一个新的。失败后立即
 * 清理临时文件(`rm force`,即便清理本身失败也吞掉——不能让「清理垃圾」的次要错误掩盖调用方
 * 真正需要看到的写入失败),成功路径下 `rename()` 之后临时文件已经不在原路径,同样不留残留。
 */
async function atomicWriteFile(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.niceeval-${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, "utf-8");
    await rename(tmpPath, path);
  } catch (e) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw e;
  }
}

/** Creates a Reporter that atomically writes the materialized Invocation summary as JSON. This export is a result snapshot rather than the public Inspection query protocol. */
export function Json(path: string): Reporter {
  return {
    async onInvocationComplete(summary: InvocationSummary) {
      await atomicWriteFile(path, JSON.stringify(summary, null, 2));
    },
  };
}

/** Creates a Reporter that atomically writes JUnit XML on Invocation completion, covering executed and reused Attempts. Testcase time is reported in seconds, while NiceEval durations are milliseconds. */
export function JUnit(path: string): Reporter {
  return {
    async onInvocationComplete(summary: InvocationSummary) {
      const cases = [...summary.results.map(freshCase), ...summary.reusedAttempts.map(reusedCase)];
      const count = (verdict: JUnitCase["verdict"]) => cases.filter((item) => item.verdict === verdict).length;
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<testsuite name="niceeval" tests="${cases.length}" failures="${count("failed")}" errors="${count("errored")}" skipped="${count("skipped")}" time="${seconds(summary.durationMs)}">\n` +
        `${cases.map(caseXml).join("\n")}\n</testsuite>\n`;
      await atomicWriteFile(path, xml);
    },
  };
}

interface JUnitCase {
  readonly name: string;
  readonly durationMs: number;
  readonly verdict: "passed" | "failed" | "errored" | "skipped";
  readonly content: string;
}

function freshCase(result: EvalResult): JUnitCase {
  const base = {
    name: caseName(result.id, result.adapter, result.model),
    durationMs: result.durationMs,
  };
  const terminal = attemptTerminalOf(result);
  const verdict = verdictForTerminal(result);
  if (terminal === "unavailable" || terminal === "errored" || verdict === "errored") {
    const content = problem("error", errorMessage(result, terminal), result.failedAssertions);
    return { ...base, verdict: "errored", content };
  }
  if (terminal === "invalid" || verdict === "failed") {
    const content = problem("failure", failureMessage(result, terminal), result.failedAssertions);
    return { ...base, verdict: "failed", content };
  }
  if (terminal === "skipped") {
    const score = scoreOutcomeOf(result);
    const reason = result.skipReason ?? (score?.status === "skipped" ? score.reason : "");
    return { ...base, verdict: "skipped", content: `<skipped message="${xmlText(reason)}"/>` };
  }
  return { ...base, verdict: "passed", content: "" };
}

/** A reused Attempt counts like a fresh one, but took no time here and names where its result came from. */
function reusedCase(reused: ReusedAttemptResult): JUnitCase {
  const { failedAssertions } = reused;
  const verdict = reused.verdict === "scored" ? "passed" : reused.verdict;
  const locator = encodeGradedLocator(reused.source.grading);
  function outcome(): string {
    switch (verdict) {
      case "failed":
        return problem("failure", assertionsMessage(failedAssertions), failedAssertions);
      case "errored":
        return problem("error", assertionsMessage(failedAssertions, "a Judge gave no result"), failedAssertions);
      case "skipped":
        return "<skipped/>";
      case "passed":
        return "";
    }
  }
  return {
    name: caseName(reused.target.evalId, reused.adapter, reused.model),
    durationMs: 0,
    verdict,
    content:
      `<properties><property name="reused" value="true"/><property name="source-locator" value="${xmlText(locator)}"/></properties>` +
      outcome(),
  };
}

function caseName(evalId: string, adapter: EvalResult["adapter"], model: string | undefined): string {
  return `${evalId} [${adapter?.name ?? ""}${model ? "/" + model : ""}]`;
}

function caseXml({ name, durationMs, content }: JUnitCase): string {
  const open = `    <testcase name="${xmlText(name)}" time="${seconds(durationMs)}"`;
  return content === "" ? `${open}/>` : `${open}>${content}</testcase>`;
}

function seconds(durationMs: number): string {
  return (durationMs / 1000).toFixed(3);
}

function failureMessage(result: EvalResult, terminal: ReturnType<typeof attemptTerminalOf>): string {
  const outcome = scoreOutcomeOf(result);
  if (terminal === "invalid" && outcome?.status === "invalid") {
    return `invalid · raw ${outcome.rawScore}`;
  }
  return assertionsMessage(result.failedAssertions, result.error?.message);
}

function assertionsMessage(failed: readonly FailedAssertion[], fallback = "assertion failure"): string {
  return failed.map(assertionLine).join("; ") || fallback;
}

/** One element per testcase, as CI parsers expect; its body describes every failing Assertion. */
function problem(element: "error" | "failure", message: string, failed: readonly FailedAssertion[]): string {
  const body = failed.map(assertionDetails).join("\n\n");
  const open = `<${element} message="${xmlText(message)}"`;
  return body === "" ? `${open}/>` : `${open}>${xmlText(body)}</${element}>`;
}

function assertionLine(assertion: FailedAssertion): string {
  const { title, expected, received } = assertion;
  return compactAssertionSummary({
    title,
    matcher: undefined,
    expected,
    received,
    reason: undefined,
    additionalFailures: 0,
  });
}

function assertionDetails(assertion: FailedAssertion): string {
  const { title, matcher, expected, received, reason, location } = assertion;
  return [
    title,
    ...(matcher === undefined ? [] : [matcher]),
    ...(expected === undefined ? [] : [`expected: ${expected}`]),
    ...(received === undefined ? [] : [`received: ${received}`]),
    ...(reason === undefined ? [] : [`reason: ${reason}`]),
    ...(location === undefined ? [] : sourceLines(location)),
  ].join("\n");
}

/** Innermost first, like a stack trace: a shared helper, then the Eval line that called it. */
function sourceLines(location: SourceLoc): string[] {
  const callers = (location.callers ?? []).flatMap((frame) => (frame.kind === "project" ? [frame] : []));
  return [location, ...callers.toReversed()].map((frame) => `at ${frame.file}:${frame.line}`);
}

function errorMessage(result: EvalResult, terminal: ReturnType<typeof attemptTerminalOf>): string {
  const outcome = scoreOutcomeOf(result);
  if (terminal === "unavailable" && outcome?.status === "unavailable") {
    return `unavailable · ${outcome.issues.map((issue) => issue.reason).join("; ")}`;
  }
  if (terminal === "errored" && outcome?.status === "errored") {
    return `errored · ${outcome.errors.map((issue) => issue.error.message).join("; ")}`;
  }
  return result.error?.message ?? assertionsMessage(result.failedAssertions, "execution error");
}

// XML 1.0 has no way to write these, not even as a character reference.
// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|\p{Surrogate}/gu;

/** Escapes text for an element body or a double-quoted attribute; line breaks survive both. */
function xmlText(value: string): string {
  return stripControl(value)
    .replace(XML_FORBIDDEN, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
    .replace(/\t/g, "&#9;");
}
