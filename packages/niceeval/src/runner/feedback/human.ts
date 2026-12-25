// Human profile renderer(见 docs/feature/experiments/cli/README.md「人在终端里怎么用」)。
//
// 两个变体,由 `io.stderr.isTTY` 在构造时选一次(profile 是消费者模型,TTY 只是传输能力 ——
// 不加 `--json` 在非 TTY 下仍是人读文本,只是退化成纯追加文案,不悄悄变成 `--json` 语义):
//
// - TTY:动态 dashboard(命令/elapsed/守恒计数/cost/active slots)覆盖重画,永久事件走
//   clear → append → redraw(coordinator 保证顺序,这里只需正确实现三个钩子)。
// - 非 TTY:零 ANSI 的单一有序 stdout 追加流 —— 只有 start(plan 永久事件天然充当)、永久事件、
//   运行级瞬时通知、节流的 Attempt progress、以及连续 30 秒无输出时的一条 heartbeat;不重画。
//
// 两个变体共用同一份「永久事件 → 文本行」的纯函数(renderDurableLines 及其子函数),保证
// 完成页/失败行/诊断行的实际文案在两种模式下完全一致,只有「要不要用 ANSI 维护一块动态区域」
// 不同 —— 不是两套平行的文案实现。
//
// 一条失败/errored 的终端投影恒为单行事实行(buildFailureFactLine):TTY 下滚动显示在 live
// 面板内嵌的 FAILURES 分节(最近 5 条本次新发生的失败,carry 携入失败不进分节,不写
// scrollback);非 TTY 单流逐条追加同一投影。结束反馈的 FAILURES 面板改按失败形态聚合
// (buildFailuresPanelRows),不再逐条铺开;新增的 WARNINGS 面板按 code 汇总本次去重后的诊断。
// 详见 docs/feature/experiments/cli/README.md「运行中的 live 面板」与「人看的结束反馈」。
//
// 完成页(summary/receipt 两个永久事件)不再调用 `./reporters/table.ts` 的 `renderRunReport()`
// 大表:失败优先摘要留在终端，完整证据始终由 receipt 中的真实 Run ID 打开。

import { formatDryDelta, formatIdentityDiagnostic } from "./identity-explanation.ts";
export { windowChangedDeltaValues } from "./identity-explanation.ts";

import { formatCost } from "../../shared/format.ts";
import { experimentDisplayLabel, experimentOutputFields } from "../../experiment/presentation.ts";
import { compactAssertionSummary, fitCompactAssertionSummary, stripControl } from "../../assertions/display.ts";
import { boundedErrorText } from "../../shared/bounded-error-text.ts";
import { COORDINATION_RECOVERED_CODE, encodeAttemptKey, HALT_DIAGNOSTIC_CODE } from "../types.ts";
import {
  panelCapabilityOf as panelCapability,
  panelContentWidth,
  renderPanel,
  type PanelMode,
  type PanelRow,
} from "../../terminal/panel.ts";
import { charDisplayWidth, padDisplay, padStartDisplay, stringWidth, wrapDisplay } from "../../terminal/text-layout.ts";
import type { CommandPlan, CommandPlanCache, CommandPlanLane, CommandPlanStep } from "../command-plan.ts";
import type { SandboxCommandPlanCommand } from "../../sandbox/commands.ts";
import type {
  ActiveAttempt,
  ActiveExperimentHook,
  ActiveLockWait,
  ActivePrecheck,
  ActiveRunActivity,
  AttemptKey,
  AttemptRef,
  DiagnosticNotice,
  ExperimentHookName,
  FailureNotice,
  LifecyclePhase,
  QueuedAttempt,
  DurableFeedbackEvent,
  RunFeedbackPlan,
  RunFeedbackState,
  EvalResult,
  TimingOrigin,
} from "../types.ts";
import type { CurrentReusedAttemptReadback } from "../reuse-readback.ts";
import type { FeedbackRenderer } from "./renderer.ts";
import type { FeedbackIO } from "./io.ts";
import { readErrorAssistanceData, renderAssistedDiagnosticDetails } from "../../error-assistance/index.ts";
import type { JsonValue } from "../../shared/types.ts";
import type { PrimaryFactSummary } from "../../assertions/types.ts";

interface HumanFingerprintDelta {
  selector: string;
  _tag?: "Added" | "Removed" | "Changed" | "Unknown";
  kind?: "added" | "removed" | "changed" | "unknown";
  from?: string;
  to?: string;
}

interface HumanFingerprintDiagnosticFactValue {
  label: string;
  value: JsonValue;
}

interface HumanFingerprintDiagnosticFactTransition {
  label: string;
  from: JsonValue;
  to: JsonValue;
}

type HumanFingerprintDiagnosticFact = HumanFingerprintDiagnosticFactValue | HumanFingerprintDiagnosticFactTransition;

interface HumanFingerprintDiagnostic {
  code: string;
  summary: string;
  facts?: readonly HumanFingerprintDiagnosticFact[];
  observedDeltas?: readonly HumanFingerprintDelta[];
  limitations?: readonly string[];
  causes?: readonly HumanFingerprintDiagnostic[];
}

type HumanFingerprintComparison =
  | { kind: "match" }
  | { kind: "changed"; deltas: readonly HumanFingerprintDelta[] }
  | { kind: "unexplained"; diagnostic: HumanFingerprintDiagnostic };

/** live/结束面板的传输能力(docs/feature/reports/README.md「区域框」):是 TTY 且
 *  没有要求朴素输出(`NO_COLOR`)时才画框——`io.env` 而不是直接读 `process.env`,保持
 *  profile renderer 可用假 IO 确定性测试。 */
function panelCapabilityForFeedback(io: FeedbackIO): { mode: PanelMode; width: number } {
  return panelCapability({
    isTTY: io.stderr.isTTY,
    noColor: io.env.NO_COLOR,
    width: io.stderr.columns,
  });
}

/** 失败/errored 默认展开上限(见 cli.md「'立即追加'也必须有上限」表:human 前 10 条)。
 *  只管非 TTY 追加流的展开条数;TTY live 面板的 FAILURES 分节用 LIVE_FAILURES_VISIBLE,
 *  结束反馈的 FAILURES 面板用 FAILURE_GROUPS_CAP(按失败形态的组数,不是原始条数)。 */
const HUMAN_FAILURE_CAP = 10;
/** live 面板 FAILURES 分节滚动保留的条数(见 cli.md「运行中的 live 面板」)。 */
const LIVE_FAILURES_VISIBLE = 5;
/** 结束反馈中断言失败形态的展开上限；execution error 必须逐条保留自己的 message，不受此上限折叠。 */
const FAILURE_GROUPS_CAP = 10;
/** 非 TTY / `--json` 没有可依赖的终端宽度,失败单行投影用固定预算(见
 *  docs/feature/assertions/library/display.md「一条摘要怎样排版」)。 */
const NON_TTY_FAILURE_LINE_MAX_CHARS = 100;
/** 非 TTY human 退化流的空闲 heartbeat 阈值(见 cli.md「什么动态更新,什么逐条追加」表)。 */
const NON_TTY_HEARTBEAT_IDLE_MS = 30_000;
const NON_TTY_PROGRESS_INTERVAL_MS = 1_000;
/** dashboard 高度预留:避免最后一行触发终端自动滚动(与 live.ts 旧实现的 `rows - 2` 同一动机,
 *  这里只需要给「下一帧」留出一行余地,不需要额外的表头/尾行预留)。 */
const DASHBOARD_ROW_RESERVE = 1;
const HUMAN_RESULTS_EXPERIMENT_CAP = 5;
const HUMAN_ERROR_TEXT_MAX_BYTES = 240;

type HumanResultItem = {
  readonly experimentId: string;
  readonly evalId: string;
  readonly evaluationKind: "pass" | "score";
  readonly verdict: import("../../shared/types.ts").Verdict;
  readonly scoreState: "complete" | "partial" | "unavailable" | undefined;
  readonly earned: number | undefined;
  readonly rawEarned: number | undefined;
  readonly zeroedByGate: boolean;
};

function freshHumanResult(result: EvalResult): HumanResultItem {
  const score = result.scoreResult;
  function scoreState(): HumanResultItem["scoreState"] {
    if (score === undefined) return undefined;
    if (score.status === "scored") return "complete";
    return score.rawScore > 0 ? "partial" : "unavailable";
  }
  return {
    experimentId: result.experimentId ?? "default",
    evalId: result.id,
    evaluationKind: result.evaluationKind,
    verdict: result.verdict,
    scoreState: scoreState(),
    earned: score === undefined ? undefined : score.status === "scored" ? score.score : score.rawScore,
    rawEarned: score?.rawScore,
    zeroedByGate: score?.status === "scored" && score.zeroedByGate,
  };
}

function reusedHumanResult(result: CurrentReusedAttemptReadback): HumanResultItem {
  const attachment =
    result.score.state === "applicable" && result.score.attachment.state === "available"
      ? result.score.attachment.value
      : undefined;
  return {
    experimentId: result.target.experimentId,
    evalId: result.target.evalId,
    evaluationKind: result.source.evaluationKind,
    verdict: result.verdict,
    scoreState: attachment?.state,
    earned: attachment !== undefined && "earned" in attachment ? attachment.earned : undefined,
    rawEarned:
      attachment !== undefined && attachment.state === "complete"
        ? (attachment.rawEarned ?? attachment.earned)
        : attachment !== undefined && "earned" in attachment
          ? attachment.earned
          : undefined,
    zeroedByGate: attachment !== undefined && attachment.state === "complete" && attachment.zeroedByGate === true,
  };
}

function humanResultItems(summary: import("../types.ts").InvocationSummary): readonly HumanResultItem[] {
  return [...summary.results.map(freshHumanResult), ...summary.reusedAttempts.map(reusedHumanResult)];
}

function buildResultsPanelRows(items: readonly HumanResultItem[]): PanelRow[] {
  const byExperiment = new Map<string, HumanResultItem[]>();
  for (const item of items) {
    const group = byExperiment.get(item.experimentId);
    if (group) group.push(item);
    else byExperiment.set(item.experimentId, [item]);
  }
  const groups = [...byExperiment.entries()];
  const rows: PanelRow[] = [];
  for (const [experimentId, members] of groups.slice(0, HUMAN_RESULTS_EXPERIMENT_CAP)) {
    rows.push({ kind: "line", text: experimentId });
    const byEval = new Map<string, HumanResultItem[]>();
    for (const member of members) {
      const evalGroup = byEval.get(member.evalId);
      if (evalGroup) evalGroup.push(member);
      else byEval.set(member.evalId, [member]);
    }
    for (const [evalId, attempts] of [...byEval].slice(0, HUMAN_RESULTS_EXPERIMENT_CAP)) {
      if (attempts.some((attempt) => attempt.evaluationKind === "score")) {
        const complete = attempts.filter(
          (attempt): attempt is HumanResultItem & { readonly earned: number } =>
            attempt.verdict === "scored" && attempt.scoreState === "complete" && attempt.earned !== undefined,
        );
        const zeroed = complete.filter((attempt) => attempt.zeroedByGate);
        const unranked = attempts.filter(
          (attempt) =>
            attempt.verdict !== "scored" && attempt.scoreState === "complete" && attempt.earned !== undefined,
        );
        const partial = attempts.filter((attempt) => attempt.scoreState === "partial" && attempt.earned !== undefined);
        function scoreReading(): string {
          if (complete.length > 0) {
            const mean = complete.reduce((sum, attempt) => sum + attempt.earned, 0) / complete.length;
            const zeroNote = zeroed.length > 0 ? ` (${zeroed.length} zeroed by gate)` : "";
            return `${mean} score · ${complete.length}/${attempts.length} scored${zeroNote}`;
          }
          if (partial.length > 0) {
            const bounds = new Map<number, number>();
            for (const attempt of partial) {
              if (attempt.earned !== undefined) bounds.set(attempt.earned, (bounds.get(attempt.earned) ?? 0) + 1);
            }
            const readings = [...bounds]
              .slice(0, HUMAN_RESULTS_EXPERIMENT_CAP)
              .map(([earned, count]) => `≥${earned}${count > 1 ? ` ×${count}` : ""}`)
              .join(", ");
            return `${readings} score · partial${bounds.size > HUMAN_RESULTS_EXPERIMENT_CAP ? ` · +${bounds.size - HUMAN_RESULTS_EXPERIMENT_CAP} more readings — see NEXT` : ""}`;
          }
          if (unranked.length > 0) return `0/${attempts.length} scored`;
          return "score unavailable";
        }
        rows.push({ kind: "line", text: `  ${evalId}  ${scoreReading()}` });
        const readings = new Map<string, number>();
        for (const attempt of zeroed) {
          const reading = `0 score · zeroed by gate (raw ${attempt.rawEarned ?? 0})`;
          readings.set(reading, (readings.get(reading) ?? 0) + 1);
        }
        for (const attempt of unranked) {
          const reading = `${attempt.rawEarned ?? attempt.earned} score · ${attempt.verdict} · unranked`;
          readings.set(reading, (readings.get(reading) ?? 0) + 1);
        }
        for (const [reading, count] of [...readings].slice(0, HUMAN_RESULTS_EXPERIMENT_CAP)) {
          rows.push({ kind: "line", text: `    ${reading}${count > 1 ? ` ×${count}` : ""}` });
        }
        if (readings.size > HUMAN_RESULTS_EXPERIMENT_CAP) {
          rows.push({
            kind: "line",
            text: `    +${readings.size - HUMAN_RESULTS_EXPERIMENT_CAP} more readings — see NEXT`,
          });
        }
      } else {
        const passed = attempts.filter((attempt) => attempt.verdict === "passed").length;
        rows.push({ kind: "line", text: `  ${evalId}  ${passed}/${attempts.length} passed` });
      }
    }
    if (byEval.size > HUMAN_RESULTS_EXPERIMENT_CAP) {
      rows.push({ kind: "line", text: `  +${byEval.size - HUMAN_RESULTS_EXPERIMENT_CAP} more evals — see NEXT` });
    }
  }
  if (groups.length > HUMAN_RESULTS_EXPERIMENT_CAP) {
    rows.push({
      kind: "line",
      text: `+${groups.length - HUMAN_RESULTS_EXPERIMENT_CAP} more experiments — see NEXT`,
    });
  }
  return rows;
}

