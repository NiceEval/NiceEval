import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseInspectionAddress } from "../../packages/niceeval/src/inspection/addressing.ts";
import { renderHumanCommandPlan } from "../../packages/niceeval/src/runner/feedback/human.ts";

describe("before-cache plan alignment, concurrency default, and inspection addressing", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "niceeval-before-cache-plan-"));
    await mkdir(join(dir, "evals"), { recursive: true });
    await mkdir(join(dir, "experiments"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "plan-test", type: "module" }), "utf8");
    await writeFile(
      join(dir, "evals", "env-barrier.eval.ts"),
      `import { defineEval } from "niceeval";
import { command, sandboxRequirements, shell } from "niceeval/sandbox";

export default defineEval({
  description: "env barrier regression",
  sandbox: sandboxRequirements({}).before(
    shell({ id: "plain-prep", command: "echo ok" }),
    command("echo", ["with-env"], { id: "env-step", env: { FOO: "bar" } }),
    shell({ id: "after-env", command: "echo after" }),
  ),
  async test(t) {
    await t.send("hi");
  },
});
`,
      "utf8",
    );
    await writeFile(
      join(dir, "experiments", "instabox-env.ts"),
      `import { defineExperiment } from "niceeval";
import { instaboxSandbox } from "niceeval/sandbox";
import { codexAgent } from "niceeval/adapter";

export default defineExperiment({
  description: "instabox env barrier test",
  adapter: codexAgent(),
  sandbox: instaboxSandbox({ templateId: "minimal", spec: "instabox-medium" }),
  evals: ["env-barrier"],
});
`,
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("debug plan marks actions with runtime env and their descendants as dynamic-input barriers", async () => {
    const result = await Effect.runPromise(
      experimentHost.debug({
        cwd: dir,
        config: {},
        experimentSelector: "instabox-env",
        evalSelector: "env-barrier",
      }),
    );
    expect(result.status).toBe("planned");
    if (result.status !== "planned") return;

    const steps = result.commandPlan.experiments[0]!.lanes[0]!.slots[0]!.steps.filter(
      (s) => s.phase === "sandbox.before",
    );
    const byId = new Map(steps.map((s) => [s.action?.id, s]));

    expect(byId.get("plain-prep")?.cache?.eligibility.status).toBe("eligible");
    expect(byId.get("plain-prep")?.cache?.state.barrier).toBe("none");

    expect(byId.get("env-step")?.cache?.eligibility).toEqual({
      status: "ineligible",
      reason: { code: "dynamic-input-action" },
    });
    expect(byId.get("env-step")?.cache?.state.barrier).toBe("dynamic-input-action");
    expect(byId.get("env-step")?.cache?.state.barrierActionId).toBe("env-step");
    expect(byId.get("env-step")?.cache?.prefixIdentity).toBeUndefined();

    expect(byId.get("after-env")?.cache?.eligibility).toEqual({
      status: "ineligible",
      reason: { code: "dynamic-input-ancestor" },
    });
    expect(byId.get("after-env")?.cache?.state.barrier).toBe("dynamic-input-ancestor");
    expect(byId.get("after-env")?.cache?.state.barrierActionId).toBe("env-step");

    const human = renderHumanCommandPlan(result.commandPlan, { width: 120, color: false });
    expect(human).toContain("cache blocked: action uses runtime env or stdin (env-step)");
  });

  test("maxBeforeCacheConcurrency defaults to maxConcurrency unless explicitly overridden", async () => {
    const inherited = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd: dir,
        config: { maxConcurrency: 7 },
        experimentSelectors: ["instabox-env"],
        evalSelectors: ["env-barrier"],
      }),
    );
    expect(inherited.status).toBe("ready");
    if (inherited.status !== "ready") return;
    expect(inherited.shape.maxConcurrency).toBe(7);
    expect(inherited.shape.maxBeforeCacheConcurrency).toBe(7);

    const overridden = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd: dir,
        config: { maxConcurrency: 7, maxBeforeCacheConcurrency: 3 },
        experimentSelectors: ["instabox-env"],
        evalSelectors: ["env-barrier"],
      }),
    );
    expect(overridden.status).toBe("ready");
    if (overridden.status !== "ready") return;
    expect(overridden.shape.maxBeforeCacheConcurrency).toBe(3);
  });

  test("parseInspectionAddress directs Attempt diagnostics queries to execution", () => {
    expect(() => parseInspectionAddress(["@1G46KR5CED8J8", "diagnostics"])).toThrow(
      /Aspect "diagnostics" is part of "execution".*niceeval show @1G46KR5CED8J8 execution/u,
    );
  });
});
