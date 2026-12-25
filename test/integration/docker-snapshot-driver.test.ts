import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Exit, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { customSandboxBackend, type BeforeCacheStep } from "../../packages/niceeval/src/sandbox/backend.ts";
import { makeDockerSnapshotDriver, streamContains } from "../../packages/niceeval/src/sandbox/docker-snapshot-driver.ts";
import type { BuildKey } from "../../packages/niceeval/src/sandbox/identity.ts";
import type {
  BeforeCacheArtifact,
  DockerfileProviderPlan,
  DockerImageProviderPlan,
} from "../../packages/niceeval/src/sandbox/layer.ts";
import { snapshotLedgerRequest } from "../../packages/niceeval/src/sandbox/remote-snapshot/ledger.ts";
import { remoteSnapshotPreparer } from "../../packages/niceeval/src/sandbox/remote-snapshot/preparer.ts";
import { wrapSingleSandbox, type SandboxRuntimeMaterializeContext } from "../../packages/niceeval/src/sandbox/runtime.ts";
import type { CustomProviderSandbox } from "../../packages/niceeval/src/sandbox/types.ts";
import { userDatabaseHost } from "../../packages/niceeval/src/user-database/index.ts";
import { startDockerDaemon } from "./fixtures/docker-daemon/daemon.ts";

const PROVIDER = "niceeval/docker-image";
const DOMAIN = "fixture-daemon";
const plan = { image: "task:latest", resources: {} } as DockerImageProviderPlan;
// The driver hands this to the container factory, which reads only the plan's public identity.
const runtime = {
  plan: { providerPlan: { provider: "docker", caseKind: "single", build: { caseKey: "case", buildKeys: [] }, identity: {} } },
} as unknown as SandboxRuntimeMaterializeContext;

let home: string;
let daemon: Awaited<ReturnType<typeof startDockerDaemon>>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "niceeval-docker-driver-"));
  daemon = await startDockerDaemon();
  vi.stubEnv("NICEEVAL_HOME", home);
  vi.stubEnv("DOCKER_HOST", daemon.host);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await daemon.stop();
  await rm(home, { recursive: true, force: true });
});

/** A container without Node.js: it answers only what the snapshot protocol asks of any image. */
function startContainer(image: string, files = "") {
  const sandboxId = daemon.run(image, files);
  const container = daemon.containers.get(sandboxId)!;
  const answer = (exitCode: number, stdout = "") => ({ stdout, stderr: "", exitCode });
  const sandbox = {
    sandboxId,
    workdir: "/workspace",
    async runCommand(command: string, args: readonly string[] = []) {
      if (command === "sync") return answer(0);
      if (command === "cat" && args[0] === "/proc/self/mountinfo")
        return answer(0, "1 0 0:1 / / rw - overlay overlay rw\n");
      if (command === "cat") return container.marker === undefined ? answer(1) : answer(0, container.marker);
      if (command !== "sh") return answer(127);
      container.marker = args.at(-2)!;
      return answer(0);
    },
    stop: async () => daemon.remove(sandboxId),
  } as unknown as CustomProviderSandbox;
  return wrapSingleSandbox(customSandboxBackend(sandbox), runtime, { image });
}

const driver = () =>
  makeDockerSnapshotDriver({
    executionDomainId: async () => DOMAIN,
    materializeImage: (_plan, image) => Effect.sync(() => startContainer(image)),
  });

function stepFor(baseIdentity: string, key: string, sensitive: readonly string[] = []): BeforeCacheStep {
  return {
    operationId: `before-${key}`,
    declaration: {
      baseIdentity,
      beforeCacheKey: key,
      declarationDigest: `declaration-${key}`,
      requiredState: "all",
      cacheFormat: "niceeval-docker-cache/current",
      changeFrequency: 1,
      declarationMetadata: {},
    },
    positions: ["install"],
    declaringOwner: "eval:onboarding",
    knownSensitiveValues: sensitive,
  };
}

