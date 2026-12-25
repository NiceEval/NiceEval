import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vitest";
import { experimentHost } from "niceeval/experiment/host";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

// Planning reads the source without running it, so the calls need no real Agent.
const CALLS = {
  check: `await t.send("go"); await t.newSession().send("go");`,
  turnJudge: `(await t.send("go")).judge("Ready").gate(1);`,
  factuality: `t.check("answer", factuality()).gate(1);`,
  defineJudge: `t.check("answer", defineJudge({ rubric: "Ready" })).gate(1);`,
  sessionsJudge: `await t.newSession().send("go"); t.judge("Ready").gate(1);`,
  sessionsJudgeDestructured: `const { judge } = t; await t.newSession().send("go"); judge("Ready").gate(1);`,
};

// Execution and grading digests from before defineJudge() became the 0/1 form and before t.judge() read every Session.
const BEFORE: Record<keyof typeof CALLS, string> = {
  check:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/630251655b745836035ea06c682ba5c9eff8b58e3eedab56a8ac74545bd4730b",
  turnJudge:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/b54c104880d7da1f11ec2c608d43f4b24d717dcedc3df48d3077d609888c5f98",
  factuality:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/2a158060efe6deccbf5535c0f0eb7deb9492e4b82cdadfaf84e539d4512c4096",
  defineJudge:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/7d804fec442d299cab841b0dc4ce2671b41edbfcd54046532933289ac26b2abe",
  sessionsJudge:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/9b7dd423c905b8ac34b8f3592877542552b845d4809110427501bb73ff327b10",
  sessionsJudgeDestructured:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/9512c768a971f4f4240c038fcc072faaa998f91a4f474e66b0402c9f576bbf2e",
};

const digests: Record<string, string> = {};
let cwd: string;

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-author-api-identity-", { held: false });
  for (const [name, call] of Object.entries(CALLS)) {
    const used = ["defineJudge", "factuality"].filter((helper) => call.includes(helper));
    const imports = used.length === 0 ? "" : `import { ${used.join(", ")} } from "niceeval/expect";\n`;
    await writeFile(
      join(cwd, "evals", "first.eval.ts"),
      `import adapter from "../adapter.ts";\n${imports}export default adapter.defineEval({ async test(t) { ${call}\n} });\n`,
    );
    const result = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd,
        experimentSelector: "runs",
        config: { maxConcurrency: 1 },
        preview: true,
        overrides: {},
      }),
    );
    if (result.status !== "ready" || !result.dry) throw new Error(JSON.stringify(result));
    const { execution, grading } = result.dry.slots[0]!.target.identity;
    digests[name] = `${execution}/${grading}`;
  }
}, 60_000);

afterAll(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/experiments/README.md#partial-reuse
test("only Evals whose Judge calls changed meaning lose reuse of earlier results", () => {
  const changed = Object.keys(CALLS).filter((name) => digests[name] !== BEFORE[name as keyof typeof CALLS]);
  expect(changed).toEqual(["defineJudge", "sessionsJudge", "sessionsJudgeDestructured"]);
});
