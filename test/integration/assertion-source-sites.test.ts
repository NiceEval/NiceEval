import { rm } from "node:fs/promises";
import { beforeAll, expect, test } from "vitest";
import {
  createJudgeProject,
  planAndRunExperiment,
  readAssertionDetail,
  readAssertionsList,
} from "./fixtures/judge-harness/harness.ts";

const EVAL = `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";

const later = (run: () => void) => new Promise<void>((resolve) => setImmediate(() => { run(); resolve(); }));

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    t.check(turn.reply, includes("ok")).label("method");
    const { check } = t;
    check(turn.reply, includes("ok")).label("detached method");
    ["ok"].forEach((text) => {
      t.check(turn.reply, includes(text)).label("anonymous callback");
    });
    await Promise.resolve().then(async () => {
      await null;
      t.check(turn.reply, includes("ok")).label("anonymous async callback");
    });
    await later(() => {
      t.check(turn.reply, includes("ok")).label("callback from a timer");
    });
  },
});
`;

let declared: Map<string, readonly { line: number; column: number }[]>;
beforeAll(async () => {
  const cwd = await createJudgeProject("niceeval-source-sites-", {
    agent: `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({
  name: "scripted",
  evidenceCoverage: completeEvidenceCoverage,
  send: async () => ({ status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] }),
});
`,
    evals: { "a.eval.ts": EVAL },
    experiments: {
      "a.ts": `import { defineExperiment } from "niceeval";
import agent from "../agent.ts";
export default defineExperiment({ adapter: agent, evals: ["a"] });
`,
    },
  });
  try {
    const { run } = await planAndRunExperiment(cwd, "a");
    const publication = run?.slots[0]?.publication;
    if (publication?.state !== "published") throw new Error("The Attempt was not published");
    const { attemptLocator } = publication;
    declared = new Map(
      await Promise.all(
        (await readAssertionsList(cwd, attemptLocator)).map(async ({ entryId, display }) => {
          const { assertion } = await readAssertionDetail(cwd, attemptLocator, entryId);
          if (!("sourceSites" in assertion)) throw new Error("Expected a complete Assertion detail");
          const sites = assertion.sourceSites.filter(({ role }) => role === "declaration");
          return [display.label ?? "", sites.map(({ start }) => ({ line: start.line, column: start.column }))] as const;
        }),
      ),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// @feature docs/feature/assertions/README.md
test.for(["method", "detached method", "anonymous callback", "anonymous async callback", "callback from a timer"])(
  "an Assertion keeps the line that declared it: %s",
  (label) => {
    const line = EVAL.split("\n").findIndex((text) => text.includes(`label("${label}")`)) + 1;
    expect(declared.get(label)).toEqual([{ line, column: expect.any(Number) }]);
  },
);
