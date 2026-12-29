import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Result, Schema } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { defineAdapter } from "../../packages/niceeval/src/adapter.ts";
import { defineEval, defineExperiment, defineScoreEval } from "../../packages/niceeval/src/define.ts";
import { equals } from "../../packages/niceeval/src/expect/index.ts";
import {
  LINT_RULES,
  LINT_RULE_IDS,
  LintError,
  lintProject,
  type LintDiagnostic,
  type LintProjectOptions,
  type LintResult,
  type LintRuleId,
  type LintRuleMeta,
  type LintSeverity,
  type LintSummary,
} from "../../packages/niceeval/src/lint/public.ts";
import { EvalPresentationAttachmentSchema } from "../../packages/niceeval/src/record/family/eval-presentation/schema.ts";
import { inspectRunEvalPresentations } from "../../packages/niceeval/src/inspection/eval-presentation.ts";
import { loadSelectedInspectionRuns } from "../../packages/niceeval/src/inspection/facts.ts";
import { openInspectionSource, operationalInspectionSource } from "../../packages/niceeval/src/inspection/source.ts";
import { evalFields } from "../../packages/niceeval/src/runner/identity-ownership.ts";
import { captureEvalSource } from "../../packages/niceeval/src/runner/eval-source.ts";
import { planProjectTarget } from "../../packages/niceeval/src/runner/fingerprint.ts";
import { prepareCurrentAdoptionTarget } from "../../packages/niceeval/src/runner/adoption.ts";
import { runEvals } from "../../packages/niceeval/src/runner/run.ts";
import {
  discoverEval,
  discoverExperiment,
  type AgentRun,
  type AnyEvalDefinition,
  type DiscoveredEval,
  type DiscoveredExperiment,
} from "../../packages/niceeval/src/runner/types.ts";
import { attachExperimentModules, getExperimentExecutionSource } from "../../packages/niceeval/src/runner/experiment-modules.ts";
import { ProjectModuleGraph } from "../../packages/niceeval/src/runner/module-graph.ts";
import { liveSandboxPlanningServices } from "../../packages/niceeval/src/sandbox/plan.ts";
import { NodeRecordLive } from "../../packages/niceeval/src/record/platform/node.ts";
import { makeRecordRoot } from "../../packages/niceeval/src/record/platform/root.ts";
import { UtcMillisSchema } from "../../packages/niceeval/src/record/codec/identifiers.ts";

const tempDirs: string[] = [];

