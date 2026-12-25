// rerun: pnpm e2e test --repo lifecycle -- --run test/sandbox-setup-prefix-cache.test.ts

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProcessReceipt, InspectionSuccessDocumentFor } from "@niceeval/testkit";
import { command, only, pollUntil, withProcess, withProjectCopy, withTempDir } from "@niceeval/testkit";
import { expect, test } from "vitest";
import { inspectAttempt } from "./inspection.ts";

interface BeforeCacheEvidence {
  readonly baseVersion: string;
  readonly runtimeMode: string;
  readonly canonicalToken: string;
  readonly buildToken: string;
  readonly fixtureToken: string;
  readonly middleToken: string;
  readonly middleVersion: string;
  readonly envToken: string;
  readonly publicEnv: string;
  readonly fixture: string;
  readonly demand: string;
  readonly sandboxId: string;
}

type BeforeCacheSummary = ReturnType<ProcessReceipt["expTerminal"]>["summary"]["beforeCaches"];

function beforeCacheSummary(receipt: ProcessReceipt): BeforeCacheSummary {
  const setup = receipt.expTerminal().summary.beforeCaches;
  expect(setup.total, receipt.diagnostic()).toBe(setup.hit + setup.prepared + setup.degraded + setup.failed);
  return setup;
}

function humanBeforeCacheLine(summary: BeforeCacheSummary): string {
  return `Before caches: ${summary.hit} hit · ${summary.prepared} prepared · ${summary.degraded} degraded · ${summary.failed} failed (${summary.total} total)`;
}

const niceeval = command(["pnpm", "--silent", "exec", "niceeval"]);
const docker = command(["docker"]);
const binary = resolve("node_modules/.bin/niceeval");
const projectCopy = {
  from: process.cwd(),
  prefix: "niceeval-e2e-before-cache-project-",
  omitTopLevel: [".niceeval", "node_modules", "test"],
  links: [{ from: resolve("node_modules"), to: "node_modules", type: "dir" }],
} as const;

function decodeEvidence(trace: InspectionSuccessDocumentFor<"attempt.trace">["trace"]): BeforeCacheEvidence {
  const messages = trace.conversation.items.flatMap((item) => (item.kind === "message" ? [item] : []));
  const evidenceMessages = messages.filter((item) => item.text.includes("before-cache-evidence:"));
  expect(evidenceMessages, "public Inspection trace must expose exactly one Agent evidence message").toHaveLength(1);
  expect(evidenceMessages[0]!.textTruncated, "public Agent evidence must fit the stable trace projection").toBe(false);
  const encoded = new Set(
    [...evidenceMessages[0]!.text.matchAll(/before-cache-evidence:([A-Za-z0-9_-]+)/gu)].map((match) => match[1]!),
  );
  expect(encoded.size, "public Inspection trace must expose exactly one Agent evidence payload").toBe(1);
  const value = JSON.parse(Buffer.from([...encoded][0]!, "base64url").toString("utf8")) as Partial<BeforeCacheEvidence>;
  for (const key of [
    "baseVersion",
    "runtimeMode",
    "canonicalToken",
    "buildToken",
    "fixtureToken",
    "middleToken",
    "middleVersion",
    "envToken",
    "publicEnv",
    "fixture",
    "demand",
    "sandboxId",
  ] as const) {
    expect(value[key], `${key} must be a non-empty public evidence string`).toEqual(expect.any(String));
    expect(value[key]!.length, `${key} must be non-empty`).toBeGreaterThan(0);
  }
  return value as BeforeCacheEvidence;
}

async function waitForSandboxGone(sandboxId: string, cwd: string): Promise<void> {
  await pollUntil(
    async () => {
      const inspected = await docker.run(["inspect", sandboxId], { cwd });
      return inspected.exitCode !== 0 ? true : undefined;
    },
    { timeoutMs: 15_000, intervalMs: 100, label: `private BeforeCache clone ${sandboxId} to be removed` },
  );
}

