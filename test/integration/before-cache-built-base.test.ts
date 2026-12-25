import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Fiber, Option } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { materializationScopeId, sandboxBuildRef } from "../../packages/niceeval/src/sandbox/build-coordinator.ts";
import { digestOf, type BuildKey } from "../../packages/niceeval/src/sandbox/identity.ts";
import {
  defineSandboxTemplate,
  planSandboxTemplate,
  sandboxLayerStateOf,
  sandboxProviderBindingOf,
  sandboxProviderPlan,
  sandboxTemplateCommandPlanLocator,
  type BeforeCachePreparer,
  type SandboxLayer,
} from "../../packages/niceeval/src/sandbox/layer.ts";
import { createFeedbackCoordinator } from "../../packages/niceeval/src/runner/feedback/coordinator.ts";
import { createNodeFeedbackIO } from "../../packages/niceeval/src/runner/feedback/io.ts";
import { createLifecycleProject, runCli } from "./fixtures/lifecycle-sandbox/harness.ts";

type Image = "fast" | "slow" | "broken" | "pulled-fast" | "pulled-slow";
type RunEvent = { readonly type: string; readonly label?: string; readonly code?: string; readonly message?: string };

/** A Provider whose Base is an image this Invocation builds, or pulls when its name says so, like a Docker Sandbox. */
function builtSandbox(
  base: SandboxLayer<"template-bearing">,
  image: Image,
  log: (event: string) => void,
  build: (image: Image, signal: AbortSignal) => Promise<void>,
  uses: Map<Image, number>,
) {
  const template = sandboxLayerStateOf(base).template;
  const buildKey = `build:${digestOf(image)}` as BuildKey;
  const scopeId = materializationScopeId({
    providerFamily: "fixture",
    authorityFingerprint: "fixture",
    materializationProtocolVersion: 1,
  });
  const ref = sandboxBuildRef(scopeId, buildKey);
  const pulled = image.startsWith("pulled-");
  // Only a Provider with a known retained-scene command can keep a scene.
  const provider = pulled ? "e2b" : template.provider;
  const use = (change: number) => uses.set(image, (uses.get(image) ?? 0) + change);
  const preparer: BeforeCachePreparer<void> = {
    continuesStaging: true,
    supportsAgentDerived: false,
    baseGroup: () => image,
    eligibility: (_, context) =>
      Effect.gen(function* () {
        if (pulled) yield* Effect.promise((signal) => build(image, signal));
        const locator = context.buildLocators.get(buildKey);
        log(`base ${String(locator)}`);
        return {
          _tag: "Eligible" as const,
          coverage: "all" as const,
          persistence: "persistent" as const,
          dependency: "parent-backed" as const,
          baseIdentity: pulled ? image : String(locator),
          keyScope: { cacheFormat: "fixture", semanticIdentity: {} },
          replacementScope: undefined,
        };
      }),
    lookup: () => Effect.succeed({ _tag: "Miss" }),
    materializeFrom: (_, context, purpose, _source, runtime) =>
      Effect.gen(function* () {
        if (purpose === "staging")
          log(`staging ${String(runtime.buildLocators.get(buildKey))} ${uses.get(image) ? "held" : "released"}`);
        const sandbox = yield* context.materializeBase(runtime);
        // An instance restored from a snapshot belongs to the Scope that restored it.
        yield* Effect.addFinalizer(() => Effect.promise(() => sandbox.group.stop()));
        return { _tag: "Materialized", sandbox, start: { _tag: "Restored" } };
      }),
    capture: (_, __, ___, step) =>
      Effect.sync(() => {
        log(`prepared ${image}`);
        return { _tag: "Published", artifact: { ...step.declaration, locator: image } };
      }),
  };
  return defineSandboxTemplate({
    provider,
    kind: template.kind,
    publishableIdentity: { base: template.identity, image },
    privateFingerprintIdentity: { base: template.identity, image },
    leakGate: template.leakGate,
    commandPlanLocator: sandboxTemplateCommandPlanLocator(template),
    plan: (input) =>
      planSandboxTemplate(template, input).pipe(
        Effect.map((original) => {
          const binding = Option.getOrThrow(sandboxProviderBindingOf(original));
          return sandboxProviderPlan({
            ...original,
            provider,
            build: pulled
              ? { _tag: "None", caseKey: original.build.caseKey, buildKeys: [] }
              : { _tag: "Required", caseKey: original.build.caseKey, buildKeys: [buildKey] },
            identityMarker: undefined,
            runtimePlan: undefined,
            interruptibleAcquisition: binding.interruptibleAcquisition,
            publishableIdentity: { base: original.identity, image },
            privateFingerprintIdentity: { base: original.identity, image },
            module: {
              id: binding.moduleId,
              capabilities: { ...binding.capabilities, retention: { _tag: "Suspendable" } },
              beforeCache: { _tag: "RunPrepared", coverage: "all", preparer },
              collectBuildPreparation: () =>
                Effect.succeed(
                  pulled ? Option.none() : Option.some({
                    works: [{ ref, scopeId, buildKey, provider: template.provider, inputs: { image }, label: image }],
                    provider: {
                      lookup: async () => ({ _tag: "Miss" as const }),
                      build: async (_work, { signal }) => {
                        log(`building ${image}`);
                        await build(image, signal);
                        log(`built ${image}`);
                        return {
                          locator: `image-${image}`,
                          source: "build" as const,
                          acquireUse: async () => {
                            use(1);
                            return { locator: `image-${image}`, release: () => void use(-1) };
                          },
                          release: () => log(`uses left on ${image}: ${uses.get(image)}`),
                        };
                      },
                    },
                  }),
                ),
              materialize: (_, context) => binding.materialize(context),
            },
          });
        }),
      ),
  });
}

