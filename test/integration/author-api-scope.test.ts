import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  OpenAIProvider,
  createJudgeProject,
  planAndRunExperiment,
  readAssertionsList,
  readFullAssertionEntry,
  startModelEmulator,
} from "./fixtures/judge-harness/harness.ts";
import { narrowInspectionSuccess, showJsonDocuments } from "./fixtures/simulated-user-harness/harness.ts";

const decision = { choice: "satisfied", rationale: "Checked" };

const EVALS: Record<string, string> = {
  "pass-judge-scope": `import { defineEval } from "niceeval";
import { defineJudge, equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  await t.send("alpha");
  await t.newSession().send("beta");
  t.judge("Attempt rubric").gate(1).label("root judge");
  t.check(t, defineJudge("Attempt definition")).gate(1).label("root check");
  t.main.judge("Main rubric").gate(1).label("main judge");
  t.check(t.main.reply, equals("reply to alpha")).label("main reply");
  const read = [];
  for (const name of ["reply", "events", "sessionId"]) {
    try { t[name]; } catch (error) { read.push(error.message); }
  }
  t.check(read.map((message) => /Use t\\.main\\./.test(message)), equals([true, true, true])).label("root reads");
} });
`,
  "pass-judge-rejects": `import { defineEval } from "niceeval";
import { defineJudge, equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  const turn = await t.send("alpha");
  const messages = [];
  for (const call of [
    () => turn.judge(defineJudge("Ready")),
    () => turn.judge("text", defineJudge("Ready")),
    () => turn.grade(defineJudge("Ready")),
    () => turn.judge("Both", { evidence: "history", context: { a: 1 } }),
  ]) {
    try { call(); messages.push("accepted"); } catch (error) { messages.push(error.message); }
  }
  t.check(messages.map((m) => /check\\(material, match\\)/.test(m)), equals([true, true, true, false])).label("use check");
  t.check(messages[3], equals("judge() accepts either evidence or context, not both")).label("one source");
} });
`,
  "score-unused": `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineScoreEval({ async test(t) {
  t.check(1, equals(1)).score(2);
  t.check(2, equals(2)).label("forgotten check"); // UNUSED
} });
// niceeval-lint-disable-file assertion/score-eval-dangling-check
`,
  "pass-unused": `import { defineEval } from "niceeval";
export default defineEval({ async test(t) {
  t.judge("material", "Forgotten rubric").label("forgotten judge"); // UNUSED
} });
`,
  "score-record-only": `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineScoreEval({ async test(t) {
  await t.send("alpha");
  t.check(1, equals(1)).score(2);
  t.judge("Needs full history", { evidence: "history" }).recordOnly().label("diagnostic judge");
  t.check(2, equals(3)).recordOnly().label("diagnostic check");
} });
`,
  "pass-record-only": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({ async test(t) {
  await t.send("alpha");
  t.judge("Needs full history", { evidence: "history" }).label("diagnostic judge").recordOnly();
  t.check(2, equals(3)).recordOnly().label("diagnostic check");
  const messages = [];
  for (const call of [
    () => t.check(1, equals(1)).recordOnly().gate(),
    () => t.check(1, equals(1)).gate().recordOnly(),
    () => t.check(1, equals(1)).optional().recordOnly(),
    () => t.check(1, equals(1)).recordOnly().require(),
  ]) {
    try { await call(); messages.push("accepted"); } catch (error) { messages.push(error.message); }
  }
  t.check(messages.map((m) => /recordOnly\\(\\) cannot be combined/.test(m)), equals([true, true, true, true])).label("exclusive");
} });
`,
  "score-used": `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineScoreEval({ async test(t) {
  t.score(1);
  t.check(1, equals(1)).gate();
  t.check(2, equals(2)).score(1);
  await t.require(3, equals(3));
  if (2 > 1) return;
  t.check(4, equals(5)).gate();
} });
`,
  "score-stopped": `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineScoreEval({ async test(t) {
  t.check(1, equals(1)).label("not configured yet");
  await t.require(3, equals(4));
} });
// niceeval-lint-disable-file assertion/score-eval-dangling-check
`,
};

const experiment = (kind: string) =>
  `import { defineExperiment } from "niceeval"; import adapter from "../agent.ts"; export default defineExperiment({ adapter, evals: ({ id }) => id.startsWith("${kind}-") });`;

const lineOf = (source: string, marker: string) => source.split("\n").findIndex((line) => line.includes(marker)) + 1;

describe("author API scope", () => {
  let server: Awaited<ReturnType<typeof startModelEmulator>>;
  let cwd = "";
  const locators = new Map<string, string>();

  beforeAll(async () => {
    server = await startModelEmulator([
      {
        id: "satisfied",
        match: { model: "scope-model", tool: "record_score_match" },
        reply: [{ type: "tool_call", name: "record_score_match", arguments: decision }],
      },
    ]);
    const judgeProvider = OpenAIProvider({ model: "scope-model", baseUrl: server.baseUrl, apiKey: "fixture-key" });
    cwd = await createJudgeProject("niceeval-author-api-", {
      agent: `
        import { defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "echo",
          async send(input) {
            return { status: "completed", events: [{ type: "message", role: "assistant", text: "reply to " + input.text }] };
          },
        });
      `,
      evals: Object.fromEntries(Object.entries(EVALS).map(([id, source]) => [`${id}.eval.ts`, source])),
      experiments: {
        "pass.ts": experiment("pass"),
        "score.ts": experiment("score"),
      },
    });
    for (const name of ["pass", "score"]) {
      const { status, run } = await planAndRunExperiment(cwd, name, { config: { judgeProvider } });
      if (status !== "ready" || !run) throw new Error(`Expected ready run, got ${status}`);
      for (const slot of run.slots)
        if (slot.publication.state === "published") locators.set(String(slot.evalId), slot.publication.attemptLocator);
    }
  }, 50_000);

  afterAll(async () => {
    await server?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  const read = async (id: string) => {
    const locator = locators.get(id);
    if (locator === undefined) throw new Error(`No published Attempt for ${id}`);
    const [doc] = await showJsonDocuments(cwd, [locator]);
    const attempt = narrowInspectionSuccess(doc!, "attempt.get");
    if (!attempt.success) throw new Error(attempt.reason);
    return { locator, attempt: attempt.value.attempt, entries: await readAssertionsList(cwd, locator) };
  };

  // @feature docs/feature/judge/README.md#default-material
  test("t judges every Session, and t.main judges one", async () => {
    const { locator, attempt, entries } = await read("pass-judge-scope");
    const inputs = new Map<string, { kind: string; text?: string }[]>();
    for (const entry of entries) {
      const { scoreMatchAudit: audit } = (await readFullAssertionEntry(cwd, locator, entry.entryId)).entry;
      if (audit?.state === "available") inputs.set(entry.display.label!, JSON.parse(audit.audit.input).records);
    }
    const replies = (label: string) =>
      inputs.get(label)!.flatMap((record) => (record.kind === "final-reply" ? [record.text] : []));
    expect(replies("root judge")).toEqual(["reply to alpha", "reply to beta"]);
    expect(inputs.get("root check")).toEqual(inputs.get("root judge"));
    expect(inputs.get("root judge")!.filter((record) => record.kind === "session")).toHaveLength(2);
    expect(replies("main judge")).toEqual(["reply to alpha"]);
    expect(inputs.get("main judge")!.some((record) => record.kind === "session")).toBe(false);
    expect(attempt.verdict).toBe("passed");
  });

  // @feature docs/feature/judge/README.md#material-admission
  test("judge() and grade() refuse ready-made definitions and mixed material sources", async () => {
    expect((await read("pass-judge-rejects")).attempt.verdict).toBe("passed");
  });

  // @feature docs/feature/assertions/README.md#unused-results
  test.each(["score-unused", "pass-unused"])("%s reports the ignored result at its source line", async (id) => {
    const { attempt } = await read(id);
    expect(attempt.verdict).toBe("errored");
    const text = JSON.stringify(attempt);
    expect(text).toContain("Result ignored");
    expect(text).toContain(`evals/${id}.eval.ts:${lineOf(EVALS[id]!, "UNUSED")}`);
  });

  // @feature docs/feature/assertions/README.md#unused-results
  test.each([
    ["score-record-only", "scored"],
    ["pass-record-only", "passed"],
  ])("%s keeps the Attempt %s when a diagnostic Judge is unavailable", async (id, verdict) => {
    const { attempt, entries } = await read(id);
    expect(attempt.verdict).toBe(verdict);
    const states = new Map(entries.map((entry) => [entry.display.label, entry.check.state]));
    expect(states.get("diagnostic judge")).toBe("unavailable");
    expect(states.get("diagnostic check")).toBe("mismatched");
  });

  // @feature docs/feature/assertions/README.md#unused-results
  test("used checks score normally, a plain return keeps the points, and a stop is not reported as unused", async () => {
    expect((await read("score-used")).attempt.verdict).toBe("scored");
    expect((await read("score-stopped")).attempt.verdict).not.toBe("errored");
  });
});