async function containersForInvocation(pid: number, cwd: string): Promise<readonly string[]> {
  const result = await docker.run(["ps", "-a", "--filter", `label=niceeval.pid=${pid}`, "--format", "{{.ID}}"], {
    cwd,
  });
  expect(result.exitCode, result.diagnostic()).toBe(0);
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

type BeforeCacheResumeLayer = 1 | 2 | 3;

const layerTokenPaths = [
  ".before-cache/fixture-token",
  ".before-cache/middle-token",
  ".before-cache/env-token",
] as const;

async function waitForResumeGate(pid: number, root: string, afterLayer: BeforeCacheResumeLayer): Promise<string> {
  const gate = `.before-cache/resume-after-${afterLayer}`;
  return pollUntil(
    async () => {
      for (const id of await containersForInvocation(pid, root)) {
        const reached = await docker.run(
          ["exec", id, "sh", "-lc", `test -f ${gate}/entered && test -p ${gate}/release.fifo`],
          { cwd: root },
        );
        if (reached.exitCode === 0) return id;
      }
      return undefined;
    },
    { timeoutMs: 180_000, intervalMs: 25, label: `Docker before-cache gate after layer ${afterLayer}` },
  );
}

async function readPublishedLayerTokens(
  containerId: string,
  root: string,
  completedLayers: BeforeCacheResumeLayer,
): Promise<readonly string[]> {
  const paths = layerTokenPaths.slice(0, completedLayers);
  const result = await docker.run(
    ["exec", containerId, "sh", "-lc", paths.map((path) => `cat ${path}; printf '\\n'`).join("; ")],
    { cwd: root },
  );
  expect(result.exitCode, result.diagnostic()).toBe(0);
  const tokens = result.stdout.trim().split(/\r?\n/u);
  expect(tokens, result.diagnostic()).toHaveLength(completedLayers);
  for (const token of tokens) expect(token).toMatch(/^[0-9a-f-]{36}$/u);
  return tokens;
}

async function releaseResumeGate(containerId: string, root: string, afterLayer: BeforeCacheResumeLayer): Promise<void> {
  const gate = `.before-cache/resume-after-${afterLayer}`;
  const released = await docker.run(["exec", containerId, "sh", "-lc", `printf 'release\\n' > ${gate}/release.fifo`], {
    cwd: root,
    timeoutMs: 15_000,
  });
  expect(released.exitCode, released.diagnostic()).toBe(0);
}

function evidenceLayerTokens(evidence: BeforeCacheEvidence): readonly string[] {
  return [evidence.fixtureToken, evidence.middleToken, evidence.envToken];
}

interface InvokeOptions {
  readonly experimentId?: string;
  readonly image?: string;
  readonly baseVersion?: string;
  readonly mode?:
    | "default"
    | "dynamic-tools"
    | "external-tmpfs"
    | "contention"
    | "capture-cancellation"
    | "layer-resume"
    | "canonical-json";
  readonly canonicalVariant?: "alpha" | "beta";
  readonly middleVersion?: "alpha" | "beta";
  readonly cancelAfter?: BeforeCacheResumeLayer;
  readonly niceevalHome?: string;
}

function invocationEnvironment(
  root: string,
  publicEnv: "PUBLIC_MODE=alpha\n" | "PUBLIC_MODE=beta\n",
  options: InvokeOptions,
): NodeJS.ProcessEnv {
  const mode = options.mode ?? "default";
  return {
    NICEEVAL_E2E_BEFORE_CACHE_PUBLIC_ENV: publicEnv,
    NICEEVAL_E2E_BEFORE_CACHE_MODE: mode,
    ...(options.image === undefined ? {} : { NICEEVAL_E2E_BEFORE_CACHE_IMAGE: options.image }),
    ...(options.canonicalVariant === undefined
      ? {}
      : { NICEEVAL_E2E_BEFORE_CACHE_CANONICAL_VARIANT: options.canonicalVariant }),
    ...(options.middleVersion === undefined ? {} : { NICEEVAL_E2E_BEFORE_CACHE_MIDDLE_VERSION: options.middleVersion }),
    ...(options.cancelAfter === undefined
      ? {}
      : { NICEEVAL_E2E_BEFORE_CACHE_CANCEL_AFTER: String(options.cancelAfter) }),
    NICEEVAL_HOME: options.niceevalHome ?? join(root, ".niceeval-user"),
  };
}

async function invoke(
  root: string,
  demand: "v1" | "v2",
  publicEnv: "PUBLIC_MODE=alpha\n" | "PUBLIC_MODE=beta\n",
  options: InvokeOptions = {},
): Promise<BeforeCacheEvidence> {
  return (await invokeDetailed(root, demand, publicEnv, options)).evidence;
}

async function invokeDetailed(
  root: string,
  demand: "v1" | "v2",
  publicEnv: "PUBLIC_MODE=alpha\n" | "PUBLIC_MODE=beta\n",
  options: InvokeOptions = {},
): Promise<{
  readonly evidence: BeforeCacheEvidence;
  readonly diagnostic: string;
  readonly beforeCaches: BeforeCacheSummary;
}> {
  const invocationEnv = invocationEnvironment(root, publicEnv, options);
  const run = await niceeval.run(["exp", options.experimentId ?? "before-cache", "--rerun", "all", "--json"], {
    cwd: root,
    env: invocationEnv,
    timeoutMs: 360_000,
  });
  return inspectCompletedInvocation(root, demand, publicEnv, options, invocationEnv, run);
}

/** The snapshots an ended Invocation leaves are listed, unused, present in Docker, and protect the image they start from. */
async function assertBeforeCacheInventory(root: string, niceevalHome: string): Promise<void> {
  const env = { NICEEVAL_HOME: niceevalHome };
  const listed = await niceeval.run(["sandbox", "cache", "ls", "--provider", "docker", "--json"], { cwd: root, env });
  expect(listed.exitCode, listed.diagnostic()).toBe(0);
  const { entries } = listed.json<{
    readonly entries: readonly {
      readonly snapshotName: string;
      readonly snapshotId: string;
      readonly executionDomainId: string;
    }[];
  }>();
  expect(entries.length, listed.diagnostic()).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry).toMatchObject({
      provider: "niceeval/dockerfile",
      state: "ready",
      snapshotId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      baseIdentity: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      inUse: false,
    });
    const image = await docker.run(["image", "inspect", `niceeval-before-cache:${entry.snapshotName}`], { cwd: root });
    expect(image.exitCode, image.diagnostic()).toBe(0);
    expect(JSON.parse(image.stdout)).toMatchObject([{ Id: entry.snapshotId }]);
  }
  expect(listed.stdout).not.toMatch(/declaration|leaseToken|lease_token/iu);

  const human = await niceeval.run(["sandbox", "cache", "ls", "--provider", "docker"], { cwd: root, env });
  expect(human.exitCode, human.diagnostic()).toBe(0);
  for (const { snapshotName } of entries) expect(human.stdout).toContain(snapshotName);

  const domainId = only([...new Set(entries.map((entry) => entry.executionDomainId))], () => true, listed.diagnostic());
  const preview = await niceeval.run(["docker", "cache", "gc", "--domain", domainId, "--json"], { cwd: root, env });
  expect(preview.exitCode, preview.diagnostic()).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ plan: { candidates: [] } });
}

