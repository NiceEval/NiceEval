import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { resolveJudge } from "../../packages/niceeval/src/runner/judge-config.ts";
import { simulatedUserModelDigest } from "../../packages/niceeval/src/runner/interaction-log/capture.ts";
import type { InteractionLogRead } from "../../packages/niceeval/src/runner/interaction-log/read.ts";
import { InteractionRecorder } from "../../packages/niceeval/src/runner/interaction-log/recorder.ts";
import { SOURCE_CLOSURE_BEHAVIOR } from "../../packages/niceeval/src/runner/regrade/source-closure.ts";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  invokeCli,
  OpenAIProvider,
  planAndRunExperiment,
  startModelEmulator,
} from "./fixtures/judge-harness/harness.ts";
import { readInteractionLogs } from "./fixtures/record-harness/interaction-logs.ts";

const REPLY = "I heard blue";
/** Values that no other family stores. */
const ONLY_IN_LOG = ["turn-data-marker", "command-output-marker"];

const evalFile = (body: string, fields = "") => `
  import { defineEval } from "niceeval";
  import { defineJudgeAgent, equals } from "niceeval/expect";
  export default defineEval({ ${fields} async test(t) { ${body} } });
`;
const user = (instructions: string, timeoutMs = 60_000) =>
  `await t.send("ask", { user: { instructions: ${JSON.stringify(instructions)}, timeoutMs: ${timeoutMs} }, maxReplies: 3 });`;

/** Runs two Evals in turn and tells which earlier logs the process still holds when the last one is sealed. */
async function releasedLogs(): Promise<boolean[]> {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const cwd = await createJudgeProject("niceeval-interaction-memory-", {
    agent: `
      import { defineAgent } from "niceeval/adapter";
      export default defineAgent({ name: "echo", behaviorRevision: "1", send: async () => ({ status: "completed", events: [] }) });
    `,
    evals: Object.fromEntries(["a", "b"].map((name) => [`${name}.eval.ts`, evalFile(`await t.send("${name}"); t.check(1, equals(1));`)])),
    experiments: {
      "all.ts": `
        import { defineExperiment } from "niceeval";
        import agent from "../agent.ts";
        export default defineExperiment({ adapter: agent, attempts: 1 });
      `,
    },
  });
  const seal = InteractionRecorder.prototype.seal;
  const logs: WeakRef<object>[] = [];
  let held: boolean[] = [];
  InteractionRecorder.prototype.seal = function (this: InteractionRecorder, redact) {
    collect();
    held = logs.map((log) => log.deref() !== undefined);
    const log = seal.call(this, redact);
    logs.push(new WeakRef(log));
    return log;
  };
  try {
    await planAndRunExperiment(cwd, "all", { config: { maxConcurrency: 1 }, rerun: "all" });
    return held;
  } finally {
    InteractionRecorder.prototype.seal = seal;
    await rm(cwd, { recursive: true, force: true });
  }
}

