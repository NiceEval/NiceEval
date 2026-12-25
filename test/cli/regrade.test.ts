import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { decodeExpPlanDocument } from "../../packages/niceeval/src/experiment/host/cli/plan-protocol.ts";
import {
  createJudgeProject,
  invokeCli,
  startModelEmulator,
  type ModelRule,
} from "../integration/fixtures/judge-harness/harness.ts";

type Source = Partial<Record<"answer" | "note" | "secret" | "judge" | "mode" | "timeout", string>>;

const JUDGE_RULE: ModelRule = {
  id: "judge",
  match: { tool: "record_score_match" },
  reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "satisfied", rationale: "ok" } }],
};

let server: Awaited<ReturnType<typeof startModelEmulator>>;

beforeAll(async () => {
  server = await startModelEmulator([JUDGE_RULE]);
});
afterAll(async () => {
  await server?.close();
});

const config = () => `import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
export default defineConfig({ judgeProvider: OpenAIProvider({
  model: "judge-default", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "fixture-key" }),
  pricing: { "judge-c": { inputPerMTok: 1000, outputPerMTok: 1000 } } });`;
const experiment = ({ judge = "judge-a", mode = "a" }: Source) => `import { defineExperiment } from "niceeval";
import agent from "../agent.ts";
export default defineExperiment({ adapter: agent, evals: "*", flags: { mode: ${JSON.stringify(mode)} }, judge: ${JSON.stringify(judge)} });`;
const AGENT = `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({ name: "scripted", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage,
  async send({ text }) {
    globalThis.regradeCliCalls = (globalThis.regradeCliCalls ?? 0) + 1;
    return { status: "completed", events: [{ type: "message", role: "assistant", text: "did " + text }] };
  } });`;

async function exp(cwd: string, ...args: string[]) {
  const result = await invokeCli(cwd, ["exp", "all", ...args]);
  return { ...result, output: result.stdout + result.stderr };
}