async function inspectCompletedInvocation(
  root: string,
  demand: "v1" | "v2",
  publicEnv: "PUBLIC_MODE=alpha\n" | "PUBLIC_MODE=beta\n",
  options: InvokeOptions,
  invocationEnv: NodeJS.ProcessEnv,
  run: ProcessReceipt,
): Promise<{
  readonly evidence: BeforeCacheEvidence;
  readonly diagnostic: string;
  readonly beforeCaches: BeforeCacheSummary;
}> {
  const mode = options.mode ?? "default";
  let runDiagnostic = run.diagnostic();
  if (run.exitCode === 1 && run.stdout.length > 0) {
    const failure = run.expErrorEvents().find((event) => event.locator !== undefined);
    if (failure?.locator) {
      const execution = await niceeval.run(["show", failure.locator, "execution", "--json"], {
        cwd: root,
        env: invocationEnv,
      });
      runDiagnostic += `\n\n${execution.diagnostic()}`;
    }
  }
  expect(run.exitCode, runDiagnostic).toBe(0);
  expect(run.expReceipt(), run.diagnostic()).toMatchObject({ completion: "completed" });
  expect(run.expReceipt(), "InvocationReceipt must remain a lightweight hand-off").not.toHaveProperty("beforeCaches");
  const beforeCaches = beforeCacheSummary(run);
  const evaluation = only(run.expEvalEvents(), (event) => event.evalId === "before-cache", run.diagnostic());
  expect(evaluation, run.diagnostic()).toMatchObject({
    experimentId: options.experimentId ?? "before-cache",
    verdict: "passed",
    attempts: 1,
    passed: 1,
  });

  const inspected = await inspectAttempt(niceeval, root, evaluation.locator, "attempt.trace", {
    cwd: root,
    env: invocationEnv,
  });
  expect(inspected.receipt.exitCode, inspected.receipt.diagnostic()).toBe(0);
  const traceDocument = inspected.receipt.attemptTrace();
  expect(traceDocument).toMatchObject({
    operation: "attempt.trace",
  });
  const evidence = decodeEvidence(traceDocument.trace);
  expect(evidence).toMatchObject({
    demand,
    publicEnv,
    fixture: "stable before-cache fixture\n",
    baseVersion: options.baseVersion ?? "default",
    runtimeMode: mode,
    canonicalToken: mode === "canonical-json" ? expect.any(String) : "not-requested",
    middleVersion: options.middleVersion ?? "alpha",
  });
  await waitForSandboxGone(evidence.sandboxId, root);
  return { evidence, diagnostic: run.diagnostic(), beforeCaches };
}