async function createTempProject(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "niceeval-slice5-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

async function makeDiscoveredEval(
  cwd: string,
  id: string,
  relPath: string,
  definition: AnyEvalDefinition,
): Promise<DiscoveredEval> {
  const sourcePath = join(cwd, relPath);
  const source = await captureEvalSource(sourcePath, { root: cwd });
  return discoverEval(definition, {
    id,
    baseDir: dirname(sourcePath),
    sourcePath,
    loaderDataPaths: [],
    criteriaPaths: [],
    privatePaths: [],
    source,
    definition,
    evalGroup: undefined,
  });
}

function makeAgentRun(experiment: DiscoveredExperiment, selectedEvalIds: readonly string[]): AgentRun {
  return {
    models: experiment.models,
    adapter: experiment.adapter,
    agent: undefined,
    model: experiment.model,
    reasoningEffort: experiment.reasoningEffort,
    flags: experiment.flags,
    attempts: experiment.attempts,
    earlyExit: experiment.earlyExit,
    sandboxBeforeCache: "use",
    sandbox: experiment.sandbox,
    plugins: experiment.plugins,
    pluginBehavior: undefined,
    sandboxReuse: experiment.sandboxReuse,
    sandboxLabels: experiment.sandboxLabels,
    sharedState: experiment.sharedState,
    state: experiment.state,
    judge: experiment.judge,
    timeoutMs: experiment.timeoutMs,
    timeoutSource: experiment.timeoutMs === undefined ? undefined : "experiment",
    budget: experiment.budget,
    experimentId: experiment.id,
    displayName: experiment.displayName,
    experimentBaseDir: experiment.baseDir,
    experimentSourcePath: experiment.sourcePath,
    experimentExecutionSource: getExperimentExecutionSource(experiment, {}),
    description: experiment.description,
    labels: experiment.labels,
    selectedEvalIds,
    maxConcurrency: experiment.maxConcurrency,
    setup: experiment.before,
    teardown: experiment.after,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("niceeval/lint programmatic entrypoint", () => {
  test("exports consistent rule catalog constants and types", () => {
    expect(Object.isFrozen(LINT_RULES)).toBe(true);
    expect(Object.isFrozen(LINT_RULE_IDS)).toBe(true);
    expect(LINT_RULES.length).toBeGreaterThan(0);
    expect(LINT_RULES.map((rule: LintRuleMeta) => rule.id)).toEqual(LINT_RULE_IDS);
  });

  test("lintProject scans clean and dirty projects, respects targets/rules, and rejects with LintError", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "lint-api-test", private: true, type: "module" }),
      "evals/clean.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({
  description: "clean eval",
  title: "Clean Eval",
  domain: "smoke",
  async test(t) {
    const turn = await t.send("hi");
    t.check(turn.reply, equals("ok")).gate();
  },
});
`,
      "evals/dirty.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({
  description: "dirty eval",
  async test(t) {
    t.check(true, equals(true)).gate();
  },
});
`,
    });

    const cleanOptions: LintProjectOptions = { cwd, targets: ["evals/clean.eval.ts"] };
    const cleanResult: LintResult = await lintProject(cleanOptions);
    const cleanSummary: LintSummary = cleanResult.summary;
    expect(cleanResult.filesScanned).toBe(1);
    expect(cleanResult.rulesRun).toEqual(LINT_RULE_IDS);
    expect(cleanSummary).toEqual({ errors: 0, warnings: 0 });
    expect(cleanResult.diagnostics).toEqual([]);

    const dirtyResult = await lintProject({ cwd });
    expect(dirtyResult.filesScanned).toBe(2);
    expect(dirtyResult.summary.errors).toBeGreaterThan(0);
    const constantDiag: LintDiagnostic | undefined = dirtyResult.diagnostics.find(
      (d) => d.ruleId === "assertion/constant-check",
    );
    expect(constantDiag).toBeDefined();
    const severity: LintSeverity = constantDiag!.severity;
    expect(severity).toBe("error");
    expect(constantDiag!.file).toBe("evals/dirty.eval.ts");

    const singleRule: readonly LintRuleId[] = ["assertion/constant-check"];
    const filtered = await lintProject({ cwd, rules: singleRule });
    expect(filtered.rulesRun).toEqual(["assertion/constant-check"]);
    expect(filtered.diagnostics.every((d) => d.ruleId === "assertion/constant-check")).toBe(true);

    await expect(lintProject({ cwd, rules: ["nonexistent/rule"] })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LintError);
      const lintErr = error as LintError;
      expect(lintErr.code).toBe("unknown-rule");
      expect(lintErr.unknownRules).toEqual(["nonexistent/rule"]);
      return true;
    });

    await expect(lintProject({ cwd, targets: ["evals/missing.eval.ts"] })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LintError);
      expect((error as LintError).code).toBe("target-not-found");
      return true;
    });
  });

  test("experiment/duplicate-config treats suite and track as metadata like labels", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "lint-dup-test", private: true, type: "module" }),
      "experiments/a.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "gpt-5",
  suite: "core",
  track: "track-a",
});
`,
      "experiments/b.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "gpt-5",
  suite: "extended",
  track: "track-b",
});
`,
    });

    const result = await lintProject({ cwd, rules: ["experiment/duplicate-config"] });
    expect(result.diagnostics.some((d) => d.ruleId === "experiment/duplicate-config")).toBe(true);
  });
});

