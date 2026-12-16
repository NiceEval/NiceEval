import {
  WORKSPACE_ACCESS_ACTIONS,
  WORKSPACE_ACCESS_OUTCOMES,
  WORKSPACE_ACCESS_PARTIAL_LIMITATIONS,
  WORKSPACE_ACCESS_UNAVAILABLE_REASONS,
  type NonEmptyReadonlyArray,
  type WorkspaceAccessAction,
  type WorkspaceAccessCollection,
  type WorkspaceAccessCollectionMode,
  type WorkspaceAccessMatch,
  type WorkspaceAccessNonRenameAction,
  type WorkspaceAccessOperation,
  type WorkspaceAccessOutcome,
  type WorkspaceAccessPartialLimitation,
  type WorkspaceAccessRequirement,
  type WorkspaceAccessUnavailableReason,
  type WorkspacePathSelector,
  type WorkspaceRelativePath,
} from "./types.ts";

const CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const ACTION_SET = new Set<string>(WORKSPACE_ACCESS_ACTIONS);
const NON_RENAME_ACTION_SET = new Set<string>(WORKSPACE_ACCESS_ACTIONS.filter((a) => a !== "rename"));
const OUTCOME_SET = new Set<string>(WORKSPACE_ACCESS_OUTCOMES);
const LIMITATION_SET = new Set<string>(WORKSPACE_ACCESS_PARTIAL_LIMITATIONS);
const UNAVAILABLE_REASON_SET = new Set<string>(WORKSPACE_ACCESS_UNAVAILABLE_REASONS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowedSet.has(key)) {
      throw new TypeError(`${label} has unknown property ${JSON.stringify(String(key))}`);
    }
  }
}

export function normalizeWorkspaceAccessRequirement(
  value: unknown,
  label = "workspaceAccess",
): WorkspaceAccessRequirement {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object with { collection: "required" | "best-effort" }`);
  }
  assertOnlyKeys(value, ["collection"], label);
  const collection = value.collection;
  if (collection !== "required" && collection !== "best-effort") {
    throw new TypeError(`${label}.collection must be "required" or "best-effort"`);
  }
  return Object.freeze({ collection: collection as WorkspaceAccessCollectionMode });
}

/**
 * Validates a canonical WorkspaceRelativePath:
 * non-empty POSIX relative path without leading/trailing slash, empty segments, `.`, `..`, backslashes, or control characters.
 */
export function assertWorkspaceRelativePath(value: unknown, label = "path"): WorkspaceRelativePath {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty workspace-relative POSIX path`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new TypeError(`${label} must not contain control characters`);
  }
  if (value.includes("\\")) {
    throw new TypeError(`${label} must use POSIX '/' separators without backslashes`);
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    throw new TypeError(`${label} must be relative without leading or trailing '/'`);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new TypeError(`${label} must not contain empty, '.', or '..' path segments`);
    }
  }
  return value;
}

export function validateWorkspacePathSelector(value: unknown, label = "selector"): WorkspacePathSelector {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object with { kind: "exact" | "subtree", path }`);
  }
  assertOnlyKeys(value, ["kind", "path"], label);
  const kind = value.kind;
  if (kind !== "exact" && kind !== "subtree") {
    throw new TypeError(`${label}.kind must be "exact" or "subtree"`);
  }
  const path = assertWorkspaceRelativePath(value.path, `${label}.path`);
  return Object.freeze({ kind, path });
}

function validateOutcomes(value: unknown, label: string): NonEmptyReadonlyArray<WorkspaceAccessOutcome> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label}.outcomes must be a non-empty array when provided`);
  }
  const seen = new Set<string>();
  const normalized: WorkspaceAccessOutcome[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string" || !OUTCOME_SET.has(item)) {
      throw new TypeError(`${label}.outcomes[${i}] must be one of "succeeded", "denied", "failed"`);
    }
    if (seen.has(item)) {
      throw new TypeError(`${label}.outcomes contains duplicate outcome ${JSON.stringify(item)}`);
    }
    seen.add(item);
    normalized.push(item as WorkspaceAccessOutcome);
  }
  return Object.freeze(normalized) as unknown as NonEmptyReadonlyArray<WorkspaceAccessOutcome>;
}

export function validateWorkspaceAccessMatch(value: unknown, label = "match"): WorkspaceAccessMatch {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const actions = value.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new TypeError(`${label}.actions must be a non-empty array of workspace access actions`);
  }
  const seenActions = new Set<string>();
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    if (typeof action !== "string" || !ACTION_SET.has(action)) {
      throw new TypeError(`${label}.actions[${i}] is not a valid WorkspaceAccessAction`);
    }
    if (seenActions.has(action)) {
      throw new TypeError(`${label}.actions contains duplicate action ${JSON.stringify(action)}`);
    }
    seenActions.add(action);
  }

  const outcomes = validateOutcomes(value.outcomes, label);

  if (seenActions.has("rename")) {
    if (actions.length !== 1) {
      throw new TypeError(`${label}.actions must be ["rename"] alone when matching rename operations`);
    }
    const endpoint = value.endpoint;
    if (endpoint === "from") {
      assertOnlyKeys(value, ["actions", "outcomes", "endpoint", "from"], label);
      return Object.freeze({
        actions: Object.freeze(["rename"] as const),
        ...(outcomes === undefined ? {} : { outcomes }),
        endpoint: "from" as const,
        from: validateWorkspacePathSelector(value.from, `${label}.from`),
      });
    }
    if (endpoint === "to") {
      assertOnlyKeys(value, ["actions", "outcomes", "endpoint", "to"], label);
      return Object.freeze({
        actions: Object.freeze(["rename"] as const),
        ...(outcomes === undefined ? {} : { outcomes }),
        endpoint: "to" as const,
        to: validateWorkspacePathSelector(value.to, `${label}.to`),
      });
    }
    if (endpoint === "both") {
      assertOnlyKeys(value, ["actions", "outcomes", "endpoint", "from", "to"], label);
      return Object.freeze({
        actions: Object.freeze(["rename"] as const),
        ...(outcomes === undefined ? {} : { outcomes }),
        endpoint: "both" as const,
        from: validateWorkspacePathSelector(value.from, `${label}.from`),
        to: validateWorkspacePathSelector(value.to, `${label}.to`),
      });
    }
    throw new TypeError(`${label}.endpoint must be "from", "to", or "both" for rename match`);
  }

  for (const action of actions) {
    if (!NON_RENAME_ACTION_SET.has(action)) {
      throw new TypeError(`${label}.actions contains invalid non-rename action ${JSON.stringify(action)}`);
    }
  }
  assertOnlyKeys(value, ["actions", "path", "outcomes"], label);
  const path = validateWorkspacePathSelector(value.path, `${label}.path`);
  return Object.freeze({
    actions: Object.freeze([...actions]) as unknown as NonEmptyReadonlyArray<WorkspaceAccessNonRenameAction>,
    path,
    ...(outcomes === undefined ? {} : { outcomes }),
  });
}