async function interruptAfterPublishedLayer(
  root: string,
  afterLayer: BeforeCacheResumeLayer,
  options: InvokeOptions,
): Promise<{ readonly tokens: readonly string[]; readonly diagnostic: string }> {
  const invocationEnv = invocationEnvironment(root, "PUBLIC_MODE=alpha\n", options);
  const interrupted = await withProcess(
    [binary, "exp", "before-cache", "--rerun", "all", "--json"],
    {
      cwd: root,
      env: invocationEnv,
      processGroup: true,
      timeoutMs: 360_000,
      graceMs: 10_000,
    },
    async (controlled) => {
      const pid = controlled.pid;
      expect(pid, "NiceEval invocation must expose its provider ownership pid").toEqual(expect.any(Number));
      const containerId = await waitForResumeGate(pid!, root, afterLayer);
      const tokens = await readPublishedLayerTokens(containerId, root, afterLayer);
      // Exercise the non-TTY process-group signal used by shell/CI callers.
      process.kill(-pid!, "SIGINT");
      const receipt = await controlled.done;
      const preview = await niceeval.run(["exp", "before-cache", "--dry", "--json"], {
        cwd: root,
        env: invocationEnv,
      });
      expect(preview.exitCode, preview.diagnostic()).toBe(0);
      expect(receipt.exitCode, receipt.diagnostic()).toBe(130);
      expect(receipt.expReceipt(), receipt.diagnostic()).toMatchObject({ completion: "interrupted" });
      for (const runId of receipt.expReceipt().createdRunIds) {
        const shown = await niceeval.run(["show", `run:${runId}`, "--json"], { cwd: root, env: invocationEnv });
        expect(shown.exitCode, shown.diagnostic()).toBe(0);
        expect(shown.run().run).toMatchObject({ value: { state: "interrupted" } });
        for (const slot of shown.run().run.plannedAttempts) {
          expect(slot.publication).toMatchObject({ state: "absent", reason: "interrupted-before-publication" });
        }
      }
      return { pid: pid!, tokens, diagnostic: receipt.diagnostic() };
    },
  );
  await pollUntil(
    async () => ((await containersForInvocation(interrupted.pid, root)).length === 0 ? true : undefined),
    { timeoutMs: 15_000, intervalMs: 100, label: `cancelled layer-${afterLayer} staging cleanup` },
  );
  return { tokens: interrupted.tokens, diagnostic: interrupted.diagnostic };
}

async function retryAndReleaseLayerGate(
  root: string,
  afterLayer: BeforeCacheResumeLayer,
  options: InvokeOptions,
): Promise<{ readonly evidence: BeforeCacheEvidence; readonly diagnostic: string }> {
  const invocationEnv = invocationEnvironment(root, "PUBLIC_MODE=alpha\n", options);
  const receipt = await withProcess(
    [binary, "exp", "before-cache", "--rerun", "all", "--json"],
    {
      cwd: root,
      env: invocationEnv,
      processGroup: true,
      timeoutMs: 360_000,
      graceMs: 10_000,
    },
    async (controlled) => {
      const pid = controlled.pid;
      expect(pid, "NiceEval retry must expose its provider ownership pid").toEqual(expect.any(Number));
      const containerId = await waitForResumeGate(pid!, root, afterLayer);
      await releaseResumeGate(containerId, root, afterLayer);
      return controlled.done;
    },
  );
  return inspectCompletedInvocation(root, "v1", "PUBLIC_MODE=alpha\n", options, invocationEnv, receipt);
}

// Every case owns a private project copy, NiceEval home, image identity, and
// process-labelled containers. Keep the real Docker coverage while allowing
// Vitest to overlap these otherwise independent provider journeys.

// @feature docs/feature/sandbox/README.md
// @regression memory/before-cache-declaration-attribution.md

