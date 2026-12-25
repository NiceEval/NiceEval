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

// Digests from before these methods failed the Eval on a failed Turn. Results
// published under them may hold a wrong pass.
const BEFORE: Record<keyof typeof CALLS, string> = {
  none: "6d58589e2add622c474cead44b404c17f3870d37a522398d6f8321b3679f4148",
  send: "e3320de582f8135942ca6b79dcbef301339df0f25a282cd2b6e4c8dd80182a1c",
  sendFile: "40d0e0240301d9135c0d15d16141dfbcdcbd44db9da0310fedb0012ceeff1b49",
  respond: "7fb5b7c909a38af767d9dae306ff0dc036131d5ead0f11d82a7b7e511ebed123",
  respondDestructured: "5dcb2c82f5b42f7f337cfcfd631e9c103783636bf1a2f7d189cd48dce0e59ca9",
  respondAll: "d51358a88d45ba57c83b67b115c8ed0f97949d7bfa66ce08634303231e516648",
  user: "edf99edc1cd85c4355ab0c21184d3bd796324689af957f64d10230b22596c034",
  prose: "769bfcd9d6abd40aec150a9c13e1b98e51b594c9ab04b3929b3f422fbc649be8",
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
    digests[name] = result.dry.slots[0]!.target.executionIdentityDigest;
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
