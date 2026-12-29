// @concord-file
// @concord-implements docs/feature/sandbox/cli.md#远端-snapshot-before-cache-库存与清理
import { createHash, randomUUID } from "node:crypto";
import { Clock, Effect, Result } from "effect";
import { userDatabaseHost, type UserDatabase } from "../../user-database/index.ts";
import {
  deleteInstaboxSnapshotById,
  instaboxExecutionDomainId,
  instaboxSnapshotDriver,
  listInstaboxSnapshots,
  type InstaboxRemoteSnapshotSummary,
} from "../instabox/snapshot-driver.ts";
import { releaseAbandonedSandboxHolds } from "./abandoned-holds.ts";
import type {
  BeforeCacheSnapshotDeletion,
  BeforeCacheSnapshotDriver,
  BeforeCacheSnapshotError,
  BeforeCacheSnapshotFound,
} from "./driver.ts";
import { snapshotLedgerRequest, type SnapshotLedgerEntry, type SnapshotLedgerInventoryEntry } from "./ledger.ts";
import { snapshotMatchesProject } from "./naming.ts";

/** One Provider can record entries under several modules: Docker plans come from an image or from a Dockerfile. */
const SNAPSHOT_PROVIDER_MODULE_IDS = {
  instabox: ["niceeval/instabox-snapshot"],
  e2b: ["niceeval/e2b-template"],
  opensandbox: ["niceeval/opensandbox-image"],
  docker: ["niceeval/docker-image", "niceeval/dockerfile"],
} as const satisfies Readonly<Record<string, readonly [string, ...string[]]>>;
const INSTABOX_MODULE_ID = SNAPSHOT_PROVIDER_MODULE_IDS.instabox[0];

export type RemoteSnapshotProvider = keyof typeof SNAPSHOT_PROVIDER_MODULE_IDS;
export const REMOTE_SNAPSHOT_PROVIDERS = Object.freeze(
  Object.keys(SNAPSHOT_PROVIDER_MODULE_IDS) as RemoteSnapshotProvider[],
);

function normalizeProvider(
  value: string,
): { readonly alias: RemoteSnapshotProvider; readonly moduleIds: readonly string[] } | undefined {
  for (const alias of REMOTE_SNAPSHOT_PROVIDERS) {
    const moduleIds: readonly string[] = SNAPSHOT_PROVIDER_MODULE_IDS[alias];
    if (value === alias) return { alias, moduleIds };
    if (moduleIds.includes(value)) return { alias, moduleIds: [value] };
  }
  return undefined;
}

export const REMOTE_SNAPSHOT_STATES = ["ready", "deleting", "preparing", "deleted", "all"] as const;
export type RemoteSnapshotStateFilter = (typeof REMOTE_SNAPSHOT_STATES)[number];

export interface SandboxCacheMaintenanceOptions {
  readonly action: "ls" | "prune";
  readonly provider: string | undefined;
  readonly project?: string | undefined;
  readonly states: readonly string[];
  readonly olderThan: string | undefined;
  readonly all: boolean;
  readonly remote: boolean;
  readonly untracked: boolean;
  readonly dry: boolean;
  readonly json: boolean;
}

export interface SandboxCacheMaintenanceResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