test.concurrent("独立 Invocation 只重新执行变化的 Sandbox setup 后缀，并为每个 Attempt 提供私有 writable clone", async () => {
  const startedAt = performance.now();
  const checkpoint = (stage: string, summary?: BeforeCacheSummary) => {
    console.info(
      "before-cache suffix journey",
      JSON.stringify({
        stage,
        elapsedMs: Math.round(performance.now() - startedAt),
        ...(summary === undefined ? {} : { beforeCaches: summary }),
      }),
    );
  };
  await withTempDir("niceeval-e2e-before-cache-owner-home-", async (niceevalHome) =>
    withProjectCopy(projectCopy, async ({ root }) => {
      // A unique context byte makes the first invocation a true cold BuildKey even
      // when a reliability repetition reuses the same host Docker daemon.
      await writeFile(join(root, "fixtures/before-cache/image/build-seed.txt"), `${randomUUID()}\n`, "utf8");

      checkpoint("cold invocation started");
      const coldRun = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", { niceevalHome });
      checkpoint("cold invocation inspected", coldRun.beforeCaches);
      const cold = coldRun.evidence;
      await assertBeforeCacheInventory(root, niceevalHome);
      checkpoint("cache inventory and GC inspected");

      const evalPath = join(root, "evals/before-cache.eval.ts");
      const originalEval = await readFile(evalPath, "utf8");
      const changedEval = originalEval
        .replace('const DEMAND = "v1";', 'const DEMAND = "v2";')
        .replace("changeFrequency.frequent + 10", "changeFrequency.frequent + 11");
      expect(changedEval, "the private project copy must change the Eval result demand").not.toBe(originalEval);
      await writeFile(evalPath, changedEval, "utf8");

      // A different Experiment owns the same ordered action content. Scheduling
      // metadata changes without changing that order must also retain the cache.
      const experimentSource = await readFile(join(root, "experiments/before-cache.ts"), "utf8");
      const movedDeclaration = experimentSource
        .replace("changeFrequency: 20,", "changeFrequency: 21,")
        .replace("changeFrequency: 25,", "changeFrequency: 26,")
        .replace('dependsOn: [actionRef("fixture-execution-probe")],', "");
      expect(movedDeclaration).not.toBe(experimentSource);
      await writeFile(join(root, "experiments/before-cache-shared.ts"), movedDeclaration, "utf8");
      checkpoint("changed demand invocation started");
      const changedDemandRun = await invokeDetailed(root, "v2", "PUBLIC_MODE=alpha\n", {
        niceevalHome,
        experimentId: "before-cache-shared",
      });
      checkpoint("changed demand invocation inspected", changedDemandRun.beforeCaches);
      const changedDemand = changedDemandRun.evidence;
      expect(changedDemandRun.beforeCaches.hit).toBe(changedDemandRun.beforeCaches.total);
      expect(changedDemandRun.beforeCaches.prepared).toBe(0);
      expect(changedDemandRun.beforeCaches.failed).toBe(0);
      const demandDiagnostic = `${coldRun.diagnostic}\n${changedDemandRun.diagnostic}`;
      expect(changedDemand.buildToken, demandDiagnostic).toBe(cold.buildToken);
      expect(changedDemand.fixtureToken, demandDiagnostic).toBe(cold.fixtureToken);
      expect(changedDemand.middleToken, demandDiagnostic).toBe(cold.middleToken);
      expect(changedDemand.envToken, demandDiagnostic).toBe(cold.envToken);

      checkpoint("changed middle invocation started");
      const changedMiddle = await invokeDetailed(root, "v2", "PUBLIC_MODE=alpha\n", {
        middleVersion: "beta",
        niceevalHome,
      });
      checkpoint("changed middle invocation inspected", changedMiddle.beforeCaches);
      // The changed step and the one after it are prepared again; everything before them is reused.
      expect(changedMiddle.beforeCaches.prepared).toBe(2);
      expect(changedMiddle.beforeCaches.hit).toBe(changedMiddle.beforeCaches.total - 2);
      expect(changedMiddle.beforeCaches.failed).toBe(0);
      expect(changedMiddle.evidence.buildToken).toBe(cold.buildToken);
      expect(changedMiddle.evidence.fixtureToken).toBe(cold.fixtureToken);
      expect(changedMiddle.evidence.middleToken).not.toBe(changedDemand.middleToken);
      expect(changedMiddle.evidence.envToken).not.toBe(changedDemand.envToken);

      checkpoint("changed env invocation started");
      const changedEnv = await invokeDetailed(root, "v2", "PUBLIC_MODE=beta\n", {
        middleVersion: "beta",
        niceevalHome,
      });
      checkpoint("changed env invocation inspected", changedEnv.beforeCaches);
      expect(changedEnv.evidence.buildToken).toBe(cold.buildToken);
      expect(changedEnv.evidence.fixtureToken).toBe(cold.fixtureToken);
      expect(changedEnv.evidence.middleToken).toBe(changedMiddle.evidence.middleToken);
      expect(changedEnv.evidence.envToken).not.toBe(changedMiddle.evidence.envToken);

      checkpoint("human cache-hit invocation started");
      const human = await niceeval.run(["exp", "before-cache", "--rerun", "all"], {
        cwd: root,
        env: invocationEnvironment(root, "PUBLIC_MODE=beta\n", {
          middleVersion: "beta",
          niceevalHome,
        }),
        timeoutMs: 360_000,
      });
      expect(human.exitCode, human.diagnostic()).toBe(0);
      expect(human.stdout).toContain(humanBeforeCacheLine(changedDemandRun.beforeCaches));
      checkpoint("human cache-hit invocation completed");

      expect(
        new Set([
          cold.sandboxId,
          changedDemand.sandboxId,
          changedMiddle.evidence.sandboxId,
          changedEnv.evidence.sandboxId,
        ]).size,
      ).toBe(4);
    }),
  );
});

// @feature docs/feature/sandbox/README.md

