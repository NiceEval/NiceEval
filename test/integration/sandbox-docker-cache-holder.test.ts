import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { currentProcessOwnerIdentity } from "../../packages/niceeval/src/coordination/platform/node-process-identity.ts";
import { dockerCacheRepository } from "../../packages/niceeval/src/sandbox/docker-cache-repository-live.ts";
import {
  inventoryTaskBuildDomain,
  makeTaskBuildCacheService,
  openDockerCacheDomain,
  planTaskBuildGc,
} from "../../packages/niceeval/src/sandbox/docker-task-build-cache.ts";

const imageId = `sha256:${"b".repeat(64)}`;
const longAgo = "2020-01-01T00:00:00.000Z";
const build = { buildKey: "holder-fixture", tag: "niceeval-build:holder-fixture", manifestDigest: "fixture-manifest" };

let root: string;
let child: ReturnType<typeof spawn>;

// Only the read-only Docker questions asked by the image cache; nothing reaches a real daemon.
const docker = `#!/bin/sh
case "$*" in
  "volume inspect"*) echo fixture-sentinel ;;
  "info --format {{.ID}}") echo fixture-daemon ;;
  "info --format {{.Driver}}") echo overlay2 ;;
  "image inspect"*) echo ${imageId} ;;
  "ps -a"*) ;;
  *) echo "unexpected docker $*" >&2; exit 64 ;;
esac
`;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "niceeval-docker-holder-"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin/docker"), docker);
  await chmod(join(root, "bin/docker"), 0o755);
  child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH}`);
  vi.stubEnv("NICEEVAL_HOME", join(root, "home"));
  vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
});

afterAll(async () => {
  child?.kill("SIGKILL");
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Publishes an image old enough that only its recorded users can keep it out of a GC plan. */
async function publishOldImage() {
  const { domainId } = await openDockerCacheDomain();
  await dockerCacheRepository.request({
    repository: "docker-cache",
    operation: "task-publish",
    domainId,
    ...build,
    imageId,
    operationId: "fixture-publish",
    now: longAgo,
    protectedUntil: longAgo,
  });
  return domainId;
}

describe("Docker image cache holders", () => {
  type Entries = Awaited<ReturnType<typeof inventoryTaskBuildDomain>>["entries"];
  type Candidates = Awaited<ReturnType<typeof planTaskBuildGc>>["candidates"];
  let ownUse: Entries;
  let afterRelease: Entries;
  let whilePresent: { candidates: Candidates; entries: Entries };
  let afterExit: Candidates;

  beforeAll(async () => {
    const domainId = await publishOldImage();
    const holder = {
      hostId: hostname(),
      bootId: currentProcessOwnerIdentity().bootId,
      pid: child.pid!,
      processStart: "unverifiable-start",
    };
    // The process is present, but its start cannot be matched: nobody can prove that it is not the holder.
    await dockerCacheRepository.request({
      repository: "docker-cache",
      operation: "task-acquire-use",
      domainId,
      ...build,
      imageId,
      leaseId: "fixture-lease",
      rootId: "fixture-root",
      holder,
      now: longAgo,
    });
    whilePresent = {
      candidates: (await planTaskBuildGc(domainId)).candidates,
      entries: (await inventoryTaskBuildDomain()).entries,
    };
    child.kill("SIGKILL");
    await once(child, "exit");
    afterExit = (await planTaskBuildGc(domainId)).candidates;

    const use = await makeTaskBuildCacheService().acquireUse(build.buildKey, build.tag, build.manifestDigest);
    ownUse = (await inventoryTaskBuildDomain()).entries;
    await use.release();
    afterRelease = (await inventoryTaskBuildDomain()).entries;
  }, 30_000);

  // @feature docs/feature/sandbox/README.md#docker-build-inventory
  test("an image stays protected while its holder may still be running", () => {
    expect(whilePresent.candidates).toEqual([]);
    expect(whilePresent.entries).toMatchObject([
      { state: "unverified", leaseCount: 1, liveLeaseCount: 0, unverifiedLeaseCount: 1 },
    ]);
  });

  // @feature docs/feature/sandbox/README.md#docker-build-inventory
  test("a holder that is gone no longer protects the image", () => {
    expect(afterExit).toMatchObject([{ buildKey: build.buildKey, imageId }]);
  });

  // @feature docs/feature/sandbox/README.md#docker-build-inventory
  test("this process can hold a built image and is shown as its live user", () => {
    expect(ownUse).toMatchObject([
      { state: "active-leased", leaseCount: 1, liveLeaseCount: 1, unverifiedLeaseCount: 0 },
    ]);
    expect(afterRelease).toMatchObject([{ state: "cold-reusable", leaseCount: 0 }]);
  });
});
