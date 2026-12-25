// 跨进程保证：进程终止与信号——计划为重判的位置在 SIGINT、SIGKILL 后不遮蔽更早的执行，启动过 Agent 的位置仍遮蔽
import { access, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  createJudgeProject,
  invokeCli,
  startModelEmulator,
  type ModelRule,
} from "../integration/fixtures/judge-harness/harness.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));

interface Definition {
  readonly judge: string;
  readonly second: string;
  readonly mode: string;
  /** Asks the Judge about the first reply before the second message. */
  readonly early?: boolean;
}
const BASE: Definition = { judge: "judge-a", second: "again", mode: "a" };
const OTHER_JUDGE = { ...BASE, judge: "judge-b" };
const OTHER_MESSAGE = { ...BASE, second: "stop" };
const ANSWER: ModelRule = {
  id: "judge",
  match: { tool: "record_score_match" },
  reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "satisfied", rationale: "ok" } }],
};

interface Following {
  /** States of the two positions in `--dry` of the restored source. */
  readonly planned: readonly string[];
  readonly code: number | null;
  readonly sends: number;
  readonly output: string;
}
const following: Record<string, Following> = {};
const stopped: Record<string, { readonly signal: string | undefined; readonly code: number | undefined; readonly output: string }> = {};
let server: Awaited<ReturnType<typeof startModelEmulator>>;
/** Passes Judge requests on, or keeps them without an answer. */
let judge: Server;
let judgeHolds = false;
let judgeHeld = false;
let cwd: string;
const exhausted: Awaited<ReturnType<typeof invokeCli>>[] = [];
let unsaved: Awaited<ReturnType<typeof invokeCli>>;

const sends = async () => (await readFile(join(cwd, "sends.log"), "utf8").catch(() => "")).length;
const exists = (name: string) => access(join(cwd, name)).then(() => true, () => false);
async function until(condition: () => Promise<boolean>, what: string) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await setTimeout(20)) if (await condition()) return;
  throw new Error(`Timed out: ${what}`);
}
async function write({ judge, second, mode, early }: Definition) {
  const source = `import { defineEval } from "niceeval";
export default defineEval({ async test(t) {
  const first = await t.send("go");
  ${early ? 'await first.judge("Polite?").gate(1).require();' : ""}
  const turn = await t.send(${JSON.stringify(second)});
  turn.judge("Polite?").gate(1);
} });`;
  await Promise.all([
    writeFile(join(cwd, "evals", "one.eval.ts"), source),
    writeFile(join(cwd, "evals", "two.eval.ts"), source),
    writeFile(
      join(cwd, "experiments", "all.ts"),
      `import { defineExperiment } from "niceeval";
import agent from "../agent.ts";
export default defineExperiment({ adapter: agent, evals: "*", flags: { mode: ${JSON.stringify(mode)} }, judge: ${JSON.stringify(judge)} });`,
    ),
  ]);
}
const exp = (...args: string[]) => invokeCli(cwd, ["exp", "all", "--max-concurrency", "1", ...args]);

/** Runs to the given point in another process and then ends it. */
async function stopAt(name: string, at: "judge" | "agent", signal: "SIGINT" | "SIGKILL", definition: Definition, ...args: string[]) {
  await write(definition);
  judgeHeld = false;
  if (at === "judge") judgeHolds = true;
  else await writeFile(join(cwd, "hold"), "");
  const child = execa(process.execPath, [...process.execArgv, cli, "exp", "all", "--max-concurrency", "1", ...args], {
    cwd,
    env: { NO_COLOR: "1" },
    reject: false,
    all: true,
  });
  try {
    const early = child.then((result) => {
      throw new Error(`exp exited early\n${result.all}`);
    });
    await Promise.race([
      early,
      until(() => (at === "judge" ? Promise.resolve(judgeHeld) : exists("held")), `${name}: ${at}`),
    ]);
    early.catch(() => undefined);
    child.kill(signal);
    const result = await child;
    stopped[name] = { signal: result.signal, code: result.exitCode, output: result.all };
  } finally {
    child.kill("SIGKILL");
    await child;
    judgeHolds = false;
    await Promise.all([rm(join(cwd, "hold"), { force: true }), rm(join(cwd, "held"), { force: true })]);
  }
}
/** Runs the restored source, as an author does after undoing the change. */
async function restore(name: string) {
  await write(BASE);
  const dry = await exp("--dry", "--json");
  if (dry.code !== 0) throw new Error(dry.stderr);
  const before = await sends();
  const { code, stdout, stderr } = await exp();
  following[name] = {
    planned: (JSON.parse(dry.stdout).matrix as { slots: { state: string }[] }[])
      .flatMap(({ slots }) => slots.map(({ state }) => state))
      .sort(),
    code,
    sends: (await sends()) - before,
    output: stdout + stderr,
  };
}

