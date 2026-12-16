export {
  WORKSPACE_ACCESS_ACTIONS,
  WORKSPACE_ACCESS_OUTCOMES,
  WORKSPACE_ACCESS_PARTIAL_LIMITATIONS,
  WORKSPACE_ACCESS_UNAVAILABLE_REASONS,
  type NonEmptyReadonlyArray,
  type WorkspaceAccessAction,
  type WorkspaceAccessAssertionEvidence,
  type WorkspaceAccessAssertionPolarity,
  type WorkspaceAccessCollection,
  type WorkspaceAccessCollectionMode,
  type WorkspaceAccessCollectorFactory,
  type WorkspaceAccessCollectorSeal,
  type WorkspaceAccessCollectorSession,
  type WorkspaceAccessCollectorStartInput,
  type WorkspaceAccessMatch,
  type WorkspaceAccessNonRenameAction,
  type WorkspaceAccessOperation,
  type WorkspaceAccessOperationId,
  type WorkspaceAccessOutcome,
  type WorkspaceAccessPartialLimitation,
  type WorkspaceAccessPathEscape,
  type WorkspaceAccessPlan,
  type WorkspaceAccessRequirement,
  type WorkspaceAccessUnavailableReason,
  type WorkspacePathSelector,
  type WorkspaceRelativePath,
  type WorkspaceRenameEndpointMatch,
} from "./types.ts";

export {
  assertWorkspaceRelativePath,
  isWorkspaceAccessAction,
  normalizeWorkspaceAccessRequirement,
  validateWorkspaceAccessCollection,
  validateWorkspaceAccessMatch,
  validateWorkspaceAccessOperation,
  validateWorkspacePathSelector,
} from "./validation.ts";

export {
  normalizeObservedWorkspacePath,
  type NormalizedObservedWorkspacePath,
  type RealpathResolver,
} from "./path-normalization.ts";

export {
  DEFAULT_MAX_WORKSPACE_ACCESS_OPERATIONS,
  DEFAULT_MAX_WORKSPACE_ACCESS_PATH_LENGTH,
  evaluateWorkspaceAccessAssertion,
  formatWorkspaceAccessMatchSummary,
  operationMatchesWorkspaceAccess,
  pathMatchesSelector,
  sealWorkspaceAccessOperations,
  type SealWorkspaceAccessLimits,
  type WorkspaceAccessEvaluationOutcome,
} from "./evaluate.ts";

export { inspectEvalSourceWorkspaceAccess, type WorkspaceAccessStaticIssue } from "./static-check.ts";

export {
  foldParsedStraceEvents,
  LINUX_STRACE_TRACE_EXPR,
  linuxStraceWorkspaceAccessCollectorFactory,
  parseLinuxStraceOutput,
  type ParsedStraceEvent,
} from "./linux-strace-collector.ts";