async function createBuiltProject(
  images: readonly Image[],
  command: string,
  build: (image: Image, signal: AbortSignal) => Promise<void>,
  attempts = 1,
  experiments: readonly string[] = ["lifecycle"],
  keepSandbox?: "all",
) {
  const project = await createLifecycleProject({
    attempts,
    maxConcurrency: 4,
    failCreates: [],
    scripts: images.map(() => ({ cleanups: 0, beforeFails: false, test: "pass" })),
  });
  const log: string[] = [];
  const events: RunEvent[] = [];
  const uses = new Map<Image, number>();
  const key = Symbol.for(project.cwd);
  Reflect.set(process, key, {
    wrap: (layer: SandboxLayer<"template-bearing">, image: Image) =>
      builtSandbox(layer, image, (event) => log.push(event), build, uses),
    dispatched: (id: string) => log.push(`dispatched ${id}`),
  });
  for (const experiment of experiments)
    await writeFile(
      join(project.cwd, `experiments/${experiment}.ts`),
      `import { defineExperiment } from "niceeval";
import { shell } from "niceeval/sandbox";
import agent from "../agent.ts";
export default defineExperiment({ adapter: agent, attempts: ${attempts}, evals: "*" });`,
  );
  for (const [index, image] of images.entries())
    await writeFile(
      join(project.cwd, "evals", `e${index}.eval.ts`),
      `import { defineEval } from "niceeval";
import { shell } from "niceeval/sandbox";
import base from "../sandbox.ts";
const fixture = Reflect.get(process, Symbol.for(${JSON.stringify(project.cwd)}));
export default defineEval({
  sandbox: fixture.wrap(base, ${JSON.stringify(image)}).before(shell({ id: "install", command: ${JSON.stringify(command)} })),
  async test() { fixture.dispatched("e${index}"); },
});`,
    );
  return {
    cwd: project.cwd,
    leftoverGroups: project.leftoverGroups,
    log,
    events,
    run() {
      return Effect.runPromise(this.invocation);
    },
    invocation: Effect.gen(function* () {
      const planned = yield* experimentHost.invocation.plan({
        cwd: project.cwd,
        experimentIds: experiments,
        config: {},
        overrides: { rerun: "all", earlyExit: false, keepSandbox },
      });
      if (planned.status !== "ready") return yield* Effect.die(new Error(JSON.stringify(planned)));
      const coordinator = createFeedbackCoordinator({
        profile: "json",
        io: createNodeFeedbackIO(),
        renderer: { appendDurable() {} },
        tickIntervalMs: undefined,
        activateSink: false,
        onEvent: (event) => events.push(event as RunEvent),
      });
      return yield* experimentHost.invocation.run({ plan: planned.plan, feedback: { coordinator } });
    }),
    async dispose() {
      Reflect.deleteProperty(process, key);
      await project.dispose();
    },
  };
}

