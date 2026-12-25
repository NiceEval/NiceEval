import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { userDatabaseHost } from "../../packages/niceeval/src/user-database/index.ts";
import { instaboxExecutionDomainId } from "../../packages/niceeval/src/sandbox/instabox/snapshot-driver.ts";
import { snapshotLedgerRequest } from "../../packages/niceeval/src/sandbox/remote-snapshot/ledger.ts";
import { runSandboxCacheMaintenance } from "../../packages/niceeval/src/sandbox/remote-snapshot/maintenance.ts";
import {
  buildRemoteSnapshotDescription,
  buildRemoteSnapshotName,
  buildSandboxInstanceName,
  snapshotMatchesProject,
} from "../../packages/niceeval/src/sandbox/remote-snapshot/naming.ts";

test("semantic snapshot names are readable, unique, ASCII-safe, and bounded to 63 chars", () => {
  const id = "829cbcd1-d701-4326-9bfa-1a41e4638a0c";
  expect(
    buildRemoteSnapshotName({
      artifactId: id,
      declaringOwner: "eval:harness/authoring/concord-rsi>agent:codex",
      positions: ["node", "seed", "niceeval.agent-install"],
    }),
  ).toBe("niceeval-concord-rsi-codex-agent-install-829cbcd1d7");

  expect(
    buildRemoteSnapshotName({
      artifactId: id,
      declaringOwner: "experiment:harness/canary/codex>agent:codex",
      positions: ["niceeval.agent-install"],
    }),
  ).toBe("niceeval-canary-codex-agent-install-829cbcd1d7");

  expect(
    buildRemoteSnapshotName({
      artifactId: id,
      declaringOwner: "experiment:harness/versions/v0.23.0",
      positions: ["base-tools", "niceeval-candidate-0.23.0"],
    }),
  ).toBe("niceeval-versions-v0-23-0-candidate-0-23-0-829cbcd1d7");

  const longName = buildRemoteSnapshotName({
    artifactId: id,
    declaringOwner: "eval:deep/namespace/extremely-long-evaluation-suite-identifier-name",
    positions: ["extremely-long-preparation-step-identifier-with-version-2026-12-18"],
  });
  expect(longName.length).toBeLessThanOrEqual(63);
  expect(longName).toMatch(/^niceeval-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u);
  expect(longName.endsWith("-829cbcd1d7")).toBe(true);

  // Project-first grouping deduplicates redundant leading `niceeval-` and stays <= 63 chars.
  const evalProjectSnap = buildRemoteSnapshotName({
    artifactId: id,
    projectName: "niceeval-eval",
    declaringOwner: "experiment:harness/versions/v0.23.0",
    positions: ["base-tools", "niceeval-candidate-0.23.0"],
  });
  expect(evalProjectSnap).toBe("niceeval-eval-versions-v0-23-0-candidate-0-23-0-829cbcd1");
  expect(evalProjectSnap.length).toBeLessThanOrEqual(63);
  expect(snapshotMatchesProject({ snapshotName: evalProjectSnap }, "niceeval-eval")).toBe(true);
  expect(snapshotMatchesProject({ snapshotName: evalProjectSnap }, "memorybench")).toBe(false);

  const memBenchSnap = buildRemoteSnapshotName({
    artifactId: id,
    projectName: "memorybench",
    declaringOwner: "eval:recall/multi-hop>agent:codex",
    positions: ["niceeval.agent-install"],
  });
  expect(memBenchSnap).toBe("niceeval-memorybench-multi-hop-codex-agent-install-829cbcd1");
  expect(snapshotMatchesProject({ snapshotName: memBenchSnap }, "memorybench")).toBe(true);
});

test("runtime sandbox instance names group by project and respect run-only privacy", () => {
  const key = "03a5c332-6dc9-4cae-a4c3-f3f64b9e496f";
  expect(
    buildSandboxInstanceName({
      idempotencyKey: key,
      projectName: "niceeval-eval",
      evalId: "harness/authoring/concord-rsi",
      purpose: "attempt",
    }),
  ).toBe("niceeval-eval-concord-rsi-03a5c332");

  expect(
    buildSandboxInstanceName({
      idempotencyKey: key,
      projectName: "terminal-bench",
      evalId: "tasks/git-rebase",
      purpose: "staging",
    }),
  ).toBe("niceeval-terminal-bench-prep-git-rebase-03a5c332");

  const runOnly = buildSandboxInstanceName({
    idempotencyKey: key,
    projectName: "memorybench",
    evalId: "secret-eval-id",
    purpose: "run-only",
  });
  expect(runOnly).toBe("niceeval-memorybench-run-03a5c332");
  expect(runOnly).not.toContain("secret");
});

