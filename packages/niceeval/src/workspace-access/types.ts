// Attempt-scope workspace access evidence public & internal domain types.

/** Non-empty immutable array tuple used for closed workspace access action, outcome, and limitation lists. */
export type NonEmptyReadonlyArray<T> = readonly [T, ...T[]];

/** Eval-level collection requirement: `"required"` fails the Attempt on incomplete evidence; `"best-effort"` uses three-valued evaluation. */
export type WorkspaceAccessCollectionMode = "required" | "best-effort";

/** Eval declaration requesting Attempt-scope workspace access evidence collection for a Sandbox Eval. */
export interface WorkspaceAccessRequirement {
  readonly collection: WorkspaceAccessCollectionMode;
}

/** Read-only dry-plan projection showing the declared workspace access collection mode, scope, and settlement phase. */
export interface WorkspaceAccessPlan {
  readonly collection: WorkspaceAccessCollectionMode;
  readonly scope: "agent-workspace";
  readonly phase: "post-run";
}

/** Canonical POSIX path relative to the fixed workspace root after symlink resolution, without `.`, `..`, backslashes, or control characters. */
export type WorkspaceRelativePath = string;

/** Attempt-local unique identifier for one attributed workspace access operation. */
export type WorkspaceAccessOperationId = string;

export const WORKSPACE_ACCESS_ACTIONS = [
  "read",
  "write",
  "create",
  "delete",
  "rename",
  "execute",
  "list",
  "metadata",
] as const;

/** Eight distinct logical workspace filesystem actions; `list` and `metadata` never fold into `read`. */
export type WorkspaceAccessAction = (typeof WORKSPACE_ACCESS_ACTIONS)[number];
export type WorkspaceAccessNonRenameAction = Exclude<WorkspaceAccessAction, "rename">;

export const WORKSPACE_ACCESS_OUTCOMES = ["succeeded", "denied", "failed"] as const;

/** Outcome of an attributed workspace filesystem operation. */
export type WorkspaceAccessOutcome = (typeof WORKSPACE_ACCESS_OUTCOMES)[number];

/** Matches either a single canonical workspace-relative path (`exact`) or a directory and all descendants (`subtree`). */
export type WorkspacePathSelector =
  | {
      readonly kind: "exact";
      readonly path: WorkspaceRelativePath;
    }
  | {
      readonly kind: "subtree";
      readonly path: WorkspaceRelativePath;
    };

/** Closed endpoint selector for rename operations: source only (`from`), destination only (`to`), or both endpoints (`both`). */
export type WorkspaceRenameEndpointMatch =
  | {
      readonly endpoint: "from";
      readonly from: WorkspacePathSelector;
    }
  | {
      readonly endpoint: "to";
      readonly to: WorkspacePathSelector;
    }
  | {
      readonly endpoint: "both";
      readonly from: WorkspacePathSelector;
      readonly to: WorkspacePathSelector;
    };

/** Matcher passed to `t.sandbox.accessedWorkspace` and `t.sandbox.didNotAccessWorkspace`. */
export type WorkspaceAccessMatch =
  | {
      readonly actions: NonEmptyReadonlyArray<WorkspaceAccessNonRenameAction>;
      readonly path: WorkspacePathSelector;
      readonly outcomes?: NonEmptyReadonlyArray<WorkspaceAccessOutcome> | undefined;
    }
  | ({
      readonly actions: readonly ["rename"];
      readonly outcomes?: NonEmptyReadonlyArray<WorkspaceAccessOutcome> | undefined;
    } & WorkspaceRenameEndpointMatch);

/** One normalized, attributed Agent workspace filesystem operation sealed into Attempt evidence. */
export type WorkspaceAccessOperation =
  | {
      readonly operationId: WorkspaceAccessOperationId;
      readonly action: WorkspaceAccessNonRenameAction;
      readonly outcome: WorkspaceAccessOutcome;
      readonly path: WorkspaceRelativePath;
    }
  | {
      readonly operationId: WorkspaceAccessOperationId;
      readonly action: "rename";
      readonly outcome: WorkspaceAccessOutcome;
      readonly from: WorkspaceRelativePath;
      readonly to: WorkspaceRelativePath;
    };