test.concurrent("浮动 Docker tag 改指后从新的 exact Base 建立准备前缀", async () => {
  await withProjectCopy(projectCopy, async ({ root }) => {
    const image = `niceeval-e2e/before-cache-floating:${randomUUID()}`;
    const context = join(root, "fixtures/before-cache/image");
    try {
      const firstBuild = await docker.run(["build", "--build-arg", "SETUP_BASE_VERSION=v1", "--tag", image, context], {
        cwd: root,
        timeoutMs: 180_000,
      });
      expect(firstBuild.exitCode, firstBuild.diagnostic()).toBe(0);
      const first = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", { image, baseVersion: "v1" });

      const secondBuild = await docker.run(["build", "--build-arg", "SETUP_BASE_VERSION=v2", "--tag", image, context], {
        cwd: root,
        timeoutMs: 180_000,
      });
      expect(secondBuild.exitCode, secondBuild.diagnostic()).toBe(0);
      const second = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", { image, baseVersion: "v2" });

      expect(second.buildToken).not.toBe(first.buildToken);
      expect(second.fixtureToken).not.toBe(first.fixtureToken);
      expect(second.sandboxId).not.toBe(first.sandboxId);
    } finally {
      await docker.run(["image", "rm", image], { cwd: root });
    }
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("危险名称 Action metadata 内容相同则命中，alpha 与 beta 间不碰撞", async () => {
  await withTempDir("niceeval-e2e-before-cache-canonical-json-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root }) => {
      await writeFile(join(root, "fixtures/before-cache/image/build-seed.txt"), `${randomUUID()}\n`, "utf8");
      const alpha = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", {
        mode: "canonical-json",
        canonicalVariant: "alpha",
        niceevalHome,
      });
      const alphaAgain = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", {
        mode: "canonical-json",
        canonicalVariant: "alpha",
        niceevalHome,
      });
      expect(alphaAgain.evidence.canonicalToken).toBe(alpha.evidence.canonicalToken);

      const beta = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", {
        mode: "canonical-json",
        canonicalVariant: "beta",
        niceevalHome,
      });
      expect(beta.evidence.canonicalToken).not.toBe(alpha.evidence.canonicalToken);
    });
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("缺少 runner tools 的镜像在准备时安装一次，之后的 Invocation 直接复用", async () => {
  await withProjectCopy(projectCopy, async ({ root }) => {
    const image = `niceeval-e2e/before-cache-dynamic-tools:${randomUUID()}`;
    const context = join(root, "fixtures/before-cache/image");
    try {
      const built = await docker.run(
        ["build", "--file", join(context, "Dockerfile.dynamic-tools"), "--tag", image, context],
        { cwd: root, timeoutMs: 180_000 },
      );
      expect(built.exitCode, built.diagnostic()).toBe(0);
      const first = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", {
        image,
        baseVersion: "dynamic-tools",
        mode: "dynamic-tools",
      });
      const second = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", {
        image,
        baseVersion: "dynamic-tools",
        mode: "dynamic-tools",
      });
      expect(second.buildToken).toBe(first.buildToken);
      expect(second.fixtureToken).toBe(first.fixtureToken);
      expect(second.envToken).toBe(first.envToken);
      expect(second.sandboxId).not.toBe(first.sandboxId);
    } finally {
      await docker.run(["image", "rm", image], { cwd: root });
    }
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("tmpfs 外置 mutable state 为 Unsupported 且每次都真实重放", async () => {
  await withProjectCopy(projectCopy, async ({ root }) => {
    await writeFile(join(root, "fixtures/before-cache/image/build-seed.txt"), `${randomUUID()}\n`, "utf8");
    const first = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", { mode: "external-tmpfs" });
    const second = await invoke(root, "v1", "PUBLIC_MODE=alpha\n", { mode: "external-tmpfs" });
    expect(second.buildToken).toBe(first.buildToken);
    expect(second.fixtureToken).not.toBe(first.fixtureToken);
    expect(second.envToken).not.toBe(first.envToken);
    expect(second.sandboxId).not.toBe(first.sandboxId);
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("两个 Invocation 同时需要同一前缀时只准备一次，后到者等待并复用", async () => {
  await withTempDir("niceeval-e2e-before-cache-contention-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root: firstRoot }) => {
      await withProjectCopy(projectCopy, async ({ root: secondRoot }) => {
        const image = `niceeval-e2e/before-cache-contention:${randomUUID()}`;
        const context = join(firstRoot, "fixtures/before-cache/image");
        try {
          const built = await docker.run(["build", "--tag", image, context], {
            cwd: firstRoot,
            timeoutMs: 360_000,
          });
          expect(built.exitCode, built.diagnostic()).toBe(0);
          const [first, second] = await Promise.all([
            invokeDetailed(firstRoot, "v1", "PUBLIC_MODE=alpha\n", {
              image,
              mode: "contention",
              niceevalHome,
            }),
            invokeDetailed(secondRoot, "v1", "PUBLIC_MODE=alpha\n", {
              image,
              mode: "contention",
              niceevalHome,
            }),
          ]);
          const diagnostic = `${first.diagnostic}\n\n--- competing invocation ---\n\n${second.diagnostic}`;
          expect(second.evidence.fixtureToken, diagnostic).toBe(first.evidence.fixtureToken);
          expect(second.evidence.envToken, diagnostic).toBe(first.evidence.envToken);
          expect(second.evidence.sandboxId).not.toBe(first.evidence.sandboxId);
          expect(first.beforeCaches.prepared + second.beforeCaches.prepared, diagnostic).toBe(first.beforeCaches.total);
        } finally {
          await docker.run(["image", "rm", image], { cwd: firstRoot });
        }
      });
    });
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("SIGINT 在真实 Docker commit 中取消后不留下容器，重试能正常准备", async () => {
  await withTempDir("niceeval-e2e-before-cache-cancellation-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root }) => {
      const image = `niceeval-e2e/before-cache-cancellation:${randomUUID()}`;
      const context = join(root, "fixtures/before-cache/image");
      try {
        const built = await docker.run(["build", "--tag", image, context], { cwd: root, timeoutMs: 180_000 });
        expect(built.exitCode, built.diagnostic()).toBe(0);
        const interrupted = await withProcess(
          [binary, "exp", "before-cache", "--rerun", "all", "--json"],
          {
            cwd: root,
            env: {
              NICEEVAL_E2E_BEFORE_CACHE_PUBLIC_ENV: "PUBLIC_MODE=alpha\n",
              NICEEVAL_E2E_BEFORE_CACHE_IMAGE: image,
              NICEEVAL_E2E_BEFORE_CACHE_MODE: "capture-cancellation",
              NICEEVAL_HOME: niceevalHome,
            },
            processGroup: true,
            timeoutMs: 360_000,
            graceMs: 10_000,
          },
          async (controlled) => {
            const pid = controlled.pid;
            expect(pid, "NiceEval invocation must expose its provider ownership pid").toEqual(expect.any(Number));
            await pollUntil(
              async () => {
                const ids = await containersForInvocation(pid!, root);
                for (const id of ids) {
                  const status = await docker.run(["inspect", "--format", "{{.State.Status}}", id], { cwd: root });
                  if (status.exitCode === 0 && status.stdout.trim() === "paused") return id;
                }
                return undefined;
              },
              { timeoutMs: 60_000, intervalMs: 25, label: "Docker container paused for the before-cache commit" },
            );
            expect(controlled.signal("SIGINT")).toBe(true);
            const receipt = await controlled.done;
            expect(receipt.exitCode, receipt.diagnostic()).toBe(130);
            expect(receipt.expReceipt(), receipt.diagnostic()).toMatchObject({ completion: "interrupted" });
            return { receipt, pid: pid! };
          },
        );
        expect(interrupted.receipt.exitCode).toBe(130);
        await pollUntil(
          async () => ((await containersForInvocation(interrupted.pid, root)).length === 0 ? true : undefined),
          { timeoutMs: 15_000, intervalMs: 100, label: "cancelled before-cache staging and clone cleanup" },
        );

        const retry = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", {
          image,
          mode: "capture-cancellation",
          niceevalHome,
        });
        expect(retry.evidence.runtimeMode).toBe("capture-cancellation");
      } finally {
        await docker.run(["image", "rm", image], { cwd: root });
      }
    });
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("SIGINT 在任一已发布 Docker setup 层后取消，重试从该层继续", async () => {
  await withTempDir("niceeval-e2e-before-cache-resume-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root }) => {
      const image = `niceeval-e2e/before-cache-resume:${randomUUID()}`;
      const context = join(root, "fixtures/before-cache/image");
      try {
        const built = await docker.run(["build", "--tag", image, context], { cwd: root, timeoutMs: 180_000 });
        expect(built.exitCode, built.diagnostic()).toBe(0);

        for (const afterLayer of [1, 2, 3] as const) {
          const options: InvokeOptions = {
            image,
            mode: "layer-resume",
            cancelAfter: afterLayer,
            niceevalHome,
          };
          const interrupted = await interruptAfterPublishedLayer(root, afterLayer, options);
          const retry = await retryAndReleaseLayerGate(root, afterLayer, options);
          expect(
            evidenceLayerTokens(retry.evidence).slice(0, afterLayer),
            `retry after layer ${afterLayer} must restore every already-published token\n` +
              `${interrupted.diagnostic}\n\n--- retry ---\n${retry.diagnostic}`,
          ).toEqual(interrupted.tokens);
        }
      } finally {
        await docker.run(["image", "rm", image], { cwd: root });
      }
    });
  });
}, 600_000);

// @feature docs/feature/sandbox/README.md

test.concurrent("没有 Node.js 的镜像首次运行时，同批并发 Attempt 只准备一次，再次运行直接命中", async () => {
  await withTempDir("niceeval-e2e-before-cache-no-node-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root }) => {
      const image = `niceeval-e2e/before-cache-no-node:${randomUUID()}`;
      const context = join(root, "fixtures/before-cache/image");
      try {
        const built = await docker.run(
          ["build", "--file", join(context, "Dockerfile.no-node"), "--tag", image, context],
          { cwd: root, timeoutMs: 180_000 },
        );
        expect(built.exitCode, built.diagnostic()).toBe(0);
        const run = async (journal: string) => {
          const receipt = await niceeval.run(["exp", "no-node-image", "--rerun", "all", "--no-early-exit", "--json"], {
            cwd: root,
            env: {
              NICEEVAL_HOME: niceevalHome,
              NICEEVAL_E2E_BEFORE_CACHE_IMAGE: image,
              NICEEVAL_E2E_NO_NODE_JOURNAL: join(root, journal),
            },
            timeoutMs: 360_000,
          });
          expect(receipt.exitCode, receipt.diagnostic()).toBe(0);
          const lines = (await readFile(join(root, journal), "utf8")).trim().split("\n");
          const attempts = lines.map(
            (line) => JSON.parse(line) as { readonly token: string; readonly container: string },
          );
          expect(attempts, receipt.diagnostic()).toHaveLength(3);
          expect(new Set(attempts.map(({ container }) => container)).size).toBe(3);
          return {
            tokens: [...new Set(attempts.map(({ token }) => token))],
            summary: beforeCacheSummary(receipt),
            diagnostic: receipt.diagnostic(),
          };
        };

        const cold = await run("cold.ndjson");
        expect(cold.tokens, cold.diagnostic).toHaveLength(1);
        expect(cold.summary, cold.diagnostic).toMatchObject({ hit: 0, prepared: cold.summary.total });
        expect(cold.summary.total).toBeGreaterThan(0);
        const warm = await run("warm.ndjson");
        expect(warm.tokens, warm.diagnostic).toEqual(cold.tokens);
        expect(warm.summary, warm.diagnostic).toMatchObject({ hit: warm.summary.total, prepared: 0 });
      } finally {
        await docker.run(["image", "rm", image], { cwd: root });
      }
    });
  });
});