type BuiltProject = Awaited<ReturnType<typeof createBuiltProject>>;

// @feature docs/feature/sandbox/README.md#shared-builds
describe("before prefixes on a Base this Invocation builds", () => {
  let project: BuiltProject;
  let passed: number;

  beforeAll(async () => {
    const fastDispatched = Promise.withResolvers<void>();
    project = await createBuiltProject(["fast", "fast", "slow"], "true", (image) =>
      image === "slow" ? fastDispatched.promise : Promise.resolve(),
    );
    const push = project.log.push.bind(project.log);
    project.log.push = (...items) => {
      // The slow build can finish only after a pair on the other image has been dispatched.
      if (items.some((item) => item === "dispatched e0")) fastDispatched.resolve();
      return push(...items);
    };
    passed = (await project.run()).summary.passed;
  }, 20_000);
  afterAll(() => project?.dispose());

  test("each prefix is prepared once, after its own build and without waiting for another", () => {
    expect(passed).toBe(3);
    const { log } = project;
    expect(log.filter((event) => event.startsWith("prepared ")).sort()).toEqual(["prepared fast", "prepared slow"]);
    expect(log.indexOf("built fast")).toBeLessThan(log.indexOf("base image-fast"));
    expect(log.indexOf("prepared fast")).toBeLessThan(log.indexOf("dispatched e0"));
    expect(log.indexOf("dispatched e0")).toBeLessThan(log.indexOf("built slow"));
    expect(log.filter((event) => event.startsWith("base ")).every((event) => !event.endsWith("undefined"))).toBe(true);
  });

  test("preparation holds the built image only while it needs it", () => {
    expect(project.log).toContain("staging image-fast held");
    expect(project.log).toContain("staging image-slow held");
    expect(project.log.filter((event) => event.startsWith("uses left")).sort()).toEqual([
      "uses left on fast: 0",
      "uses left on slow: 0",
    ]);
  });
});

// @feature docs/feature/sandbox/README.md#preparation-failure
describe("a before action shared by several pairs fails", () => {
  let project: BuiltProject;
  let summary: Awaited<ReturnType<BuiltProject["run"]>>["summary"];
  let terminal: string;

  beforeAll(async () => {
    project = await createBuiltProject(["fast", "fast", "slow"], "echo registry-unreachable >&2; exit 7", async () => {}, 2, [
      "lifecycle",
      "second",
    ]);
    ({ summary } = await project.run());
    const { stdout, stderr } = await runCli(project.cwd, ["exp", "--rerun", "all"]);
    terminal = `${stdout}${stderr}`;
  }, 20_000);
  afterAll(() => project?.dispose());

  test("reports each root cause once with the pairs and Attempts it stopped", () => {
    expect(summary).toMatchObject({ passed: 0, errored: 12 });
    expect(project.log.filter((event) => event.startsWith("dispatched"))).toEqual([]);
    const failures = project.events.filter((event) => event.type === "diagnostic" && event.code === "sandbox-before-cache-failed");
    expect(failures).toHaveLength(2);
    expect(failures.map(({ message }) => message).sort()).toEqual([
      expect.stringMatching(/^Before action "install" failed, so 2 Eval pairs \(4 Attempts\) did not start: .*registry-unreachable/su),
      expect.stringMatching(/^Before action "install" failed, so 4 Eval pairs \(8 Attempts\) did not start: .*registry-unreachable/su),
    ]);
  });

  test("the terminal shows each root cause once and how to rerun", () => {
    const text = terminal.replace(/\s+/gu, " ");
    expect(text.split("4 Eval pairs (8 Attempts) did not start")).toHaveLength(2);
    expect(text).toContain("affected: lifecycle/e0, second/e0, lifecycle/e1, second/e1 error:");
    expect(text).toContain("rerun: niceeval exp --rerun");
  });

  test("progress names the running action and how many Attempts wait for it", () => {
    const labels = project.events.flatMap((event) => (event.type === "run-activity" ? [event.label ?? ""] : []));
    expect(labels).toContainEqual(
      expect.stringMatching(/^running before action install \(action 1\/1\) · lifecycle × e0 and 3 more · .* · 8 attempts waiting$/u),
    );
  });
});

