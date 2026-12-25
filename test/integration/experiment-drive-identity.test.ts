import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vitest";
import { experimentHost } from "niceeval/experiment/host";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

// Planning reads the source without running it, so the calls need no real Agent.
const CALLS = {
  none: `t.ready();`,
  send: `await t.send("go");`,
  sendFile: `await t.sendFile("a.txt");`,
  respond: `await t.respond("approve");`,
  respondDestructured: `const { respond } = t; await respond("approve");`,
  respondAll: `await t.respondAll("approve");`,
  user: `await t.user("Approve.").reply(await t.send("go"));`,
  prose: `await t.send("respond with JSON"); // t.respond("approve")`,
};

// Execution and grading digests from before these methods failed the Eval on a failed Turn. Results
// published under them may hold a wrong pass.
const BEFORE: Record<keyof typeof CALLS, string> = {
  none:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/c3f0fede152904a59c813b7292c506fba911a7f88767e10c712ff595b308d490",
  send:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/bbbb51aa24aee903d6f6c1637c1fd463505e52be9f4da3b2b6144d046964a8bb",
  sendFile:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/94bd98e98d6d8cd4e6c54b28677c9c28a158579e0b4fbb4bac3abbaa5629911e",
  respond:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/e401c8638d82da461893870bceee91a0d36b94b228531ec2fe40067d5d788329",
  respondDestructured:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/4f33bbd3c85b9a49ed9e66552893c68f26cbe1c8e3b1768cc982c11cb241e317",
  respondAll:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/85c50423a64435029e8a78dd54d86d7dae49bb3d0f190f2f0b90bc258c734b87",
  user:
    "f0cdec0782ff6fca105bc487f9d653ad376aab3e1e84c574233e546ce2802996/a8139544bc5222f6c2ebb1433fd0753f8385c550909569879a0c6bedb5f3778a",
  prose:
    "1bb4317d6b8b16b403128242025c84a997e8aa065f4379cf6472e3e25ca98679/2eed21dc9e14c601c475b9c889aa8b9f210b6502c6229a98500c57e91713fc9a",
};

const digests: Record<string, string> = {};
let cwd: string;

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-drive-identity-", { held: false });
  for (const [name, call] of Object.entries(CALLS)) {
    await writeFile(
      join(cwd, "evals", "first.eval.ts"),
      `import adapter from "../adapter.ts";\nexport default adapter.defineEval({ async test(t) { ${call}\n} });\n`,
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
test("only Evals that use a changed drive method lose reuse of earlier results", () => {
  const changed = Object.keys(CALLS).filter((name) => digests[name] !== BEFORE[name as keyof typeof CALLS]);
  expect(changed).toEqual(["sendFile", "respond", "respondDestructured", "respondAll", "user"]);
});