test("snapshot description formats concise single-line metadata without control characters", () => {
  const desc = buildRemoteSnapshotDescription({
    projectName: "niceeval-eval",
    declaringOwner: "eval:harness/authoring/concord-rsi\n>agent:codex",
    positions: ["setup", "niceeval.agent-install"],
    baseReference: "minimal",
    beforeCacheKey: "agent-derived:0123456789abcdef9999999999",
  });
  expect(desc).toBe(
    "niceeval before-cache | project=niceeval-eval | owner=eval:harness/authoring/concord-rsi >agent:codex | step=niceeval.agent-install (depth=2) | base=minimal | key=agent-derived:0123456789ab",
  );
  expect(desc.length).toBeLessThanOrEqual(240);
  expect(/[\r\n]/u.test(desc)).toBe(false);
});

// @feature docs/feature/sandbox/cli.md#远端-snapshot-before-cache-库存与清理
describe("a user database written by an earlier release", () => {
  let home = "";
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "niceeval-user-database-format-"));
    vi.stubEnv("NICEEVAL_HOME", home);
    const database = new DatabaseSync(join(home, "niceeval.sqlite"));
    // Captured from a release that still had the Incus Provider. This file is the only ledger of
    // paid snapshots, so a mismatch here means existing users can no longer list or delete them.
    database.exec(await readFile(new URL("./fixtures/user-database/current-format.sql", import.meta.url), "utf8"));
    database.exec(`
      INSERT INTO __niceeval_user_database_format VALUES ('niceeval-user-database/current');
      INSERT INTO before_cache_snapshots
        (artifact_id, provider, execution_domain_id, before_cache_key, base_identity, declaration_json,
         replacement_scope, generation, snapshot_name, snapshot_id, state, created_at, published_at)
      VALUES ('artifact', 'niceeval/instabox-snapshot', 'account', 'key', 'base', '{}',
              'scope', 1, 'niceeval-fixture-prefix-aaaaaaaaaa', 'sn_paid', 'ready', 1, 1);
    `);
    database.close();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (home !== "") await rm(home, { recursive: true, force: true });
  });

  const maintain = (options: { readonly action: "ls" | "prune"; readonly olderThan?: string }) =>
    Effect.runPromise(
      runSandboxCacheMaintenance({
        provider: undefined,
        project: undefined,
        states: [],
        olderThan: undefined,
        all: false,
        remote: false,
        untracked: false,
        dry: false,
        json: true,
        ...options,
      }),
    );

  test("still lists its paid snapshots", async () => {
    const listed = await maintain({ action: "ls" });
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).entries).toMatchObject([{ snapshotId: "sn_paid", state: "ready" }]);
  });

  test("rejects an invalid --older-than as a usage error", async () => {
    const rejected = await maintain({ action: "prune", olderThan: "invalid" });
    expect(rejected).toMatchObject({ exitCode: 2, stdout: "" });
    expect(rejected.stderr).toContain("--older-than requires a positive duration");
  });
});

