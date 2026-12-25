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

// Digests from before defineJudge() became the 0/1 form and before t.judge() read every Session.
const BEFORE: Record<keyof typeof CALLS, string> = {
  check: "ee489915db589c90a9ba619c34aeef4c20034fe1b5c06ec0114564f967fd491a",
  turnJudge: "829ed4a7f257d96855c132998f4c0da8172131fe2de19f5c853e57cf1c3caf1a",
  factuality: "1654c3e2df22d33c5634ea281acec6c3f1b0584bbdcf4759434ca1a7fbe13c16",
  defineJudge: "97a02fd12f5d387cdaa0823ca178731f64f759598d33c7faf9c744e0030406ea",
  sessionsJudge: "92546f1f18a00af49670dd424b4660595acfbaac8303abf532076b9f1038dfda",
  sessionsJudgeDestructured: "e069f7185afcebbd15003b1e606d058f0673b526f4a40f362181396bac71de41",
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
    digests[name] = result.dry.slots[0]!.target.executionIdentityDigest;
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
