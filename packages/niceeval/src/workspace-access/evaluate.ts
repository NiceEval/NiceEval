import type {
  NonEmptyReadonlyArray,
  WorkspaceAccessAssertionEvidence,
  WorkspaceAccessAssertionPolarity,
  WorkspaceAccessCollection,
  WorkspaceAccessMatch,
  WorkspaceAccessOperation,
  WorkspaceAccessPartialLimitation,
  WorkspacePathSelector,
  WorkspaceRelativePath,
} from "./types.ts";
import { validateWorkspaceAccessOperation } from "./validation.ts";

export const DEFAULT_MAX_WORKSPACE_ACCESS_OPERATIONS = 10_000;
export const DEFAULT_MAX_WORKSPACE_ACCESS_PATH_LENGTH = 4_096;

export interface WorkspaceAccessEvaluationOutcome {
  readonly status: "matched" | "mismatched" | "unavailable";
  readonly evidence: WorkspaceAccessAssertionEvidence;
}

export function pathMatchesSelector(path: WorkspaceRelativePath, selector: WorkspacePathSelector): boolean {
  if (selector.kind === "exact") {
    return path === selector.path;
  }
  return path === selector.path || path.startsWith(`${selector.path}/`);
}

export function operationMatchesWorkspaceAccess(
  operation: WorkspaceAccessOperation,
  match: WorkspaceAccessMatch,
): boolean {
  if (match.outcomes !== undefined && !match.outcomes.includes(operation.outcome)) {
    return false;
  }
  if ("endpoint" in match) {
    if (operation.action !== "rename") return false;
    if (match.endpoint === "from") {
      return pathMatchesSelector(operation.from, match.from);
    }
    if (match.endpoint === "to") {
      return pathMatchesSelector(operation.to, match.to);
    }
    return pathMatchesSelector(operation.from, match.from) && pathMatchesSelector(operation.to, match.to);
  }
  if (operation.action === "rename") return false;
  if (!(match.actions as readonly string[]).includes(operation.action)) {
    return false;
  }
  return pathMatchesSelector(operation.path, match.path);
}

/**
 * Three-valued evaluator for `accessedWorkspace` and `didNotAccessWorkspace`.
 *
 * - Known witness hit -> accessedWorkspace: matched, didNotAccessWorkspace: mismatched
 * - Complete collection & no hit -> accessedWorkspace: mismatched, didNotAccessWorkspace: matched
 * - Partial / unavailable & no decisive witness -> unavailable
 */
export function evaluateWorkspaceAccessAssertion(
  polarity: WorkspaceAccessAssertionPolarity,
  match: WorkspaceAccessMatch,
  collection: WorkspaceAccessCollection,
): WorkspaceAccessEvaluationOutcome {
  const operations = collection.state === "unavailable" ? [] : collection.operations;
  const witness = operations.find((op) => operationMatchesWorkspaceAccess(op, match));
  const evidence: WorkspaceAccessAssertionEvidence =
    witness === undefined ? Object.freeze({ collection }) : Object.freeze({ collection, witness });

  if (witness !== undefined) {
    return {
      status: polarity === "accessed" ? "matched" : "mismatched",
      evidence,
    };
  }
  if (collection.state === "complete") {
    return {
      status: polarity === "accessed" ? "mismatched" : "matched",
      evidence,
    };
  }
  return {
    status: "unavailable",
    evidence,
  };
}

export interface SealWorkspaceAccessLimits {
  readonly maxOperations?: number | undefined;
  readonly maxPathLength?: number | undefined;
}

/**
 * Seals collected operations into a bounded WorkspaceAccessCollection.
 * If operation count or single path length hits bounds, flips to `partial` with the corresponding limitation;
 * never discards a limitation to fabricate `complete`.
 */
export function sealWorkspaceAccessOperations(input: {
  readonly operations: readonly WorkspaceAccessOperation[];
  readonly limitations?: readonly WorkspaceAccessPartialLimitation[] | undefined;
  readonly limits?: SealWorkspaceAccessLimits | undefined;
}): WorkspaceAccessCollection {
  const maxOperations = input.limits?.maxOperations ?? DEFAULT_MAX_WORKSPACE_ACCESS_OPERATIONS;
  const maxPathLength = input.limits?.maxPathLength ?? DEFAULT_MAX_WORKSPACE_ACCESS_PATH_LENGTH;
  const limitations = new Set<WorkspaceAccessPartialLimitation>(input.limitations ?? []);
  const kept: WorkspaceAccessOperation[] = [];
  const seenIds = new Set<string>();

  for (const rawOp of input.operations) {
    if (kept.length >= maxOperations) {
      limitations.add("collector-capacity-exhausted");
      break;
    }
    const op = validateWorkspaceAccessOperation(rawOp);
    if (seenIds.has(op.operationId)) {
      throw new TypeError(`Duplicate workspace access operationId ${JSON.stringify(op.operationId)}`);
    }
    const tooLong =
      op.action === "rename"
        ? op.from.length > maxPathLength || op.to.length > maxPathLength
        : op.path.length > maxPathLength;
    if (tooLong) {
      limitations.add("stream-truncated");
      continue;
    }
    seenIds.add(op.operationId);
    kept.push(op);
  }

  if (limitations.size > 0) {
    return Object.freeze({
      state: "partial" as const,
      operations: Object.freeze(kept),
      limitations: Object.freeze([
        ...limitations,
      ]) as unknown as NonEmptyReadonlyArray<WorkspaceAccessPartialLimitation>,
    });
  }
  return Object.freeze({
    state: "complete" as const,
    operations: Object.freeze(kept),
  });
}

export function formatWorkspaceAccessMatchSummary(match: WorkspaceAccessMatch): string {
  const actions = match.actions.join("/");
  const outcomes = match.outcomes === undefined ? "" : ` (${match.outcomes.join("/")})`;
  if ("endpoint" in match) {
    if (match.endpoint === "from") {
      return `rename from ${match.from.kind} ${match.from.path}${outcomes}`;
    }
    if (match.endpoint === "to") {
      return `rename to ${match.to.kind} ${match.to.path}${outcomes}`;
    }
    return `rename ${match.from.kind} ${match.from.path} -> ${match.to.kind} ${match.to.path}${outcomes}`;
  }
  return `${actions} ${match.path.kind} ${match.path.path}${outcomes}`;
}