describe("defineEval / defineScoreEval display metadata (title, domain)", () => {
  test("normalizes trimmed optional title and domain and rejects invalid values", () => {
    const passWithMeta = defineEval({
      title: "  Greeting Check  ",
      domain: "  conversation  ",
      description: "Verifies basic greeting",
      test() {},
    });
    expect(passWithMeta.title).toBe("Greeting Check");
    expect(passWithMeta.domain).toBe("conversation");

    const passWithoutMeta = defineEval({ test() {} });
    expect(passWithoutMeta.title).toBeUndefined();
    expect(passWithoutMeta.domain).toBeUndefined();

    const scoreWithMeta = defineScoreEval({
      title: "  Math Rubric  ",
      domain: "  reasoning  ",
      test() {},
    });
    expect(scoreWithMeta.title).toBe("Math Rubric");
    expect(scoreWithMeta.domain).toBe("reasoning");

    expect(() => defineEval({ title: "", test() {} })).toThrow(TypeError);
    expect(() => defineEval({ title: "   ", test() {} })).toThrow(TypeError);
    expect(() => defineEval({ title: 42 as unknown as string, test() {} })).toThrow(TypeError);
    expect(() => defineEval({ domain: "", test() {} })).toThrow(TypeError);
    expect(() => defineEval({ domain: "\t\n", test() {} })).toThrow(TypeError);
    expect(() => defineScoreEval({ title: "   ", test() {} })).toThrow(TypeError);
    expect(() => defineScoreEval({ domain: 99 as unknown as string, test() {} })).toThrow(TypeError);
  });

  test("EvalPresentationAttachmentSchema stays backward-compatible with legacy entries lacking title/domain", () => {
    const decode = Schema.decodeUnknownSync(EvalPresentationAttachmentSchema);

    const legacy = decode({
      entries: [{ evalId: "legacy-case", description: "old record", tags: ["smoke"] }],
    });
    expect(legacy.entries[0]?.evalId).toBe("legacy-case");
    expect(legacy.entries[0]?.title).toBeUndefined();
    expect(legacy.entries[0]?.domain).toBeUndefined();

    const current = decode({
      entries: [
        {
          evalId: "new-case",
          description: "new record",
          title: "New Case",
          domain: "coding",
          tags: ["core"],
        },
      ],
    });
    expect(current.entries[0]?.title).toBe("New Case");
    expect(current.entries[0]?.domain).toBe("coding");
  });

  test("persists title and domain into eval-presentation across run and adoption without entering execution identity", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "meta-roundtrip", private: true, type: "module" }),
      "experiments/baseline.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({ suite: "core-suite", track: "v1-track", evals: ["titled", "plain"], attempts: 1 });
`,
      "evals/titled.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({ description: "Evaluates titled case", title: "Titled Case", domain: "security", test() {} });
`,
      "evals/plain.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({ description: "Evaluates plain case", test() {} });
`,
    });

    const adapter = defineAdapter({
      name: "meta-adapter",
      behaviorRevision: "1",
      create: () => ({}),
      assertions: ({ check }) => ({ ok: () => check(1, equals(1)) }),
    });

    const titledDef = adapter.defineEval({
      description: "Evaluates titled case",
      title: "Titled Case",
      domain: "security",
      tags: ["smoke"],
      test(t) {
        t.ok();
      },
    });
    const plainDef = adapter.defineEval({
      description: "Evaluates plain case",
      test(t) {
        t.ok();
      },
    });

    const titledEval = await makeDiscoveredEval(cwd, "titled", "evals/titled.eval.ts", titledDef);
    const plainEval = await makeDiscoveredEval(cwd, "plain", "evals/plain.eval.ts", plainDef);

    // 1. Verify identity-ownership excludes title/domain from both execution and grading field projections.
    expect(evalFields(titledEval, "execution")).not.toHaveProperty("title");
    expect(evalFields(titledEval, "execution")).not.toHaveProperty("domain");
    expect(evalFields(titledEval, "grading")).not.toHaveProperty("title");
    expect(evalFields(titledEval, "grading")).not.toHaveProperty("domain");

    const expDef = defineExperiment({
      adapter,
      suite: "core-suite",
      track: "v1-track",
      labels: { team: "evals" },
      evals: ["titled", "plain"],
      attempts: 1,
    });
    const experiment = discoverExperiment(expDef, {
      id: "baseline",
      baseDir: join(cwd, "experiments"),
      sourcePath: join(cwd, "experiments", "baseline.ts"),
    });
    const run = makeAgentRun(experiment, ["titled", "plain"]);

    // 2. Plan before changing title/domain and verify manifest.eval omits them.
    const planBefore = await Effect.runPromise(
      planProjectTarget([titledEval, plainEval], [run], undefined, {
        cwd,
        configJudge: undefined,
        keepSandbox: undefined,
      }),
    );
    const beforeKey = "baseline|titled";
    const beforeIdentity = planBefore.attemptIdentitiesByKey.get(beforeKey)!;
    const beforeManifest = planBefore.manifestsByKey.get(beforeKey)!;
    expect(beforeManifest.eval).not.toHaveProperty("title");
    expect(beforeManifest.eval).not.toHaveProperty("domain");

    // 3. Changing title/domain on the Eval definition must NOT alter execution identity.
    const updatedTitledDef = adapter.defineEval({
      description: "Evaluates titled case",
      title: "Renamed Display Title",
      domain: "compliance",
      tags: ["smoke"],
      test(t) {
        t.ok();
      },
    });
    await writeFile(
      join(cwd, "evals", "titled.eval.ts"),
      `import { defineEval } from "niceeval";
export default defineEval({ description: "Evaluates titled case", title: "Renamed Display Title", domain: "compliance", test() {} });
`,
    );
    const updatedTitledEval = await makeDiscoveredEval(cwd, "titled", "evals/titled.eval.ts", updatedTitledDef);
    const planAfter = await Effect.runPromise(
      planProjectTarget([updatedTitledEval, plainEval], [run], undefined, {
        cwd,
        configJudge: undefined,
        keepSandbox: undefined,
      }),
    );
    const afterIdentity = planAfter.attemptIdentitiesByKey.get(beforeKey)!;
    expect(afterIdentity.execution).toBe(beforeIdentity.execution);
    expect(planAfter.manifestsByKey.get(beforeKey)!.eval).not.toHaveProperty("title");
    expect(planAfter.manifestsByKey.get(beforeKey)!.eval).not.toHaveProperty("domain");

    // 4. Run real execution via runner/record.ts and read back via inspectRunEvalPresentations().
    const rootResult = makeRecordRoot(join(cwd, ".niceeval"));
    if (Result.isFailure(rootResult)) throw new Error(JSON.stringify(rootResult.failure));
    let createdRunId: string | undefined;
    await Effect.runPromise(
      runEvals({
        projectRoot: cwd,
        config: { maxConcurrency: 2 },
        evals: [updatedTitledEval, plainEval],
        agentRuns: [run],
        keepSandbox: undefined,
        pauseOnFailure: undefined,
        rerun: undefined,
        coordinationRoot: join(cwd, ".niceeval"),
        recordRoot: rootResult.success,
        session: undefined,
        onCurrentRecordReusePlan: ({ runIds }) =>
          Effect.sync(() => {
            createdRunId = runIds.get("baseline");
          }),
        reporters: [],
        maxConcurrency: 2,
        maxBuildConcurrency: undefined,
        maxBeforeCacheConcurrency: undefined,
        signal: undefined,
      }).pipe(Effect.provide(NodeRecordLive)),
    );
    expect(createdRunId).toBeDefined();

    const presentations = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openInspectionSource(operationalInspectionSource(cwd));
          const loaded = loadSelectedInspectionRuns(opened, [createdRunId!])[0];
          return inspectRunEvalPresentations(loaded);
        }),
      ),
    );
    expect(presentations.get("titled")).toEqual({
      evalId: "titled",
      description: "Evaluates titled case",
      title: "Renamed Display Title",
      domain: "compliance",
      tags: ["smoke"],
    });
    expect(presentations.get("plain")).toEqual({
      evalId: "plain",
      description: "Evaluates plain case",
      title: null,
      domain: null,
      tags: [],
    });

    // 5. Verify runner/adoption.ts prepareCurrentAdoptionTarget also serializes title and domain.
    const adoptionTarget = await Effect.runPromise(
      prepareCurrentAdoptionTarget({
        project: {
          cwd,
          config: {},
          evals: [updatedTitledEval, plainEval],
          experiments: [experiment],
          planningServices: liveSandboxPlanningServices(),
        },
        experimentId: "baseline",
        startedAt: Schema.decodeUnknownSync(UtcMillisSchema)(Date.now()),
      }),
    );
    expect(adoptionTarget.evalPresentation?.entries).toEqual([
      {
        evalId: "plain",
        description: "Evaluates plain case",
        tags: [],
      },
      {
        evalId: "titled",
        description: "Evaluates titled case",
        title: "Renamed Display Title",
        domain: "compliance",
        tags: ["smoke"],
      },
    ]);
  }, 60_000);
});

describe("defineExperiment grouping metadata (suite, track)", () => {
  test("projects trimmed suite and track into labels without mutating existing experiments that omit them", () => {
    const bare = defineExperiment({ model: "gpt-5" });
    expect(bare.labels).toEqual({});
    expect(Object.isFrozen(bare.labels)).toBe(true);
    expect(Object.hasOwn(bare, "suite")).toBe(false);
    expect(Object.hasOwn(bare, "track")).toBe(false);

    const withSuiteAndTrack = defineExperiment({
      model: "gpt-5",
      suite: "  bench-v2  ",
      track: "  reasoning  ",
      labels: { line: "codex", round: 3 },
    });
    expect(withSuiteAndTrack.labels).toEqual({
      line: "codex",
      round: 3,
      suite: "bench-v2",
      track: "reasoning",
    });
    expect(Object.hasOwn(withSuiteAndTrack, "suite")).toBe(false);
    expect(Object.hasOwn(withSuiteAndTrack, "track")).toBe(false);

    const matching = defineExperiment({
      model: "gpt-5",
      suite: "core",
      track: "main",
      labels: { suite: "core", track: "main" },
    });
    expect(matching.labels).toEqual({ suite: "core", track: "main" });
  });

  test("rejects invalid or conflicting suite/track values with TypeError", () => {
    expect(() => defineExperiment({ suite: "" })).toThrow(TypeError);
    expect(() => defineExperiment({ suite: "   " })).toThrow(TypeError);
    expect(() => defineExperiment({ suite: 123 as unknown as string })).toThrow(TypeError);
    expect(() => defineExperiment({ track: "" })).toThrow(TypeError);
    expect(() => defineExperiment({ track: "\n\t" })).toThrow(TypeError);
    expect(() => defineExperiment({ track: false as unknown as string })).toThrow(TypeError);

    expect(() =>
      defineExperiment({
        suite: "core",
        labels: { suite: "other" },
      }),
    ).toThrow(TypeError);
    expect(() =>
      defineExperiment({
        suite: "core",
        labels: { suite: 1 },
      }),
    ).toThrow(TypeError);
    expect(() =>
      defineExperiment({
        track: "alpha",
        labels: { track: "beta" },
      }),
    ).toThrow(TypeError);
  });

  test("adding or changing suite and track never alters execution, grading, or config identity", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "exp-meta-identity", private: true, type: "module" }),
      "evals/one.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({ test() {} });
`,
      "experiments/run.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({ evals: ["one"], attempts: 1 });
`,
    });

    const adapter = defineAdapter({
      name: "exp-meta-adapter",
      behaviorRevision: "1",
      create: () => ({}),
      assertions: ({ check }) => ({ ok: () => check(1, equals(1)) }),
    });
    const evalDef = await makeDiscoveredEval(
      cwd,
      "one",
      "evals/one.eval.ts",
      adapter.defineEval({
        test(t) {
          t.ok();
        },
      }),
    );

    const planWithSource = async (expSource: string, extra: { suite?: string; track?: string }) => {
      const expPath = join(cwd, "experiments", "run.ts");
      await writeFile(expPath, expSource, "utf8");
      const graph = new ProjectModuleGraph(cwd);
      const expGraph = graph.capture(expPath);
      const experiment = attachExperimentModules(
        discoverExperiment(
          defineExperiment({
            adapter,
            ...extra,
            evals: ["one"],
            attempts: 1,
          }),
          { id: "run", baseDir: join(cwd, "experiments"), sourcePath: expPath },
        ),
        expGraph,
        { paths: [], criteriaPaths: [] },
        () => ({ root: cwd, modules: [], unresolved: [] }),
      );
      const run = makeAgentRun(experiment, ["one"]);
      const planned = await Effect.runPromise(
        planProjectTarget([evalDef], [run], undefined, {
          cwd,
          configJudge: undefined,
          keepSandbox: undefined,
        }),
      );
      return {
        identity: planned.attemptIdentitiesByKey.get("run|one")!,
        configHash: planned.plannedConfigHashes.get("run|one")!,
        fingerprint: planned.plannedFingerprints.get("run|one")!,
      };
    };

    const base = await planWithSource(
      `import { defineExperiment } from "niceeval";
export default defineExperiment({ evals: ["one"], attempts: 1 });
`,
      {},
    );
    const withMeta = await planWithSource(
      `import { defineExperiment } from "niceeval";
export default defineExperiment({ suite: "core", track: "nightly", evals: ["one"], attempts: 1 });
`,
      { suite: "core", track: "nightly" },
    );
    const changedMeta = await planWithSource(
      `import { defineExperiment } from "niceeval";
export default defineExperiment({ suite: "other", track: "canary", evals: ["one"], attempts: 1 });
`,
      { suite: "other", track: "canary" },
    );

    expect(withMeta).toEqual(base);
    expect(changedMeta).toEqual(base);
  }, 60_000);
});
