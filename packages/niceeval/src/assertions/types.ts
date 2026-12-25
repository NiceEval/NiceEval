// assertions 域类型:值断言(expect 匹配器)、断言记录与结果、断言求值上下文、judge 配置。

import type { SourceLoc } from "../shared/types.ts";
import type { JudgeProviderIdentity } from "../judge/provider.ts";

/** The error behind an errored Score outcome. */
export interface AttemptFactError {
  readonly class: "agent" | "execution" | "author" | "evaluator";
  readonly code: string;
  readonly message: string;
}

export interface UnavailableAttemptIssue {
  readonly kind: "unavailable";
  readonly reason: string;
  readonly factId: string | undefined;
  readonly useSourceOrder: number | undefined;
}

export interface ErrorAttemptIssue {
  readonly kind: "error";
  readonly error: AttemptFactError;
  readonly factId: string | undefined;
  readonly useSourceOrder: number | undefined;
}

export type AttemptFactIssue = UnavailableAttemptIssue | ErrorAttemptIssue;

export type PassFactAttemptOutcome =
  | { readonly verdict: "passed" | "failed" }
  | { readonly verdict: "errored"; readonly issues: readonly [AttemptFactIssue, ...AttemptFactIssue[]] }
  | { readonly verdict: "skipped"; readonly reason: string };

export type ScoreFactAttemptOutcome =
  | {
      readonly status: "scored";
      readonly score: number;
      readonly rawScore: number;
      readonly zeroedByGate: boolean;
    }
  | {
      readonly status: "invalid";
      readonly rawScore: number;
      readonly issues: readonly AttemptFactIssue[];
    }
  | {
      readonly status: "unavailable";
      readonly rawScore: number;
      readonly issues: readonly [UnavailableAttemptIssue, ...UnavailableAttemptIssue[]];
    }
  | {
      readonly status: "errored";
      readonly rawScore: number;
      readonly errors: readonly [ErrorAttemptIssue, ...ErrorAttemptIssue[]];
      readonly issues: readonly UnavailableAttemptIssue[];
    }
  | { readonly status: "skipped"; readonly rawScore: number; readonly reason: string };

// 覆盖代数(解析 / 降级 / 聚合)住在 coverage.ts;类型经这里进聚合 facade(src/types.ts)。
export type {
  EvidenceCoverageChannel,
  ResolvedEvidenceCoverage,
  ResolvedEvidenceCoverageEntry,
  ResolvedEvidenceCoverageStatus,
} from "./coverage.ts";

/** One Assertion that made an Attempt fail or error, projected from its sealed entry. */
export interface FailedAssertion {
  /** Author label, falling back to a description of the criterion. */
  readonly title: string;
  /** What the check did, when that says more than the title. */
  readonly matcher: string | undefined;
  readonly expected: string | undefined;
  readonly received: string | undefined;
  /** The Agent error reported in the same Attempt. */
  readonly reason: string | undefined;
  /** Where the Eval declared the Assertion; reused results do not carry it. */
  readonly location: SourceLoc | undefined;
}

/** The first Assertion that made an Attempt fail or error, ready for one feedback line. */
export interface PrimaryFactSummary {
  title: string;
  matcher: string | undefined;
  expected: string | undefined;
  received: string | undefined;
  reason: string | undefined;
  /** Further failing Assertions after this one. */
  additionalFailures: number;
}

/** Reports script success and captured output for an assertion; nonempty output alone does not establish success. */
export interface ScriptResult {
  success: boolean;
  output: string;
}

// ── agent 归因增量(见 docs/feature/record/architecture.md「diff.json」与
//    docs/feature/sandbox/architecture/README.md「变更归因:send 窗口与分类账」)──

/** diff.json 的落盘形状:按时序的窗口数组(逐窗口 delta 序列,不做跨窗口压缩)。 */
export type DiffArtifact = DiffWindow[];

export interface DiffWindow {
  /** send 窗口标签,与时间树 turn 节点、--execution 轮次同源(如 "turn2" 或 "session2/turn1")。 */
  window: string;
  /** 该窗口内 agent 改动的文件;窗口内没有 workspace 变化时窗口仍落一条、changes 为空对象。 */
  changes: globalThis.Record<string, WindowChange>;
}

/** Record JSON boundary: omitted before/after/elision keys are part of the persisted diff format. */
export interface WindowChange {
  status: "added" | "modified" | "deleted";
  /** 窗口开始时的内容;added 无此字段;内容被省略(elided)时也缺席。 */
  before?: string;
  /** 窗口结束时的内容;deleted 无此字段;内容被省略(elided)时也缺席。 */
  after?: string;
  /**
   * 内容不内联、只记字节数的条目:二进制文件,或超过单文件阈值(1 MiB)的文本。
   * 存在时 before / after 缺席,status 与字节数照常记录。
   */
  elided?: { reason: "binary" | "oversized-text"; beforeBytes?: number; afterBytes?: number };
}

/** 读取面在窗口序列之上派生的文件级视图(派生物可随时重算,不落盘)。 */
export interface DiffFileSummary {
  /** 净效果:首个触及窗口的起点 vs 最后触及窗口的终点;"none" = 动过但净无变化(创建又删除、改回原样)。 */
  net: "added" | "modified" | "deleted" | "none";
  /** 触及该文件的窗口标签,按时序。 */
  windows: string[];
  /** 内容被省略的文件带省略原因;省略语义单源在 WindowChange.elided。 */
  elided: "binary" | "oversized-text" | undefined;
}

/** agent 归因 diff 的消费视图:窗口序列(落盘事实)+ 派生的文件级摘要与终态读取。 */
export interface DiffData {
  /** 落盘事实,原样。 */
  windows: DiffWindow[];
  /** 派生:每个被 agent 触及的文件一条。 */
  files: globalThis.Record<string, DiffFileSummary>;
  /** 该文件最后一个触及窗口结束时的内容;净删除或从未触及返回 undefined。t.sandbox.diff.get 同一语义。 */
  get(path: string): string | undefined;
}

export type { Verdict } from "../shared/types.ts";

/** Frozen, credential-free pair identity consumed identically by planning and execution. */
export type ResolvedJudgeConfig = JudgeProviderIdentity;