// @feature docs/feature/sandbox/README.md#preparation-failure
describe("the build a prefix starts from fails", () => {
  let project: BuiltProject;
  let summary: Awaited<ReturnType<BuiltProject["run"]>>["summary"];

  beforeAll(async () => {
    project = await createBuiltProject(["broken", "fast"], "true", async (image) => {
      if (image === "broken") throw new Error("base image is missing");
    });
    ({ summary } = await project.run());
  }, 20_000);
  afterAll(() => project?.dispose());

  test("only its own pairs fail, with the build failure as the cause", () => {
    expect(summary).toMatchObject({ passed: 1, errored: 1 });
    expect(project.log).not.toContain("prepared broken");
    const codes = project.events.flatMap((event) => (event.type === "diagnostic" ? [event.code] : []));
    expect(codes).toContain("sandbox-build-failed");
    expect(codes).not.toContain("sandbox-before-cache-failed");
  });
});

// @feature docs/feature/sandbox/README.md#shared-builds
describe("the Invocation stops while a prefix waits for its build", () => {
  let project: BuiltProject;

  beforeAll(async () => {
    const building = Promise.withResolvers<void>();
    // Like a real build command, this one ends only when it is aborted.
    project = await createBuiltProject(["slow"], "true", (_image, signal) => {
      building.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const running = Effect.runFork(project.invocation);
    await building.promise;
    await Effect.runPromise(Fiber.interrupt(running));
  }, 20_000);
  afterAll(() => project?.dispose());

  test("it ends without preparing or dispatching anything", () => {
    expect(project.log).toEqual(["building slow"]);
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
describe("prefixes on images that must be pulled", () => {
  let project: BuiltProject;

  beforeAll(async () => {
    const dispatched = Promise.withResolvers<void>();
    project = await createBuiltProject(["pulled-fast", "pulled-slow"], "true", async (image) => {
      if (image === "pulled-fast") return;
      await dispatched.promise;
      // Longer than the delay after which a pull is worth reporting.
      await new Promise((resolve) => setTimeout(resolve, 1_200));
    });
    const push = project.log.push.bind(project.log);
    project.log.push = (...items) => {
      if (items.includes("dispatched e0")) dispatched.resolve();
      return push(...items);
    };
    expect((await project.run()).summary.passed).toBe(2);
  }, 20_000);
  afterAll(() => project?.dispose());

  test("a slow image delays only its own pairs, and progress says who waits for it", () => {
    expect(project.log.indexOf("dispatched e0")).toBeLessThan(project.log.indexOf("prepared pulled-slow"));
    const labels = project.events.flatMap((event) => (event.type === "run-activity" ? [event.label ?? ""] : []));
    expect(labels).toContainEqual(expect.stringMatching(/^getting the base image · lifecycle × e1 · .* · 1 attempt waiting$/u));
    expect(labels).toContainEqual(expect.stringMatching(/^base image ready · lifecycle × e1/u));
  });
});

// @feature docs/feature/sandbox/README.md#before-cache
describe("--keep-sandbox on an Attempt that started from a snapshot", () => {
  let project: BuiltProject;

  beforeAll(async () => {
    project = await createBuiltProject(["pulled-fast"], "true", async () => {}, 1, ["lifecycle"], "all");
    expect((await project.run()).summary.passed).toBe(1);
  }, 20_000);
  afterAll(() => project?.dispose());

  test("the scene is still there after the Invocation ends", async () => {
    expect(await project.leftoverGroups()).toHaveLength(1);
  });
});
