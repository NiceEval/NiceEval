// niceeval/expect：只导出纯 Match factories。Fact、verdict 与 score use 由 context 负责。

export { defineGrade, defineJudge } from "../assertions/judge.ts";
export { defineJudgeAgent } from "../assertions/agent-judge-definition.ts";
export type {
  JudgeAgent,
  JudgeAgentDefinition,
  JudgeAgentReview,
  JudgeAgentTarget,
} from "../assertions/agent-judge-definition.ts";
export type { JudgeAgentSessionOptions } from "../assertions/api.ts";
export type {
  AnchorGradeOptions,
  ChecklistGradeOptions,
  GradeAnchor,
  GradeAnchorScale,
  GradeAnchorsInput,
  GradeChecklist,
  GradeCriterion,
  GradeOptions,
  JudgeDefinition,
  JudgeOptions,
} from "../assertions/judge.ts";

export {
  and,
  atLeast,
  atMost,
  between,
  commandMatch,
  commandSucceeded,
  countWhere,
  defineScoreMatch,
  equals,
  eventMatch,
  every,
  filterWhere,
  greaterThan,
  hasLength,
  includes,
  inOrder,
  isDefined,
  jsonMatch,
  jsonMentionsAnyPath,
  lessThan,
  matches,
  mapEach,
  mapValue,
  nonEmpty,
  not,
  or,
  pattern,
  satisfies,
  some,
  toolMatch,
} from "../assertions/match.ts";

export type {
  BooleanMatch,
  CollectionMatch,
  CollectionValue,
  CommandMatchOptions,
  EventMatch,
  EventOccurrenceMatch,
  EventOccurrenceQuantifiers,
  EventOccurrenceView,
  EventSequenceMatch,
  EventUpperBoundOccurrenceMatch,
  EventOptionsByType,
  LogicalCommandOccurrence,
  ManagedToolCalls,
  ManagedEventOccurrences,
  Match,
  MatchDomain,
  NumericComparisonMatch,
  TextMatchOptions,
  ToolMatch,
  ToolOccurrenceMatch,
  ToolSequenceMatch,
  ToolUpperBoundOccurrenceMatch,
  ToolMatchOptions,
  ToolOccurrenceQuantifiers,
  ToolOccurrenceView,
  ToolStatus,
  ValueMatch,
  ManagedScoreMatchOptions,
  ScoreMatch,
  ScoreMatchContext,
  ScoreMatchLlmFailure,
  ScoreMatchResult,
  ScoreMatchAnchor,
} from "../assertions/match.ts";

export { factuality, faithfulness, instructionFollowing, pairwisePreference } from "../assertions/judge-presets.ts";
export type {
  JudgePresetOptions,
  FactualityMaterial,
  FaithfulnessMaterial,
  InstructionFollowingMaterial,
  PairwisePreferenceMaterial,
} from "../assertions/judge-presets.ts";

export { defineMaterialMatch, defineContextMatch } from "../assertions/context-match.ts";
export type {
  MaterialMatch,
  ContextBooleanMatch,
  ContextScoreMatch,
  MatchContext,
  ReadonlyMaterial,
  MatchFact,
  MaterialCollection,
  MaterialItem,
  MaterialCaptureBudget,
  FactCaptureBudget,
} from "../assertions/context-match.ts";

export type { NumericMaterial } from "../assertions/match.ts";
export { measured, quantile } from "../assertions/measurements.ts";
export type { QuantileMethod, QuantileMaterial } from "../assertions/measurements.ts";

export type { EvalUsage, EvalCacheRead } from "../o11y/eval-usage.ts";
export type { CacheReadReport, CacheReadSummary } from "../o11y/cache-read.ts";

export type { AgentMatchContext } from "../context/assert-first.ts";

export { ms, seconds, tokens, usd, ratio, count, bytes } from "../assertions/quantity.ts";
export type { Quantity, Unit } from "../assertions/quantity.ts";