function buildPreAttemptErrorRows(
  results: readonly EvalResult[],
  runIdsByExperiment: ReadonlyMap<string, string>,
  panel: { mode: PanelMode; width: number },
): { readonly rows: PanelRow[]; readonly slots: number } | undefined {
  const errored = results.filter(
    (result) => result.verdict === "errored" && result.locator === undefined && result.error !== undefined,
  );
  if (errored.length === 0) return undefined;
  const groups = new Map<string, EvalResult[]>();
  for (const result of errored) {
    const error = result.error!;
    const runId = result.experimentId === undefined ? undefined : runIdsByExperiment.get(result.experimentId);
    // Run timing node IDs are local identities. The same `n1` in another Run
    // names a different physical failure and must not absorb its message.
    const failureId =
      error.origin.scope === "run"
        ? `${runId ?? result.experimentId ?? "default"}\u0000${error.origin.timingNodeId}`
        : `${result.experimentId ?? "default"}\u0000${error.code}:${error.message}`;
    const members = groups.get(failureId);
    if (members) members.push(result);
    else groups.set(failureId, [result]);
  }
  const rows: PanelRow[] = [];
  const contentWidth = panelContentWidth(panel.width, panel.mode);
  for (const members of groups.values()) {
    const representative = members[0]!;
    const error = representative.error!;
    rows.push({
      kind: "line",
      text: `${FAILURE_SYMBOL} ${representative.experimentId ?? "default"} · ${preAttemptErrorTitle(error.origin)}`,
    });
    rows.push({
      kind: "line",
      text: `  affected: ${members.map((member) => `${member.experimentId ?? "default"}/${member.id}`).join(", ")}`,
    });
    rows.push(...labelledWrappedRows("error", boundedHumanError(error.message), contentWidth));
  }
  return { rows, slots: errored.length };
}

function preAttemptErrorTitle(origin: TimingOrigin): string {
  if (origin.scope === "run") return "Sandbox image build failed";
  const phase = origin.phase;
  switch (phase) {
    case "judge.precheck":
      return "Judge precheck failed";
    case "experiment.setup":
      return "Experiment setup failed";
    case "sandbox.queue":
      return "Sandbox queue failed";
    case "sandbox.create":
      return "Sandbox provisioning failed";
    default:
      return `${phaseLabel(phase)} failed`;
  }
}

export interface HumanRendererOptions {
  io: FeedbackIO;
  /** dashboard 首行的命令名(如 "niceeval exp compare");CLI 层按 argv 拼好传入 —— renderer
   *  不解析 argv,不重新发明「这次跑的是什么命令」。 */
  command: string;
}

/** 按 `io.stderr.isTTY` 派发:构造时选一次,运行期不再切换。 */
export function createHumanRenderer(options: HumanRendererOptions): FeedbackRenderer {
  const { io, command } = options;
  return io.stderr.isTTY ? createDashboardRenderer(io, command) : createPlainRenderer(io, command);
}

// ───────────────────────── 共享:永久事件 → 文本行(纯函数,两种模式同一份文案) ─────────────────────────

/** 一条永久事件 → 待写入的整行文本(不含结尾换行,调用方统一 join("\n") + "\n")。
 *  空数组表示这个事件类型在 human 下没有可见内容(目前没有这种情形,保留以防未来扩展)。
 *  `panel` 是面板的传输能力(见 `panelCapabilityOf`)——只有面板体裁(plan/summary/receipt)
 *  消费它;流事件(failure/diagnostic/…)不画框,不需要这份能力。 */
