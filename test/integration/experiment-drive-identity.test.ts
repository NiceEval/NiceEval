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
  none: "c3cd55f991b590da70126adc312608a92001171e9d9bc8ffa6764bbc91d6d391",
  send: "b65fc30d7c4a98952eb52bdd0b6d8d5cecf19eb1a60780dbb6b903779c4c1c89",
  sendFile: "6a27881d7528c5e27a9bad84494933a8cba488cda9f4679f748efa3af65be633",
  respond: "c9f67509d6744a3ccae092fe34a6ba9e740900afc9316bbe44e68cacde3e93db",
  respondDestructured: "b4f5885ccbbabfc9b2a59218b66636c759ec2ff5abeaff9b4b64ffdc48e8d001",
  respondAll: "f21b8174e3ad41caadc12c39e6c6653c1a7ab26f3e473088b6952d5ef9e1a957",
  user: "8833754823c953b3380ecc564b999523d756d9926756ee80624b858ce56fa3da",
  prose: "0c03fac3a39b7870b267abdd125a5fc39068567f999e68053b4cdcd88f3ca082",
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