// @feature docs/feature/sandbox/cli.md#远端-snapshot-before-cache-库存与清理
describe("sandbox cache maintenance lifecycle", () => {
  let home = "";
  const apiKey = "ibk_fixture_key_for_cache_maintenance";
  const domainId = instaboxExecutionDomainId(apiKey);
  const otherDomainId = instaboxExecutionDomainId("ibk_other_account");
  const now = Date.now();
  const tenDaysAgo = now - 10 * 86_400_000;
  const oneHourAgo = now - 3_600_000;

  const remoteSnapshots = new Map<
    string,
    { id: string; name: string; status: "ready" | "pending" | "failed"; description?: string; createdAt: string }
  >([
    [
      "sn_old_ready",
      {
        id: "sn_old_ready",
        name: "niceeval-v0-21-0-candidate-aaaaaaaaaa",
        status: "ready",
        description: "niceeval before-cache | owner=experiment:v0.21.0",
        createdAt: new Date(tenDaysAgo).toISOString(),
      },
    ],
    [
      "sn_recent_ready",
      {
        id: "sn_recent_ready",
        name: "niceeval-v0-23-0-candidate-bbbbbbbbbb",
        status: "ready",
        createdAt: new Date(oneHourAgo).toISOString(),
      },
    ],
    [
      "sn_held_ready",
      {
        id: "sn_held_ready",
        name: "niceeval-held-step-cccccccccc",
        status: "ready",
        createdAt: new Date(tenDaysAgo).toISOString(),
      },
    ],
    [
      "sn_pending_delete",
      {
        id: "sn_pending_delete",
        name: "niceeval-old-gen-dddddddddd",
        status: "ready",
        createdAt: new Date(tenDaysAgo).toISOString(),
      },
    ],
    [
      "sn_untracked_old",
      {
        id: "sn_untracked_old",
        name: "niceeval-legacy-orphan-eeeeeeeeee",
        status: "ready",
        createdAt: new Date(tenDaysAgo).toISOString(),
      },
    ],
    [
      "sn_user_base",
      {
        id: "sn_user_base",
        name: "my-custom-base-snapshot",
        status: "ready",
        createdAt: new Date(tenDaysAgo).toISOString(),
      },
    ],
  ]);

  const deletedRemoteIds: string[] = [];

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "niceeval-sandbox-cache-cli-"));
    vi.stubEnv("NICEEVAL_HOME", home);
    vi.stubEnv("INSTABOX_API_KEY", apiKey);
    vi.stubGlobal("fetch", (async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname === "/v1/snapshots") {
        return Response.json({ snapshots: [...remoteSnapshots.values()] });
      }
      if (method === "DELETE" && url.pathname.startsWith("/v1/snapshots/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/snapshots/".length));
        deletedRemoteIds.push(id);
        if (!remoteSnapshots.has(id)) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        remoteSnapshots.delete(id);
        return Response.json({ deleted: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    }) satisfies typeof fetch);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* userDatabaseHost.open();
          const seedReady = (input: {
            domain: string;
            key: string;
            scope: string;
            name: string;
            snapshotId: string;
            at: number;
            keepSandboxHold?: boolean;
            retire?: boolean;
          }) =>
            Effect.gen(function* () {
              const artifactId = randomUUID();
              const token = randomUUID();
              const runHoldId = randomUUID();
              yield* snapshotLedgerRequest(db, {
                operation: "lookup-reserve",
                provider: "niceeval/instabox-snapshot",
                executionDomainId: input.domain,
                beforeCacheKey: input.key,
                baseIdentity: "template:minimal",
                declarationJson: "{}",
                replacementScope: input.scope,
                artifactId,
                snapshotName: input.name,
                token,
                holdId: runHoldId,
                now: input.at,
              });
              yield* snapshotLedgerRequest(db, {
                operation: "publish",
                provider: "niceeval/instabox-snapshot",
                executionDomainId: input.domain,
                artifactId,
                token,
                snapshotId: input.snapshotId,
                holdId: runHoldId,
                now: input.at,
              });
              if (input.keepSandboxHold) {
                yield* snapshotLedgerRequest(db, {
                  operation: "handoff",
                  provider: "niceeval/instabox-snapshot",
                  executionDomainId: input.domain,
                  artifactId,
                  holdId: randomUUID(),
                  runHoldId,
                  releaseRunHold: true,
                  now: input.at,
                });
              } else {
                yield* snapshotLedgerRequest(db, {
                  operation: "release-run-holds",
                  provider: "niceeval/instabox-snapshot",
                  executionDomainId: input.domain,
                  holdIds: [runHoldId],
                  now: input.at,
                });
              }
              if (input.retire) {
                yield* snapshotLedgerRequest(db, {
                  operation: "invalidate",
                  provider: "niceeval/instabox-snapshot",
                  executionDomainId: input.domain,
                  artifactId,
                  now: input.at,
                });
              }
            });

          yield* seedReady({
            domain: domainId,
            key: "k-old",
            scope: "s-old",
            name: "niceeval-v0-21-0-candidate-aaaaaaaaaa",
            snapshotId: "sn_old_ready",
            at: tenDaysAgo,
          });
          yield* seedReady({
            domain: domainId,
            key: "k-recent",
            scope: "s-recent",
            name: "niceeval-v0-23-0-candidate-bbbbbbbbbb",
            snapshotId: "sn_recent_ready",
            at: oneHourAgo,
          });
          yield* seedReady({
            domain: domainId,
            key: "k-held",
            scope: "s-held",
            name: "niceeval-held-step-cccccccccc",
            snapshotId: "sn_held_ready",
            at: tenDaysAgo,
            keepSandboxHold: true,
          });
          yield* seedReady({
            domain: domainId,
            key: "k-deleting",
            scope: "s-deleting",
            name: "niceeval-old-gen-dddddddddd",
            snapshotId: "sn_pending_delete",
            at: tenDaysAgo,
            retire: true,
          });
          yield* seedReady({
            domain: otherDomainId,
            key: "k-other",
            scope: "s-other",
            name: "niceeval-other-account-fffffffff0",
            snapshotId: "sn_other_account",
            at: tenDaysAgo,
          });
        }),
      ),
    );
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (home !== "") await rm(home, { recursive: true, force: true });
  });

  test("ls --remote distinguishes tracked vs untracked niceeval snapshots and omits user snapshots", async () => {
    const lsResult = await Effect.runPromise(
      runSandboxCacheMaintenance({
        action: "ls",
        provider: "instabox",
        states: [],
        olderThan: undefined,
        all: false,
        remote: true,
        untracked: false,
        dry: false,
        json: true,
      }),
    );
    expect(lsResult.exitCode, lsResult.stderr).toBe(0);
    const lsDoc = JSON.parse(lsResult.stdout);
    expect(lsDoc.summary).toMatchObject({ total: 5, ready: 4, deleting: 1, held: 1 });
    expect(lsDoc.remote).toMatchObject({ total: 5, tracked: 4, untracked: 1 });
    expect(lsDoc.remote.snapshots.map((s: { id: string }) => s.id)).not.toContain("sn_user_base");

    const projectFiltered = await Effect.runPromise(
      runSandboxCacheMaintenance({
        action: "ls",
        provider: "instabox",
        project: "v0-21-0",
        states: [],
        olderThan: undefined,
        all: false,
        remote: true,
        untracked: false,
        dry: false,
        json: true,
      }),
    );
    expect(projectFiltered.exitCode, projectFiltered.stderr).toBe(0);
    const filteredDoc = JSON.parse(projectFiltered.stdout);
    expect(filteredDoc.entries.map((e: { snapshotId: string }) => e.snapshotId)).toEqual(["sn_old_ready"]);
    expect(filteredDoc.remote.snapshots.map((s: { id: string }) => s.id)).toEqual(["sn_old_ready"]);
  });

  test("prune --dry previews candidates without mutating the ledger or remote snapshots", async () => {
    const dryResult = await Effect.runPromise(
      runSandboxCacheMaintenance({
        action: "prune",
        provider: "instabox",
        states: [],
        olderThan: "7d",
        all: false,
        remote: false,
        untracked: false,
        dry: true,
        json: true,
      }),
    );
    expect(dryResult.exitCode, dryResult.stderr).toBe(0);
    const dryDoc = JSON.parse(dryResult.stdout);
    expect(dryDoc.dry).toBe(true);
    expect(dryDoc.summary.candidates).toBe(2);
    expect(deletedRemoteIds).toEqual([]);
  });

  test("prune --older-than deletes unheld stale and deleting entries while preserving held, recent, and other-domain entries", async () => {
    const pruneOlderResult = await Effect.runPromise(
      runSandboxCacheMaintenance({
        action: "prune",
        provider: "instabox",
        states: [],
        olderThan: "7d",
        all: false,
        remote: false,
        untracked: false,
        dry: false,
        json: true,
      }),
    );
    expect(pruneOlderResult.exitCode, pruneOlderResult.stderr).toBe(0);
    const pruneOlderDoc = JSON.parse(pruneOlderResult.stdout);
    expect(pruneOlderDoc.summary).toMatchObject({ candidates: 2, deleted: 2, failed: 0 });
    expect([...deletedRemoteIds].sort()).toEqual(["sn_old_ready", "sn_pending_delete"]);
    expect(remoteSnapshots.has("sn_held_ready")).toBe(true);
    expect(remoteSnapshots.has("sn_recent_ready")).toBe(true);
    expect(remoteSnapshots.has("sn_untracked_old")).toBe(true);
    expect(remoteSnapshots.has("sn_user_base")).toBe(true);
  });

  test("prune --untracked deletes only untracked niceeval-* snapshots and never user snapshots", async () => {
    const pruneUntrackedResult = await Effect.runPromise(
      runSandboxCacheMaintenance({
        action: "prune",
        provider: "instabox",
        states: [],
        olderThan: "7d",
        all: false,
        remote: false,
        untracked: true,
        dry: false,
        json: true,
      }),
    );
    expect(pruneUntrackedResult.exitCode, pruneUntrackedResult.stderr).toBe(0);
    const pruneUntrackedDoc = JSON.parse(pruneUntrackedResult.stdout);
    expect(pruneUntrackedDoc.summary).toMatchObject({ candidates: 1, deleted: 1, failed: 0 });
    expect(remoteSnapshots.has("sn_untracked_old")).toBe(false);
    expect(remoteSnapshots.has("sn_user_base")).toBe(true);
    expect(remoteSnapshots.has("sn_held_ready")).toBe(true);
    expect(remoteSnapshots.has("sn_recent_ready")).toBe(true);
  });
});