export function renderDurableLines(
  event: DurableFeedbackEvent,
  state: RunFeedbackState,
  panel: { mode: PanelMode; width: number },
  command: string,
): string[] {
  switch (event.type) {
    case "plan":
      return buildPlanLines(event.plan, panel);
    case "failure": {
      // 立即追加也要遵守展开上限(见 cli.md「'立即追加'也必须有上限,防止失败风暴重新淹没
      // 输出」)。reducer 已经把这一条计入 state.failures(emit() 先 reduce 再入队),所以
      // freshFailureCount 就是「本次新发生且算上这一条」的累计数；plan 静态注入的复用失败
      // 不消耗流式上限。越过上限
      // 的第一条给一次 suppressed 提示(让人立刻知道开始折叠了);再往后的每一条都静默 ——
      // 不然「追加一次」会变成每条失败都重复一遍「还剩多少条」,完成页的 FAILURES 区块才是
      // 最终准确总数的权威来源。
      // 只服务非 TTY 退化流:TTY dashboard 的 appendDurable 对 "failure" 直接返回(不写
      // scrollback),这条投影只由下一帧的 live 面板 FAILURES 分节显现(见 cli.md「运行中的
      // live 面板」)。非 TTY 单流逐条追加同一份单行事实投影,预算固定 100(没有可依赖的
      // 终端宽度)。
      const count = state.freshFailureCount;
      if (count <= HUMAN_FAILURE_CAP) return [buildFailureFactLine(event, NON_TTY_FAILURE_LINE_MAX_CHARS)];
      if (count === HUMAN_FAILURE_CAP + 1) {
        return [`… ${1} more failures suppressed`];
      }
      return [];
    }
    case "diagnostic":
      return buildDiagnosticLines(event, state);
    case "budget-exhausted":
      return [
        `! budget exhausted for ${experimentDisplayLabel(experimentOutputFields(event.experimentId, state.displayNames))} (spent ${event.spent.toFixed(2)}, unstarted ${event.unstarted})`,
      ];
    case "interrupted":
      return [
        `  · interrupted: printing partial results completed so far.
`.trimEnd(),
      ];
    case "reporter-error":
      return [
        `  · [diagnostic] ${event.reporter} failed (ignored): ${event.message}
`.trimEnd(),
      ];
    case "kept":
      // 留存授予单条不即时打印;run 摘要后由 buildSummaryLines 汇总成 Kept sandboxes 块
      // (见 docs/feature/sandbox/cli.md「run 收尾输出」)。
      return [];
    case "experiment-hook": {
      // 只服务非 TTY 退化流(TTY dashboard 的 appendDurable 对这个事件直接返回,运行级行
      // 由 state.experimentHooks 驱动,成功钩子不进 scrollback,见 cli.md「实验级 Hook 的显示」)。
      const label = experimentHookLabel(event.hook);
      const experiment = experimentDisplayLabel(experimentOutputFields(event.experimentId, state.displayNames));
      const duration = event.durationMs !== undefined ? ` (${formatElapsed(event.durationMs)})` : "";
      const recoverySuffix = event.recovery ? ` (recovery)` : "";
      if (event.status === "started") return [`${label} · ${experiment}${recoverySuffix}`];
      const statusWord = event.status === "done" ? `done` : `failed`;
      return [`${label} ${statusWord} · ${experiment}${duration}`];
    }
    case "precheck": {
      // 只服务非 TTY 退化流(TTY dashboard 的 appendDurable 对这个事件直接返回,运行级行
      // 由 state.activePrecheck 驱动,不进 scrollback,见 cli.md「judge 预检的显示」)。
      if (event.status === "started") return [`prechecking judge config`];
      const duration = event.durationMs !== undefined ? ` (${formatElapsed(event.durationMs)})` : "";
      // failed 只说预检本身的结局:受影响 eval 逐条的 errored 由随后的 failure 事件解释,
      // 这行不重复它们(见 cli.md「判分预检的显示」)。
      const word = event.status === "done" ? `judge config ok` : `judge precheck failed`;
      return [`${word}${duration}`];
    }
    case "lock-wait": {
      // 只服务非 TTY 退化流(TTY dashboard 的 appendDurable 对这个事件直接返回,运行级行由
      // state.lockWaits 驱动,不进 scrollback,见 cli.md「等待并发 run 的显示」)。按实验聚合
      // ——同一实验可能有多个用例先后撞锁,只在这个「有等待用例」窗口第一次打开(这是当前
      // 唯一一条等待中的用例)与最后一次关闭(等待全部解决)各打印一行,中途加入/解决的用例
      // 不逐条刷屏,与诊断按 dedupeKey 折叠同一种克制(state 已经是这条事件 reduce 之后的
      // 快照,size 天然反映"这条事件之后"的计数)。
      const agg = state.lockWaits.get(event.experimentId);
      if (event.status === "started") {
        if (!agg || agg.waiting.size !== 1) return []; // 不是这个窗口的第一条,静默
        const holder = agg.waiting.get(event.evalId);
        return [
          `waiting on another run · ${event.experimentId} (${agg.waiting.size} evals, pid ${holder?.holderPid ?? "?"})`,
        ];
      }
      if (!agg || agg.waiting.size !== 0) return []; // 窗口还没关闭,静默
      const parts: string[] = [];
      if (agg.resolvedCarried > 0) parts.push(`${agg.resolvedCarried} carried`);
      if (agg.resolvedDispatched > 0) {
        parts.push(`${agg.resolvedDispatched} to run`);
      }
      const summary = parts.length > 0 ? parts.join(" · ") : `${0} carried`;
      return [`lock wait resolved · ${event.experimentId} (${summary}, ${formatElapsed(event.waitedMs ?? 0)})`];
    }
    case "run-activity": {
      // 只服务非 TTY 退化流(TTY dashboard 由 state.runActivities 驱动运行级行)。
      // 人读文本用 producer 的 label,不查 LifecyclePhase 锚点表;未知 key 同样通用投影。
      const duration = event.durationMs !== undefined ? ` (${formatElapsed(event.durationMs)})` : "";
      if (event.status === "started" || event.status === "progress") return [event.label];
      const statusWord = event.status === "done" ? `done` : `failed`;
      return [`${event.label} ${statusWord}${duration}`];
    }
    case "summary":
      return buildSummaryLines(event, state, panel);
    case "receipt":
      return buildReceiptLines(event, state, panel, command);
    default: {
      // 穷尽性检查:新增 DurableFeedbackEvent 变体时这里编译期报错提醒补上对应分支。
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

/**
 * 把一条永久事件的渲染行写到正确的流(见 docs/feature/experiments/cli/README.md「输出流和落盘节奏」
 * 的流边界表)。TTY 与非 TTY 两个变体在这里分岔,共用同一份「事件 → 文本行」的纯函数:
 *
 * - TTY(`allStdout: false`):`stdout` 只留给"最终摘要与 Run 指引"("summary"/"receipt" 两个
 *   事件);计划、失败、诊断等其它永久事件与 live 面板本身都在 `stderr`。
 * - 非 TTY(`allStdout: true`):从 start 到结束摘要是单一有序的 `stdout` 追加流,`stderr` 只留
 *   给启动期用法/配置错误——两个 OS stream 被 CI runner 或 agent 工具层分开缓冲时会打乱顺序,
 *   单流才能保证事件序就是发生序(见 memory/exp-output-two-forms-ruling.md 的补充裁决)。
 */
function writeDurable(
  io: FeedbackIO,
  event: DurableFeedbackEvent,
  state: RunFeedbackState,
  allStdout: boolean,
  command: string,
): void {
  const lines = renderDurableLines(event, state, panelCapabilityForFeedback(io), command);
  if (lines.length === 0) return;
  const text = `${lines.join("\n")}\n`;
  if (allStdout || event.type === "summary" || event.type === "receipt") io.stdout.write(text);
  else io.stderr.write(text);
}

/** `PLAN` 面板(docs/feature/experiments/cli/README.md「运行中的 live 面板」):规模一行 + 复用一行
 *  (全新派发时省略),经 panel.ts 画框——面板体裁全仓只有一个渲染件,这里不手拼 `╭─`。 */
function buildPlanLines(plan: RunFeedbackPlan, panel: { mode: PanelMode; width: number }): string[] {
  // 实验闸让声明了 maxConcurrency 的实验的有效宽度小于全局值:只印全局值会被读成
  // 「这批要开 19 路」。逐个附注在全局值之后(`concurrency 19 · mempal ≤1 · nowledge ≤4`),
  // 未声明的实验不列(见 docs/feature/experiments/cli/README.md「运行中的 live 面板」)。
  const experimentConcurrency = Object.entries(plan.experimentConcurrency ?? {});
  const concurrencyNotes = experimentConcurrency
    .map(([experimentId, limit]) => `${experimentId} ≤${limit}`)
    .join(" · ");
  const rows: PanelRow[] = [
    {
      kind: "line",
      text:
        `${plan.shape.totalAttempts} attempts · ${plan.shape.evals} evals × ${plan.shape.configs} configs · concurrency ${plan.shape.maxConcurrency}` +
        (concurrencyNotes ? ` · ${concurrencyNotes}` : ""),
    },
  ];
  if (plan.reused > 0) {
    rows.push({
      kind: "line",
      text: `${plan.reused} of ${plan.shape.totalAttempts} carried in from cache · ${Math.max(0, plan.shape.totalAttempts - plan.reused)} to run`,
    });
  }
  return renderPanel({
    title: `PLAN`,
    meta: undefined,
    footerCommand: undefined,
    rows,
    width: panel.width,
    mode: panel.mode,
    capWidth: true,
  });
}

/** 失败/errored 的最小事实面:TTY live 面板 FAILURES 分节、非 TTY 追加流与结束 FAILURES 面板
 *  的 size=1 组三处共用同一个形状,不各自重复摘一遍字段。 */
interface FailureFact {
  readonly locator: string;
  readonly identity: AttemptRef;
  readonly who: string;
  readonly verdict: "failed" | "errored";
  readonly reason: string;
  readonly fact: PrimaryFactSummary | undefined;
  readonly phase: LifecyclePhase | undefined;
  readonly code: string | undefined;
}

/** exp 失败/errored 单行事实行与 FAILURES 面板组行的行首符号:`failed`/`errored` 两种 verdict
 *  都用 `✗`(见 cli.md 全部失败行示例,含 errored)——不复用报告表通用的 `verdictSymbol()`,
 *  那张表把 `errored` 记成 `!`,是留给诊断/警告行的符号,混进失败行会和诊断行的行首混淆。 */
const FAILURE_SYMBOL = "✗";

/**
 * 一条失败/errored 的单行事实投影(cli.md「框线体裁」:`✗ @<locator>  <evalId>  [<who>]
 * <单行压缩摘要>`)。TTY live 面板 FAILURES 分节与非 TTY 追加流共用这一份,唯一的差别是
 * `maxWidth`:TTY 按当帧面板内容宽传入,非 TTY 固定 100(见
 * docs/feature/assertions/library/display.md「一条摘要怎样排版」)。
 */
function buildFailureFactLine(failure: FailureFact, maxWidth: number): string {
  const prefix = `${FAILURE_SYMBOL} ${failure.locator}  ${failure.identity.evalId}  [${failure.who}]  `;
  const budget = Math.max(0, maxWidth - stringWidth(prefix));
  const info = failure.fact
    ? fitCompactAssertionSummary(failure.fact, budget)
    : `error: ${boundedHumanError(failure.reason)}`;
  return prefix + clipDisplayWidth(info, budget);
}

/** 按显示列硬夹紧,超宽尾部截断补 `…`。`fitCompactAssertionSummary` 的截断口径是字符数,不是
 *  显示列(见该函数注释「显示宽度的精确裁剪仍归渲染面」);这里补上那道显示宽度的硬夹紧,
 *  堵住 CJK 内容"按字符数收口仍超显示列"的缝,保证渲染行恒不超过预算。 */
function clipDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = charDisplayWidth(ch.codePointAt(0)!);
    if (width + w > maxWidth - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

function buildDiagnosticLines(event: DurableFeedbackEvent & { type: "diagnostic" }, state: RunFeedbackState): string[] {
  // count 从 state.diagnostics 读(reducer 已经按 key 去重累加),不在这里自己维护第二份计数。
  // 人读运行中流对每个 code 至多完整打印一次(见 cli.md「什么动态更新,什么逐条追加」):
  // 第一条给标题与 message 两行,同 code 的后续条目(哪怕 dedupeKey 不同)一律静默 ——
  // 跨用例撞上同一类状况时,读者需要的是「这类事发生了 N 次」,不是 N 段几乎相同的文字;
  // 逐 code 的次数与首条 message 由结束反馈的 WARNINGS / RECOVERY 面板汇总。
  const code = event.code ?? event.key;
  // Judge precheck already has a live lifecycle row and a terminal pre-Attempt
  // error block. Repeating its machine code in Human output adds no fact and
  // exposes machine vocabulary in the default profile.
  if (code === "judge-precheck-failed" || event.data?.preAttempt === true) return [];
  const count = state.diagnostics.find((d) => d.key === event.key)?.count ?? 1;
  function diagnosticSymbol(): string {
    if (event.severity === "error") return "✗";
    if (event.severity === "warning") return "!";
    return "i";
  }
  const sym = diagnosticSymbol();
  const assistance = readErrorAssistanceData(event.data);
  if (assistance !== undefined) {
    if (count > 1) return [];
    return [
      `${sym} error: ${event.message}`,
      ...renderAssistedDiagnosticDetails(assistance).map((line) => `  ${line}`),
    ];
  }
  const firstForCode = state.diagnostics.find((d) => (d.code ?? d.key) === code);
  if (count > 1 || firstForCode?.key !== event.key) return [];
  if (event.code === HALT_DIAGNOSTIC_CODE) {
    // 止损闸落闸:一行 error 级通知,文案已经是完整的一句话(`experiment halted
    // (dispatch-halted): <message>` / `eval halted: <message>`,见 docs/feature/
    // error-classification/architecture.md「观察面」),不再加标题行。
    return [`${sym} ${event.message}`];
  }
  // 标题用稳定词法(`code`),不是把折叠身份一起编进去的去重 key —— 人读的一行要能一眼认出
  // 「这是哪一类诊断」,`compare/codex|memory/x` 那串身份属于 message 与机器面的具名字段。
  // 阶段标签走与 buildFailureFactLine 不同的投影:诊断标题用人读短语 `phaseLabel()`(散文),
  // 失败行的 errored 信息段用未翻译的原始 LifecyclePhase 字面量(对照机器面)——两者故意不同。
  // attempt 级诊断的 phase 由运行器写进 `data`(见 attempt.ts 的 recordDiagnostic);运行级诊断
  // (止损闸、协调恢复、budget)不属于任何单条 attempt,天然没有 phase,标题退化成只有 code 一段。
  const phase = typeof event.data?.phase === "string" ? (event.data.phase as LifecyclePhase) : undefined;
  const heading = phase !== undefined ? `${phaseLabel(phase)} · ${code}` : code;
  return [`${sym} ${heading}`, `  ${event.message}`];
}

/** 结束结论(`FAILED`/`PASSED`/…)+ `FAILURES`(有失败才出现)+ `KEPT SANDBOXES`(有留存才
 *  出现)——三个各自独立的面板,用空行分隔(docs/feature/experiments/cli/README.md「人看的结束反馈」、
 *  docs/feature/sandbox/cli.md「run 收尾输出」)。`NEXT` 面板不在这里:它要等 `receipt` 事件
 *  的真实 Run ID,见 `buildReceiptLines`。 */
function buildSummaryLines(
  event: DurableFeedbackEvent & { type: "summary" },
  state: RunFeedbackState,
  panel: { mode: PanelMode; width: number },
): string[] {
  const { summary, completion } = event;
  const fullReuse = state.total > 0 && state.total === state.reused;
  const resultItems = humanResultItems(summary);
  const hasScore = resultItems.some((item) => item.evaluationKind === "score");
  const hasPass = resultItems.some((item) => item.evaluationKind === "pass");
  const scored = resultItems.filter(
    (item) => item.evaluationKind === "score" && item.verdict === "scored" && item.scoreState === "complete",
  ).length;
  const zeroedByGate = resultItems.filter(
    (item) => item.evaluationKind === "score" && item.verdict === "scored" && item.zeroedByGate,
  ).length;
  // required reporter(显式 --junit)写失败必须让这行判红——它不是
  // CompletionStatus 的第四个值(那个枚举只有 complete/incomplete/interrupted 三态),但必须
  // 避免人看到一句会被误读成"全绿"的 PASSED、进程却以非零退出。
  function verdictWord(): string {
    if (completion.status === "interrupted") return `INTERRUPTED`;
    if (summary.errored > 0) return `ERRORED`;
    if (completion.status === "incomplete") return `INCOMPLETE`;
    if (completion.reporterErrors.some((e) => e.required)) return `FAILED`;
    if (summary.failed > 0) return `FAILED`;
    if (hasScore && !hasPass) return `SCORED`;
    if (hasScore && hasPass) return `COMPLETED`;
    return `PASSED`;
  }
  function summaryReading(): string {
    if (hasScore && !hasPass) {
      const zeroNote = zeroedByGate > 0 ? ` (${zeroedByGate} zeroed by gate)` : "";
      return `${scored} scored${zeroNote} · ${summary.skipped} skipped · ${summary.errored} errored${completion.unstarted > 0 ? ` · ${completion.unstarted} not started` : ""}  (${state.reused} reused)`;
    }
    if (completion.unstarted > 0) {
      return `${summary.passed} passed · ${summary.failed} failed · ${summary.errored} errored · ${completion.unstarted} unstarted  (${state.reused} reused)`;
    }
    if (fullReuse) {
      return `${summary.passed} passed · ${summary.failed} failed · ${summary.errored} errored  (all ${state.reused} reused)`;
    }
    return `${summary.passed} passed · ${summary.failed} failed · ${summary.errored} errored  (${state.reused} reused)`;
  }

  const beforeCaches = summary.beforeCaches;
  const unsettledBeforeCaches =
    beforeCaches.total - beforeCaches.hit - beforeCaches.prepared - beforeCaches.degraded - beforeCaches.failed;
  const unsettledBeforeCachesText = unsettledBeforeCaches > 0 ? ` · ${unsettledBeforeCaches} not settled` : "";
  // Reused failures were set by the plan; only fresh ones were appended after it.
  const reusedFailures = state.failures.length - state.freshFailureCount;
  const summaryRows: PanelRow[] = [
    {
      kind: "line",
      text: summaryReading(),
    },
    ...(reusedFailures > 0
      ? [{ kind: "line" as const, text: `Reused failures: ${reusedFailures} (not run again)` }]
      : []),
    { kind: "line", text: formatSummaryCostLine(state) },
    {
      kind: "line",
      text: `Before caches: ${beforeCaches.hit} hit · ${beforeCaches.prepared} prepared · ${beforeCaches.degraded} degraded · ${beforeCaches.failed} failed${unsettledBeforeCachesText} (${beforeCaches.total} total)`,
    },
  ];
  const blocks: string[][] = [
    renderPanel({
      title: verdictWord(),
      meta: formatElapsed(summary.durationMs),
      footerCommand: undefined,
      capWidth: true,
      rows: summaryRows,
      width: panel.width,
      mode: panel.mode,
    }),
  ];

  if (resultItems.length > 0) {
    blocks.push(
      renderPanel({
        title: `RESULTS`,
        meta: `${new Set(resultItems.map((item) => item.experimentId)).size} configs`,
        footerCommand: undefined,
        capWidth: true,
        rows: buildResultsPanelRows(resultItems),
        width: panel.width,
        mode: panel.mode,
      }),
    );
  }

  const preAttemptErrors = buildPreAttemptErrorRows(summary.results, state.runIdsByExperiment, panel);
  if (preAttemptErrors !== undefined) {
    blocks.push(
      renderPanel({
        title: `ERRORS`,
        meta: `${preAttemptErrors.slots} attempts not started`,
        footerCommand: undefined,
        capWidth: true,
        rows: preAttemptErrors.rows,
        width: panel.width,
        mode: panel.mode,
      }),
    );
  }

  // 全通过时(state.failures 为空)不留空 FAILURES 面板。fresh 失败来自 durable event，carry
  // 失败由 plan 静态注入；reducer 把两者按 locator 收进同一清单，这里不从 InvocationSummary 再造 ——
  // 整套结果集(含携入)都要出现在这里,不只是本次派发的那部分(见 cli.md「计数口径…」)。
  if (state.failures.length > 0) {
    const { rows: failureRows, meta } = buildFailuresPanelRows(state.failures, panel);
    blocks.push(
      renderPanel({
        title: `FAILURES`,
        meta,
        footerCommand: undefined,
        rows: failureRows,
        width: panel.width,
        mode: panel.mode,
        capWidth: true,
      }),
    );
  }

  // 留存授予块(--keep-sandbox,见 docs/feature/sandbox/cli.md「run 收尾输出」):
  // 每条给 locator(接 niceeval view)、provider 与实例 id、原生直连调试命令。
  if (state.kept.length > 0) {
    const keptRows: PanelRow[] = [];
    for (const k of state.kept) {
      keptRows.push({
        kind: "line",
        text: `${k.locator}  ${k.identity.evalId} #${k.identity.attempt}  ${k.verdict}  ${k.provider} · ${k.sandboxId}`,
      });
      keptRows.push({
        kind: "line",
        text: `${" ".repeat(stringWidth(k.locator) + 2)}debug: ${k.nativeCommand}`,
      });
      keptRows.push({
        kind: "line",
        text: `${" ".repeat(stringWidth(k.locator) + 2)}clean: ${k.cleanCommand}`,
      });
    }
    blocks.push(
      renderPanel({
        title: `KEPT SANDBOXES`,
        meta: `${state.kept.length} kept`,
        footerCommand: undefined,
        capWidth: true,
        rows: keptRows,
        width: panel.width,
        mode: panel.mode,
      }),
    );
  }

  // `WARNINGS`(有诊断才出现,位于 FAILURES 与 NEXT 之间,见 cli.md「人看的结束反馈」):
  // 按 code 汇总本次去重后的诊断,运行中同 code 只完整打印过第一条,这里是「这类事一共
  // 发生了几次」的权威答案。
  const preAttemptCodes = new Set(
    summary.results.flatMap((result) =>
      result.verdict === "errored" && result.locator === undefined && result.error !== undefined
        ? [result.error.code]
        : [],
    ),
  );
  const warningsRows = buildWarningsPanelRows(
    state.diagnostics.filter(
      (diagnostic) =>
        diagnostic.data?.preAttempt !== true &&
        (diagnostic.severity !== "error" || !preAttemptCodes.has(diagnostic.code ?? diagnostic.key)),
    ),
  );
  if (warningsRows) {
    blocks.push(
      renderPanel({
        title: `WARNINGS`,
        meta: undefined,
        footerCommand: undefined,
        rows: warningsRows,
        width: panel.width,
        mode: panel.mode,
        capWidth: true,
      }),
    );
  }

  const recoveryRows = buildRecoveryPanelRows(state.diagnostics);
  if (recoveryRows) {
    blocks.push(
      renderPanel({
        title: `RECOVERY`,
        meta: undefined,
        footerCommand: undefined,
        rows: recoveryRows,
        width: panel.width,
        mode: panel.mode,
        capWidth: true,
      }),
    );
  }

  return blocks.flatMap((block, i) => (i === 0 ? block : ["", ...block]));
}

/**
 * `FAILURES` 面板的内容:未通过的 attempt 按失败形态分组(见 cli.md「人看的结束反馈」)。
 * `failed` 的组 key 是主失败断言的标题 + 检查方式；`errored` 按 locator 逐条保留消息。
 * 分组条目数不是错误种类数。size > 1 的断言组
 * 只占一行(右对齐 `×N` + 形态摘要 + 组内首现的代表 locator);size = 1 的组展开成身份行 +
 * 悬挂的单行压缩摘要两行。组按条数降序,超过 `FAILURE_GROUPS_CAP` 收进尾行。
 */
function buildFailuresPanelRows(
  failures: readonly FailureNotice[],
  panel: { mode: PanelMode; width: number },
): { rows: PanelRow[]; meta: string } {
  const groups = groupFailuresByShape(failures);
  const contentWidth = panelContentWidth(panel.width, panel.mode);
  let shownAssertionKinds = 0;
  const shown = groups.filter((group) => {
    if (group.representative.fact === undefined) return true;
    shownAssertionKinds += 1;
    return shownAssertionKinds <= FAILURE_GROUPS_CAP;
  });
  const omitted = groups.length - shown.length;
  const multi = shown.filter((g) => g.size > 1);
  const countWidth = Math.max(0, ...multi.map((g) => stringWidth(`${FAILURE_SYMBOL} ×${g.size}`)));

  const rows: PanelRow[] = [];
  for (const group of shown) {
    if (group.size === 1) {
      rows.push(...buildSingleFailureGroupRows(group.representative, contentWidth));
    } else {
      rows.push(buildMultiFailureGroupRow(group, countWidth));
    }
  }
  if (omitted > 0) {
    rows.push({
      kind: "line",
      text: `+${omitted} more entries — see NEXT`,
    });
  }
  return { rows, meta: `${failures.length} total · ${groups.length} entries` };
}

/** 一个失败形态组:同一 key 下的全部失败共享同一条 `shapeText`(已经剥掉 `received`/message
 *  这类逐条不同的字段),`representative` 是组内首现的那一条(给 `e.g. <locator>`)。 */
interface FailureShapeGroup {
  readonly key: string;
  readonly size: number;
  readonly representative: FailureNotice;
  readonly shapeText: string;
}

function groupFailuresByShape(failures: readonly FailureNotice[]): FailureShapeGroup[] {
  const groups = new Map<string, { size: number; representative: FailureNotice; shapeText: string }>();
  for (const failure of failures) {
    const { key, shapeText } = failureShapeOf(failure);
    const existing = groups.get(key);
    if (existing) {
      groups.set(key, { ...existing, size: existing.size + 1 });
    } else {
      groups.set(key, { size: 1, representative: failure, shapeText });
    }
  }
  return [...groups.entries()].map(([key, g]) => ({ key, ...g })).sort((a, b) => b.size - a.size);
}

/** 断言按稳定形态聚合；execution error 的 key 包含 locator，确保不同 Attempt 不会因共享
 * phase/code 而吞掉各自的 Provider message。 */
function failureShapeOf(failure: FailureNotice): { key: string; shapeText: string } {
  if (failure.fact) {
    const { received: _received, ...fact } = failure.fact;
    const shapeText = compactAssertionSummary({ ...fact, additionalFailures: 0, received: undefined });
    return { key: `fact\u0000${failure.fact.title}\u0000${failure.fact.matcher ?? ""}`, shapeText };
  }
  return { key: `errored\u0000${failure.locator}`, shapeText: "error" };
}

function buildMultiFailureGroupRow(group: FailureShapeGroup, countWidth: number): PanelRow {
  const countToken = padStartDisplay(`${FAILURE_SYMBOL} ×${group.size}`, countWidth);
  return {
    kind: "line",
    text: `${countToken}  ${group.shapeText}  ${`e.g. ${group.representative.locator}`}`,
  };
}

/** size = 1 组的两行:身份行(`✗ @locator  evalId  [who]`)+ 悬挂到身份内容起始列的单行压缩
 *  摘要——与 `buildFailureFactLine` 共用同一套 info 组装逻辑,只是拆成两行而不是塞进一行。 */
function buildSingleFailureGroupRows(failure: FailureNotice, contentWidth: number): PanelRow[] {
  const identityLine = `${FAILURE_SYMBOL} ${failure.locator}  ${failure.identity.evalId}  [${failure.who}]`;
  const indent = stringWidth(`${FAILURE_SYMBOL} `);
  const budget = Math.max(0, contentWidth - indent);
  const rows: PanelRow[] = [{ kind: "line", text: identityLine }];
  if (failure.fact) {
    rows.push({
      kind: "line",
      text: `${" ".repeat(indent)}${clipDisplayWidth(fitCompactAssertionSummary(failure.fact, budget), budget)}`,
    });
  } else {
    rows.push(...labelledWrappedRows("error", boundedHumanError(failure.reason), contentWidth));
  }
  rows.push(...labelledWrappedRows("details", `niceeval show ${failure.locator}`, contentWidth));
  return rows;
}

/** `WARNINGS` 面板:`state.diagnostics` 已经按去重 key 折叠,这里再按对外稳定词法 `code` 二次
 *  聚合。info 由自己的完成面板消费；没有 warning/error 时返回 undefined。 */
function buildWarningsPanelRows(diagnostics: readonly DiagnosticNotice[]): PanelRow[] | undefined {
  if (diagnostics.length === 0) return undefined;
  const byCode = new Map<
    string,
    {
      code: string;
      count: number;
      message: string;
      severity: "warning" | "error";
      assistance: ReturnType<typeof readErrorAssistanceData> | undefined;
    }
  >();
  for (const d of diagnostics) {
    if (d.severity === "info") continue;
    const code = d.code ?? d.key;
    const assistance = readErrorAssistanceData(d.data);
    const group =
      assistance === undefined
        ? code
        : JSON.stringify([code, assistance.owner, assistance.repairTarget, assistance.guideId ?? ""]);
    const existing = byCode.get(group);
    if (existing) {
      byCode.set(group, { ...existing, count: existing.count + d.count });
    } else {
      byCode.set(group, { code, count: d.count, message: d.message, severity: d.severity, assistance });
    }
  }
  const entries = [...byCode.entries()];
  if (entries.length === 0) return undefined;
  const labelWidth = Math.max(
    0,
    ...entries
      .filter(([, value]) => value.assistance === undefined)
      .map(([, value]) => stringWidth(warningCodeLabel(value.code, value.count))),
  );
  return entries.flatMap(([, value]): PanelRow[] => {
    if (value.assistance !== undefined) {
      return [
        {
          kind: "line",
          text: `${value.severity === "error" ? "✗" : "!"} ${value.message}${value.count > 1 ? ` ×${value.count}` : ""}`,
        },
        ...renderAssistedDiagnosticDetails(value.assistance)
          .filter((line) => line.startsWith("Source") || line.startsWith("Affected"))
          .map((line): PanelRow => ({ kind: "line", text: `  ${line}` })),
        { kind: "line", text: `  ${value.assistance.nextStep}` },
      ];
    }
    const rows: PanelRow[] = [
      {
        kind: "line",
        text: `${value.severity === "error" ? "✗" : "!"} ${padDisplay(warningCodeLabel(value.code, value.count), labelWidth)}  ${value.message}`,
      },
    ];
    return rows;
  });
}

function buildRecoveryPanelRows(diagnostics: readonly DiagnosticNotice[]): PanelRow[] | undefined {
  let locks = 0;
  for (const d of diagnostics) {
    if (d.severity !== "info" || d.code !== COORDINATION_RECOVERED_CODE) continue;
    if (d.data?.resource === "case-lock") locks += d.count;
  }
  if (locks === 0) return undefined;
  const summary = `${locks} case locks`;
  return [{ kind: "line", text: `i ${COORDINATION_RECOVERED_CODE}  ${summary}` }];
}

function warningCodeLabel(code: string, count: number): string {
  return count > 1 ? `${code} ×${count}` : code;
}

/** `NEXT` 面板最多三行:有失败时先给只重跑失败项的命令,再用 receipt 的真实 created Run ID 给出
 *  公开读取命令。`command` 是本次的选择,重跑因此不会扩大范围。 */
function buildReceiptLines(
  event: DurableFeedbackEvent & { type: "receipt" },
  state: RunFeedbackState,
  panel: { mode: PanelMode; width: number },
  command: string,
): string[] {
  const runs = event.receipt.createdRunIds;
  const experimentIds = new Map([...state.runIdsByExperiment].map(([experimentId, runId]) => [runId, experimentId]));
  const mappings = runs.flatMap((runId) => {
    const experimentId = experimentIds.get(runId);
    return experimentId === undefined
      ? []
      : [`${experimentDisplayLabel(experimentOutputFields(experimentId, state.displayNames))} → ${runId}`];
  });
  const receiptRows = runs.map((runId): PanelRow => ({ kind: "line", text: runId }));
  const nextRows: PanelRow[] = [];
  const first = runs[0];
  if (first === undefined) {
    nextRows.push({ kind: "line", text: "No Runs were created for this invocation." });
  } else {
    const failed = state.failures.length > 0;
    if (failed) nextRows.push({ kind: "line", text: `rerun: ${command} --rerun` });
    nextRows.push({ kind: "line", text: `show: niceeval show run:${first}` });
    // With failures in several Runs, the full list is worth more than a second way to open the first.
    if (!failed || runs.length === 1) nextRows.push({ kind: "line", text: `view: niceeval view run:${first}` });
    if (runs.length > 1) {
      nextRows.push({
        kind: "line",
        text: `+${runs.length - 1} more — niceeval run list --invocation ${event.receipt.invocationId}`,
      });
    }
  }
  const sections = [
    ...(receiptRows.length === 0 ? [] : [{ title: "RECEIPT", rows: receiptRows }]),
    { title: "NEXT", rows: nextRows },
  ];
  return [
    ...mappings,
    ...sections.flatMap(({ title, rows }) =>
      renderPanel({
        title,
        meta: undefined,
        footerCommand: undefined,
        rows,
        width: panel.width,
        mode: rows.some(
          (row) => row.kind === "line" && stringWidth(row.text) > panelContentWidth(panel.width, panel.mode),
        )
          ? "plain"
          : panel.mode,
        capWidth: true,
      }),
    ),
  ];
}

function boundedHumanError(message: string): string {
  const safe = stripControl(message).replace(/\s+/gu, " ").trim();
  if (utf8Bytes(safe) <= HUMAN_ERROR_TEXT_MAX_BYTES) return safe;
  const signalIndexes = [
    safe.search(/\b[1-5]\d{2}\s+[A-Z][A-Za-z -]{2,40}(?:\s+[—·:-]\s+[A-Z][A-Z0-9_-]+)?/u),
    safe.search(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+){1,}\b/u),
  ].filter((index) => index >= 0);
  // Wrappers often prepend a long command or transport path before the
  // Provider's safe status/code. Focus the Human budget at that first stable
  // signal; the full structured error remains available through details.
  const focused = signalIndexes.length === 0 ? safe : safe.slice(Math.min(...signalIndexes));
  if (utf8Bytes(focused) <= HUMAN_ERROR_TEXT_MAX_BYTES) return focused;
  return boundedErrorText(focused, HUMAN_ERROR_TEXT_MAX_BYTES);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function labelledWrappedRows(label: string, text: string, contentWidth: number): PanelRow[] {
  const prefix = `  ${label}: `;
  const continuation = " ".repeat(stringWidth(prefix));
  const lines = wrapDisplay(text, Math.max(4, contentWidth - stringWidth(prefix)));
  return lines.map((line, index) => ({
    kind: "line" as const,
    text: `${index === 0 ? prefix : continuation}${line}`,
  }));
}

/** estimated cost 展示:金额前加 `~`,明确是价目表估算(observed 只留在 result.usage.costUSD)。 */
function formatEstimatedCost(value: number | undefined): string {
  const cost = formatCost(value);
  return cost === "—" ? cost : `~${cost}`;
}

/** tok/cost 一行(不含时长——时长已经嵌在面板上边框右侧的 meta 里,不在正文里重复一遍)。 */
function formatSummaryCostLine(state: RunFeedbackState): string {
  const fullReuse = state.total > 0 && state.total === state.reused;
  if (fullReuse) return "0 new tok · $0.00";
  const parts: string[] = [];
  if (state.newTokenCount !== undefined) parts.push(`${formatTokenCount(state.newTokenCount)} new tok`);
  const cost = formatEstimatedCost(state.estimatedCostUSD);
  if (cost !== "—") parts.push(cost);
  return parts.join(" · ");
}

// ───────────────────────── 共享:纯格式化 helper ─────────────────────────

/** "2m 14s" / "54s" 风格,匹配 cli.md 全部 dashboard/完成页示例;`shared/format.ts` 的
 *  `formatDuration` 是 "2.3m"/"120ms" 风格,服务的是 view/表格场景,不是这里要的格式。 */
export function formatElapsed(ms: number): string {
  const totalS = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalS / 60);
  const s = totalS % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** "1.2M tok" / "3.4k" 风格;`table.ts` 的 `formatTokens` 只到 k 档,凑不出 cli.md 完成页
 *  示例里的 "1.2M tok"。 */
export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** LifecyclePhase → Human 展示列的人读投影(见 docs/feature/experiments/cli/README.md「Attempt 阶段」);
 *  机器面(json 的 `phase=` 与落盘)保留精确的点分名,收尾段在 Human 侧合并显示为一档。 */
function phaseLabel(phase: LifecyclePhase): string {
  switch (phase) {
    // 运行级 / 实验级三员不会作为 ActiveAttempt.phase 出现(它们跑的时候没有活跃 attempt),
    // 这里只服务 failure 行的 phase 标注(judge 预检失败、experiment.setup 失败这两类派发前
    // 确定性失败合成的 errored 结果)。
    case "judge.precheck":
      return `judge precheck`;
    case "experiment.setup":
      return `experiment setup`;
    case "experiment.teardown":
      return `cleaning up`;
    case "attempt.setup":
      return `creating adapter`;
    case "attempt.teardown":
      return `cleaning up`;
    case "sandbox.queue":
      return `queued for sandbox`;
    case "sandbox.create":
      return `creating sandbox`;
    case "sandbox.prepare":
    case "sandbox.prepare.eval":
    case "sandbox.prepare.group":
    case "sandbox.prepare.experiment":
      return `preparing sandbox`;
    case "agent.install":
      return `preparing agent`;
    case "workspace.baseline":
      return `preparing workspace`;
    case "agent.setup":
      return `agent setup`;
    case "telemetry.configure":
      return `configuring telemetry`;
    case "eval.run":
    case "agent.run": // 嵌套成员:Human 展示不切换顶层阶段
      return `running eval`;
    case "workspace.diff":
      return `capturing diff`;
    case "assertions.evaluate":
      return `evaluating assertions`;
    case "telemetry.collect":
      return `collecting trace`;
    case "agent.teardown":
    case "sandbox.cleanup":
    case "sandbox.suspend":
    case "sandbox.stop":
      return `cleaning up`;
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

/** 实验级钩子的运行级行标签。`phaseLabel` 把 `experiment.teardown` 与其它收尾段合并成
 *  「cleaning up」一档(那是 attempt failure 行的语境);运行级行没有 attempt 语境,必须
 *  自报家门是哪个实验级钩子,所以这里用独立的两个词。 */
function experimentHookLabel(hook: ExperimentHookName): string {
  return hook === "setup" ? `experiment setup` : `experiment teardown`;
}

/** 首行守恒计数的文案(见 cli.md「运行中的 live 面板」)。四项结局恒显示、零值不省略——
 *  「0 errored」是一句有价值的肯定;`elsewhere` 只在非零时出现,没有并发 run 的场景少一项。
 *  行长不是压缩它的理由:首行跟随终端全宽,九项写满仍是一行。两个调用点(live dashboard
 *  首行、非 TTY heartbeat)共用这一份,不各自维护一份键选择逻辑。 */
function countsText(state: RunFeedbackState): string {
  return state.elsewhere > 0
    ? `${state.total} total · ${state.reused} reused · ${state.running} running · ${state.elsewhere} elsewhere · ${state.queued} queued · ${state.passed} passed · ${state.failed} failed · ${state.errored} errored · ${state.skipped} skipped`
    : `${state.total} total · ${state.reused} reused · ${state.running} running · ${state.queued} queued · ${state.passed} passed · ${state.failed} failed · ${state.errored} errored · ${state.skipped} skipped`;
}

function formatCounts(state: RunFeedbackState): string {
  const counts = countsText(state);
  if (state.estimatedCostUSD === undefined || state.estimatedCostUSD <= 0) return counts;
  return `${counts}  ${formatEstimatedCost(state.estimatedCostUSD)}`;
}

/** 定宽格式化:内容按 `width` 左对齐补空格对齐后面的列;超宽时尾部截断补 `…`(cli.md
 *  「active 行的列序」:身份列「超宽截尾补 `…`」),不是硬切丢字符。`width <= 0` 退化为空串。 */
function padTrunc(s: string, width: number): string {
  if (width <= 0) return "";
  if (s.length <= width) return s.padEnd(width);
  if (width === 1) return "…";
  return `${s.slice(0, width - 1)}…`;
}

// ───────────────────────── TTY:动态 dashboard ─────────────────────────

function createDashboardRenderer(io: FeedbackIO, command: string): FeedbackRenderer {
  // visible attempt slot 的稳定顺序:provider queued/start 在这里追加,
  // attempt:complete/early-exit 删除),phase/detail 变化不改变顺序或成员 ——
  // 可见 attempt 完成前不会因为别的 attempt 更新而换位(checklist「active slots 稳定」)。
  const activeOrder: AttemptKey[] = [];
  // 上一帧写了多少行(供 \x1B[nA 回跳)与上一帧的完整文本(供「同帧不写」判断)。
  let linesDrawn = 0;
  let lastFrameText: string | undefined;
  // 身份两列(evalId/who)本次运行里"实际出现过的最长值"宽度——跨帧单调只放宽不回缩
  // (cli.md「active 行的列序」),存在这个闭包里而不是每次从当前行现算,完成的 attempt
  // 让出 slot 后也不应该让列宽跟着变窄。渲染时还要叠加当帧内容宽算出的封顶(见
  // identityColumnWidths)——封顶随终端 resize 每帧重新从 contentWidth 推导,这里的
  // 「见过的最长值」本身不因为封顶变严就被吃掉,分辨率更宽的下一帧仍能用得上。
  let maxEvalIdWidth = 0;
  let maxWhoWidth = 0;

  /** 身份两列本帧的渲染宽度:观测到的最长值与本帧内容宽算出的 40% / 20% 封顶取较小值。 */
  function identityColumnWidths(contentWidth: number): { evalWidth: number; whoWidth: number } {
    const evalCap = Math.floor(contentWidth * 0.4);
    const whoCap = Math.floor(contentWidth * 0.2);
    return { evalWidth: Math.min(maxEvalIdWidth, evalCap), whoWidth: Math.min(maxWhoWidth, whoCap) };
  }

  /** 上边框标题 = 本次命令、meta = 已运行时长;下边框 footerCommand = 本次新派发的累计估算成本
   *  (docs/feature/experiments/cli/README.md「运行中的 live 面板」)。ACTIVE 是嵌套 Section 的
   *  同构体裁——一条贯穿框宽的横隔,不是独立的框;非 boxed(非 TTY 或 NO_COLOR)时
   *  panel.ts 自动降级成无框文本,dashboard 的覆盖重画机制不因此改变,只是重画的内容
   *  换成了无框版本。 */
  function buildFrameLines(state: RunFeedbackState): string[] {
    // 全量复用没有 active attempt，也没有“本次执行中”状态；plan/reuse 与终局摘要已经完整，
    // 不画一块只有 0 running 的 dashboard。
    if (state.total > 0 && state.total === state.reused) return [];
    const capability = panelCapabilityForFeedback(io);
    // live 面板豁免 100 列上限、跟随终端全宽(cli.md「框线体裁」);contentWidth 与下面
    // renderPanel 的 width/capWidth 必须传同一份豁免声明,否则行按这里的宽度排版、框却在
    // renderPanel 内部按另一个宽度钳制,行尾会被框吃掉——这正是 memory/
    // live-dashboard-active-row-width-clamp-mismatch.md 的根因类别。
    const contentWidth = panelContentWidth(capability.width, capability.mode, false);
    const rows: PanelRow[] = [{ kind: "line", text: countsText(state) }];

    // FAILURES 分节(cli.md「运行中的 live 面板」):插在 counts 行与 ACTIVE 横隔之间,滚动
    // 保留最近 LIVE_FAILURES_VISIBLE 条本次新发生的失败——state.failures 是「carry(plan 静态
    // 注入)+ fresh(本次事件追加)」按发生序拼起来的同一份清单,fresh 段恒是尾部
    // freshFailureCount 条(carry 只在 "plan" 时一次性写入、之后只追加,不重排),因此按长度
    // 切片就能拿到"本次新发生的失败",不需要给 FailureNotice 再加一个 origin 标记。横隔 meta
    // 用累计数(如 `12 so far`),不是"这一帧展示了几条"。
    const freshFailures = state.failures.slice(Math.max(0, state.failures.length - state.freshFailureCount));
    const maxFailureRows = Math.min(LIVE_FAILURES_VISIBLE, freshFailures.length);

    // 运行级行(judge 预检 + Run activity + 实验钩子 + 用例锁等待)排在 attempt 行前面:
    // 它们解释了为什么后面的 attempt 还停在 queued。预检排最前(发生在任何 attempt 派发
    // 之前),其次共享准备(sandbox.build 等),再是实验钩子,再是锁等待。Map 按插入序迭代,
    // 天然满足稳定 slot。Run activity 不占 attempt active 位。
    const precheck = state.activePrecheck;
    const runActivityRows = [...state.runActivities.values()];
    const hookRows = [...state.experimentHooks.values()];
    // 只有仍在等待(waiting 非空)的实验才占运行级行;窗口已关闭(全部 resolved)的条目只是
    // 给非 TTY 聚合收尾行留的历史计数,TTY 不展示。
    const lockWaitRows = [...state.lockWaits.values()].filter((w) => w.waiting.size > 0);

    // 矮终端先减 ACTIVE 可见项,再减 FAILURES 分节的可见条数(cli.md「运行中的 live 面板」):
    // FAILURES 分节按"全量意愿"优先占位,ACTIVE 拿剩下的;只有终端矮到连 FAILURES 分节自己
    // 都放不下时才反过来压缩它。固定开销:上下边框(2)+ counts 行(1)。
    const restBudget = Math.max(0, io.stderr.rows - 3 - DASHBOARD_ROW_RESERVE);
    const failuresDesired = maxFailureRows > 0 ? 1 + maxFailureRows : 0; // 横隔 + 条目
    const shownFailureCount =
      maxFailureRows > 0
        ? Math.min(maxFailureRows, Math.max(0, failuresDesired <= restBudget ? maxFailureRows : restBudget - 1))
        : 0;
    if (shownFailureCount > 0) {
      rows.push({
        kind: "divider",
        title: `FAILURES`,
        meta: `${state.freshFailureCount} so far`,
      });
      for (const failure of freshFailures.slice(-shownFailureCount)) {
        rows.push({ kind: "line", text: buildFailureFactLine(failure, contentWidth) });
      }
    }
    const failuresRowsUsed = shownFailureCount > 0 ? 1 + shownFailureCount : 0;
    const activeSectionBudget = Math.max(0, restBudget - failuresRowsUsed);

    if (
      activeOrder.length > 0 ||
      runActivityRows.length > 0 ||
      hookRows.length > 0 ||
      lockWaitRows.length > 0 ||
      precheck
    ) {
      rows.push({ kind: "divider", title: `ACTIVE`, meta: undefined });
      // ACTIVE 横隔自己也占一行,从分给 ACTIVE 小节的预算里再扣一行,剩下的才是内容行数。
      const rowBudget = Math.max(0, activeSectionBudget - 1);
      const precheckCount = precheck ? 1 : 0;
      const total = precheckCount + runActivityRows.length + hookRows.length + lockWaitRows.length + activeOrder.length;
      // 窄/矮终端先减 active slots(减少行数),而不是先压缩单行内容 ——
      // 单行内容的截断在 formatActiveRow 里按 contentWidth 单独处理。
      const showCount = total <= rowBudget ? total : Math.max(0, rowBudget - 1);

      // 先选出本帧真正会显示的行(运行级行恒排在前面,与旧实现一致),再统一量测/定宽——
      // 同一帧内所有行必须共用同一套身份列宽度,不能让前面几行按旧宽度格式化、后面
      // 的行又观测到更长的值再推宽,导致同一帧内本该对齐的列错位。
      const shownPrecheck = precheck && showCount > 0 ? precheck : undefined;
      let remaining = Math.max(0, showCount - (shownPrecheck ? 1 : 0));
      const shownRunActivities = runActivityRows.slice(0, remaining);
      remaining = Math.max(0, remaining - shownRunActivities.length);
      const shownHooks = hookRows.slice(0, remaining);
      remaining = Math.max(0, remaining - shownHooks.length);
      const shownLockWaits = lockWaitRows.slice(0, remaining);
      const shownRunLevel =
        (shownPrecheck ? 1 : 0) + shownRunActivities.length + shownHooks.length + shownLockWaits.length;
      const shownActive: Array<ActiveAttempt | QueuedAttempt> = [];
      for (const key of activeOrder) {
        if (shownRunLevel + shownActive.length >= showCount) break;
        const active = state.active.get(key) ?? state.queuedAttempts.get(key);
        if (active) shownActive.push(active);
      }
      // 身份列本次运行"实际出现过的最长值"只放宽不回缩:运行级行的 label 是拼好的一整块
      // 文本,不是 evalId/who 两个独立字段,不单独参与这里的放宽,只复用下面算出的宽度
      // (cli.md「active 行的列序」:「同一套算法」= 复用同一份结果,不是各自维护一份)。
      for (const active of shownActive) {
        maxEvalIdWidth = Math.max(maxEvalIdWidth, active.identity.evalId.length);
        maxWhoWidth = Math.max(maxWhoWidth, active.who.length);
      }
      const { evalWidth, whoWidth } = identityColumnWidths(contentWidth);

      const activeLines: string[] = [];
      if (shownPrecheck) activeLines.push(formatPrecheckRow(shownPrecheck, io, contentWidth));
      for (const activity of shownRunActivities) {
        activeLines.push(formatRunActivityRow(activity, io, contentWidth));
      }
      for (const hookRow of shownHooks) {
        activeLines.push(formatExperimentHookRow(hookRow, io, contentWidth, evalWidth, whoWidth));
      }
      for (const lockWaitRow of shownLockWaits) {
        activeLines.push(formatLockWaitRow(lockWaitRow, io, contentWidth));
      }
      for (const active of shownActive) {
        activeLines.push(formatActiveRow(active, io, contentWidth, evalWidth, whoWidth));
      }
      for (const line of activeLines) rows.push({ kind: "line", text: line });
      if (total > showCount) {
        rows.push({ kind: "line", text: `… ${total - showCount} more active` });
      }
    }
    const footerCommand =
      state.estimatedCostUSD !== undefined && state.estimatedCostUSD > 0
        ? formatEstimatedCost(state.estimatedCostUSD)
        : undefined;
    return renderPanel({
      title: command,
      meta: formatElapsed(state.elapsedMs),
      footerCommand,
      rows,
      width: capability.width,
      mode: capability.mode,
      capWidth: false,
    });
  }

  function redraw(state: RunFeedbackState): void {
    const lines = buildFrameLines(state);
    const text = lines.join("\n");
    if (text === lastFrameText) return; // 真实内容没变化,不写(checklist「rendered frame 与上一帧相同则不写」)
    if (lines.length === 0) {
      if (linesDrawn > 0) {
        let out = `\x1B[${linesDrawn}A`;
        out += "\x1B[2K\n".repeat(linesDrawn) + `\x1B[${linesDrawn}A`;
        io.stderr.write(out);
      }
      linesDrawn = 0;
      lastFrameText = text;
      return;
    }
    let out = linesDrawn > 0 ? `\x1B[${linesDrawn}A` : "";
    out += lines.map((l) => `\x1B[2K${l}`).join("\n") + "\n";
    // 本帧比上帧短(行完成后折叠、终端拉高)时,清掉下方残留的旧行,与 live.ts 旧实现同一手法。
    const extra = linesDrawn - lines.length;
    if (extra > 0) out += "\x1B[2K\n".repeat(extra) + `\x1B[${extra}A`;
    io.stderr.write(out);
    linesDrawn = lines.length;
    lastFrameText = text;
  }

  return {
    appendDurable(event, state) {
      // 实验级钩子起止在 TTY 下只驱动运行级 active 行(state.experimentHooks 已由 reducer
      // 更新,coordinator 紧接着的 redrawDynamic 会画出来);成功钩子不写 scrollback 永久行
      // (见 cli.md「实验级 Hook 的显示」)。非 TTY 退化流才逐行追加(见 renderDurableLines)。
      // judge 预检同理:TTY 下只驱动 state.activePrecheck 的运行级 active 行(coordinator 紧接着的
      // redrawDynamic 会画出来),不写 scrollback 永久行(见 cli.md「judge 预检的显示」)。用例锁
      // 等待同理:TTY 下由 state.lockWaits 驱动运行级 active 行(见 cli.md「等待并发 run 的显示」)。
      // Run 级 activity(共享构建等)同理:TTY 下由 state.runActivities 驱动,不占 attempt slot。
      // 失败(verdict failed/errored)同理:TTY 下失败不进 scrollback 流,只更新 state.failures/
      // freshFailureCount,由下一帧 buildFrameLines 的 FAILURES 分节显现(见 cli.md「框线体裁」
      // 「一条失败的多行证据…不进终端,细节的家是 show」)——reducer 已经在 emit() 里同步更新过
      // state,这里的 no-op 只是不写字节;coordinator 仍会围着这次投递做 clear→append→redraw,
      // redraw 读到的是已经含这条失败的最新 state。
      if (
        event.type === "experiment-hook" ||
        event.type === "precheck" ||
        event.type === "lock-wait" ||
        event.type === "run-activity" ||
        event.type === "failure"
      ) {
        return;
      }
      writeDurable(io, event, state, false, command);
    },
    activity(text) {
      // 运行级瞬时通知(judge 预检、provider 一次性通知……):coordinator 已按
      // clearDynamic → activity → redrawDynamic 包好顺序,这里只管把这一行落进 scrollback。
      // TTY 下永久事件与 live 面板都在 stderr(见 writeDurable 的流边界注释)。
      io.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
    },
    clearDynamic() {
      if (linesDrawn === 0) return; // 幂等:coordinator 收尾时会无条件再调一次
      let out = `\x1B[${linesDrawn}A`;
      out += "\x1B[2K\n".repeat(linesDrawn) + `\x1B[${linesDrawn}A`;
      io.stderr.write(out);
      linesDrawn = 0;
      lastFrameText = undefined; // 物理终端已清空,下一帧必须真的重写,不能被「同帧」判断吞掉
    },
    redrawDynamic(state) {
      redraw(state);
    },
    onTick(_event, state) {
      // coordinator 的 tick 周期(默认 250ms = 4fps)已经是重画的硬上限 —— 这里每个 tick 最多
      // 重画一次;elapsed 按整秒渲染进 formatCommandLine,连同「同帧不写」,自然满足
      // 「elapsed 最多每秒变化一次」而不需要单独的节流变量。
      redraw(state);
    },
    onLifecycle(event) {
      if (event.type === "attempt:queued" || event.type === "attempt:start") {
        const key = encodeAttemptKey(event.identity);
        if (!activeOrder.includes(key)) activeOrder.push(key);
      } else if (event.type === "attempt:complete" || event.type === "attempt:early-exit") {
        const key = encodeAttemptKey(event.identity);
        const idx = activeOrder.indexOf(key);
        if (idx !== -1) activeOrder.splice(idx, 1);
      }
      // attempt:phase / attempt:progress 不改变 activeOrder 成员;下一次 tick 的 redraw()
      // 会从 state.active 读到最新 phase/detail,不需要在这里强制重画(见 checklist
      // 「真实 state 变化合并渲染」—— 逐条 lifecycle 事件不各自触发一次重画)。
    },
  };
}

/** active 行的身份两列(evalId/who)按调用方传入的 `evalWidth`/`whoWidth` 定宽——这两个数
 *  是 `createDashboardRenderer` 闭包按「本次运行实际出现过的最长值,封顶内容宽 40% / 20%」
 *  算出来再传进来的(见 `identityColumnWidths`),这个函数本身不比例分配、也不知道 `columns`
 *  的其余部分怎么分。elapsed 固定 6 列右对齐;detail 拿到 `sym + 身份两列 + elapsed + 分隔符`
 *  之后剩下的全部宽度——不是某个比例或固定预留,宽终端因此把整段 phase/detail 露出来
 *  (cli.md「active 行的列序」)。 */
function formatActiveRow(
  active: ActiveAttempt | QueuedAttempt,
  io: FeedbackIO,
  columns: number,
  evalWidth: number,
  whoWidth: number,
): string {
  // 时间列从 attempt 派发起算,阶段推进不重置(见 ActiveAttempt.startedAt):这一列是存活性的
  // 唯一证明,归零会被读成「这条 eval 重跑了」。
  const startedAt = "queuedAt" in active ? active.queuedAt : active.startedAt;
  const elapsed = formatElapsed(io.clock.now() - startedAt).padStart(6);
  const sym = "● ";
  const evalCol = padTrunc(active.identity.evalId, evalWidth);
  const whoCol = padTrunc(active.who, whoWidth);
  const prefix = `${sym}${evalCol}  ${whoCol}  ${elapsed}  `;
  const budget = Math.max(0, columns - prefix.length);
  function activeDetail(): string {
    if ("reason" in active) {
      return active.reason === "provider-capacity" ? "waiting for provider capacity" : active.reason;
    }
    if (active.detail) return `${phaseLabel(active.phase)}: ${active.detail}`;
    return phaseLabel(active.phase);
  }
  return prefix + activeDetail().slice(0, budget);
}

/** 实验级钩子的运行级行:与 attempt 行同一套定宽结果,label 跨过 evalId + 两格间隔 + who
 *  两列的合计宽度(不单独维护第三份"最长值"状态——label 是拼好的一整块文本,拆不出
 *  evalId/who 两个独立字段,所以只复用 attempt 行算出的宽度,而不是各自决定),elapsed 列
 *  因此与 attempt 行对齐;detail 来自实验级 `ctx.progress`,没有就只留标签行。 */
/** judge 预检的运行级行:`● prechecking judge config   <elapsed>`。预检发生在任何 attempt 派发
 *  之前,此刻没有 attempt 行、也没有实验钩子行(setup 在派发时才跑),它恒是单独一行——所以
 *  label 不受身份列宽约束(那时列宽还压在初始最小值,会把标签截成 `p…`),直接用整行宽度。
 *  没有 experimentId、没有 detail:预检只有「在跑」与「跑了多久」两个事实。 */
function formatPrecheckRow(precheck: ActivePrecheck, io: FeedbackIO, columns: number): string {
  const elapsed = formatElapsed(io.clock.now() - precheck.startedAt).padStart(6);
  const sym = "● ";
  return padTrunc(`${sym}${`prechecking judge config`}  ${elapsed}`, columns);
}

/** Run 级 activity 的运行级行:`● <producer label>   <elapsed>`。
 *  label 原样来自 producer,不查 LifecyclePhase 锚点表,也不对 key 做 switch 穷尽。
 *  与预检同理:构建阶段常常还没有任何 attempt 行,身份列宽仍是 0,label 直接用整行宽度。 */
function formatRunActivityRow(activity: ActiveRunActivity, io: FeedbackIO, columns: number): string {
  const elapsed = formatElapsed(io.clock.now() - activity.startedAt).padStart(6);
  const sym = "● ";
  return padTrunc(`${sym}${activity.label}  ${elapsed}`, columns);
}

function formatExperimentHookRow(
  hook: ActiveExperimentHook,
  io: FeedbackIO,
  columns: number,
  evalWidth: number,
  whoWidth: number,
): string {
  const elapsed = formatElapsed(io.clock.now() - hook.startedAt).padStart(6);
  const sym = "● ";
  const label = padTrunc(
    `${experimentHookLabel(hook.hook)} · ${hook.experimentId}${hook.recovery ? " (recovery)" : ""}`,
    evalWidth + 2 + whoWidth,
  );
  const prefix = `${sym}${label}  ${elapsed}  `;
  const budget = Math.max(0, columns - prefix.length);
  return prefix + (hook.detail ?? "").slice(0, budget);
}

/** 用例锁等待的运行级行:`● waiting on another run · <exp>   <elapsed>  <n> evals · pid <pid>`
 *  (cli.md「等待并发 run 的显示」)。elapsed 从最早一条等待的 startedAt 算(存活性证明,
 *  与其它运行级行同一约定);pid 取最早一条等待对应的持有方——一个实验可能同时撞上多把不同
 *  持有方的锁,这里选一个稳定的代表值展示,不逐条列出(与 earlyExit 代表 attempt 的选法同一
 *  种「挑一个确定性代表」思路)。不吃 evalWidth/whoWidth 身份列宽约束——与 `formatPrecheckRow`
 *  同理:选中用例全在等锁时,本实验没有派发中的 attempt,那两个宽度还压在初始值 0,会把
 *  label 截成 "w…"(与 memory/live-dashboard-active-row-width-clamp-mismatch.md 同一根因类别,
 *  只是发生在锁等待场景);label 直接用整行宽度。 */
function formatLockWaitRow(wait: ActiveLockWait, io: FeedbackIO, columns: number): string {
  const entries = [...wait.waiting.values()].sort((a, b) => a.startedAt - b.startedAt);
  const earliest = entries[0]!;
  const elapsed = formatElapsed(io.clock.now() - earliest.startedAt).padStart(6);
  const sym = "● ";
  const label = `${`waiting on another run`} · ${wait.experimentId}`;
  const prefix = `${sym}${label}  ${elapsed}  `;
  const budget = Math.max(0, columns - prefix.length);
  const detail = `${entries.length} evals · pid ${earliest.holderPid ?? "?"}`;
  return padTrunc(prefix + detail.slice(0, budget), columns);
}

// ───────────────────────── 非 TTY:human 文案的纯追加流 ─────────────────────────
//
// 单一 stdout 有序流(见 memory/exp-output-two-forms-ruling.md 的补充裁决):从 start 到结束
// 摘要——计划、失败、诊断、运行级瞬时通知、heartbeat、最终摘要——全部落 `stdout`;`stderr` 只留
// 给启动期用法/配置错误(那些错误发生在 coordinator 存在之前,根本不经过这个 renderer)。这与
// TTY 变体（live 面板 + 永久事件在 stderr、只有最终摘要在 stdout）刻意不同:非 TTY 没有可覆盖的
// 动态区域,两个 OS stream 被 CI runner 或 agent 工具层分开缓冲时交错写会打乱真实发生顺序,
// 单流才能保证事件序就是发生序。

function createPlainRenderer(io: FeedbackIO, command: string): FeedbackRenderer {
  // Progress uses the coordinator's existing tick and latest active state. No
  // renderer-owned timers or queued historical details survive an Attempt.
  const progress = new Map<AttemptKey, { text: string; at: number }>();
  let lastDurableAtMs = 0;
  return {
    appendDurable(event, state) {
      lastDurableAtMs = event.at;
      writeDurable(io, event, state, true, command);
    },
    activity(text) {
      // 运行级瞬时通知按永久行追加(非 TTY 没有可覆盖的动态区域),并重置 heartbeat 计时——
      // 刚有输出就不需要紧跟一条「还活着」。单一 stdout 流,不分流到 stderr。
      lastDurableAtMs = io.clock.now();
      io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    },
    onTick(event, state) {
      for (const key of progress.keys()) {
        if (!state.active.has(key)) progress.delete(key);
      }
      for (const [key, active] of state.active) {
        if (!active.detail) continue;
        const detail = stripControl(active.detail).replace(/\s+/gu, " ").trim();
        if (detail === "") continue;
        const text = `${phaseLabel(active.phase)}: ${detail}`;
        const previous = progress.get(key);
        if (previous?.text === text) continue;
        if (previous !== undefined && event.at - previous.at < NON_TTY_PROGRESS_INTERVAL_MS) continue;
        const { evalId, attempt } = active.identity;
        const owner = [active.who, evalId, `attempt ${attempt + 1}`].join(" · ");
        io.stdout.write(`${stripControl(owner).replace(/\s+/gu, " ")} · ${text}\n`);
        progress.set(key, { text, at: event.at });
        lastDurableAtMs = event.at;
      }
      if (event.at - lastDurableAtMs < NON_TTY_HEARTBEAT_IDLE_MS) return;
      lastDurableAtMs = event.at;
      io.stdout.write(`${`${formatElapsed(state.elapsedMs)} elapsed · ${formatCounts(state)}`}\n`);
    },
    close() {
      progress.clear();
    },
  };
}

// ───────────────────────── `--dry`(human profile):稳定预览,不经 coordinator ─────────────────────────

/** 一个 (experimentId, evalId) 组合在 `--dry` 预览里的一行,与 cli.ts 里 `matchedByRun` 摊平后
 *  的矩阵、以及 `--dry --json` 的 `ExpPlanRow`(去掉 `reused` 字段)三处同一份数据一一对应——
 *  dry 预览同样是「展示」,不该留在 cli.ts(见 docs/feature/experiments/cli/README.md 与 plan 对
 *  「CLI 只负责解析/构造/退出」的要求)。dry run 不派发 attempt,没有 `RunFeedbackState` 可言,
 *  所以这是独立于 `FeedbackRenderer`/coordinator 的纯函数,与 `renderAgentPlanEnvelope`
 *  (agent.ts)同一定位。 */
export interface HumanDryPlanRow {
  experimentId: string;
  evalId: string;
  evalGroupId?: string;
  /** 本行计划内的 attempt 总数；混合 `attempts` 的多个 Experiment 不共用 input 的最大值。 */
  attempts?: number;
  /** 该用例正被另一条并行 Invocation 持锁运行(见 docs/feature/experiments/architecture/README.md
   *  「并发 Invocation:用例锁」);计划行尾如实标注,`--dry` 本身不取锁、不等待。 */
  locked?: boolean;
  /** 本行实际携入的终态结果；只会出现 `passed` / `failed`，供人读面显示已确定判定。 */
  carried?: readonly {
    attempt: number;
    verdict: "passed" | "failed";
  }[];
  /** 本行要派发的 attempt 卡在哪几道门上(词表见 docs/feature/experiments/cli/README.md
   *  「`--dry`:计划矩阵与作废原因」);`attempts` 是这组原因覆盖的 0-based 序号。
   *  省略或空数组 = 全部携带(兼容直接调用 formatter 的旧 fixture)。 */
  dispatch?: readonly {
    reason: string;
    attempts?: readonly number[];
    comparison?: HumanFingerprintComparison;
  }[];
  /** previous-result 行对应的历史结果；旧格式 locator 会明确显示为不可接受。 */
  prior?: readonly {
    attempt?: number;
    locator: string;
    verdict: import("../../shared/types.ts").Verdict;
    acceptance: "available" | "legacy-locator";
    evidenceState?: "local" | "borrowed" | "dangling";
    comparison?: HumanFingerprintComparison;
  }[];
}

export interface HumanDryPlanInput {
  /** 矩阵行数 × runs,与 `--dry --json` 的 `ExpPlanDocument.total` 同口径。 */
  totalAttempts: number;
  /** 去重后的候选 eval 数,与 `ExpPlanDocument.evals` 同口径(即 `rows` 里 `evalId` 的去重数,
   *  不是 discover 到的 eval 总数)。 */
  evals: number;
  configs: number;
  attempts: number;
  /** 携带预测的复用 attempt 数;省略或 `0` 时不追加复用摘要行(docs 契约首行示例展示的是
   *  全新派发场景,没有第二行)。 */
  reused: number | undefined;
  rows: readonly HumanDryPlanRow[];
  /** 兼容旧调用方的命令前缀；accept 行现在固定指向每条历史结果的 locator。 */
  command: string | undefined;
}

/** 契约首行(docs/feature/experiments/cli/README.md 开头的 `--dry` 示例):
 *  `plan: <total> attempts · <N> eval[s] × <M> config[s] · runs <R>`,单复数随计数变化。
 *  有携带预测时紧跟一行,沿用 `PLAN` 面板缓存摘要既有的 `feedback.human.reuse` 文案(见
 *  `buildPlanLines`)而不是为 `--dry` 另造一套词。逐行按 `experimentId`/`evalId` 两列对齐,
 *  第一列按实际出现过的最长值定宽——与 CI/agent 的 dry 预览不同,human 不折叠、不设行数上限:
 *  这条路径历来就是给人逐行读的完整清单。 */
export function renderHumanDryPlan(input: HumanDryPlanInput): string {
  const lines = [
    `plan: ${input.totalAttempts} attempts · ${input.evals} evals × ${input.configs} configs · attempts ${input.attempts}`,
  ];
  if (input.reused) {
    lines.push(
      `${input.reused} of ${input.totalAttempts} carried in from cache · ${Math.max(0, input.totalAttempts - input.reused)} to run`,
    );
  }
  const idWidth = Math.max(0, ...input.rows.map((row) => stringWidth(row.experimentId)));
  const evalLabel = (row: HumanDryPlanRow): string =>
    row.evalGroupId === undefined ? row.evalId : `${row.evalId} [group ${row.evalGroupId}]`;
  const evalWidth = Math.max(0, ...input.rows.map((row) => stringWidth(evalLabel(row))));
  for (const row of input.rows) {
    const label = evalLabel(row);
    const base = `${row.experimentId}${" ".repeat(idWidth - stringWidth(row.experimentId) + 2)}${label}`;
    // 行尾恒有一个标注:要派发的行逐条给门的原因词,全部携带的行标 carried,
    // 正被别人持锁的行沿用既有的 locked(它回答的是「本次会不会自己跑」,不是哪道门)。
    const suffix = row.locked
      ? `locked`
      : dryPlanReasonSuffix(row.dispatch, row.prior, row.carried, row.attempts ?? input.attempts);
    lines.push(`${base}${" ".repeat(evalWidth - stringWidth(label) + 3)}${suffix}`);
  }
  const previousResultBlocks = renderPreviousResultDeltaGroups(input);
  if (previousResultBlocks.length > 0) lines.push("", ...previousResultBlocks);
  return `${lines.join("\n")}\n`;
}

export interface HumanCommandPlanOptions {
  readonly isTTY: boolean | undefined;
  readonly noColor: string | undefined;
  readonly width: number | undefined;
}

function commandPlanOwner(step: CommandPlanStep): string | undefined {
  if (step.owner === undefined) return undefined;
  return `owner: ${step.owner.kind}:${step.owner.id}${step.owner.index === undefined ? "" : `#${step.owner.index}`}`;
}

function commandPlanPhase(phase: string): string {
  switch (phase) {
    case "sandbox.create":
      return "Create Sandbox";
    case "sandbox.before":
    case "sandbox.prepare":
      return "Prepare Sandbox";
    case "sandbox.after":
      return "Sandbox after";
    case "sandbox.cleanup":
      return "Clean up Sandbox";
    case "sandbox.finalize":
      return "Release Sandbox";
    case "sandbox.baseline":
    case "sandbox.baseline-anchor":
      return "Save workspace baseline";
    case "sandbox.reuse-ready":
      return "Check shared Sandbox";
    case "sandbox.reset-or-retire":
      return "Reset or release Sandbox";
    case "adapter.create":
      return "Create Agent session";
    case "adapter.cleanup":
      return "Close Agent session";
    case "agent.install":
      return "Prepare Agent";
    case "agent.before":
    case "agent.setup":
      return "Agent before";
    case "agent.after":
    case "agent.teardown":
      return "Agent after";
    case "agent.after.cleanup":
      return "Clean up Agent";
    case "eval.test":
      return "Run Eval";
    case "experiment.setup":
      return "Experiment before";
    case "experiment.teardown":
      return "Experiment after";
    default:
      return phase.replace(/[.-]/gu, " ");
  }
}

/** Render argv as a copyable shell command; preserve argument boundaries. */
function commandPlanArgument(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function commandPlanCacheState(value: "all" | "dockerData" | "opaque" | "unsupported"): string {
  switch (value) {
    case "all":
      return "all Sandbox state";
    case "dockerData":
      return "Docker data";
    case "opaque":
      return "unknown callback effects";
    case "unsupported":
      return "not supported";
  }
}

function commandPlanActionLines(step: CommandPlanStep): readonly string[] {
  const action = "action" in step ? step.action : undefined;
  if (action === undefined) return [];

  const order = "executionOrder" in step ? step.executionOrder : undefined;
  const frequency = "changeFrequency" in step ? step.changeFrequency : undefined;
  const cache = "cache" in step ? step.cache : undefined;
  const dependencies = "dependencies" in step ? step.dependencies : [];
  const scriptSource = "scriptSource" in step ? step.scriptSource : undefined;
  const family = "family" in action && typeof action.family === "string" ? action.family : undefined;
  function dependencyReason(dependency: (typeof dependencies)[number]): string {
    switch (dependency.source) {
      case "explicit":
        return "declared dependency";
      case "same-layer":
        return "earlier action in this layer";
      case "capability":
        return `required capability${dependency.capability === undefined ? "" : `: ${dependency.capability}`}`;
    }
  }
  function cacheSupport(capability: CommandPlanCache["capability"]): string {
    if (capability === "run-prepared") return "prepared before attempts";
    if (capability === "attempt-captured") return "saved after an attempt";
    return "not supported by this provider";
  }
  function cacheBarrier(barrier: CommandPlanCache["state"]["barrier"]): string {
    if (barrier === "opaque-action" || barrier === "opaque-ancestor") return "callback effects cannot be inspected";
    if (barrier === "dynamic-input-action" || barrier === "dynamic-input-ancestor")
      return "action uses runtime env or stdin";
    if (barrier === "provider-unsupported") return "provider cannot save this preparation";
    return "provider cannot save all required state";
  }

  return [
    `action: ${action.id}`,
    ...(scriptSource === undefined
      ? []
      : [`script file: ${JSON.stringify(scriptSource.path)} · ${scriptSource.digest} · ${scriptSource.bytes} bytes`]),
    ...(family === undefined ? [] : [`family: ${family}`]),
    ...(order === undefined ? [] : [`execution order: #${order.topologicalOrdinal + 1} within this lifecycle`]),
    ...(frequency === undefined
      ? []
      : [
          `change frequency: ${frequency.value} · ${frequency.source}` +
            `${frequency.preset === undefined ? "" : ` · ${frequency.preset}`}`,
        ]),
    ...(!("schedulingReason" in step)
      ? []
      : [
          `scheduled by: ${dependencies.length === 0 ? "lowest change frequency among ready actions" : "dependencies first, then lowest change frequency"}`,
        ]),
    ...(dependencies.length === 0
      ? []
      : [
          `depends on: ${dependencies
            .map((dependency) => `${dependency.id} (${dependencyReason(dependency)})`)
            .join(", ")}`,
        ]),
    ...("occurrence" in step ? [`occurrence: ${step.occurrence.kind}`] : []),
    ...(cache === undefined
      ? []
      : [
          "cache lookup: not checked",
          `cache support: ${cacheSupport(cache.capability)}`,
          `cache state: ${commandPlanCacheState(cache.state.declared)} · with earlier actions: ${commandPlanCacheState(cache.state.cumulative)}`,
          `provider can save: ${commandPlanCacheState(cache.state.providerCoverage)}`,
          ...(cache.state.barrier === "none"
            ? []
            : [
                `cache blocked: ${cacheBarrier(cache.state.barrier)}${cache.state.barrierActionId === undefined ? "" : ` (${cache.state.barrierActionId})`}`,
              ]),
        ]),
  ];
}

/** Command-plan 的统一 human sink 不把任何来源的控制字符直接写进终端。 */
function visibleCommandPlanTerminalText(text: string): string {
  let visible = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (character === "\t") {
      visible += "\\t";
    } else if (character === "\r") {
      visible += "\\r";
    } else if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      visible += `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else {
      visible += character;
    }
  }
  return visible;
}

function commandPlanActionStepLines(step: CommandPlanStep): readonly string[] {
  const action = "action" in step ? step.action : undefined;
  if (action === undefined || !("steps" in action)) return [];
  const steps = action.steps;
  return steps.flatMap((actionStep, index): readonly string[] => {
    const prefix = `step #${index}`;
    switch (actionStep.kind) {
      case "exec": {
        function executionLines(
          actionStep: Extract<(typeof steps)[number], { readonly kind: "exec" }>,
          shell: boolean,
        ): readonly string[] {
          if (shell) {
            if (actionStep.args[1]!.includes("\n")) {
              return [`${prefix}: shell script`, ...actionStep.args[1]!.split("\n").map((line) => `  │ ${line}`)];
            }
            return [`${prefix}: shell ${actionStep.args[1]}`];
          }
          return [`${prefix}: ${[actionStep.executable, ...actionStep.args].map(commandPlanArgument).join(" ")}`];
        }
        return [
          ...executionLines(actionStep, "family" in action && action.family === "niceeval.sandbox.shell"),
          ...(actionStep.cwd === undefined ? [] : [`${prefix} cwd: ${JSON.stringify(actionStep.cwd)}`]),
          ...(actionStep.user === undefined ? [] : [`${prefix} user: ${JSON.stringify(actionStep.user)}`]),
          ...(actionStep.timeoutMs === undefined ? [] : [`${prefix} timeout: ${actionStep.timeoutMs}ms`]),
          ...(actionStep.envKeys === undefined
            ? []
            : [`${prefix} environment keys: ${actionStep.envKeys.join(", ") || "none"}`]),
          ...(actionStep.stdinDigest === undefined
            ? []
            : [`${prefix} stdin: ${actionStep.stdinDigest} · ${actionStep.stdinBytes ?? 0} bytes`]),
        ];
      }
      case "putText":
      case "putBytes":
        return [
          `${prefix}: ${actionStep.kind === "putText" ? "write text" : "write bytes"} ${commandPlanArgument(actionStep.path)} · ${actionStep.digest} · ${actionStep.bytes} bytes`,
        ];
      case "transferFile":
      case "transferDirectory":
        return [
          `${prefix}: upload ${actionStep.kind === "transferFile" ? "file" : "directory"} ${actionStep.source.digest} -> ${commandPlanArgument(actionStep.to)}`,
        ];
      case "checkoutGit":
        return [
          `${prefix}: checkout Git ${commandPlanArgument(actionStep.repository)} @ ${actionStep.ref} -> ${commandPlanArgument(actionStep.to)}`,
          ...(actionStep.sparse === undefined
            ? []
            : [
                `${prefix} sparse: include ${actionStep.sparse.include.join(", ") || "none"} · exclude ${actionStep.sparse.exclude.join(", ") || "none"}`,
              ]),
        ];
    }
  });
}

function commandPlanExact(step: CommandPlanStep): readonly string[] {
  const actionSteps = commandPlanActionStepLines(step);
  const command = "command" in step ? step.command : undefined;
  if (command === undefined) {
    return actionSteps.length === 0 ? ["command: exact command unavailable"] : actionSteps;
  }
  function operationLines(command: SandboxCommandPlanCommand): readonly string[] {
    if (command.kind === "argv") {
      return [`command: ${[command.executable, ...command.args].map(commandPlanArgument).join(" ")}`];
    }
    if (command.script.includes("\n")) {
      return [
        `command: shell · ${command.script.split("\n").length} lines`,
        ...command.script.split("\n").map((line) => (line === "" ? "  │" : `  │ ${line}`)),
      ];
    }
    return [`command: shell ${command.script}`];
  }
  const options: string[] = [];
  if (command.cwd !== undefined) options.push(`cwd: ${JSON.stringify(command.cwd)}`);
  if (command.user !== undefined) options.push(`user: ${JSON.stringify(command.user)}`);
  if (command.timeoutMs !== undefined) options.push(`timeout: ${command.timeoutMs}ms`);
  if (command.envKeys !== undefined) options.push(`environment keys: ${command.envKeys.join(", ") || "none"}`);
  return [
    ...actionSteps,
    ...operationLines(command),
    ...options,
    ...("redactions" in step && step.redactions !== undefined ? [`redacted: ${step.redactions.join(", ")}`] : []),
  ];
}

function commandPlanTemplate(step: CommandPlanStep): readonly string[] {
  if (!("template" in step)) return [];
  const template = step.template;
  const owner = `${template.owner.kind}:${template.owner.id}`;
  const prefix = [`template: ${template.provider}:${template.kind}`, `template owner: ${owner}`];
  if (template.locator._tag === "Opaque") {
    return [...prefix, `configured locator: cannot be inspected — ${template.locator.reason.summary}`];
  }
  const fields = template.locator.fields
    .map((field) => `${field.name}=${commandPlanArgument(String(field.value))}`)
    .join(" · ");
  if (template.locator._tag === "Exact") return [...prefix, `configured locator: exact · ${fields}`];
  const redacted = template.locator.redactions.map((entry) => `${entry.field}:${entry.parts.join("+")}`).join(",");
  return [...prefix, `configured locator: redacted · ${fields}`, `locator redacted: ${redacted}`];
}

function commandPlanStepMeta(step: CommandPlanStep): string {
  switch (step.truth) {
    case "exact":
      return "EXACT";
    case "conditional":
      return "CONDITIONAL";
    case "opaque":
      return "RUNTIME ONLY";
    case "known-no-command":
      return "NO COMMANDS";
  }
}

function commandPlanStepLines(step: CommandPlanStep, position: string): readonly string[] {
  const owner = commandPlanOwner(step);
  function stepDetail(): readonly string[] {
    switch (step.truth) {
      case "exact":
        return commandPlanExact(step);
      case "conditional":
        return [`branches: ${step.children.length} command blocks follow`];
      case "opaque":
        return [`reason: ${step.reason.summary}`];
      case "known-no-command":
        return [
          step.reason === undefined ? "reason: this lifecycle step has no command" : `reason: ${step.reason.summary}`,
        ];
    }
  }
  return [
    `position: ${position}`,
    ...(owner === undefined ? [] : [owner]),
    ...(step.label === undefined ? [] : [`label: ${step.label}`]),
    ...commandPlanActionLines(step),
    ...commandPlanTemplate(step),
    ...stepDetail(),
    ...(step.condition === undefined ? [] : [`if: ${step.condition.summary}`]),
  ];
}

/** 保留 JSON string 内的连续空格与转义，不用会折叠空白的 prose wrapper。 */
function hardWrapCommandPlanLine(text: string, width: number, continuation = "  "): string[] {
  const max = Math.max(4, width);
  const lines: string[] = [];
  let line = "";
  let used = 0;
  const flush = (): void => {
    lines.push(line);
    line = continuation;
    used = stringWidth(continuation);
  };
  for (const ch of text) {
    const charWidth = charDisplayWidth(ch.codePointAt(0)!);
    if (used > 0 && used + charWidth > max) flush();
    line += ch;
    used += charWidth;
  }
  lines.push(line);
  return lines;
}

function pushCommandPlanLine(target: PanelRow[], text: string, contentWidth: number, continuation = "  "): void {
  target.push({ kind: "line", text: hardWrapCommandPlanLine(text, contentWidth, continuation).join("\n") });
}

interface CommandPlanPanelCapability {
  readonly width: number;
  readonly mode: PanelMode;
}

function renderCommandPlanPanel(
  title: string,
  meta: string | undefined,
  lines: readonly string[],
  capability: CommandPlanPanelCapability,
): string[] {
  const contentWidth = panelContentWidth(capability.width, capability.mode);
  const rows: PanelRow[] = [];
  for (const line of lines) {
    const visibleLine = visibleCommandPlanTerminalText(line);
    pushCommandPlanLine(rows, visibleLine, contentWidth, visibleLine.startsWith("  │") ? "  │ " : "  ");
  }
  return renderPanel({
    title: visibleCommandPlanTerminalText(title),
    meta: meta === undefined ? undefined : visibleCommandPlanTerminalText(meta),
    footerCommand: undefined,
    capWidth: true,
    rows,
    width: capability.width,
    mode: capability.mode,
  });
}

function renderCommandPlanSteps(
  target: string[][],
  steps: readonly CommandPlanStep[],
  position: string,
  capability: CommandPlanPanelCapability,
): void {
  for (const step of steps) {
    target.push(
      renderCommandPlanPanel(
        commandPlanPhase(step.phase),
        commandPlanStepMeta(step),
        commandPlanStepLines(step, position),
        capability,
      ),
    );
    if (step.truth === "conditional" && step.children.length > 0) {
      const childPosition = `${position} > ${commandPlanPhase(step.phase)}${step.label === undefined ? "" : ` (${step.label})`}`;
      renderCommandPlanSteps(target, step.children, childPosition, capability);
    }
  }
}

function commandPlanLaneLabel(lane: CommandPlanLane): string {
  const ordering =
    lane.ordering === "serial-normalized-eval-id"
      ? "serial · normalized Eval ID, then attempt"
      : "attempts may run concurrently";
  if (lane.kind !== "sandbox-reuse")
    return `${lane.kind === "eval-group" ? "Eval group" : "Eval"} ${lane.id} · ${ordering}`;
  const scope = lane.scope.kind === "shared" ? "selected Evals" : lane.scope.evalId;
  return `Shared Sandbox for ${scope} · ${ordering}`;
}

/**
 * `niceeval debug` 的人读投影。只呈现保证的局部顺序，不给并发 lane 编造全局序号。
 * TTY 画区域框，NO_COLOR / 非 TTY / 窄终端按全仓 panel 契约退化为 plain。
 */
export function renderHumanCommandPlan(plan: CommandPlan, options: HumanCommandPlanOptions): string {
  const capability = panelCapability({
    isTTY: options.isTTY,
    noColor: options.noColor,
    width: options.width,
  });
  const panels: string[][] = [];
  const meta =
    plan.completeness === "complete"
      ? "COMPLETE"
      : `PARTIAL · ${plan.opaqueCount} runtime-only steps · ${plan.redactedCount} redacted`;
  panels.push(
    renderCommandPlanPanel(
      "COMMAND PLAN",
      meta,
      [
        "Order is guaranteed within each Eval group. Other experiments and groups may run concurrently; conditional attempts may never start.",
      ],
      capability,
    ),
  );
  for (const experiment of plan.experiments) {
    panels.push(
      renderCommandPlanPanel(
        `EXPERIMENT ${experiment.experimentId}`,
        experiment.activation.toUpperCase(),
        ["Lifecycle steps for all selected Evals."],
        capability,
      ),
    );
    renderCommandPlanSteps(
      panels,
      experiment.beforeLanes,
      `experiment ${experiment.experimentId} · before Evals`,
      capability,
    );
    for (const lane of experiment.lanes) {
      const laneLabel = commandPlanLaneLabel(lane);
      panels.push(
        renderCommandPlanPanel(
          laneLabel,
          lane.ordering === "serial-normalized-eval-id" ? "SERIAL" : "INDEPENDENT",
          ["Lifecycle steps for this Eval group."],
          capability,
        ),
      );
      if (lane.kind === "eval-group" && lane.beforeSlots.length > 0) {
        renderCommandPlanSteps(panels, lane.beforeSlots, `${laneLabel} · before attempts`, capability);
      }
      const physical = lane.physicalLifecycleTemplate;
      if (physical !== undefined) {
        renderCommandPlanSteps(panels, physical.enter, `${laneLabel} · before each Sandbox is used`, capability);
      }
      for (const slot of lane.slots) {
        if (slot.action === "carried") {
          panels.push(
            renderCommandPlanPanel(
              `ATTEMPT ${slot.evalId} #${slot.attempt + 1}`,
              "USING EARLIER RESULT",
              ["No lifecycle commands run for this attempt."],
              capability,
            ),
          );
          continue;
        }
        panels.push(
          renderCommandPlanPanel(
            `ATTEMPT ${slot.evalId} #${slot.attempt + 1}`,
            "WILL RUN",
            [`if: ${slot.activation?.summary ?? "admitted"}`],
            capability,
          ),
        );
        renderCommandPlanSteps(panels, slot.steps, `${slot.evalId} · Attempt #${slot.attempt + 1}`, capability);
      }
      if (physical !== undefined) {
        renderCommandPlanSteps(panels, physical.exit, `${laneLabel} · after each Sandbox is used`, capability);
      }
      if (lane.kind === "eval-group" && lane.afterSlots.length > 0) {
        renderCommandPlanSteps(panels, lane.afterSlots, `${laneLabel} · after attempts`, capability);
      }
    }
    renderCommandPlanSteps(
      panels,
      experiment.afterLanes,
      `experiment ${experiment.experimentId} · after Evals`,
      capability,
    );
  }
  return `${panels.map((panel) => panel.join("\n")).join("\n\n")}\n`;
}

/** previous-result 行逐条列出历史 locator；接受命令永远只影响这一条结果，不按 selector 聚合。 */
function renderPreviousResultDeltaGroups(input: HumanDryPlanInput): string[] {
  const out: string[] = [];
  for (const row of input.rows) {
    if (!row.prior || row.prior.length === 0) continue;
    for (const prior of row.prior) {
      const previousResultGroup = row.dispatch?.find(
        (group) => group.reason === "previous-result" && group.comparison !== undefined,
      );
      const comparison = prior.comparison ?? previousResultGroup?.comparison;
      const summary =
        comparison === undefined
          ? "fingerprint comparison explanation unavailable"
          : formatFingerprintComparison(comparison);
      out.push(`${row.experimentId}  ${row.evalId}  previous-result ${prior.verdict}: ${summary}`);
      if (comparison !== undefined) out.push(...renderFingerprintComparisonDetails(comparison, "  "));
      const evidence = prior.evidenceState === "dangling" ? "evidence unavailable" : "evidence available";
      out.push(`  prior:  ${prior.locator} (${prior.verdict} · ${evidence})`);
      if (prior.evidenceState !== "dangling") out.push("  review: niceeval view");
      out.push(
        prior.acceptance === "available"
          ? `  accept: niceeval accept ${prior.locator}`
          : "  accept: unavailable (legacy locator; rerun to create an acceptable result)",
      );
    }
  }
  return out;
}

/**
 * `previous-result: config:judge.model · new` —— 同一行的多组原因按门的出现序连排，旧结果附差异 selector。
 * 当一行有多个 attempt 时,每个派发组带 `N/total`;携入组只在部分携入时带这个分数,避免把
 * `carried` 的来源判定折叠成一个没有 verdict 的总数。
 */
function dryPlanReasonSuffix(
  dispatch: HumanDryPlanRow["dispatch"],
  prior: HumanDryPlanRow["prior"],
  carried: HumanDryPlanRow["carried"] = [],
  totalAttempts = 1,
): string {
  if (dispatch === undefined || dispatch.length === 0) {
    return carried.length > 0 ? formatCarriedSuffix(carried, totalAttempts) : "carried";
  }
  return [
    ...(carried.length > 0 ? [formatCarriedSuffix(carried, totalAttempts)] : []),
    ...dispatch.map((group) => formatDispatchGroup(group, prior, totalAttempts)),
  ].join(" · ");
}

function formatCarriedSuffix(carried: NonNullable<HumanDryPlanRow["carried"]>, totalAttempts: number): string {
  if (totalAttempts === 1 && carried.length === 1) return `carried (${carried[0]!.verdict})`;
  const verdicts = formatVerdictCounts(carried.map((result) => result.verdict));
  if (carried.length < totalAttempts) return `carried ${carried.length}/${totalAttempts} (${verdicts})`;
  return `carried (${verdicts})`;
}

function formatVerdictCounts(verdicts: readonly ("passed" | "failed")[]): string {
  const counts = { passed: 0, failed: 0 };
  for (const verdict of verdicts) counts[verdict] += 1;
  return (["passed", "failed"] as const)
    .filter((verdict) => counts[verdict] > 0)
    .map((verdict) => `${counts[verdict]} ${verdict}`)
    .join(" · ");
}

function formatDispatchGroup(
  group: NonNullable<HumanDryPlanRow["dispatch"]>[number],
  prior: HumanDryPlanRow["prior"],
  totalAttempts: number,
): string {
  const countSuffix =
    group.attempts !== undefined && totalAttempts > 1 ? ` ${group.attempts.length}/${totalAttempts}` : "";
  const comparison = group.comparison;
  const relevantPrior = (prior ?? []).filter(
    (result) => group.attempts === undefined || result.attempt === undefined || group.attempts.includes(result.attempt),
  );
  const previousResultVerdicts =
    group.reason === "previous-result"
      ? (["passed", "failed", "errored", "skipped"] as const).filter((verdict) =>
          relevantPrior.some((result) => result.verdict === verdict),
        )
      : [];
  const reason =
    previousResultVerdicts.length > 0 ? `previous-result ${previousResultVerdicts.join("/")}` : group.reason;
  if (comparison !== undefined) return `${reason}${countSuffix}: ${formatFingerprintComparison(comparison)}`;
  return `${reason}${countSuffix}`;
}

function formatFingerprintComparison(
  comparison: NonNullable<HumanDryPlanRow["dispatch"]>[number]["comparison"],
): string {
  if (comparison === undefined) return "fingerprint comparison explanation unavailable";
  if (comparison.kind === "match") return "fingerprint matches";
  if (comparison.kind === "changed") return comparison.deltas.map(formatDryDelta).join(", ");
  return comparison.diagnostic.summary;
}

function renderFingerprintComparisonDetails(comparison: HumanFingerprintComparison, indent: string): string[] {
  return comparison.kind === "unexplained" ? formatIdentityDiagnostic(comparison.diagnostic, indent) : [];
}