beforeAll(async () => {
  server = await startModelEmulator([ANSWER]);
  judge = createServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk as Buffer);
    if (judgeHolds) {
      judgeHeld = true;
      return;
    }
    const answer = await fetch(new URL(request.url!, server.baseUrl), {
      method: request.method!,
      headers: { "content-type": "application/json", authorization: "Bearer fixture-key" },
      body: Buffer.concat(body),
    });
    response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
  });
  await new Promise<void>((resolve) => judge.listen(0, "127.0.0.1", resolve));
  const judgeUrl = `http://127.0.0.1:${(judge.address() as AddressInfo).port}${new URL(server.baseUrl).pathname}`;
  cwd = await createJudgeProject("niceeval-regrade-interrupt-", {
    config: `import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
export default defineConfig({ judgeProvider: OpenAIProvider({
  model: "judge-default", baseUrl: ${JSON.stringify(judgeUrl)}, apiKey: "fixture-key" }),
  pricing: { "judge-b": { inputPerMTok: 1000, outputPerMTok: 1000 }, "judge-c": { inputPerMTok: 1000, outputPerMTok: 1000 } } });`,
    agent: `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({ name: "scripted", behaviorRevision: "1", evidenceCoverage: completeEvidenceCoverage,
  async send({ text }, { signal }) {
    appendFileSync(join(import.meta.dirname, "sends.log"), ".");
    if (existsSync(join(import.meta.dirname, "hold"))) {
      writeFileSync(join(import.meta.dirname, "held"), "");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 60_000);
        signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    }
    return { status: "completed", events: [{ type: "message", role: "assistant", text: "did " + text }] };
  } });`,
    evals: {},
    experiments: {},
  });
  await write(BASE);
  const first = await exp();
  if (first.code !== 0 || (await sends()) !== 4) throw new Error(first.stdout + first.stderr);

  await stopAt("SIGINT", "judge", "SIGINT", OTHER_JUDGE);
  await restore("SIGINT");
  await stopAt("SIGKILL", "judge", "SIGKILL", OTHER_JUDGE);
  await restore("SIGKILL");
  await write(OTHER_JUDGE);
  await exp("--budget", "0.000001");
  await restore("budget");
  for (const name of ["judge-b", "judge-c"]) {
    await write({ ...BASE, judge: name });
    exhausted.push(await exp("--budget", "0.000001"));
  }
  await restore("two budgets in a row");
  await write(OTHER_MESSAGE);
  await exp("--regrade", "only");
  await restore("only");
  await write(OTHER_MESSAGE);
  await exp("--regrade", "only");
  const results = join(cwd, ".niceeval");
  for (const name of await readdir(results)) if (/^record.*\.sqlite/u.test(name)) await rm(join(results, name));
  await restore("only before the results were loaded from the archives");
  await write({ ...BASE, mode: "b" });
  await exp("--regrade", "only");
  await restore("only with another execution identity");

  await stopAt("rerun", "agent", "SIGINT", BASE, "--rerun", "all");
  await restore("rerun");
  await stopAt("regrade that ran the Agent", "agent", "SIGKILL", OTHER_MESSAGE);
  await restore("regrade that ran the Agent");
  await write({ ...BASE, early: true });
  await exp();
  await write({ ...OTHER_MESSAGE, early: true, judge: "judge-b" });
  unsaved = await exp("--regrade", "only");
  if (process.env.REGRADE_DEBUG) console.log(stopped, following, exhausted, unsaved);
}, 180_000);
afterAll(async () => {
  judge?.closeAllConnections();
  judge?.close();
  await server?.close();
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
test.for([
  "SIGINT",
  "SIGKILL",
  "only",
  "only before the results were loaded from the archives",
  "only with another execution identity",
])(
  "a planned regrade that ends by %s leaves the earlier execution usable",
  (name) => {
    expect(following[name], following[name]!.output).toMatchObject({ code: 0, sends: 0, planned: ["reused", "reused"] });
  },
);

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
test.for(["budget", "two budgets in a row"])("a planned regrade that ends by %s starts no Agent afterwards", (name) => {
  for (const { stdout, stderr } of exhausted) expect(stdout + stderr).toContain("budget-exhausted");
  // The position that was graded before the budget ended is graded again, and the other one is still current.
  expect(following[name], following[name]!.output).toMatchObject({ code: 0, sends: 0, planned: ["gap", "reused"] });
});

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
test("reports the Judge cost of a grading that was not published", () => {
  const amount = /all: Judge calls of 2 gradings that were not published cost at least \$(\d+\.\d{4})\. The Run does not store this cost\./u.exec(
    unsaved.stdout + unsaved.stderr,
  )?.[1];
  expect(Number(amount), unsaved.stdout + unsaved.stderr).toBeGreaterThan(0);
  expect(stopped["SIGINT"]!.output).toContain("1 grading that was not published cost an unknown amount");
});

// @feature docs/feature/experiments/README.md#partial-reuse
test("an interrupted --rerun all runs the Agent again", () => {
  const { planned, sends: sent, output } = following["rerun"]!;
  expect(planned).toEqual(["gap", "gap"]);
  expect(sent, output).toBe(4);
});

// @feature docs/feature/replayable-grading/README.md#regrade-no-agent
test("a planned regrade that started its Agent before SIGKILL runs the Agent again", () => {
  const { planned, sends: sent, output } = following["regrade that ran the Agent"]!;
  // The process ended during the first position, and the other one never started its Agent.
  expect([...planned].sort()).toEqual(["gap", "reused"]);
  expect(sent, output).toBe(2);
});