describe("which identity a change belongs to", () => {
  const CHANGES = {
    assertion: { answer: "did nothing" },
    criteria: { note: "Name the owner." },
    private: { secret: "other" },
    judge: { judge: "judge-b" },
    execution: { mode: "b" },
    both: { mode: "b", answer: "did nothing" },
  } satisfies Record<string, Source>;
  let cwd: string;
  const slots: Record<string, { state: string; reason?: string; comparisons: { recordedClaim: string; result: string }[] }> = {};

  async function write({ answer = "did go", note = "Name the entry.", secret = "one", ...rest }: Source) {
    await Promise.all([
      writeFile(join(cwd, "criteria", "note.md"), note),
      writeFile(join(cwd, "private", "key.txt"), secret),
      writeFile(join(cwd, "experiments", "all.ts"), experiment(rest)),
      writeFile(
        join(cwd, "evals", "one.eval.ts"),
        `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
import { loadCriteria, loadPrivate } from "niceeval/loaders";
await loadCriteria("criteria/**");
await loadPrivate("private/**");
export default defineEval({ async test(t) {
  const turn = await t.send("go");
  t.check(turn.reply, equals(${JSON.stringify(answer)}));
  turn.judge("Polite?").gate(1);
} });`,
      ),
    ]);
  }
  async function preview(source: Source) {
    await write(source);
    const { code, stdout, output } = await exp(cwd, "--dry", "--json");
    if (code !== 0) throw new Error(output);
    return JSON.parse(stdout).matrix[0].slots[0];
  }

  beforeAll(async () => {
    cwd = await createJudgeProject("niceeval-regrade-identity-", {
      config: config(),
      agent: AGENT,
      evals: {},
      experiments: {},
      extra: { "criteria/note.md": "", "private/key.txt": "" },
    });
    await write({});
    const first = await exp(cwd, "--json");
    if (first.code !== 0) throw new Error(first.output);
    for (const [name, change] of Object.entries(CHANGES)) {
      slots[name] = await preview(change);
      slots[`${name} undone`] = await preview({});
    }
  }, 60_000);
  afterAll(async () => {
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/replayable-grading/README.md#identity-classification
  test.for(["assertion", "criteria", "private", "judge"])("a changed %s alone never reuses the old grading", (name) => {
    expect(slots[name]).toMatchObject({ state: "gap", reason: "grading-identity-mismatch" });
    const { comparisons } = slots[name]!;
    expect(comparisons.find((entry) => entry.recordedClaim === "execution-identity")?.result).toBe("match");
    expect(comparisons.find((entry) => entry.recordedClaim === "grading-identity")?.result).toBe("mismatch");
  });

  // @feature docs/feature/replayable-grading/README.md#identity-classification
  test.for(["execution", "both"])("a changed %s identity never reuses the old Attempt", (name) => {
    expect(slots[name]).toMatchObject({ state: "gap", reason: "identity-mismatch" });
  });

  // @feature docs/feature/replayable-grading/README.md#identity-classification
  test("undoing a change makes the old result usable again", () => {
    const undone = Object.entries(slots).filter(([name]) => name.endsWith("undone"));
    expect(undone).toHaveLength(Object.keys(CHANGES).length);
    for (const [name, slot] of undone) expect(slot.state, name).toBe("reused");
  });
});

describe("grading again instead of running", () => {
  interface Step {
    readonly code: number | null;
    readonly stdout: string;
    readonly output: string;
    /** Messages that the Agent received and requests that the Judge received during this step. */
    readonly sends: number;
    readonly requests: number;
  }
  interface Definition {
    readonly answer: string;
    readonly second: string;
    readonly judge: string;
  }
  const BASE: Definition = { answer: "did go", second: "again", judge: "judge-a" };
  const FAILING = { ...BASE, answer: "did nothing" };
  const JUDGE_B = { ...BASE, judge: "judge-b" };
  const JUDGE_C = { ...BASE, judge: "judge-c" };
  const JUDGE_D = { ...BASE, judge: "judge-d" };
  const OTHER_MESSAGE = { ...BASE, second: "stop" };
  const agentCalls = () => (globalThis as { regradeCliCalls?: number }).regradeCliCalls ?? 0;
  const steps: Record<string, Step> = {};
  /** `exp accept` of a result that was graded again, while the project still has the later criterion. */
  let accepted: Record<"graded" | "executed" | "unknown", Awaited<ReturnType<typeof invokeCli>>>;
  let cwd: string;

  beforeAll(async () => {
    cwd = await createJudgeProject("niceeval-regrade-run-", {
      config: config(),
      agent: AGENT,
      evals: {},
      experiments: {},
    });
    async function step(name: string, definition: Definition, ...args: string[]) {
      const source = `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  const first = await t.send("go");
  t.check(first.reply, equals(${JSON.stringify(definition.answer)}));
  const second = await t.send(${JSON.stringify(definition.second)});
  second.judge("Polite?").gate(1);
} });`;
      await Promise.all([
        writeFile(join(cwd, "experiments", "all.ts"), experiment({ judge: definition.judge })),
        writeFile(join(cwd, "evals", "one.eval.ts"), source),
        writeFile(join(cwd, "evals", "two.eval.ts"), source),
      ]);
      const sent = agentCalls();
      await server.clearCalls();
      const result = await exp(cwd, "--max-concurrency", "1", ...args);
      steps[name] = { ...result, sends: agentCalls() - sent, requests: (await server.calls()).length };
    }
    await step("first", BASE);
    await step("criterion dry", FAILING, "--dry");
    await step("criterion", FAILING);
    const graded = /@1[0-9A-Z]{12}\/[0-9A-Z]{6}/u.exec(steps["criterion"]!.output)?.[0] ?? "no graded locator";
    const accept = (locator: string) => invokeCli(cwd, ["exp", "accept", locator, "--dry"]);
    accepted = {
      graded: await accept(graded),
      executed: await accept(graded.split("/")[0]!),
      unknown: await accept(`${graded.split("/")[0]}/000000`),
    };
    await step("undone", BASE);
    await step("judge dry", JUDGE_B, "--dry");
    await step("judge json", JUDGE_B, "--dry", "--json");
    await step("judge", JUDGE_B);
    await step("judge again", JUDGE_B);
    await step("all dry", JUDGE_B, "--dry", "--regrade", "all");
    await step("all", JUDGE_B, "--regrade", "all");
    await server.replaceRules({ rules: [{ id: "down", error: { status: 401, message: "no access" } }] });
    await step("outage", JUDGE_D);
    await server.replaceRules({ rules: [JUDGE_RULE] });
    await step("after outage", JUDGE_D);
    await step("message json", OTHER_MESSAGE, "--dry", "--json");
    await step("message dry", OTHER_MESSAGE, "--dry", "--regrade", "only");
    await step("message only", OTHER_MESSAGE, "--regrade", "only");
    await step("message", OTHER_MESSAGE);
    await step("rerun failed", { ...OTHER_MESSAGE, answer: "did nothing" }, "--rerun");
    await step("budget", { ...JUDGE_C, second: "stop" }, "--budget", "0.000001");
    await step("exclusive", BASE, "--regrade", "only", "--rerun");
    if (process.env.REGRADE_DEBUG) for (const [name, value] of Object.entries(steps)) console.log(name, value);
    if (process.env.REGRADE_DEBUG) console.log(accepted);
  }, 120_000);
  afterAll(async () => {
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test.for([
    ["criterion", 1, 0],
    ["undone", 0, 0],
    ["judge", 0, 2],
    ["all", 0, 2],
    ["after outage", 0, 2],
  ] as const)("%s: exits %i after %i Judge requests and no Agent call", ([name, code, requests]) => {
    expect(steps[name], steps[name]!.output).toMatchObject({ code, requests, sends: 0 });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("a new grading is reused by the next run", () => {
    expect(steps["judge again"]).toMatchObject({ code: 0, requests: 0, sends: 0 });
    expect(steps["judge again"]!.output).not.toContain("again before any Agent");
  });

  // @feature docs/feature/replayable-grading/README.md#identity-classification
  test("accept takes exactly the grading that the locator names", () => {
    expect(accepted.graded, accepted.graded.stderr).toMatchObject({ code: 0 });
    expect(accepted.graded.stdout).toMatch(/@1[0-9A-Z]{12}\/[0-9A-Z]{6} eligible/u);
    // The grading made during the execution used the earlier criterion.
    expect(accepted.executed.stdout + accepted.executed.stderr).not.toContain(" eligible");
    expect(accepted.unknown.code).not.toBe(0);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("--dry asks nobody and lists the Judge calls before the positions", () => {
    for (const name of ["criterion dry", "judge dry", "judge json", "all dry", "message json", "message dry"])
      expect(steps[name], name).toMatchObject({ code: 0, requests: 0, sends: 0 });
    const { stdout } = steps["judge dry"]!;
    expect(stdout).toContain("grading again: 2/2 · at most 2 Judge calls");
    expect(stdout.indexOf("at most 2 Judge calls")).toBeLessThan(stdout.indexOf("all  one"));
    const plan = decodeExpPlanDocument(JSON.parse(steps["judge json"]!.stdout));
    expect(plan.regradeJudgeCalls).toEqual({ atMost: 2, unbounded: [] });
    expect(plan.matrix[0]!.slots[0]!.action).toMatchObject({
      state: "regrade",
      method: "judge-only",
      judgeCalls: { atMost: 1 },
      deltas: [{ selector: "config:judgeRuntime.model" }],
    });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("an unavailable Judge leaves a gap that only the Judge has to fill", () => {
    const outage = steps["outage"]!;
    expect(outage, outage.output).toMatchObject({ code: 1, sends: 0 });
    expect(outage.requests).toBeGreaterThan(0);
  });

  // @feature docs/feature/replayable-grading/README.md#identity-classification
  test("a changed message needs the Agent and names the message", () => {
    const plan = decodeExpPlanDocument(JSON.parse(steps["message json"]!.stdout));
    expect(plan.matrix[0]!.slots[0]!.action).toMatchObject({
      state: "execute",
      regradeBlocked: { code: "interaction-changed", source: { path: "evals/one.eval.ts" } },
    });
    expect(steps["message"]).toMatchObject({ code: 0, sends: 4, requests: 2 });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("--regrade only leaves a gap instead of starting the Agent", () => {
    expect(steps["message dry"]!.stdout).toContain("2 attempts need an Agent and stay without a result");
    expect(steps["message only"]).toMatchObject({ code: 1, sends: 0, requests: 0 });
    expect(steps["message only"]!.output).toContain("execution-not-requested");
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("a position that --rerun failed grades again to failed does not run", () => {
    expect(steps["rerun failed"], steps["rerun failed"]!.output).toMatchObject({ code: 1, sends: 0 });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("--budget stops both further gradings and the Agent", () => {
    expect(steps["budget"], steps["budget"]!.output).toMatchObject({ code: 1, sends: 0, requests: 1 });
    expect(steps["budget"]!.output).toContain("budget-exhausted");
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-no-agent
  test("--regrade only excludes --rerun", () => {
    expect(steps["exclusive"]).toMatchObject({ code: 2, sends: 0, requests: 0 });
  });
});
