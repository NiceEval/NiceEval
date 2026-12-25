import { Effect } from "effect";
import type { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { acquireCaseLockEffect } from "../../runner/lock.ts";
import { currentProcessOwnerIdentity } from "../../runner/node-process-identity.ts";
import type { ClaimExecutionRequest, CoordinationHostSDK, ExecutionClaim } from "./types.ts";

/**
 * Compose the existing case-lock primitive into one named Coordination operation.
 * The underlying algorithm remains the single source of truth; this facade only
 * gives its lifecycle a host name.
 */
export function claimExecution(
  request: ClaimExecutionRequest,
): Effect.Effect<ExecutionClaim, unknown, ProjectStateDatabase> {
  return Effect.suspend(() =>
    acquireCaseLockEffect(
      request.projectDatabaseRoot,
      request.experimentId,
      request.evalId,
      request.identity ?? currentProcessOwnerIdentity(),
      {
        signal: request.signal,
        pollIntervalMs: undefined,
        heartbeatIntervalMs: undefined,
        onWaitStart: request.onCaseWait,
      },
    ).pipe(
      Effect.map((caseResult) => ({
        caseClaim: caseResult.claim,
        caseTakenOver: caseResult.takenOver,
        release: caseResult.claim.release,
      })),
    ),
  );
}

/** The host facade exposes names, not a generic lock primitive. */
export const coordinationHost: CoordinationHostSDK = Object.freeze({ claimExecution });
