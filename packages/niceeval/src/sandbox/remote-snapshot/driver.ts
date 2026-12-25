// @concord-file
// @concord-implements docs/feature/sandbox/architecture/remote-snapshot-cache.md
import { Schema, type Effect, type Scope } from "effect";
import type { JsonValue } from "../../shared/types.ts";
import type { BeforeCacheKeyScope, BeforeCacheUnsupportedCode } from "../backend.ts";
import type { MaterializedSandboxCase } from "../case-types.ts";
import type { BuildKey } from "../identity.ts";
import type { SandboxRuntimeMaterializeContext } from "../runtime.ts";

/** Provider failures carry no raw response text or credential values. */
export class BeforeCacheSnapshotError extends Schema.TaggedError<BeforeCacheSnapshotError>()(
  "BeforeCacheSnapshotError",
  {
    operation: Schema.String,
    reason: Schema.String,
    snapshotAbsent: Schema.optionalKey(Schema.Literal(true)),
    causes: Schema.optionalKey(Schema.Array(Schema.Struct({ code: Schema.String, summary: Schema.String }))),
  },
) {}

export interface BeforeCacheSnapshotTarget {
  readonly _tag: "Resolved";
  readonly executionDomainId: string;
  readonly baseIdentity: string;
  readonly baseReference: string;
  readonly keyScope: BeforeCacheKeyScope;
}

export interface BeforeCacheIneligible {
  readonly _tag: "Ineligible";
  readonly code: BeforeCacheUnsupportedCode;
  readonly reason: string;
}

export type BeforeCacheSnapshotCreated =
  | { readonly _tag: "Ready"; readonly snapshotId: string }
  | { readonly _tag: "Rejected"; readonly reason: string };

export type BeforeCacheSnapshotFound =
  | { readonly _tag: "Ready"; readonly snapshotId: string }
  | { readonly _tag: "Failed"; readonly snapshotId: string }
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Absent" };

/** `in-use`: the Provider refused because something outside the ledger uses the snapshot. The entry stays registered. */
export type BeforeCacheSnapshotDeletion = "deleted" | "absent" | "in-use";

export interface BeforeCacheSnapshotMetadata {
  readonly description?: string;
}

/** Snapshot primitives only: the module binding owns Provider identity. */
export interface BeforeCacheSnapshotDriver<Plan> {
  readonly preserves: {
    readonly disks: readonly string[];
    readonly memory: boolean;
  };
  readonly sourceUsableAfterSnapshot: boolean;
  /** Minimum age of a request before a name lookup can settle it as absent. */
  readonly snapshotSettleMs: number;
  /** Plans in different groups never share a Base, so one slow Base does not hold back the others. */
  readonly baseGroup?: (plan: Plan) => string;
  readonly resolveBase: (
    plan: Plan,
    /** Finished builds of this plan. */
    builds: ReadonlyMap<BuildKey, JsonValue>,
  ) => Effect.Effect<BeforeCacheSnapshotTarget | BeforeCacheIneligible, BeforeCacheSnapshotError>;
  readonly createFromSnapshot: (
    plan: Plan,
    snapshotId: string,
    context: SandboxRuntimeMaterializeContext,
  ) => Effect.Effect<MaterializedSandboxCase, BeforeCacheSnapshotError, Scope.Scope>;
  readonly createSnapshot: (
    plan: Plan,
    source: MaterializedSandboxCase,
    name: string,
    metadata?: BeforeCacheSnapshotMetadata,
  ) => Effect.Effect<BeforeCacheSnapshotCreated, BeforeCacheSnapshotError>;
  readonly findSnapshot: (
    plan: Plan,
    name: string,
  ) => Effect.Effect<BeforeCacheSnapshotFound, BeforeCacheSnapshotError>;
  readonly deleteSnapshot: (
    plan: Plan,
    snapshotId: string,
  ) => Effect.Effect<BeforeCacheSnapshotDeletion, BeforeCacheSnapshotError>;
  /** Replaces the scan inside the instance, which needs Node.js there. */
  readonly containsSensitive?: (
    plan: Plan,
    source: MaterializedSandboxCase,
    values: readonly string[],
  ) => Effect.Effect<boolean, BeforeCacheSnapshotError>;
  /**
   * Whether an instance recorded by a `sandbox` hold still exists, running or stopped. Providers whose instances
   * can disappear without this process seeing it implement this; a hold without a recorded instance asks for any
   * instance of the snapshot.
   */
  readonly instanceExists?: (
    plan: Plan,
    instance: { readonly sandboxId: string | undefined; readonly snapshotId: string },
  ) => Effect.Effect<boolean, BeforeCacheSnapshotError>;
}
