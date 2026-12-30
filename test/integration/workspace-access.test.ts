import { mkdir, readFile, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defineConfig } from "niceeval";
import { experimentHost } from "niceeval/experiment/host";
import { Effect } from "effect";
import type { RunId } from "../../packages/niceeval/src/record/model/identifiers.ts";
import {
  createFixtureProject,
  selectInspectionOperation,
  withOperational,
} from "./fixtures/adapter-trace-usage-harness/harness.ts";
import { readAssertionsList } from "./fixtures/judge-harness/harness.ts";
import { readInteractionLogs } from "./fixtures/record-harness/interaction-logs.ts";

interface ScenarioResult {
  readonly verdict: string;
  readonly errorCode: string | undefined;
  readonly errorSummary: string | undefined;
  readonly locator: string;
  readonly assertions: Awaited<ReturnType<typeof readAssertionsList>>;
  readonly wroteAppEvidenceCount: number;
}

describe("workspace-access-evidence end-to-end: check, dry, unsupported provider, required/best-effort, path escape, and isolation", () => {
  let baseSandboxSource: string;
  const dirsToClean: string[] = [];

  let directCheckError: unknown;
  let missingDeclCheckError: unknown;
  let invalidSelectorCheckError: unknown;
  let unsupportedRequiredCheckError: unknown;
  let unsupportedRequiredCreateCount = 0;
  let dryWorkspaceAccessPlan: unknown;
  let bestEffortUnsupported: ScenarioResult;
  let requiredComplete: ScenarioResult;
  let requiredPartialWithWitness: ScenarioResult;
  let bestEffortPartial: ScenarioResult;
  let bestEffortPathEscape: ScenarioResult;
  let skipped: readonly { readonly verdict: string; readonly blocks: readonly unknown[] }[];
  let isoA: ScenarioResult;
  let isoB: ScenarioResult;

  const backendPath = new URL("../../packages/niceeval/src/sandbox/backend.ts", import.meta.url).href;
  const effectDir = dirname(fileURLToPath(import.meta.resolve("effect/package.json")));

  async function linkEffect(cwd: string): Promise<void> {
    const deps = join(cwd, "node_modules");
    await mkdir(deps, { recursive: true });
    await symlink(effectDir, join(deps, "effect"), "dir");
  }

  async function runAndInspect(cwd: string, experimentSelector: string): Promise<Record<string, ScenarioResult>> {
    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd,
        experimentSelector,
        config: defineConfig({ maxConcurrency: 2 }),
        overrides: { rerun: "all" },
      }),
    );
    if (planned.status !== "ready") {
      throw new Error(`Expected ready plan for ${experimentSelector}, got ${JSON.stringify(planned)}`);
    }
    const result = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
    const runId = result.receipt.createdRunIds[0]! as RunId;
    const out: Record<string, ScenarioResult> = {};
    const runDetail = await withOperational(cwd, (facts) =>
      selectInspectionOperation(facts, { kind: "run.get", runId }).run,
    );
    for (const slot of runDetail.plannedAttempts) {
      if (slot.publication.state !== "published") continue;
      const locator = slot.publication.attemptLocator;
      const assertions = await readAssertionsList(cwd, locator);
      const wroteAppItem = assertions.find((item) => item.display.label === "wrote app");
      const { attemptDetail, errorCode, errorSummary, wroteAppEvidenceCount } = await withOperational(cwd, (facts) => {
        const attempt = selectInspectionOperation(facts, { kind: "attempt.get", locator }).attempt;
        const trace = selectInspectionOperation(facts, { kind: "attempt.trace", locator }).trace;
        const execError = trace.diagnostics.items.find((d) => d.kind === "execution-error");
        const detail =
          wroteAppItem === undefined
            ? undefined
            : selectInspectionOperation(facts, {
                kind: "attempt.assertion.detail",
                locator,
                entryId: wroteAppItem.entryId,
              }).assertion;
        return {
          attemptDetail: attempt,
          errorCode: execError?.code,
          errorSummary: execError?.summary,
          wroteAppEvidenceCount:
            detail && "entry" in detail && "materials" in detail.entry ? detail.entry.materials.evidence.length : 0,
        };
      });
      out[slot.evalId] = {
        verdict: attemptDetail.verdict ?? "null",
        errorCode,
        errorSummary,
        locator,
        assertions,
        wroteAppEvidenceCount,
      };
    }
    return out;
  }

  beforeAll(async () => {
    baseSandboxSource = await readFile(new URL("./fixtures/inspection-core/sandbox.ts.txt", import.meta.url), "utf8");

    // 1. Direct Agent + workspaceAccess -> check fails with workspace-access.unexpected-for-direct-agent
    const directProject = await createFixtureProject("ws-access-direct", {
      "agent.ts": `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "direct-bot",
          evidenceCoverage: completeEvidenceCoverage,
          async send() { return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] }; },
        });
      `,
      "evals/direct.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "best-effort" },
          async test(t) { await t.send("hi"); },
        });
      `,
      "experiments/direct.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        export default defineExperiment({ adapter, evals: ["direct"] });
      `,
    });
    dirsToClean.push(directProject.cwd);
    try {
      await Effect.runPromise(experimentHost.check({ cwd: directProject.cwd, config: defineConfig({}) }));
    } catch (error) {
      directCheckError = error;
    }

    // 2. Missing workspaceAccess declaration when t.sandbox.accessedWorkspace() is called
    const missingDeclProject = await createFixtureProject("ws-access-missing-decl", {
      "sandbox-base.ts": baseSandboxSource,
      "agent.ts": `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "sb-agent",
          install: { identity: { agent: "sb-agent", version: "1", revision: "1" }, probe: shell("true") },
          evidenceCoverage: completeEvidenceCoverage,
          async send() { return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] }; },
        });
      `,
      "evals/missing.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          async test(t) {
            await t.send("hi");
            t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/a.ts" } });
          },
        });
      `,
      "experiments/local.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox-base.ts";
        export default defineExperiment({ adapter, sandbox, evals: ["missing"] });
      `,
    });
    dirsToClean.push(missingDeclProject.cwd);
    await linkEffect(missingDeclProject.cwd);
    try {
      await Effect.runPromise(experimentHost.check({ cwd: missingDeclProject.cwd, config: defineConfig({}) }));
    } catch (error) {
      missingDeclCheckError = error;
    }

    // 3. Invalid static selector rejected during check
    const badSelectorProject = await createFixtureProject("ws-access-bad-selector", {
      "sandbox-base.ts": baseSandboxSource,
      "agent.ts": `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "sb-agent",
          install: { identity: { agent: "sb-agent", version: "1", revision: "1" }, probe: shell("true") },
          evidenceCoverage: completeEvidenceCoverage,
          async send() { return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] }; },
        });
      `,
      "evals/bad-selector.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "best-effort" },
          async test(t) {
            await t.send("hi");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "exact", path: "../secret" } });
          },
        });
      `,
      "experiments/local.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox-base.ts";
        export default defineExperiment({ adapter, sandbox, evals: ["bad-selector"] });
      `,
    });
    dirsToClean.push(badSelectorProject.cwd);
    await linkEffect(badSelectorProject.cwd);
    try {
      await Effect.runPromise(experimentHost.check({ cwd: badSelectorProject.cwd, config: defineConfig({}) }));
    } catch (error) {
      invalidSelectorCheckError = error;
    }

    // 4. Unsupported Provider: required fails at check with sandbox.workspace-access-unsupported (0 sandboxes created);
    //    best-effort previews workspaceAccess in dry plan and runs to unavailable/provider-unsupported.
    const countKey = `ws_unsupported_count_${crypto.randomUUID().replaceAll("-", "_")}`;
    (globalThis as Record<string, unknown>)[countKey] = 0;
    const unsupportedProject = await createFixtureProject("ws-access-unsupported", {
      "sandbox-base.ts": baseSandboxSource,
      "sandbox.ts": `
        import { Effect } from "effect";
        import { defineSandbox } from "niceeval/sandbox";
        import { hostPlatform, hostSandbox } from "./sandbox-base.ts";
        export default defineSandbox({
          name: "unsupported-ws-provider",
          targetPlatform: hostPlatform(),
          create: () => Effect.promise(async () => {
            globalThis[${JSON.stringify(countKey)}] = Number(globalThis[${JSON.stringify(countKey)}] ?? 0) + 1;
            return await hostSandbox();
          }),
        });
      `,
      "agent.ts": `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "sb-agent",
          install: { identity: { agent: "sb-agent", version: "1", revision: "1" }, probe: shell("true") },
          evidenceCoverage: completeEvidenceCoverage,
          async send() { return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] }; },
        });
      `,
      "evals/req.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "required" },
          async test(t) {
            await t.send("hi");
            t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/a.ts" } });
          },
        });
      `,
      "evals/best.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "best-effort" },
          async test(t) {
            await t.send("hi");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "subtree", path: "secrets" } })
              .optional()
              .label("no secrets optional");
          },
        });
      `,
      "experiments/req.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({ adapter, sandbox, evals: ["req"] });
      `,
      "experiments/best.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({ adapter, sandbox, evals: ["best"] });
      `,
    });
    dirsToClean.push(unsupportedProject.cwd);
    await linkEffect(unsupportedProject.cwd);
    try {
      await Effect.runPromise(
        experimentHost.check({ cwd: unsupportedProject.cwd, experimentSelector: "req", config: defineConfig({}) }),
      );
    } catch (error) {
      unsupportedRequiredCheckError = error;
    }
    unsupportedRequiredCreateCount = Number((globalThis as Record<string, unknown>)[countKey] ?? 0);

    const dryRes = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd: unsupportedProject.cwd,
        experimentSelector: "best",
        config: defineConfig({}),
        preview: true,
      }),
    );
    if (dryRes.status !== "ready") throw new Error("Expected ready dry plan for best");
    dryWorkspaceAccessPlan = dryRes.dry?.workspaceAccess?.get("best");

    const bestResMap = await runAndInspect(unsupportedProject.cwd, "best");
    bestEffortUnsupported = bestResMap["best"]!;

    // 5. Supported Provider with Attempt-local collector testing complete, partial, escape, and reused-sandbox isolation
    const supportedProject = await createFixtureProject("ws-access-supported", {
      "sandbox-base.ts": baseSandboxSource,
      "sandbox.ts": `
        import { Effect } from "effect";
        import { defineSandbox } from "niceeval/sandbox";
        import { attachSandboxWorkspaceAccessCollector } from ${JSON.stringify(backendPath)};
        import { hostPlatform, hostSandbox } from "./sandbox-base.ts";

        export default defineSandbox({
          name: "supported-ws-provider",
          targetPlatform: hostPlatform(),
          workspaceAccess: { _tag: "Supported" },
          create: () => Effect.promise(async () => {
            const sb = await hostSandbox();
            attachSandboxWorkspaceAccessCollector(sb, async ({ attemptId }) => {
              const ops = [];
              let seq = 0;
              let partial = false;
              let pathEscape = undefined;
              const record = (op) => ops.push({ operationId: attemptId + ":" + (++seq), ...op });
              const agentSandbox = {
                ...sb,
                async runShell(script, options) {
                  if (script.includes("OP:COMPLETE")) {
                    record({ action: "list", outcome: "succeeded", path: "secrets" });
                    record({ action: "metadata", outcome: "succeeded", path: "secrets/key" });
                    record({ action: "write", outcome: "succeeded", path: "src/app.ts" });
                    record({ action: "rename", outcome: "succeeded", from: "src/old.ts", to: "archive/old.ts" });
                  } else if (script.includes("OP:PARTIAL")) {
                    record({ action: "write", outcome: "succeeded", path: "src/app.ts" });
                    partial = true;
                  } else if (script.includes("OP:ESCAPE")) {
                    record({ action: "read", outcome: "succeeded", path: "src/app.ts" });
                    pathEscape = { action: "read", endpoint: "path" };
                  } else if (script.includes("OP:ISO_A")) {
                    record({ action: "read", outcome: "succeeded", path: "src/a.ts" });
                  } else if (script.includes("OP:ISO_B")) {
                    record({ action: "read", outcome: "succeeded", path: "src/b.ts" });
                  }
                  return { stdout: "ok", stderr: "", exitCode: 0 };
                },
              };
              return {
                agentSandbox,
                async seal() {
                  const collection = partial
                    ? { state: "partial", operations: ops, limitations: ["stream-truncated"] }
                    : { state: "complete", operations: ops };
                  return pathEscape ? { collection, pathEscape } : { collection };
                },
              };
            });
            return sb;
          }),
        });
      `,
      "agent.ts": `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        export default defineSandboxAgent({
          name: "ws-agent",
          install: { identity: { agent: "ws-agent", version: "1", revision: "1" }, probe: shell("true") },
          evidenceCoverage: completeEvidenceCoverage,
          async send(input, ctx) {
            await ctx.sandbox.runShell(input.text, { allowNonZero: true });
            return { status: "completed", events: [{ type: "message", role: "assistant", text: "done" }] };
          },
        });
      `,
      "evals/req-complete.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "required" },
          async test(t) {
            await t.send("OP:COMPLETE");
            t.sandbox.accessedWorkspace({ actions: ["write"], path: { kind: "exact", path: "src/app.ts" } }).label("wrote app");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "subtree", path: "secrets" } }).label("list/metadata not read");
            t.sandbox.accessedWorkspace({
              actions: ["rename"],
              endpoint: "both",
              from: { kind: "subtree", path: "src" },
              to: { kind: "subtree", path: "archive" },
            }).label("renamed to archive");
          },
        });
      `,
      "evals/req-partial.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "required" },
          async test(t) {
            await t.send("OP:PARTIAL");
            // Even with a positive witness on write, required partial MUST error the Attempt!
            t.sandbox.accessedWorkspace({ actions: ["write"], path: { kind: "exact", path: "src/app.ts" } }).label("wrote app");
          },
        });
      `,
      "evals/best-partial.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "best-effort" },
          async test(t) {
            await t.send("OP:PARTIAL");
            t.sandbox.accessedWorkspace({ actions: ["write"], path: { kind: "exact", path: "src/app.ts" } }).label("positive witness");
            t.sandbox.didNotAccessWorkspace({ actions: ["write"], path: { kind: "exact", path: "src/app.ts" } }).label("negative witness");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "subtree", path: "secrets" } }).optional().label("incomplete secrets");
          },
        });
      `,
      ...Object.fromEntries(
        [
          ["escape-skip", "best-effort", "OP:ESCAPE"],
          ["partial-skip", "required", "OP:PARTIAL"],
        ].map(([name, collection, operation]) => [
          `evals/${name}.eval.ts`,
          `
            import { defineEval } from "niceeval";
            export default defineEval({
              workspaceAccess: { collection: "${collection}" },
              async test(t) { await t.send("${operation}"); t.skip("not today"); },
            });
          `,
        ]),
      ),
      "evals/escape.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "best-effort" },
          async test(t) {
            await t.send("OP:ESCAPE");
            t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/app.ts" } }).optional().label("positive witness");
          },
        });
      `,
      "evals/iso-a.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "required" },
          async test(t) {
            await t.send("OP:ISO_A");
            t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/a.ts" } }).label("read a");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/b.ts" } }).label("no b");
          },
        });
      `,
      "evals/iso-b.eval.ts": `
        import { defineEval } from "niceeval";
        export default defineEval({
          workspaceAccess: { collection: "required" },
          async test(t) {
            await t.send("OP:ISO_B");
            t.sandbox.accessedWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/b.ts" } }).label("read b");
            t.sandbox.didNotAccessWorkspace({ actions: ["read"], path: { kind: "exact", path: "src/a.ts" } }).label("no a");
          },
        });
      `,
      "experiments/suite.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({
          adapter,
          sandbox,
          evals: ["req-complete", "req-partial", "best-partial", "escape", "escape-skip", "partial-skip"],
        });
      `,
      "experiments/reused.ts": `
        import { defineExperiment } from "niceeval";
        import adapter from "../agent.ts";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({
          adapter,
          sandbox,
          maxConcurrency: 2,
          evals: ["iso-a", "iso-b"],
        });
      `,
    });
    dirsToClean.push(supportedProject.cwd);
    await linkEffect(supportedProject.cwd);

    const suiteResults = await runAndInspect(supportedProject.cwd, "suite");
    requiredComplete = suiteResults["req-complete"]!;
    requiredPartialWithWitness = suiteResults["req-partial"]!;
    bestEffortPartial = suiteResults["best-partial"]!;
    bestEffortPathEscape = suiteResults["escape"]!;
    const logs = await readInteractionLogs(supportedProject.cwd, 1);
    skipped = ["escape-skip", "partial-skip"].map((evalId) => {
      const log = logs[evalId]!;
      return { verdict: suiteResults[evalId]!.verdict, blocks: log.state === "replayable" ? [] : log.blocks };
    });

    const reusedResults = await runAndInspect(supportedProject.cwd, "reused");
    isoA = reusedResults["iso-a"]!;
    isoB = reusedResults["iso-b"]!;
  }, 45_000);

  afterAll(async () => {
    for (const dir of dirsToClean) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("niceeval exp --dry=check rejects Direct Agent, missing workspaceAccess, invalid selectors, and required unsupported Provider with zero resources created", () => {
    expect(String(directCheckError)).toContain("workspace-access.unexpected-for-direct-agent");
    expect(String(missingDeclCheckError)).toContain("workspace-access.declaration-missing");
    expect(String(invalidSelectorCheckError)).toContain("workspace-access.selector-invalid");
    expect(String(unsupportedRequiredCheckError)).toContain("sandbox.workspace-access-unsupported");
    expect(unsupportedRequiredCreateCount).toBe(0);
  });

  test("dry plan exposes workspaceAccess metadata and best-effort on unsupported provider seals provider-unsupported", () => {
    expect(dryWorkspaceAccessPlan).toEqual({
      collection: "best-effort",
      scope: "agent-workspace",
      phase: "post-run",
    });
    expect(bestEffortUnsupported.verdict).toBe("passed");
    const entry = bestEffortUnsupported.assertions.find((e) => e.display.label === "no secrets optional");
    expect(entry?.entry.decision.result).toBe("unavailable");
  });

  test("required complete passes with sealed evidence and preserves action boundaries (list/metadata do not fold into read)", () => {
    expect(requiredComplete.verdict).toBe("passed");
    const byLabel = new Map(requiredComplete.assertions.map((e) => [e.display.label, e] as const));
    expect(byLabel.get("wrote app")?.entry.decision.result).toBe("matched");
    expect(byLabel.get("list/metadata not read")?.entry.decision.result).toBe("matched");
    expect(byLabel.get("renamed to archive")?.entry.decision.result).toBe("matched");
    expect(requiredComplete.wroteAppEvidenceCount).toBeGreaterThan(0);
  });

  test("required partial errors even when a positive witness exists, while best-effort partial applies three-valued matcher", () => {
    expect(requiredPartialWithWitness.verdict).toBe("errored");
    expect(requiredPartialWithWitness.errorCode).toBe("workspace-access.collection-incomplete");

    expect(bestEffortPartial.verdict).toBe("failed");
    const byLabel = new Map(bestEffortPartial.assertions.map((e) => [e.display.label, e] as const));
    expect(byLabel.get("positive witness")?.entry.decision.result).toBe("matched");
    expect(byLabel.get("negative witness")?.entry.decision.result).toBe("mismatched");
    expect(byLabel.get("incomplete secrets")?.entry.decision.result).toBe("unavailable");
  });

  test("path escape errors Attempt unconditionally even under best-effort + optional + positive witness", () => {
    expect(bestEffortPathEscape.verdict).toBe("errored");
    expect(bestEffortPathEscape.errorCode).toBe("workspace-access.path-escape");
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("a skip hides the access problem from the Verdict but not from a later grading", () => {
    // Without the skip, new source would turn an execution that must be errored into a passed one.
    for (const { verdict, blocks } of skipped) {
      expect(verdict).toBe("skipped");
      expect(blocks).toContainEqual({ code: "recording-incomplete", detail: "workspace-access", interactions: [] });
    }
    expect(skipped).toHaveLength(2);
  });

  test("concurrent Attempts isolate Attempt-local workspace access collectors without cross-Attempt leakage", () => {
    expect(isoA.verdict, JSON.stringify({ code: isoA.errorCode, summary: isoA.errorSummary })).toBe("passed");
    expect(isoB.verdict, JSON.stringify({ code: isoB.errorCode, summary: isoB.errorSummary })).toBe("passed");
    const isoBByLabel = new Map(isoB.assertions.map((e) => [e.display.label, e] as const));
    expect(isoBByLabel.get("read b")?.entry.decision.result).toBe("matched");
    expect(isoBByLabel.get("no a")?.entry.decision.result).toBe("matched");
  });
});