class CacheMaintenanceFailure extends Error {
  readonly exitCode: 1 | 2 | 4;
  constructor(exitCode: 1 | 2 | 4, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

interface RemoteProviderAdapter {
  readonly alias: RemoteSnapshotProvider;
  readonly moduleIds: readonly string[];
  readonly executionDomainId: string;
  readonly snapshotSettleMs: number;
  readonly findSnapshot: (name: string) => Effect.Effect<BeforeCacheSnapshotFound, BeforeCacheSnapshotError>;
  readonly deleteSnapshot: (snapshotId: string) => Effect.Effect<BeforeCacheSnapshotDeletion, BeforeCacheSnapshotError>;
  readonly instanceExists?: Parameters<typeof releaseAbandonedSandboxHolds>[2];
  readonly listSnapshots?: () => Effect.Effect<readonly InstaboxRemoteSnapshotSummary[], BeforeCacheSnapshotError>;
}

const isRemoteSnapshotStateFilter = (value: string): value is RemoteSnapshotStateFilter =>
  (REMOTE_SNAPSHOT_STATES as readonly string[]).includes(value);

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

function parseOlderThan(raw: string): Effect.Effect<number, CacheMaintenanceFailure> {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/u.exec(raw);
  const duration = match === null ? NaN : Number(match[1]) * (DURATION_UNIT_MS[match[2]!] ?? NaN);
  return Number.isSafeInteger(duration) && duration > 0
    ? Effect.succeed(duration)
    : Effect.fail(new CacheMaintenanceFailure(2, "--older-than requires a positive duration such as 7d, 24h, or 30m"));
}

const resolveProviderAdapter = Effect.fn("sandboxCache.resolveProviderAdapter")(function* (
  provider: string,
): Effect.fn.Return<RemoteProviderAdapter | undefined> {
  const normalized = normalizeProvider(provider);
  if (normalized === undefined) return undefined;
  if (normalized.alias === "instabox") {
    const key = process.env.INSTABOX_API_KEY;
    if (!key) return undefined;
    return {
      alias: "instabox",
      moduleIds: normalized.moduleIds,
      executionDomainId: instaboxExecutionDomainId(key),
      snapshotSettleMs: instaboxSnapshotDriver.snapshotSettleMs,
      findSnapshot: (name) => instaboxSnapshotDriver.findSnapshot(undefined as never, name),
      deleteSnapshot: (snapshotId) => deleteInstaboxSnapshotById(snapshotId),
      listSnapshots: () => listInstaboxSnapshots(),
    };
  }
  if (normalized.alias === "e2b") {
    const key = process.env.E2B_API_KEY;
    if (!key) return undefined;
    const loaded = yield* Effect.tryPromise({
      try: async () => {
        const [{ ConnectionConfig }, { e2bSnapshotDriver }] = await Promise.all([
          import("e2b"),
          import("../e2b-snapshot-driver.ts"),
        ]);
        const url = new URL(new ConnectionConfig().apiUrl);
        if (url.username || url.password || url.search || url.hash) return undefined;
        return { domain: url.href.replace(/\/+$/u, ""), driver: e2bSnapshotDriver };
      },
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (loaded === undefined) return undefined;
    const executionDomainId = createHash("sha256")
      .update(JSON.stringify([loaded.domain, createHash("sha256").update(key).digest("hex")]))
      .digest("hex");
    return {
      alias: "e2b",
      moduleIds: normalized.moduleIds,
      executionDomainId,
      snapshotSettleMs: loaded.driver.snapshotSettleMs,
      findSnapshot: (name) => loaded.driver.findSnapshot(undefined as never, name),
      deleteSnapshot: (snapshotId) => loaded.driver.deleteSnapshot(undefined as never, snapshotId),
    };
  }
  if (normalized.alias === "docker") {
    const loaded = yield* Effect.tryPromise({
      try: async () => {
        const [{ openDockerCacheDomain }, { dockerSnapshotDriver }] = await Promise.all([
          import("../docker-task-build-cache.ts"),
          import("../docker-snapshot-driver.ts"),
        ]);
        const driver: BeforeCacheSnapshotDriver<never> = dockerSnapshotDriver;
        return { executionDomainId: (await openDockerCacheDomain()).domainId, driver };
      },
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (loaded === undefined) return undefined;
    const { driver, executionDomainId } = loaded;
    return {
      alias: "docker",
      moduleIds: normalized.moduleIds,
      executionDomainId,
      snapshotSettleMs: driver.snapshotSettleMs,
      findSnapshot: (name) => driver.findSnapshot(undefined as never, name),
      deleteSnapshot: (snapshotId) => driver.deleteSnapshot(undefined as never, snapshotId),
      instanceExists: (instance) => driver.instanceExists!(undefined as never, instance),
    };
  }
  if (normalized.alias === "opensandbox") {
    const rawDomain = process.env.OPEN_SANDBOX_DOMAIN;
    if (!rawDomain) return undefined;
    let domain: string;
    try {
      const url = new URL(rawDomain);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
        return undefined;
      domain = url.toString().replace(/\/+$/u, "");
    } catch {
      return undefined;
    }
    const driver = yield* Effect.tryPromise({
      try: async () => (await import("../opensandbox/snapshot-driver.ts")).openSandboxSnapshotDriver,
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (driver === undefined) return undefined;
    const executionDomainId = createHash("sha256")
      .update(
        JSON.stringify([
          domain,
          createHash("sha256")
            .update(process.env.OPEN_SANDBOX_API_KEY ?? "")
            .digest("hex"),
        ]),
      )
      .digest("hex");
    return {
      alias: "opensandbox",
      moduleIds: normalized.moduleIds,
      executionDomainId,
      snapshotSettleMs: driver.snapshotSettleMs,
      findSnapshot: (name) => driver.findSnapshot(undefined as never, name),
      deleteSnapshot: (snapshotId) => driver.deleteSnapshot(undefined as never, snapshotId),
    };
  }
  return undefined;
});

function formatAge(ms: number): string {
  const safe = Math.max(0, ms);
  const seconds = Math.floor(safe / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function listLedger(
  database: UserDatabase,
  providers: readonly string[] | undefined,
  includeDeleted: boolean,
  now: number,
) {
  return Effect.forEach(providers ?? [undefined], (provider) =>
    snapshotLedgerRequest(database, {
      operation: "list",
      ...(provider === undefined ? {} : { provider }),
      includeDeleted,
      now,
    }).pipe(
      Effect.flatMap((result) =>
        result._tag === "Listed"
          ? Effect.succeed(result.entries)
          : Effect.fail(new CacheMaintenanceFailure(4, "Snapshot ledger returned an unexpected response")),
      ),
    ),
  ).pipe(Effect.map((lists) => lists.flat()));
}

function toPublicEntry(item: SnapshotLedgerInventoryEntry) {
  const { entry, activeRunHolds, sandboxHolds } = item;
  return {
    artifactId: entry.artifact_id,
    provider: entry.provider,
    executionDomainId: entry.execution_domain_id,
    snapshotName: entry.snapshot_name,
    snapshotId: entry.snapshot_id,
    state: entry.state,
    baseIdentity: entry.base_identity,
    beforeCacheKey: entry.before_cache_key,
    createdAt: new Date(entry.created_at).toISOString(),
    publishedAt: entry.published_at === null ? null : new Date(entry.published_at).toISOString(),
    activeRunHolds,
    sandboxHolds,
    inUse: activeRunHolds > 0 || sandboxHolds > 0,
  };
}

interface RemoteInventorySection {
  readonly provider: "instabox";
  readonly executionDomainId: string;
  readonly total: number;
  readonly tracked: number;
  readonly untracked: number;
  readonly snapshots: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: "pending" | "ready" | "failed";
    readonly description: string | null;
    readonly createdAt: string | null;
    readonly tracked: boolean;
    readonly ledgerState: SnapshotLedgerEntry["state"] | null;
  }[];
}

function renderInventoryHuman(
  now: number,
  entries: readonly ReturnType<typeof toPublicEntry>[],
  summary: {
    readonly total: number;
    readonly ready: number;
    readonly preparing: number;
    readonly deleting: number;
    readonly deleted: number;
    readonly held: number;
  },
  remote: RemoteInventorySection | undefined,
): string {
  const lines: string[] = [
    `Snapshot cache · ${summary.ready} ready · ${summary.deleting} deleting · ${summary.preparing} preparing · ${summary.held} in use${summary.deleted > 0 ? ` · ${summary.deleted} deleted` : ""}`,
  ];
  if (entries.length === 0) {
    lines.push("  No ledger entries matched.");
  } else {
    for (const entry of entries) {
      const refTime = entry.publishedAt === null ? Date.parse(entry.createdAt) : Date.parse(entry.publishedAt);
      const age = formatAge(now - refTime);
      const holds = entry.inUse ? ` · holds run=${entry.activeRunHolds} sandbox=${entry.sandboxHolds}` : "";
      const id = entry.snapshotId ?? "unassigned";
      lines.push(`  [${entry.state}] ${entry.provider} · ${entry.snapshotName} (${id}) · ${age} ago${holds}`);
    }
  }
  if (remote !== undefined) {
    lines.push("");
    lines.push(
      `Remote snapshots (${remote.provider} · ${remote.total} niceeval-* · ${remote.tracked} tracked · ${remote.untracked} untracked)`,
    );
    if (remote.snapshots.length === 0) {
      lines.push("  No niceeval-* snapshots found on remote account.");
    } else {
      for (const snap of remote.snapshots) {
        const age =
          snap.createdAt !== null && Number.isFinite(Date.parse(snap.createdAt))
            ? `${formatAge(now - Date.parse(snap.createdAt))} ago`
            : "age unknown";
        const tag = snap.tracked ? `tracked:${snap.ledgerState ?? "known"}` : "untracked";
        const desc = snap.description ? ` — ${snap.description}` : "";
        lines.push(`  [${snap.status} · ${tag}] ${snap.name} (${snap.id}) · ${age}${desc}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

interface PruneCandidate {
  readonly source: "ledger" | "remote-untracked";
  readonly provider: string;
  readonly executionDomainId: string;
  readonly artifactId: string | null;
  readonly snapshotName: string;
  readonly snapshotId: string | null;
  readonly currentState: SnapshotLedgerEntry["state"] | "remote";
  readonly reason: "pending-delete" | "older-than" | "prune-all" | "untracked";
  readonly ageMs: number | null;
}

interface PruneItemOutcome {
  readonly source: "ledger" | "remote-untracked";
  readonly provider: string;
  readonly artifactId: string | null;
  readonly snapshotName: string;
  readonly snapshotId: string | null;
  readonly status: "would-delete" | "deleted" | "already-absent" | "deferred" | "skipped" | "failed";
  readonly reason: string;
}

function renderPruneHuman(document: {
  readonly dry: boolean;
  readonly summary: {
    readonly candidates: number;
    readonly deleted: number;
    readonly alreadyAbsent: number;
    readonly deferred: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly outcomes: readonly PruneItemOutcome[];
  readonly nextHint?: string;
}): string {
  const s = document.summary;
  const header = document.dry
    ? `Snapshot cache prune (dry run) · ${s.candidates} candidates · ${s.skipped} skipped`
    : `Snapshot cache prune · ${s.deleted} deleted · ${s.alreadyAbsent} already absent · ${s.deferred} deferred · ${s.skipped} skipped · ${s.failed} failed`;
  const lines = [header];
  const visible = document.outcomes.filter((item) => item.status !== "skipped" || item.reason !== "retained-ready");
  if (visible.length === 0) {
    lines.push("  Nothing to prune.");
  } else {
    for (const item of visible) {
      const id = item.snapshotId ?? "unassigned";
      lines.push(`  [${item.status}] ${item.provider} · ${item.snapshotName} (${id}) · ${item.reason}`);
    }
  }
  const retainedCount = document.outcomes.filter(
    (item) => item.status === "skipped" && item.reason === "retained-ready",
  ).length;
  if (retainedCount > 0) {
    lines.push(
      `  (${retainedCount} ready ledger ${retainedCount === 1 ? "entry" : "entries"} retained; pass --older-than <duration> or --all to include ready snapshots)`,
    );
  }
  if (document.nextHint !== undefined) {
    lines.push(`Next: ${document.nextHint}`);
  }
  return `${lines.join("\n")}\n`;
}

const runLs = Effect.fn("sandboxCache.ls")(function* (database: UserDatabase, options: SandboxCacheMaintenanceOptions) {
  const validatedStates: RemoteSnapshotStateFilter[] = [];
  for (const rawState of options.states) {
    if (!isRemoteSnapshotStateFilter(rawState)) {
      return yield* Effect.fail(
        new CacheMaintenanceFailure(
          2,
          `Invalid --state ${JSON.stringify(rawState)}. Expected one of: ${REMOTE_SNAPSHOT_STATES.join(", ")}.`,
        ),
      );
    }
    validatedStates.push(rawState);
  }
  const stateSet = new Set<RemoteSnapshotStateFilter>(validatedStates);
  const now = yield* Clock.currentTimeMillis;
  const normalizedProvider = options.provider === undefined ? undefined : normalizeProvider(options.provider);
  const includeDeleted = stateSet.has("all") || stateSet.has("deleted");
  const allItems = yield* listLedger(database, normalizedProvider?.moduleIds, includeDeleted, now);
  const projectFilter = options.project?.trim() ? options.project.trim() : undefined;
  const projectMatchedItems =
    projectFilter === undefined
      ? allItems
      : allItems.filter((item) => snapshotMatchesProject({ snapshotName: item.entry.snapshot_name }, projectFilter));
  const filteredItems =
    stateSet.size === 0 || stateSet.has("all")
      ? projectMatchedItems
      : projectMatchedItems.filter((item) => stateSet.has(item.entry.state));
  const entries = filteredItems.map(toPublicEntry);

  const byProvider: Record<string, number> = {};
  let ready = 0;
  let preparing = 0;
  let deleting = 0;
  let deleted = 0;
  let held = 0;
  for (const entry of entries) {
    byProvider[entry.provider] = (byProvider[entry.provider] ?? 0) + 1;
    if (entry.state === "ready") ready++;
    else if (entry.state === "preparing") preparing++;
    else if (entry.state === "deleting") deleting++;
    else if (entry.state === "deleted") deleted++;
    if (entry.inUse) held++;
  }
  const summary = { total: entries.length, ready, preparing, deleting, deleted, held, byProvider };

  let remote: RemoteInventorySection | undefined;
  if (options.remote) {
    if (normalizedProvider !== undefined && normalizedProvider.alias !== "instabox") {
      return yield* Effect.fail(
        new CacheMaintenanceFailure(2, "--remote inventory is currently only supported for provider instabox."),
      );
    }
    const adapter = yield* resolveProviderAdapter("instabox");
    if (adapter === undefined || adapter.listSnapshots === undefined) {
      return yield* Effect.fail(
        new CacheMaintenanceFailure(4, "INSTABOX_API_KEY is required to query remote Instabox snapshots."),
      );
    }
    const remoteAll = yield* adapter
      .listSnapshots()
      .pipe(Effect.mapError((error) => new CacheMaintenanceFailure(4, error.reason)));
    const ledgerAllForDomain = yield* listLedger(database, adapter.moduleIds, true, now);
    const byId = new Map<string, SnapshotLedgerEntry>();
    const byName = new Map<string, SnapshotLedgerEntry>();
    for (const item of ledgerAllForDomain) {
      if (item.entry.execution_domain_id !== adapter.executionDomainId) continue;
      if (item.entry.snapshot_id !== null) byId.set(item.entry.snapshot_id, item.entry);
      byName.set(item.entry.snapshot_name, item.entry);
    }
    const managed = remoteAll.filter(
      (snap) =>
        snap.name.startsWith("niceeval-") &&
        (projectFilter === undefined ||
          snapshotMatchesProject({ snapshotName: snap.name, description: snap.description }, projectFilter)),
    );
    const snapshots = managed.map((snap) => {
      const matched = byId.get(snap.id) ?? byName.get(snap.name);
      const tracked = matched !== undefined && matched.state !== "deleted";
      return {
        id: snap.id,
        name: snap.name,
        status: snap.status,
        description: snap.description ?? null,
        createdAt: snap.createdAt ?? null,
        tracked,
        ledgerState: matched?.state ?? null,
      };
    });
    const trackedCount = snapshots.filter((snap) => snap.tracked).length;
    remote = {
      provider: "instabox",
      executionDomainId: adapter.executionDomainId,
      total: snapshots.length,
      tracked: trackedCount,
      untracked: snapshots.length - trackedCount,
      snapshots,
    };
  }

  const document = {
    kind: "sandbox.cache.inventory" as const,
    observedAt: new Date(now).toISOString(),
    summary,
    entries,
    ...(remote === undefined ? {} : { remote }),
  };
  return {
    exitCode: 0,
    stdout: options.json ? `${JSON.stringify(document)}\n` : renderInventoryHuman(now, entries, summary, remote),
    stderr: "",
  } satisfies SandboxCacheMaintenanceResult;
});

const runPrune = Effect.fn("sandboxCache.prune")(function* (
  database: UserDatabase,
  options: SandboxCacheMaintenanceOptions,
) {
  if (options.all && options.olderThan !== undefined) {
    return yield* Effect.fail(new CacheMaintenanceFailure(2, "--all cannot be combined with --older-than."));
  }
  if (options.untracked && !options.all && options.olderThan === undefined) {
    return yield* Effect.fail(new CacheMaintenanceFailure(2, "--untracked requires --older-than <duration> or --all."));
  }
  const normalizedProvider = options.provider === undefined ? undefined : normalizeProvider(options.provider);
  if (options.untracked && normalizedProvider !== undefined && normalizedProvider.alias !== "instabox") {
    return yield* Effect.fail(
      new CacheMaintenanceFailure(2, "--untracked pruning is currently only supported for provider instabox."),
    );
  }
  const olderThanMs = options.olderThan === undefined ? undefined : yield* parseOlderThan(options.olderThan);
  const now = yield* Clock.currentTimeMillis;

  const projectFilter = options.project?.trim() ? options.project.trim() : undefined;
  const listScoped = listLedger(database, normalizedProvider?.moduleIds, false, now).pipe(
    Effect.map((items) =>
      projectFilter === undefined
        ? items
        : items.filter((item) => snapshotMatchesProject({ snapshotName: item.entry.snapshot_name }, projectFilter)),
    ),
  );
  let scopedItems = yield* listScoped;
  const providersToResolve = new Set<string>(scopedItems.map((item) => item.entry.provider));
  if (options.untracked) providersToResolve.add(INSTABOX_MODULE_ID);
  for (const moduleId of normalizedProvider?.moduleIds ?? []) providersToResolve.add(moduleId);

  const adapters = new Map<string, RemoteProviderAdapter>();
  for (const provider of providersToResolve) {
    const adapter = yield* resolveProviderAdapter(provider);
    if (adapter === undefined) continue;
    adapters.set(provider, adapter);
    adapters.set(adapter.alias, adapter);
    // A preview changes nothing, so entries held by vanished instances stay `in-use` there.
    if (options.dry || adapter.instanceExists === undefined) continue;
    yield* releaseAbandonedSandboxHolds(
      database,
      { provider, executionDomainId: adapter.executionDomainId },
      adapter.instanceExists,
    );
    scopedItems = yield* listScoped;
  }

  const candidates: PruneCandidate[] = [];
  const outcomes: PruneItemOutcome[] = [];

  for (const item of scopedItems) {
    const { entry, activeRunHolds, sandboxHolds } = item;
    const inUse = activeRunHolds > 0 || sandboxHolds > 0;
    const refTime = entry.published_at ?? entry.created_at;
    const ageMs = Math.max(0, now - refTime);
    const skip = (reason: string) =>
      outcomes.push({
        source: "ledger",
        provider: entry.provider,
        artifactId: entry.artifact_id,
        snapshotName: entry.snapshot_name,
        snapshotId: entry.snapshot_id,
        status: "skipped",
        reason,
      });

    if (entry.state === "preparing") {
      skip("preparing-in-progress");
      continue;
    }
    if (entry.state === "ready" && !options.all && olderThanMs === undefined) {
      skip("retained-ready");
      continue;
    }
    if (inUse) {
      skip(`in-use (run=${activeRunHolds}, sandbox=${sandboxHolds})`);
      continue;
    }
    if (entry.state === "ready" && olderThanMs !== undefined && ageMs < olderThanMs) {
      skip("too-recent");
      continue;
    }
    const adapter = adapters.get(entry.provider);
    if (adapter === undefined) {
      skip("credentials-unavailable");
      continue;
    }
    if (adapter.executionDomainId !== entry.execution_domain_id) {
      skip("other-execution-domain");
      continue;
    }
    candidates.push({
      source: "ledger",
      provider: entry.provider,
      executionDomainId: entry.execution_domain_id,
      artifactId: entry.artifact_id,
      snapshotName: entry.snapshot_name,
      snapshotId: entry.snapshot_id,
      currentState: entry.state,
      reason: entry.state === "deleting" ? "pending-delete" : options.all ? "prune-all" : "older-than",
      ageMs,
    });
  }

  if (options.untracked) {
    const instabox = adapters.get("instabox");
    if (instabox === undefined || instabox.listSnapshots === undefined) {
      return yield* Effect.fail(
        new CacheMaintenanceFailure(4, "INSTABOX_API_KEY is required to prune untracked Instabox snapshots."),
      );
    }
    const remoteAll = yield* instabox
      .listSnapshots()
      .pipe(Effect.mapError((error) => new CacheMaintenanceFailure(4, error.reason)));
    const trackedIds = new Set<string>();
    const trackedNames = new Set<string>();
    for (const item of scopedItems) {
      if (item.entry.provider !== INSTABOX_MODULE_ID || item.entry.execution_domain_id !== instabox.executionDomainId)
        continue;
      if (item.entry.snapshot_id !== null) trackedIds.add(item.entry.snapshot_id);
      trackedNames.add(item.entry.snapshot_name);
    }
    for (const snap of remoteAll) {
      if (!snap.name.startsWith("niceeval-")) continue;
      if (
        projectFilter !== undefined &&
        !snapshotMatchesProject({ snapshotName: snap.name, description: snap.description }, projectFilter)
      )
        continue;
      if (trackedIds.has(snap.id) || trackedNames.has(snap.name)) continue;
      const createdMs = snap.createdAt !== undefined ? Date.parse(snap.createdAt) : Number.NaN;
      const ageMs = Number.isFinite(createdMs) ? Math.max(0, now - createdMs) : null;
      if (snap.status === "pending" && (ageMs === null || ageMs < instabox.snapshotSettleMs)) {
        outcomes.push({
          source: "remote-untracked",
          provider: "instabox",
          artifactId: null,
          snapshotName: snap.name,
          snapshotId: snap.id,
          status: "skipped",
          reason: "pending-remote-snapshot",
        });
        continue;
      }
      if (olderThanMs !== undefined) {
        if (ageMs === null) {
          outcomes.push({
            source: "remote-untracked",
            provider: "instabox",
            artifactId: null,
            snapshotName: snap.name,
            snapshotId: snap.id,
            status: "skipped",
            reason: "unknown-age",
          });
          continue;
        }
        if (ageMs < olderThanMs) {
          outcomes.push({
            source: "remote-untracked",
            provider: "instabox",
            artifactId: null,
            snapshotName: snap.name,
            snapshotId: snap.id,
            status: "skipped",
            reason: "too-recent",
          });
          continue;
        }
      }
      candidates.push({
        source: "remote-untracked",
        provider: "instabox",
        executionDomainId: instabox.executionDomainId,
        artifactId: null,
        snapshotName: snap.name,
        snapshotId: snap.id,
        currentState: "remote",
        reason: "untracked",
        ageMs,
      });
    }
  }

  if (options.dry) {
    for (const candidate of candidates) {
      outcomes.push({
        source: candidate.source,
        provider: candidate.provider,
        artifactId: candidate.artifactId,
        snapshotName: candidate.snapshotName,
        snapshotId: candidate.snapshotId,
        status: "would-delete",
        reason: candidate.reason,
      });
    }
    const summary = {
      candidates: candidates.length,
      deleted: 0,
      alreadyAbsent: 0,
      deferred: 0,
      skipped: outcomes.filter((item) => item.status === "skipped").length,
      failed: 0,
    };
    const nextFlags = [
      options.provider === undefined ? undefined : `--provider ${options.provider}`,
      projectFilter === undefined ? undefined : `--project ${projectFilter}`,
      options.olderThan === undefined ? undefined : `--older-than ${options.olderThan}`,
      options.all ? "--all" : undefined,
      options.untracked ? "--untracked" : undefined,
    ].filter((value): value is string => value !== undefined);
    const nextHint =
      candidates.length > 0
        ? `niceeval sandbox cache prune${nextFlags.length === 0 ? "" : ` ${nextFlags.join(" ")}`}`
        : undefined;
    const document = {
      kind: "sandbox.cache.prune" as const,
      dry: true as const,
      observedAt: new Date(now).toISOString(),
      summary,
      outcomes,
    };
    return {
      exitCode: 0,
      stdout: options.json
        ? `${JSON.stringify(document)}\n`
        : renderPruneHuman({
            dry: true,
            summary,
            outcomes,
            ...(nextHint === undefined ? {} : { nextHint }),
          }),
      stderr: "",
    } satisfies SandboxCacheMaintenanceResult;
  }

  // Step 1: Atomically retire selected ready ledger rows (respecting live holds).
  const readyByDomain = new Map<
    string,
    { provider: string; executionDomainId: string; candidates: PruneCandidate[] }
  >();
  const ledgerCandidatesByDomain = new Map<
    string,
    {
      provider: string;
      executionDomainId: string;
      selectedIds: Set<string>;
      candidatesById: Map<string, PruneCandidate>;
    }
  >();

  for (const candidate of candidates) {
    if (candidate.source !== "ledger" || candidate.artifactId === null) continue;
    const domainKey = `${candidate.provider}\0${candidate.executionDomainId}`;
    let domainGroup = ledgerCandidatesByDomain.get(domainKey);
    if (domainGroup === undefined) {
      domainGroup = {
        provider: candidate.provider,
        executionDomainId: candidate.executionDomainId,
        selectedIds: new Set(),
        candidatesById: new Map(),
      };
      ledgerCandidatesByDomain.set(domainKey, domainGroup);
    }
    domainGroup.selectedIds.add(candidate.artifactId);
    domainGroup.candidatesById.set(candidate.artifactId, candidate);
    if (candidate.currentState === "ready") {
      let readyGroup = readyByDomain.get(domainKey);
      if (readyGroup === undefined) {
        readyGroup = {
          provider: candidate.provider,
          executionDomainId: candidate.executionDomainId,
          candidates: [],
        };
        readyByDomain.set(domainKey, readyGroup);
      }
      readyGroup.candidates.push(candidate);
    }
  }

  for (const [domainKey, group] of readyByDomain) {
    const retireNow = yield* Clock.currentTimeMillis;
    const retired = yield* snapshotLedgerRequest(database, {
      operation: "retire-ready",
      provider: group.provider,
      executionDomainId: group.executionDomainId,
      artifactIds: group.candidates.map((c) => c.artifactId!),
      now: retireNow,
    });
    if (retired._tag !== "Retired") {
      return yield* Effect.fail(new CacheMaintenanceFailure(4, "Snapshot ledger returned an unexpected retire result"));
    }
    const domainGroup = ledgerCandidatesByDomain.get(domainKey)!;
    for (const skippedId of retired.skippedArtifactIds) {
      domainGroup.selectedIds.delete(skippedId);
      const skippedCandidate = domainGroup.candidatesById.get(skippedId);
      if (skippedCandidate !== undefined) {
        outcomes.push({
          source: "ledger",
          provider: skippedCandidate.provider,
          artifactId: skippedCandidate.artifactId,
          snapshotName: skippedCandidate.snapshotName,
          snapshotId: skippedCandidate.snapshotId,
          status: "skipped",
          reason: "state-or-hold-changed",
        });
      }
    }
  }

  // Step 2: Reclaim deleting ledger rows through claim-delete -> deleteSnapshot -> settle-delete.
  for (const group of ledgerCandidatesByDomain.values()) {
    const adapter = adapters.get(group.provider);
    if (adapter === undefined) continue;
    const visited = new Set<string>();
    while (true) {
      const claimNow = yield* Clock.currentTimeMillis;
      const token = randomUUID();
      const claimed = yield* snapshotLedgerRequest(database, {
        operation: "claim-delete",
        provider: group.provider,
        executionDomainId: group.executionDomainId,
        token,
        excludeArtifactIds: [...visited],
        now: claimNow,
      });
      if (claimed._tag !== "Claimed") break;
      const row = claimed.entry;
      visited.add(row.artifact_id);
      if (!group.selectedIds.has(row.artifact_id)) {
        // Release claim untouched if it wasn't part of this prune invocation's target set.
        yield* snapshotLedgerRequest(database, {
          operation: "settle-delete",
          provider: group.provider,
          executionDomainId: group.executionDomainId,
          artifactId: row.artifact_id,
          token,
          deleted: false,
          now: yield* Clock.currentTimeMillis,
        });
        continue;
      }

      const deletion = yield* Effect.result(
        Effect.gen(function* () {
          let snapshotId = row.snapshot_id;
          if (snapshotId === null) {
            if (row.requested_at === null)
              return { status: "already-absent" as const, reason: "snapshot-not-requested", snapshotId: null };
            const lookupStartedAt = yield* Clock.currentTimeMillis;
            const found = yield* adapter.findSnapshot(row.snapshot_name);
            if (found._tag === "Pending")
              return { status: "deferred" as const, reason: "snapshot-pending", snapshotId: null };
            if (found._tag === "Absent") {
              if (lookupStartedAt >= row.requested_at + adapter.snapshotSettleMs) {
                return { status: "already-absent" as const, reason: "settled-absent", snapshotId: null };
              }
              return { status: "deferred" as const, reason: "within-settle-window", snapshotId: null };
            }
            snapshotId = found.snapshotId;
          }
          if (snapshotId === row.base_identity) {
            return { status: "failed" as const, reason: "matched-base-identity", snapshotId };
          }
          const deleted = yield* adapter.deleteSnapshot(snapshotId);
          if (deleted === "in-use") return { status: "deferred" as const, reason: "used-by-container", snapshotId };
          return {
            status: deleted === "deleted" ? ("deleted" as const) : ("already-absent" as const),
            reason: deleted === "deleted" ? "deleted" : "already-absent",
            snapshotId,
          };
        }),
      );

      const settledAsDeleted =
        Result.isSuccess(deletion) &&
        (deletion.success.status === "deleted" || deletion.success.status === "already-absent");
      yield* snapshotLedgerRequest(database, {
        operation: "settle-delete",
        provider: group.provider,
        executionDomainId: group.executionDomainId,
        artifactId: row.artifact_id,
        token,
        deleted: settledAsDeleted,
        now: yield* Clock.currentTimeMillis,
      });
      if (Result.isFailure(deletion)) {
        outcomes.push({
          source: "ledger",
          provider: row.provider,
          artifactId: row.artifact_id,
          snapshotName: row.snapshot_name,
          snapshotId: row.snapshot_id,
          status: "failed",
          reason: deletion.failure.reason,
        });
      } else {
        outcomes.push({
          source: "ledger",
          provider: row.provider,
          artifactId: row.artifact_id,
          snapshotName: row.snapshot_name,
          snapshotId: deletion.success.snapshotId,
          status: deletion.success.status,
          reason: deletion.success.reason,
        });
      }
    }
  }

  // Step 3: Delete remote untracked niceeval-* snapshots when explicitly requested via --untracked.
  const instabox = adapters.get("instabox");
  for (const candidate of candidates) {
    if (candidate.source !== "remote-untracked" || candidate.snapshotId === null || instabox === undefined) continue;
    const deleted = yield* Effect.result(instabox.deleteSnapshot(candidate.snapshotId));
    if (Result.isFailure(deleted)) {
      outcomes.push({
        source: "remote-untracked",
        provider: candidate.provider,
        artifactId: null,
        snapshotName: candidate.snapshotName,
        snapshotId: candidate.snapshotId,
        status: "failed",
        reason: deleted.failure.reason,
      });
    } else {
      outcomes.push({
        source: "remote-untracked",
        provider: candidate.provider,
        artifactId: null,
        snapshotName: candidate.snapshotName,
        snapshotId: candidate.snapshotId,
        status: deleted.success === "deleted" ? "deleted" : "already-absent",
        reason: deleted.success === "deleted" ? "deleted-untracked" : "already-absent",
      });
    }
  }

  const count = (status: PruneItemOutcome["status"]) => outcomes.filter((item) => item.status === status).length;
  const summary = {
    candidates: candidates.length,
    deleted: count("deleted"),
    alreadyAbsent: count("already-absent"),
    deferred: count("deferred"),
    skipped: count("skipped"),
    failed: count("failed"),
  };
  const document = {
    kind: "sandbox.cache.prune" as const,
    dry: false as const,
    observedAt: new Date(now).toISOString(),
    summary,
    outcomes,
  };
  return {
    exitCode: summary.failed === 0 ? 0 : 1,
    stdout: options.json ? `${JSON.stringify(document)}\n` : renderPruneHuman({ dry: false, summary, outcomes }),
    stderr: "",
  } satisfies SandboxCacheMaintenanceResult;
});

export function runSandboxCacheMaintenance(
  options: SandboxCacheMaintenanceOptions,
): Effect.Effect<SandboxCacheMaintenanceResult> {
  return Effect.scoped(
    Effect.gen(function* () {
      if (options.provider !== undefined && normalizeProvider(options.provider) === undefined) {
        return yield* Effect.fail(
          new CacheMaintenanceFailure(
            2,
            `Unknown provider ${JSON.stringify(options.provider)}. Expected one of: ${REMOTE_SNAPSHOT_PROVIDERS.join(", ")}.`,
          ),
        );
      }
      const database = yield* userDatabaseHost
        .open()
        .pipe(Effect.mapError((cause) => new CacheMaintenanceFailure(4, cause.message)));
      if (options.action === "ls") {
        return yield* runLs(database, options);
      }
      return yield* runPrune(database, options);
    }),
  ).pipe(
    Effect.catch((cause) =>
      Effect.succeed({
        exitCode: cause instanceof CacheMaintenanceFailure ? cause.exitCode : 4,
        stdout: "",
        stderr: `${cause instanceof Error ? cause.message : String(cause)}\n`,
      }),
    ),
  );
}