describe("interaction logs read back from the store", () => {
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  let cwd: string;
  let publicExport: string;
  let fullExport: string;
  const logs: Record<string, InteractionLogRead> = {};
  let otherVersion: InteractionLogRead;
  /** Whether the log of an Eval that ended was still in memory when the last one ended. */
  let retained: boolean[];
  let judge: ReturnType<typeof OpenAIProvider>;

  beforeAll(async () => {
    server = await startModelEmulator([
      {
        id: "reply",
        match: { tool: "reply_to_agent", stream: true },
        reply: [{ type: "tool_call", name: "reply_to_agent", arguments: { answers: [{ requestId: "a", text: "blue" }] } }],
      },
      {
        id: "review",
        match: { tool: "submit_evaluation", stream: true },
        reply: [{ type: "tool_call", name: "submit_evaluation", arguments: { satisfied: true, rationale: "ok", evidence: [] } }],
      },
    ]);
    judge = OpenAIProvider({ model: "judge-model", baseUrl: server.baseUrl, apiKey: "fixture-key" });
    cwd = await createJudgeProject("niceeval-interaction-log-", {
      config: `
        import { defineConfig } from "niceeval";
        import { OpenAIProvider } from "niceeval/judge";
        export default defineConfig({
          judgeProvider: OpenAIProvider({ model: "judge-model", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "fixture-key" }),
        });
      `,
      agent: `
        import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
        import { shell } from "niceeval/sandbox";
        import { calls } from "./calls.ts";
        export default defineSandboxAgent({
          name: "asks-once",
          evidenceCoverage: completeEvidenceCoverage,
          install: { identity: { agent: "asks-once", version: "1", revision: "1" }, probe: shell("true") },
          async send(input, ctx) {
            await ctx.sandbox.runShell("echo agent work");
            return input.text === "ask"
              ? { status: "waiting", events: [{ type: "input.requested", request: { id: "a", prompt: "Which color?" } }] }
              : { status: "completed", events: [{ type: "message", role: "assistant", text: ${JSON.stringify(REPLY)} }], data: { text: input.text, limit: calls.limit, marker: "turn-data-marker" } };
          },
        });
      `,
      sandbox: HOST_SANDBOX_SOURCE,
      evals: {
        "whole.eval.ts": evalFile(`
          ${user("You like blue")}
          const printed = await t.sandbox.runShell("printf '\\\\000\\\\033[31mcommand-output-%s\\\\033[0m' marker; printf broken >&2; exit 3", { allowNonZero: true });
          t.check(printed.exitCode, equals(3));
          defineJudgeAgent({ timeoutMs: 10_000 })(t, { context: { fact: "supplied" } }).judge("Inspect").gate(1);
        `),
        "persona.eval.ts": evalFile(`${user("You like red")} t.check(1, equals(1));`),
        "budget.eval.ts": evalFile(`${user("You like blue", 50_000)} t.check(1, equals(1));`),
        "judges.eval.ts": evalFile(`
          for (const question of ["One", "Two"])
            defineJudgeAgent({ timeoutMs: 10_000, concurrent: true })(t, { context: { question } }).judge(question).gate(1);
        `),
        "skips.eval.ts": evalFile(
          `await t.send("go"); t.skip("not today");`,
          `workspaceAccess: { collection: "best-effort" },`,
        ),
        "fetches.eval.ts": evalFile(`await fetch("data:,seed");\n await t.send("go"); t.check(1, equals(1));`),
        "limits.eval.ts": `
          import { calls } from "../calls.ts";${evalFile(`calls.limit = 1; await t.send("go"); t.check(1, equals(1));`)}`,
        "capture.eval.ts": evalFile(`await t.sandbox.runShell("echo other-capture");`),
        "late.eval.ts": evalFile(`await t.send("go"); await t.sandbox.runShell("sleep 30");`, `timeoutMs: 1_500,`),
      },
      experiments: {
        "all.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          import sandbox from "../sandbox.ts";
          export default defineExperiment({ adapter: agent, sandbox, attempts: 1 });
        `,
      },
    });
    await writeFile(join(cwd, "calls.ts"), `export const calls = { limit: 5 };`);
    retained = await releasedLogs();
    // Stands in for a log that another version of the capture has sealed.
    const seal = InteractionRecorder.prototype.seal;
    const sealed = vi.spyOn(InteractionRecorder.prototype, "seal").mockImplementation(function (
      this: InteractionRecorder,
      redact,
    ) {
      const log = seal.call(this, redact);
      const other = log.interactions.some(({ body }) => body !== null && Buffer.from(body).includes("other-capture"));
      return other ? { ...log, captureBehavior: log.captureBehavior + 1 } : log;
    });
    const { receipt } = await planAndRunExperiment(cwd, "all", {
      config: { maxConcurrency: 6, judgeProvider: judge },
      rerun: "all",
    }).finally(() => sealed.mockRestore());
    const runId = receipt!.createdRunIds[0]!;
    Object.assign(logs, await readInteractionLogs(cwd, SOURCE_CLOSURE_BEHAVIOR));
    otherVersion = (await readInteractionLogs(cwd, SOURCE_CLOSURE_BEHAVIOR + 1)).whole!;
    publicExport = join(cwd, "public.sqlite");
    fullExport = join(cwd, "full.sqlite");
    for (const [out, flags] of [[publicExport, ["--public"]], [fullExport, []]] as const) {
      const exported = await invokeCli(cwd, ["run", "export", "--run", runId, "--out", out, ...flags, "--json"]);
      if (exported.code !== 0) throw new Error(exported.stderr);
    }
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  const replayable = (evalId: string) => {
    const log = logs[evalId]!;
    if (log.state !== "replayable") throw new Error(`${evalId}: ${JSON.stringify(log.blocks)}`);
    return log.interactions;
  };
  const reply = (evalId: string) => {
    const entry = replayable(evalId).find(({ kind }) => kind === "simulatedUserReply")!;
    if (entry.body.kind !== "simulatedUserReply") throw new Error("Not a reply");
    const { sourceTurnId: _, ...params } = entry.body.params;
    return { params, modelDigest: entry.modelDigest, message: entry.body.result.message, turn: entry.body.result.turn };
  };

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("a whole execution reads back in order, with exact content and the place in the Eval", () => {
    const interactions = replayable("whole");
    expect(interactions.map(({ kind, startedAt, endedAt }) => [kind, startedAt, endedAt])).toEqual([
      ["turn", 1, 2],
      ["simulatedUserReply", 3, 4],
      ["runShell", 5, 6],
      ["agentJudge", 7, 8],
    ]);
    expect(interactions[2]).toMatchObject({
      source: { path: "evals/whole.eval.ts", line: 6 },
      body: {
        result: {
          outcome: "returned",
          stdout: "\u0000\u001b[31mcommand-output-marker\u001b[0m",
          stderr: "broken",
          exitCode: 3,
        },
      },
    });
    const { message, turn } = reply("whole");
    expect(message).toEqual({ text: "blue", responses: [{ requestId: "a", text: "blue" }] });
    expect(turn).toMatchObject({
      status: "completed",
      events: [{ type: "message", role: "assistant", text: REPLY }],
      data: { text: "blue", marker: "turn-data-marker" },
    });
  });

  // @feature docs/feature/replayable-grading/README.md#replay-identity
  test("a real Agent Judge review is recorded by its definition, model, material and questions", () => {
    expect(replayable("whole").at(-1)!.body).toEqual({
      kind: "agentJudge",
      params: {
        definitionDigest: expect.stringMatching(/^sha256:/u),
        model: "judge-model",
        materialDigest: expect.stringMatching(/^sha256:/u),
        steps: [expect.objectContaining({ kind: "judge", message: "Inspect" })],
      },
      result: {},
    });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("another persona, time budget or model is still told apart after the store", () => {
    const { params, modelDigest } = reply("whole");
    expect(reply("persona").params).not.toEqual(params);
    expect(reply("budget").params).not.toEqual(params);
    expect(reply("persona").modelDigest).toBe(modelDigest);
    const digest = (model: string) =>
      simulatedUserModelDigest(
        resolveJudge(undefined, undefined, OpenAIProvider({ model, baseUrl: server.baseUrl, apiKey: "another-key" }))!,
      );
    expect(digest("judge-model")).toBe(modelDigest);
    expect(digest("another-model")).not.toBe(modelDigest);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("concurrent Agent Judges and a test that never finished keep their reason and no content", () => {
    expect(logs.judges).toMatchObject({
      state: "not-replayable",
      blocks: [{ code: "agent-judges-overlapped", detail: "overlapping", interactions: [1, 2] }],
    });
    if (logs.late!.state === "replayable") throw new Error("An interrupted test cannot be replayed");
    expect(logs.late!.blocks).toContainEqual({ code: "recording-incomplete", detail: "still-open", interactions: [] });
    for (const log of [logs.judges!, logs.late!])
      expect(log.interactions.every((entry) => !("body" in entry))).toBe(true);
  });

  // Each of these Evals can drop the marked line later without changing a message or a command.
  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("an execution whose own source reached the outside or the Agent's state is sealed as not replayable", () => {
    expect(logs.fetches).toMatchObject({
      state: "not-replayable",
      blocks: [{ code: "source-not-closed", detail: "source", source: { path: "evals/fetches.eval.ts", line: 4 } }],
    });
    if (logs.limits!.state === "replayable") throw new Error("Shared state cannot be replayed");
    expect(logs.limits!.blocks).toContainEqual(
      expect.objectContaining({ code: "state-shared-with-agent", detail: "shared-module", source: { path: "calls.ts", line: 1 } }),
    );
    for (const log of [logs.fetches!, logs.limits!]) expect(log.interactions.every((entry) => !("body" in entry))).toBe(true);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("a log checked by another version of the source check is not replayable", () => {
    expect(otherVersion).toMatchObject({
      state: "not-replayable",
      blocks: [{ code: "recording-incomplete", detail: "source-check", interactions: [] }],
    });
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("a log recorded by another version of the capture is not replayable", () => {
    expect(logs.capture).toMatchObject({
      state: "not-replayable",
      blocks: [{ code: "recording-incomplete", detail: "capture-version", interactions: [] }],
    });
  });

  // @feature docs/feature/replayable-grading/architecture.md#interaction-log
  test("a published log is released before the Invocation ends", () => {
    expect(retained).toEqual([false]);
  });

  // @feature docs/feature/run/cli.md#run-export
  test("a public export holds none of the log's content, which a full export keeps", async () => {
    const [published, full] = await Promise.all([readFile(publicExport), readFile(fullExport)]);
    for (const marker of ONLY_IN_LOG) {
      expect(full.includes(marker), `full export lost ${marker}`).toBe(true);
      expect(published.includes(marker), `public export leaked ${marker}`).toBe(false);
    }
    expect(published.includes("niceeval.interaction-log")).toBe(false);
  });
});
