// @concord-file
// @concord-implements docs/feature/sandbox/architecture/remote-snapshot-cache.md
import { Clock, Effect, Result } from "effect";
import type { UserDatabase } from "../../user-database/index.ts";
import type { BeforeCacheSnapshotError } from "./driver.ts";
import { snapshotLedgerRequest, type SnapshotLedgerDomain } from "./ledger.ts";

/** A live process records its instance long before this; an older hold without one belongs to a dead process. */
const UNBOUND_HOLD_GRACE_MS = 60 * 60_000;

/**
 * A `sandbox` hold never expires, so a process that dies before confirming its instance's deletion would keep the
 * snapshot forever. Only an instance confirmed absent releases its hold: a failed query or a stopped, kept scene
 * leaves it in place.
 */
export const releaseAbandonedSandboxHolds = Effect.fn("remoteSnapshot.releaseAbandonedHolds")(function* (
  database: UserDatabase,
  domain: SnapshotLedgerDomain,
  instanceExists: (instance: {
    readonly sandboxId: string | undefined;
    readonly snapshotId: string;
  }) => Effect.Effect<boolean, BeforeCacheSnapshotError>,
) {
  const now = yield* Clock.currentTimeMillis;
  const listed = yield* snapshotLedgerRequest(database, { ...domain, operation: "list-sandbox-holds", now });
  if (listed._tag !== "SandboxHolds") return;
  yield* Effect.forEach(
    listed.holds,
    (hold) =>
      Effect.gen(function* () {
        if (hold.sandbox_id === null && now - hold.created_at < UNBOUND_HOLD_GRACE_MS) return;
        const exists = yield* Effect.result(
          instanceExists({ sandboxId: hold.sandbox_id ?? undefined, snapshotId: hold.snapshot_id }),
        );
        if (Result.isFailure(exists) || exists.success) return;
        yield* snapshotLedgerRequest(database, {
          ...domain,
          operation: "release-sandbox",
          holdId: hold.hold_id,
          now,
        });
      }),
    { concurrency: 4, discard: true },
  );
});