/** One Invocation; closing it releases what it holds and collects superseded snapshots. */
function invocation<A>(
  runId: string,
  body: (tools: {
    readonly prepare: (step: BeforeCacheStep, files?: string) => Effect.Effect<BeforeCacheArtifact | string, unknown, Scope.Scope>;
    readonly start: (artifact: BeforeCacheArtifact) => Effect.Effect<ReturnType<typeof startContainer>, unknown, Scope.Scope>;
  }) => Effect.Effect<A, unknown, Scope.Scope>,
): Promise<A> {
  const preparer = remoteSnapshotPreparer(driver());
  let files = "";
  const context = {
    runId,
    providerId: PROVIDER,
    buildLocators: new Map(),
    materializeBase: () => Effect.sync(() => startContainer(plan.image, files)),
  };
  return Effect.runPromise(
    Effect.scoped(
      body({
        prepare: Effect.fnUntraced(function* (step, content = "") {
          files = content;
          const found = yield* preparer.lookup(plan, context, [step]);
          if (found._tag === "Hit") return found.artifact;
          if (found._tag === "Degraded") return found.reason;
          const staging = yield* preparer.materializeFrom(plan, context, "staging", { _tag: "Base" }, runtime);
          if (staging._tag === "Degraded") return staging.reason;
          const captured = yield* preparer.capture(plan, context, staging.sandbox, step);
          yield* Effect.promise(() => staging.sandbox.group.stop());
          return captured._tag === "Published" ? captured.artifact : captured.reason;
        }),
        start: Effect.fnUntraced(function* (artifact) {
          const created = yield* preparer.materializeFrom(plan, context, "consumer", { _tag: "Artifact", artifact }, runtime);
          if (created._tag === "Degraded") return yield* Effect.die(new Error(created.detail));
          expect(created.start).toEqual({ _tag: "Restored" });
          return created.sandbox;
        }),
      }),
    ),
  );
}

const ledger = () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* userDatabaseHost.open();
        const listed = yield* snapshotLedgerRequest(database, {
          operation: "list",
          provider: PROVIDER,
          now: yield* Clock.currentTimeMillis,
        });
        if (listed._tag !== "Listed") throw new Error("Unexpected ledger answer");
        return listed.entries.map(({ entry, sandboxHolds }) => ({
          key: entry.before_cache_key,
          state: entry.state,
          sandboxHolds,
        }));
      }),
    ),
  );
const snapshots = () => [...daemon.images.values()].filter((image) => image.labels["io.niceeval.cache.kind"] !== undefined);