export const WORKSPACE_ACCESS_PARTIAL_LIMITATIONS = [
  "path-unresolved",
  "attribution-uncertain",
  "stream-lost",
  "stream-truncated",
  "collector-capacity-exhausted",
  "producer-interrupted",
] as const;

/** Closed set of limitation codes explaining why a sealed workspace access collection is partial. */
export type WorkspaceAccessPartialLimitation = (typeof WORKSPACE_ACCESS_PARTIAL_LIMITATIONS)[number];

export const WORKSPACE_ACCESS_UNAVAILABLE_REASONS = [
  "provider-unsupported",
  "collector-start-failed",
  "stream-lost-before-first-operation",
  "producer-interrupted-before-first-operation",
] as const;

/** Closed set of reason codes explaining why no workspace access evidence could be collected. */
export type WorkspaceAccessUnavailableReason = (typeof WORKSPACE_ACCESS_UNAVAILABLE_REASONS)[number];

/** Sealed Attempt-scope workspace access evidence collection (`complete`, `partial`, or `unavailable`). */
export type WorkspaceAccessCollection =
  | {
      readonly state: "complete";
      readonly operations: readonly WorkspaceAccessOperation[];
    }
  | {
      readonly state: "partial";
      readonly operations: readonly WorkspaceAccessOperation[];
      readonly limitations: NonEmptyReadonlyArray<WorkspaceAccessPartialLimitation>;
    }
  | {
      readonly state: "unavailable";
      readonly reason: WorkspaceAccessUnavailableReason;
    };

/** Bounded evidence attached to a sealed `accessedWorkspace` or `didNotAccessWorkspace` Assertion entry. */
export interface WorkspaceAccessAssertionEvidence {
  readonly collection: WorkspaceAccessCollection;
  readonly witness?: WorkspaceAccessOperation | undefined;
}

export type WorkspaceAccessAssertionPolarity = "accessed" | "did-not-access";

/** Internal proof that an attributed Agent operation resolved outside the canonical workspace root. */
export interface WorkspaceAccessPathEscape {
  readonly action: WorkspaceAccessAction;
  readonly endpoint?: "path" | "from" | "to" | undefined;
}

/** Sealed collector output handed from a Sandbox Provider backend to the Runner at Agent teardown. */
export interface WorkspaceAccessCollectorSeal {
  readonly collection: WorkspaceAccessCollection;
  readonly pathEscape?: WorkspaceAccessPathEscape | undefined;
}

/** Attempt-local collector session owned by one dispatched Attempt on a Sandbox. */
export interface WorkspaceAccessCollectorSession {
  /** Returns a Sandbox facade scoped to the Agent runtime so only Agent/child ops are attributed. */
  readonly agentSandbox?: import("../sandbox/types.ts").Sandbox | undefined;
  /** Called right before an Agent send/respond window begins. */
  beginAgentWindow?(): Promise<void> | void;
  /** Called right after an Agent send/respond window ends. */
  endAgentWindow?(): Promise<void> | void;
  /** Stops collection after Agent teardown and returns bounded, sealed evidence. */
  seal(): Promise<WorkspaceAccessCollectorSeal>;
}

/** Provider-internal factory creating one isolated collector session per Attempt. */
export interface WorkspaceAccessCollectorStartInput {
  readonly attemptId: string;
  readonly workdir: string;
  readonly sandbox: import("../sandbox/types.ts").Sandbox;
}

export type WorkspaceAccessCollectorFactory = (
  input: WorkspaceAccessCollectorStartInput,
) => Promise<WorkspaceAccessCollectorSession>;
