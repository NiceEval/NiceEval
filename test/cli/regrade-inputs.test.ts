import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  invokeCli,
  startModelEmulator,
} from "../integration/fixtures/judge-harness/harness.ts";

interface Inputs {
  readonly file: string;
  readonly directory: string;
  readonly packageVersion: string;
  readonly adapterPackage: string;
  readonly judge: string;
  /** An extra comment-free statement of the Eval, whose effect an operator could review. */
  readonly statement: string;
}
const BASE: Inputs = { file: "one", directory: "one", packageVersion: "1.0.0", adapterPackage: "1.0.0", judge: "judge-a", statement: "" };
const OTHER_JUDGE = { ...BASE, judge: "judge-b" };
const CHANGES = {
  "an uploaded file": { file: "two" },
  "an uploaded directory": { directory: "two" },
  "an installed package": { packageVersion: "2.0.0" },
  "a package of the Adapter": { adapterPackage: "2.0.0" },
} satisfies Record<string, Partial<Inputs>>;

const agentCalls = () => (globalThis as { regradeInputCalls?: number }).regradeInputCalls ?? 0;
interface Step {
  readonly code: number | null;
  readonly output: string;
  readonly sends: number;
  readonly requests: number;
}
const together: Record<string, Step> = {};
const reviewed: Record<string, Awaited<ReturnType<typeof invokeCli>>> = {};
let judgeAlone: Step;
let sourceAlone: Awaited<ReturnType<typeof invokeCli>>;
let server: Awaited<ReturnType<typeof startModelEmulator>>;
let cwd: string;

async function write(inputs: Inputs) {
  const install = async (name: string, version: string) => {
    const library = join(cwd, "node_modules", name);
    await mkdir(library, { recursive: true });
    await writeFile(join(library, "package.json"), JSON.stringify({ name, version, type: "module", exports: "./index.js" }));
    await writeFile(join(library, "index.js"), `export const wording = ${JSON.stringify(version)};`);
  };
  await mkdir(join(cwd, "fixtures", "tree"), { recursive: true });
  await Promise.all([
    writeFile(join(cwd, "fixtures", "task.txt"), inputs.file),
    writeFile(join(cwd, "fixtures", "tree", "task.txt"), inputs.directory),
    install("wording", inputs.packageVersion),
    install("transport", inputs.adapterPackage),
    writeFile(
      join(cwd, "experiments", "all.ts"),
      `import { defineExperiment } from "niceeval";
import agent from "../agent.ts";
import sandbox from "../sandbox.ts";
export default defineExperiment({ adapter: agent, sandbox, evals: "*", judge: ${JSON.stringify(inputs.judge)} });`,
    ),
    writeFile(
      join(cwd, "evals", "one.eval.ts"),
      `import { defineEval } from "niceeval";
import { wording } from "wording";
export default defineEval({ async test(t) {
  await t.sandbox.uploadFile("../fixtures/task.txt", "task.txt");
  await t.sandbox.uploadDirectory("../fixtures/tree", "tree");
  const turn = await t.send("go");
  ${inputs.statement}
  turn.judge("Polite?").gate(1);
  if (wording === "") t.skip("no wording");
} });`,
    ),
  ]);
}
async function step(inputs: Inputs, ...args: string[]): Promise<Step> {
  await write(inputs);
  const sent = agentCalls();
  await server.clearCalls();
  const { code, stdout, stderr } = await invokeCli(cwd, ["exp", "all", ...args]);
  return { code, output: stdout + stderr, sends: agentCalls() - sent, requests: (await server.calls()).length };
}

beforeAll(async () => {
  server = await startModelEmulator([
    {
      id: "judge",
      match: { tool: "record_score_match" },
      reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "satisfied", rationale: "ok" } }],
    },
  ]);
  cwd = await createJudgeProject("niceeval-regrade-inputs-", {
    config: `import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
export default defineConfig({ judgeProvider: OpenAIProvider({
  model: "judge-default", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "fixture-key" }) });`,
    agent: `import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";
import { wording } from "transport";
export default defineSandboxAgent({ name: "scripted", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage,
  install: { identity: { agent: "scripted", version: "1", revision: "1" }, probe: shell("true") },
  async send() {
    globalThis.regradeInputCalls = (globalThis.regradeInputCalls ?? 0) + 1;
    return { status: "completed", events: [{ type: "message", role: "assistant", text: "done with " + wording }] };
  } });`,
    sandbox: HOST_SANDBOX_SOURCE,
    evals: {},
    experiments: {},
  });
  const first = await step(BASE);
  if (first.code !== 0 || first.sends !== 1) throw new Error(first.output);
  const plan = await invokeCli(cwd, ["exp", "all", "--dry", "--json"]);
  const locator = /@1[0-9A-Z]{12}/u.exec(plan.stdout)?.[0] ?? "no locator";
  const review = async (inputs: Partial<Inputs>) => {
    await write({ ...BASE, statement: "void turn.reply;", ...inputs });
    return invokeCli(cwd, ["exp", "accept", locator, "--dry"]);
  };
  sourceAlone = await review({});
  for (const [name, change] of Object.entries(CHANGES)) reviewed[name] = await review(change);
  judgeAlone = await step(OTHER_JUDGE);
  for (const [name, change] of Object.entries(CHANGES)) {
    together[name] = await step({ ...BASE, judge: `judge for ${name}`, ...change });
    await step(BASE);
  }
  if (process.env.REGRADE_DEBUG) console.log(first, sourceAlone, reviewed, judgeAlone, together);
}, 120_000);
afterAll(async () => {
  await server?.close();
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
test("another Judge alone is asked about the earlier execution", () => {
  expect(judgeAlone, judgeAlone.output).toMatchObject({ code: 0, sends: 0, requests: 1 });
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.keys(CHANGES))("another Judge together with %s runs the Agent", (name) => {
  expect(together[name], together[name]!.output).toMatchObject({ code: 0, sends: 1, requests: 1 });
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("accept offers a changed source for review", () => {
  expect(sourceAlone.stdout, sourceAlone.stderr).toContain("--confirm-source");
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.keys(CHANGES))("accept refuses a changed source together with %s", (name) => {
  const { code, stdout, stderr } = reviewed[name]!;
  expect(stdout).not.toContain("--confirm-source");
  expect(stderr).toContain("accept-ineligible");
  expect(code).not.toBe(0);
});