// @feature docs/feature/sandbox/README.md#before-cache
describe("Docker prefixes in the shared snapshot ledger", () => {
  test("a prefix is committed once and later Invocations start from it", async () => {
    const step = stepFor(daemon.addImage({ tag: plan.image }), "k1");
    await invocation("first", ({ prepare }) => prepare(step));
    expect(snapshots().map((image) => [...image.tags][0])).toEqual([
      expect.stringMatching(/^niceeval-before-cache:niceeval-onboarding-install-/u),
    ]);
    await invocation("second", ({ prepare, start }) =>
      Effect.gen(function* () {
        const sandbox = yield* start((yield* prepare(step)) as BeforeCacheArtifact);
        expect(daemon.containers.get(sandbox.group.primary.sandboxId)?.image).toBe(snapshots()[0]!.id);
        yield* Effect.promise(() => sandbox.group.stop());
      }),
    );
    expect(daemon.requests.filter((request) => request === "POST /commit")).toHaveLength(1);
    expect(await ledger()).toEqual([{ key: "k1", state: "ready", sandboxHolds: 0 }]);
    expect(daemon.containers.size).toBe(0);
  });

  test("rescheduling an action without changing it keeps its snapshot", async () => {
    const step = stepFor(daemon.addImage({ tag: plan.image }), "k1");
    const first = await invocation("first", ({ prepare }) => prepare(step));
    const rescheduled = { ...step, declaration: { ...step.declaration, changeFrequency: 2 } };
    expect(await invocation("second", ({ prepare }) => prepare(rescheduled))).toEqual(first);
    expect(daemon.requests.filter((request) => request === "POST /commit")).toHaveLength(1);
  });

  test("a changed action replaces the old snapshot and leaves the user's image alone", async () => {
    const base = daemon.addImage({ tag: plan.image });
    await invocation("first", ({ prepare }) => prepare(stepFor(base, "k1")));
    await invocation("second", ({ prepare }) => prepare(stepFor(base, "k2")));
    expect(await ledger()).toEqual([{ key: "k2", state: "ready", sandboxHolds: 0 }]);
    expect(snapshots()).toHaveLength(1);
    expect(daemon.images.get(base)?.tags).toEqual(new Set([plan.image]));
  });

  test("a snapshot that a user's container runs from stays registered without failing the Invocation", async () => {
    const base = daemon.addImage({ tag: plan.image });
    await invocation("first", ({ prepare }) => prepare(stepFor(base, "k1")));
    const mine = daemon.run(snapshots()[0]!.id);
    await invocation("second", ({ prepare }) => prepare(stepFor(base, "k2")));
    expect((await ledger()).map(({ key, state }) => [key, state])).toEqual([["k2", "ready"], ["k1", "deleting"]]);
    expect(daemon.containers.has(mine)).toBe(true);
    daemon.remove(mine);
    await invocation("third", ({ prepare }) => prepare(stepFor(base, "k2")));
    expect(snapshots()).toHaveLength(1);
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
describe("known sensitive bytes in an image without Node.js", () => {
  test.each([
    ["present", "token=s3cret-value;", "sensitive-state", 0],
    ["absent", "token=redacted;", undefined, 1],
  ] as const)("%s: only a clean container is committed", async (_case, files, reason, committed) => {
    const step = stepFor(daemon.addImage({ tag: plan.image }), "k1", ["s3cret-value"]);
    const result = await invocation("first", ({ prepare }) => prepare(step, files));
    expect(typeof result === "string" ? result : undefined).toBe(reason);
    expect(snapshots()).toHaveLength(committed);
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
test("a sensitive value split across stream chunks is found", async () => {
  async function* chunks(...parts: readonly string[]) {
    for (const part of parts) yield Buffer.from(part);
  }
  expect(await streamContains(chunks("xs3", "cr", "et-value"), ["other", "s3cret-value"])).toBe(true);
  expect(await streamContains(chunks("xs3", "cr", "et-valu"), ["other", "s3cret-value"])).toBe(false);
});

// @feature docs/feature/sandbox/README.md#before-cache
describe("snapshots used by containers that outlive their Invocation", () => {
  describe("a kept scene", () => {
    let base: string;
    let kept: string;

    beforeEach(async () => {
      base = daemon.addImage({ tag: plan.image });
      kept = await invocation("first", ({ prepare, start }) =>
        Effect.gen(function* () {
          const sandbox = yield* start((yield* prepare(stepFor(base, "k1"))) as BeforeCacheArtifact);
          sandbox.group.retain();
          return sandbox.group.primary.sandboxId;
        }),
      );
    });

    test.each([
      ["survives its Attempt and holds its snapshot", false, [["k2", "ready", 0], ["k1", "deleting", 1]]],
      ["releases its snapshot once the user deletes it", true, [["k2", "ready", 0]]],
    ] as const)("%s", async (_case, removed, entries) => {
      expect(daemon.containers.has(kept)).toBe(true);
      if (removed) daemon.remove(kept);
      await invocation("second", ({ prepare }) => prepare(stepFor(base, "k2")));
      expect((await ledger()).map(({ key, state, sandboxHolds }) => [key, state, sandboxHolds])).toEqual(entries);
    });
  });

  describe("after a killed process", () => {
    let step: BeforeCacheStep;
    let orphan: string;
    let abandoned: Scope.Closeable;

    beforeEach(async () => {
      step = stepFor(daemon.addImage({ tag: plan.image }), "k1");
      await invocation("first", ({ prepare }) => prepare(step));
      // A killed process runs no finalizers: its instance and hold stay behind.
      abandoned = await Effect.runPromise(Scope.make());
      const preparer = remoteSnapshotPreparer(driver());
      const context = {
        runId: "killed",
        providerId: PROVIDER,
        buildLocators: new Map(),
        materializeBase: () => Effect.sync(() => startContainer(plan.image)),
      };
      orphan = await Effect.runPromise(
        Effect.gen(function* () {
          const found = yield* preparer.lookup(plan, context, [step]);
          if (found._tag !== "Hit") throw new Error(found._tag);
          const source = { _tag: "Artifact", artifact: found.artifact } as const;
          const created = yield* preparer.materializeFrom(plan, context, "consumer", source, runtime);
          if (created._tag !== "Materialized") throw new Error(created.detail);
          return created.sandbox.group.primary.sandboxId;
        }).pipe(Scope.provide(abandoned)),
      );
    });
    afterEach(() => Effect.runPromise(Scope.close(abandoned, Exit.void)));

    test.each([
      ["an instance that still exists keeps its snapshot", false, 1],
      ["an instance confirmed absent releases its snapshot", true, 0],
    ] as const)("%s", async (_case, removed, sandboxHolds) => {
      if (removed) daemon.remove(orphan);
      await invocation("next", ({ prepare }) => prepare(step));
      expect(await ledger()).toEqual([{ key: "k1", state: "ready", sandboxHolds }]);
    });
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
describe("finding the Base image", () => {
  test("a missing image is pulled once for concurrent pairs", async () => {
    daemon.publishToRegistry(plan.image);
    const docker = driver();
    const bases = await Effect.runPromise(
      Effect.all([docker.resolveBase(plan, new Map()), docker.resolveBase(plan, new Map())], { concurrency: 2 }),
    );
    expect(bases.map((base) => base._tag)).toEqual(["Resolved", "Resolved"]);
    expect(daemon.requests.filter((request) => request === "POST /images/create")).toHaveLength(1);
  });

  test("an image with declared volumes is not cached", async () => {
    daemon.addImage({ tag: plan.image, volumes: { "/data": {} } });
    expect(await Effect.runPromise(driver().resolveBase(plan, new Map()))).toMatchObject({
      _tag: "Ineligible",
      code: "mounted-state",
      reason: expect.stringContaining("/data"),
    });
  });

  test("editing a Dockerfile changes the Base but not the place its prefixes replace", async () => {
    const dockerfile = (buildKey: string) =>
      ({
        buildKey: buildKey as BuildKey,
        context: { _tag: "Path", value: "/project" },
        dockerfile: "Dockerfile",
        buildArgs: {},
        target: undefined,
        platform: "linux/amd64",
      }) as unknown as DockerfileProviderPlan;
    const resolve = (buildKey: string, image: string) =>
      Effect.runPromise(driver().resolveBase(dockerfile(buildKey), new Map([[buildKey as BuildKey, image]])));
    const before = await resolve("build:1", daemon.addImage({ tag: "built:1" }));
    const after = await resolve("build:2", daemon.addImage({ tag: "built:2" }));
    if (before._tag !== "Resolved" || after._tag !== "Resolved") throw new Error("Base was not resolved");
    expect(after.baseIdentity).not.toBe(before.baseIdentity);
    expect(after.baseReference).toBe(before.baseReference);
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
test("an image NiceEval did not commit is never removed, and an unanswered query is not absence", async () => {
  const mine = daemon.addImage({ tag: "mine:latest" });
  const docker = driver();
  expect(await Effect.runPromise(Effect.flip(docker.deleteSnapshot(plan, mine)))).toMatchObject({
    operation: "verify-owner",
  });
  expect(daemon.images.has(mine)).toBe(true);
  daemon.setUnavailable(true);
  const instance = { sandboxId: "container9", snapshotId: mine };
  expect(await Effect.runPromise(Effect.flip(docker.instanceExists!(plan, instance)))).toMatchObject({
    operation: "find-instance",
  });
});
