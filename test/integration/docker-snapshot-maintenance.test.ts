import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { dockerCacheRepository } from "../../packages/niceeval/src/sandbox/docker-cache-repository-live.ts";
import { openDockerCacheDomain, planTaskBuildGc } from "../../packages/niceeval/src/sandbox/docker-task-build-cache.ts";
import { runSandboxCacheMaintenance } from "../../packages/niceeval/src/sandbox/remote-snapshot/maintenance.ts";
import { startDockerDaemon } from "./fixtures/docker-daemon/daemon.ts";

const longAgo = "2020-01-01T00:00:00.000Z";
// The image cache asks these through the Docker CLI; nothing reaches a real daemon.
const cli = `#!/bin/sh
case "$*" in
  "volume inspect"*) echo fixture-sentinel ;;
  "info --format {{.ID}}") echo fixture-daemon ;;
  "info --format {{.Driver}}") echo overlay2 ;;
  "image inspect"*) for last; do :; done; echo "sha256:\${last##*:}" ;;
  "ps -a"*) ;;
  *) echo "unexpected docker $*" >&2; exit 64 ;;
esac
`;

let root: string;
let daemon: Awaited<ReturnType<typeof startDockerDaemon>>;
let domainId: string;
type Outcome = { readonly snapshotName: string; readonly status: string; readonly reason: string };
let collectable: readonly string[];
let listed: Awaited<ReturnType<typeof maintain>>;
let deletedByPreview: readonly string[];
let outcomes: readonly Outcome[];
const images = { claimed: "", free: "", unused: "", running: "", orphaned: "" };

const maintain = (action: "ls" | "prune", dry = false) =>
  Effect.runPromise(
    runSandboxCacheMaintenance({
      action,
      provider: "docker",
      project: undefined,
      states: [],
      olderThan: undefined,
      all: action === "prune",
      remote: false,
      untracked: false,
      dry,
      json: true,
    }),
  );

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "niceeval-docker-maintenance-"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin/docker"), cli);
  await chmod(join(root, "bin/docker"), 0o755);
  daemon = await startDockerDaemon();
  vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH}`);
  vi.stubEnv("NICEEVAL_HOME", join(root, "home"));
  vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
  vi.stubEnv("DOCKER_HOST", daemon.host);
  ({ domainId } = await openDockerCacheDomain());

  images.claimed = daemon.addImage({});
  images.free = daemon.addImage({});
  for (const [buildKey, imageId] of [
    ["claimed", images.claimed],
    ["free", images.free],
  ] as const)
    await dockerCacheRepository.request({
      repository: "docker-cache",
      operation: "task-publish",
      domainId,
      buildKey,
      tag: `niceeval-build:${imageId.slice("sha256:".length)}`,
      manifestDigest: "fixture-manifest",
      imageId,
      operationId: `publish-${buildKey}`,
      now: longAgo,
      protectedUntil: longAgo,
    });

  const database = new DatabaseSync(join(root, "home/niceeval.sqlite"));
  const names = ["unused", "running", "orphaned"] as const;
  for (const [index, name] of names.entries()) {
    const snapshotName = `niceeval-${name}`;
    images[name] = daemon.addImage({
      parent: images.claimed,
      tag: `niceeval-before-cache:${snapshotName}`,
      labels: {
        "io.niceeval.cache.kind": "before-cache-snapshot",
        "io.niceeval.cache.snapshot-name": snapshotName,
        "io.niceeval.cache.domain-id": domainId,
      },
    });
    database
      .prepare(
        `INSERT INTO before_cache_snapshots
           (artifact_id, provider, execution_domain_id, before_cache_key, base_identity, declaration_json,
            replacement_scope, generation, snapshot_name, snapshot_id, state, created_at, published_at)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 'ready', 1, 1)`,
      )
      // Plans from an image and from a Dockerfile record different modules in the same ledger.
      .run(
        name,
        index === 0 ? "niceeval/dockerfile" : "niceeval/docker-image",
        domainId,
        name,
        images.claimed,
        name,
        index + 1,
        snapshotName,
        images[name],
      );
  }
  database
    .prepare("INSERT INTO before_cache_snapshot_holds VALUES ('gone', 'orphaned', 'sandbox', 'gone-container', NULL, 1)")
    .run();
  database.close();
  daemon.run(images.running);

  collectable = (await planTaskBuildGc(domainId)).candidates.map(({ buildKey }) => buildKey);
  listed = await maintain("ls");
  await maintain("prune", true);
  deletedByPreview = daemon.requests.filter((request) => request.startsWith("DELETE"));
  outcomes = JSON.parse((await maintain("prune")).stdout).outcomes;
}, 30_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await daemon.stop();
  await rm(root, { recursive: true, force: true });
});

// @feature docs/feature/sandbox/README.md#docker-build-inventory
test("a build image that a prefix starts from is not collected", () => {
  expect(collectable).toEqual(["free"]);
});

// @feature docs/feature/sandbox/cli.md#远端-snapshot-before-cache-库存与清理
describe("maintaining Docker snapshots", () => {
  test("ls shows prefixes of image and Dockerfile Sandboxes together", () => {
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).entries.map((entry: { snapshotName: string }) => entry.snapshotName).sort()).toEqual([
      "niceeval-orphaned",
      "niceeval-running",
      "niceeval-unused",
    ]);
  });

  test("a preview changes nothing and pruning keeps only what a container still uses", () => {
    expect(deletedByPreview).toEqual([]);
    expect(Object.fromEntries(outcomes.map(({ snapshotName, status }) => [snapshotName, status]))).toEqual({
      "niceeval-orphaned": "deleted",
      "niceeval-running": "deferred",
      "niceeval-unused": "deleted",
    });
    expect(outcomes.find(({ status }) => status === "deferred")?.reason).toBe("used-by-container");
    expect(daemon.images.has(images.running)).toBe(true);
    expect(daemon.images.has(images.unused)).toBe(false);
    expect(daemon.images.has(images.orphaned)).toBe(false);
  });
});