// @feature docs/feature/sandbox/README.md

test.concurrent("进程被强杀后，它占用的 snapshot 在容器删除后由下一次 Invocation 释放", async () => {
  await withTempDir("niceeval-e2e-before-cache-killed-home-", async (niceevalHome) => {
    await withProjectCopy(projectCopy, async ({ root }) => {
      const image = `niceeval-e2e/before-cache-killed:${randomUUID()}`;
      const context = join(root, "fixtures/before-cache/image");
      const sandboxHolds = async () => {
        const listed = await niceeval.run(["sandbox", "cache", "ls", "--provider", "docker", "--json"], {
          cwd: root,
          env: { NICEEVAL_HOME: niceevalHome },
        });
        expect(listed.exitCode, listed.diagnostic()).toBe(0);
        const { entries } = listed.json<{ readonly entries: readonly { readonly sandboxHolds: number }[] }>();
        return entries.reduce((total, entry) => total + entry.sandboxHolds, 0);
      };
      try {
        const built = await docker.run(["build", "--tag", image, context], { cwd: root, timeoutMs: 180_000 });
        expect(built.exitCode, built.diagnostic()).toBe(0);
        const first = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", { image, niceevalHome });
        expect(await sandboxHolds()).toBe(0);

        // This Invocation starts from the first layer's snapshot and dies while it runs the next action.
        const options: InvokeOptions = { image, niceevalHome, mode: "layer-resume", cancelAfter: 1 };
        const orphan = await withProcess(
          [binary, "exp", "before-cache", "--rerun", "all", "--json"],
          {
            cwd: root,
            env: invocationEnvironment(root, "PUBLIC_MODE=alpha\n", options),
            processGroup: true,
            timeoutMs: 360_000,
            graceMs: 10_000,
          },
          async (controlled) => {
            const containerId = await waitForResumeGate(controlled.pid!, root, 1);
            expect(await readPublishedLayerTokens(containerId, root, 1)).toEqual([first.evidence.fixtureToken]);
            process.kill(-controlled.pid!, "SIGKILL");
            await controlled.done;
            return containerId;
          },
        );
        expect(await sandboxHolds()).toBe(1);

        // While the container exists, its snapshot stays protected.
        const during = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", { image, niceevalHome });
        expect(during.evidence.fixtureToken, during.diagnostic).toBe(first.evidence.fixtureToken);
        expect(await sandboxHolds()).toBe(1);

        const removed = await docker.run(["rm", "--force", orphan], { cwd: root });
        expect(removed.exitCode, removed.diagnostic()).toBe(0);
        const after = await invokeDetailed(root, "v1", "PUBLIC_MODE=alpha\n", { image, niceevalHome });
        expect(evidenceLayerTokens(after.evidence), after.diagnostic).toEqual(evidenceLayerTokens(first.evidence));
        expect(await sandboxHolds()).toBe(0);
      } finally {
        await docker.run(["image", "rm", image], { cwd: root });
      }
    });
  });
}, 600_000);
