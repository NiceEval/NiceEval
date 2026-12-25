import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createJudgeProject, invokeCli, startModelEmulator } from "../integration/fixtures/judge-harness/harness.ts";

type Source = Partial<Record<"answer" | "note" | "secret" | "judge" | "mode" | "timeout", string>>;

let server: Awaited<ReturnType<typeof startModelEmulator>>;

beforeAll(async () => {
  server = await startModelEmulator([
    {
      id: "judge",
      match: { tool: "record_score_match" },
      reply: [{ type: "tool_call", name: "record_score_match", arguments: { choice: "satisfied", rationale: "ok" } }],
    },
  ]);
});
afterAll(async () => {
  await server?.close();
});

const config = () => `import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
export default defineConfig({ judgeProvider: OpenAIProvider({
  model: "judge-default", baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "fixture-key" }) });`;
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