export function validateWorkspaceAccessOperation(value: unknown, label = "operation"): WorkspaceAccessOperation {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const operationId = value.operationId;
  if (typeof operationId !== "string" || operationId.length === 0 || CONTROL_CHAR_PATTERN.test(operationId)) {
    throw new TypeError(`${label}.operationId must be a non-empty control-free string`);
  }
  const outcome = value.outcome;
  if (typeof outcome !== "string" || !OUTCOME_SET.has(outcome)) {
    throw new TypeError(`${label}.outcome must be "succeeded", "denied", or "failed"`);
  }
  const action = value.action;
  if (action === "rename") {
    assertOnlyKeys(value, ["operationId", "action", "outcome", "from", "to"], label);
    return Object.freeze({
      operationId,
      action: "rename" as const,
      outcome: outcome as WorkspaceAccessOutcome,
      from: assertWorkspaceRelativePath(value.from, `${label}.from`),
      to: assertWorkspaceRelativePath(value.to, `${label}.to`),
    });
  }
  if (typeof action !== "string" || !NON_RENAME_ACTION_SET.has(action)) {
    throw new TypeError(`${label}.action is not a valid WorkspaceAccessAction`);
  }
  assertOnlyKeys(value, ["operationId", "action", "outcome", "path"], label);
  return Object.freeze({
    operationId,
    action: action as WorkspaceAccessNonRenameAction,
    outcome: outcome as WorkspaceAccessOutcome,
    path: assertWorkspaceRelativePath(value.path, `${label}.path`),
  });
}

export function validateWorkspaceAccessCollection(value: unknown, label = "collection"): WorkspaceAccessCollection {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const state = value.state;
  if (state === "unavailable") {
    assertOnlyKeys(value, ["state", "reason"], label);
    const reason = value.reason;
    if (typeof reason !== "string" || !UNAVAILABLE_REASON_SET.has(reason)) {
      throw new TypeError(`${label}.reason is not a valid WorkspaceAccessUnavailableReason`);
    }
    return Object.freeze({
      state: "unavailable" as const,
      reason: reason as WorkspaceAccessUnavailableReason,
    });
  }
  if (state === "complete" || state === "partial") {
    const allowed = state === "complete" ? ["state", "operations"] : ["state", "operations", "limitations"];
    assertOnlyKeys(value, allowed, label);
    if (!Array.isArray(value.operations)) {
      throw new TypeError(`${label}.operations must be an array`);
    }
    const seenIds = new Set<string>();
    const operations = value.operations.map((op, index) => {
      const validated = validateWorkspaceAccessOperation(op, `${label}.operations[${index}]`);
      if (seenIds.has(validated.operationId)) {
        throw new TypeError(
          `${label}.operations contains duplicate operationId ${JSON.stringify(validated.operationId)}`,
        );
      }
      seenIds.add(validated.operationId);
      return validated;
    });
    if (state === "complete") {
      return Object.freeze({
        state: "complete" as const,
        operations: Object.freeze(operations),
      });
    }
    if (!Array.isArray(value.limitations) || value.limitations.length === 0) {
      throw new TypeError(`${label}.limitations must be a non-empty array for partial collection`);
    }
    const seenLimitations = new Set<string>();
    const limitations: WorkspaceAccessPartialLimitation[] = [];
    for (let i = 0; i < value.limitations.length; i++) {
      const item = value.limitations[i];
      if (typeof item !== "string" || !LIMITATION_SET.has(item)) {
        throw new TypeError(`${label}.limitations[${i}] is not a valid WorkspaceAccessPartialLimitation`);
      }
      if (!seenLimitations.has(item)) {
        seenLimitations.add(item);
        limitations.push(item as WorkspaceAccessPartialLimitation);
      }
    }
    return Object.freeze({
      state: "partial" as const,
      operations: Object.freeze(operations),
      limitations: Object.freeze(limitations) as unknown as NonEmptyReadonlyArray<WorkspaceAccessPartialLimitation>,
    });
  }
  throw new TypeError(`${label}.state must be "complete", "partial", or "unavailable"`);
}

export function isWorkspaceAccessAction(value: unknown): value is WorkspaceAccessAction {
  return typeof value === "string" && ACTION_SET.has(value);
}
