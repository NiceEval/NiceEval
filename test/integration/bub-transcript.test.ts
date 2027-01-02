import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";
import {
  createJudgeProject,
  HOST_SANDBOX_SOURCE,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readAssertionsList,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";

const tapePath = fileURLToPath(new URL("../../e2e/adapter/bub/fixtures/bub-0.6.1.tape.jsonl", import.meta.url));

async function observeTurns(): Promise<unknown> {
  const tape = await readFile(tapePath, "utf8");
  const lines = tape.split("\n");
  const firstFinish = lines.findIndex((line) => JSON.parse(line).payload.name === "loop.finish");
  const firstTurnTape = lines.slice(0, firstFinish + 1).join("\n") + "\n";
  const cwd = await createJudgeProject("niceeval-bub-transcript-", {
    sandbox: HOST_SANDBOX_SOURCE
      .replace("  return {\n    sandboxId:", "  let sends = 0;\n  return {\n    sandboxId:")
      .replace(
        'runShell: (script, options) => run("bash", ["-c", script], options),',
        `runShell: async (script, options) => {
          if (script.startsWith("test -x ")) return { exitCode: 0, stdout: "", stderr: "" };
          if (options?.env?.BUB_MODEL === "openai:fixture") {
            sends++;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return run("bash", ["-c", script], options);
        },`,
      )
      .replace(
        'readText: (path) => readFile(at(path), "utf8"),',
        `readText: async (path) => {
          if (!path.endsWith(".jsonl") || sends === 0) return readFile(at(path), "utf8");
          return sends === 1 ? ${JSON.stringify(firstTurnTape)} : ${JSON.stringify(tape)};
        },`,
      ),
    experiments: {
      "bub.ts": `
        import { defineExperiment } from "niceeval";
        import { bubAgent } from "niceeval/adapter";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({
          adapter: bubAgent({ apiKey: "fixture-key", baseUrl: "https://fixture.invalid/v1" }),
          sandbox, model: "fixture", evals: ["observe"], attempts: 1,
        });
      `,
    },
    evals: {
      "observe.eval.ts": `
        import { defineEval } from "niceeval";
        import { writeFile } from "node:fs/promises";
        export default defineEval({ async test(t) {
          const capture = (turn) => ({
            reply: turn.reply,
            input: turn.usage.inputTokens,
            output: turn.usage.outputTokens,
            cache: turn.usage.cacheReadTokens,
            total: turn.usage.totalTokens,
            calls: turn.toolCalls.map(({ name, status, input }) => ({ name, status, input })),
          });
          const first = capture(await t.send("Write notes with a tool."));
          const recall = capture(await t.send("Recall from the prior turn."));
          await writeFile(new URL("../observation.json", import.meta.url), JSON.stringify({ first, recall }));
        }});
      `,
    },
  });
  try {
    await planAndRunExperiment(cwd, "bub", { rerun: "all" });
    return JSON.parse(await readFile(join(cwd, "observation.json"), "utf8"));
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

async function observeSkillLoad(): Promise<{
  readonly verdict: string | null;
  readonly assertionResults: readonly string[];
}> {
  const skillTape = [
    { id: 1, kind: "anchor", payload: { name: "session/start", state: { owner: "human" } } },
    {
      id: 2,
      kind: "event",
      payload: { name: "loop.start", data: { model: "openai:fixture", prompt: "Load review" } },
    },
    {
      id: 3,
      kind: "tool_call",
      payload: {
        calls: [{ id: "call_skill", name: "skill", arguments: JSON.stringify({ name: "review" }) }],
        content: "",
      },
    },
    { id: 4, kind: "tool_result", payload: { results: ["MAGIC-WORD: pineapple-37"] } },
    { id: 5, kind: "message", payload: { role: "assistant", content: "pineapple-37" } },
    {
      id: 6,
      kind: "event",
      payload: { name: "run", data: { status: "ok", usage: { input_tokens: 10, output_tokens: 4 } } },
    },
    { id: 7, kind: "event", payload: { name: "loop.finish", data: { status: "ok", steps: 1 } } },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  const cwd = await createJudgeProject("niceeval-bub-skill-", {
    sandbox: HOST_SANDBOX_SOURCE.replace(
      'runShell: (script, options) => run("bash", ["-c", script], options),',
      `runShell: async (script, options) => {
          if (script.startsWith("test -x ")) return { exitCode: 0, stdout: "", stderr: "" };
          if (options?.env?.BUB_MODEL === "openai:fixture") return { exitCode: 0, stdout: "", stderr: "" };
          return run("bash", ["-c", script], options);
        },`,
    ).replace(
      'readText: (path) => readFile(at(path), "utf8"),',
      `readText: async (path) => {
          if (!path.endsWith(".jsonl")) return readFile(at(path), "utf8");
          return ${JSON.stringify(skillTape)};
        },`,
    ),
    experiments: {
      "bub.ts": `
        import { defineExperiment } from "niceeval";
        import { bubAgent } from "niceeval/adapter";
        import sandbox from "../sandbox.ts";
        export default defineExperiment({
          adapter: bubAgent({ apiKey: "fixture-key", baseUrl: "https://fixture.invalid/v1" }),
          sandbox, model: "fixture", evals: ["skill"], attempts: 1,
        });
      `,
    },
    evals: {
      "skill.eval.ts": `
        import { defineEval } from "niceeval";
        import { includes } from "niceeval/expect";
        export default defineEval({ async test(t) {
          const turn = await t.send("Load review skill.");
          await turn.succeeded().require();
          t.check(turn.reply, includes("pineapple-37"));
          turn.loadedSkill("review");
          turn.notCalledTool("skill");
        }});
      `,
    },
  });
  try {
    const res = await planAndRunExperiment(cwd, "bub", { rerun: "all" });
    if (res.status !== "ready") throw new Error(`Expected ready run, got ${res.status}`);
    const slot = res.run?.slots[0];
    if (slot?.publication.state !== "published") throw new Error("Expected published slot");
    const [doc] = await showJsonDocuments(cwd, [slot.publication.attemptLocator]);
    const attempt = narrowInspectionSuccess(doc!, "attempt.get");
    if (!attempt.success) throw new Error(attempt.reason);
    const assertions = await readAssertionsList(cwd, slot.publication.attemptLocator);
    return {
      verdict: attempt.value.attempt.verdict,
      assertionResults: assertions.map((item) => item.entry.decision.result),
    };
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

let observation: unknown;
let skillObservation: { readonly verdict: string | null; readonly assertionResults: readonly string[] };
beforeAll(async () => {
  [observation, skillObservation] = await Promise.all([observeTurns(), observeSkillLoad()]);
}, 15_000);

// @feature docs/feature/adapters/README.md#protocol-normalization
test("Bub assigns native tools and Republic usage to the Turn that produced them", () => {
  expect(observation).toMatchObject({
    first: {
      reply: "Protocol fixture complete.",
      input: { state: "exact", value: 16 },
      output: { state: "exact", value: 10 },
      cache: { state: "exact", value: 6 },
      total: { state: "exact", value: 32 },
      calls: [{ name: "file_write", status: "completed", input: { path: "notes.txt", content: "fixture file" } }],
    },
    recall: {
      reply: "Protocol fixture complete.",
      input: { state: "exact", value: 8 },
      output: { state: "exact", value: 5 },
      cache: { state: "exact", value: 3 },
      total: { state: "exact", value: 16 },
      calls: [],
    },
  });
});

// @feature docs/feature/adapters/README.md#protocol-normalization
test("Bub projects native skill tool calls as skill.loaded rather than a generic tool call", () => {
  expect(skillObservation).toEqual({
    verdict: "passed",
    assertionResults: ["matched", "matched", "matched", "matched"],
  });
});
