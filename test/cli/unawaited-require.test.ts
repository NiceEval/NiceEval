import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

// Each body misses an `await` on the line marked MISSING. Node ends the process on an unhandled
// rejection, and Vitest fails the file for one, so every case also proves that none escapes.
const PASS = {
  normal: [`await t.check(1, equals(1)).require();`],
  unmet: [`t.check(1, equals(2)).require(); // MISSING`, `await setTimeout(20);`, `t.check(1, equals(1));`],
  "unmet-last": [`t.check(1, equals(2)).require(); // MISSING`],
  satisfied: [`t.check(1, equals(1)).require(); // MISSING`, `await setTimeout(20);`],
  threw: [`t.check(1, equals(2)).require(); // MISSING`, `throw new Error("author failure");`],
  lazy: [`t.require(1, equals(2)); // MISSING`, `await setTimeout(20);`],
  later: [`const first = t.check(1, equals(1)).require();`, `await setTimeout(20);`, `await first;`],
  caught: [`await Promise.allSettled([t.check(1, equals(2)).require()]);`],
  group: [
    `t.group("steps", async () => { // MISSING`,
    `  await setTimeout(20);`,
    `  await t.check(1, equals(2)).require();`,
    `});`,
  ],
  "send-failed": [`t.send("fail"); // MISSING`, `await setTimeout(200);`, `t.check(1, equals(1));`],
  "send-failed-last": [`t.send("fail"); // MISSING`],
  "send-ok": [`t.send("go"); // MISSING`],
  "send-allowed": [`await t.send("fail", { allowFailed: true });`],
  "send-awaited": [`await t.send("fail");`],
  "send-later": [`const turns = [t.newSession().send("go"), t.newSession().send("go")];`, `await Promise.all(turns);`],
  "send-threw": [`t.send("throw"); // MISSING`],
  "send-file": [`t.sendFile("missing.png"); // MISSING`],
  respond: [`t.respond("yes"); // MISSING`],
  "respond-all": [`t.respondAll("yes"); // MISSING`],
  "group-threw": [`t.group("steps", async () => { throw new Error("group failure"); }); // MISSING`],
};
const SCORE = {
  "score-unmet": [`t.score(3);`, `t.check(1, equals(2)).require(); // MISSING`, `await setTimeout(20);`],
};

const ADAPTER = { "adapter-unmet": [`t.check(1, equals(2)).require(); // MISSING`] };

const HEADER = [
  `import { setTimeout } from "node:timers/promises";`,
  `import { defineEval, defineScoreEval } from "niceeval";`,
  `import { equals } from "niceeval/expect";`,
  `import adapter from "../adapter.ts";`,
];

function source(define: string, body: readonly string[]): string {
  return [...HEADER, `export default ${define}({ async test(t) {`, ...body, `} });`, ``].join("\n");
}

const lineOf = (text: string) => text.split("\n").findIndex((line) => line.includes("MISSING")) + 1;

let cwd: string;
const sources = new Map<string, string>();
let runs: { code: number; stdout: string }[];

async function cli(argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (chunk) => {
    out += chunk.toString();
  });
  stderr.resume();
  const code = await runCliInProcess({
    argv,
    cwd,
    env: { NO_COLOR: "1", HOME: join(cwd, "home") },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return { code, stdout: out };
}

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-unawaited-require-", { held: false });
  const write = (define: string, evals: Record<string, readonly string[]>) =>
    Object.entries(evals).map(([id, body]) => {
      sources.set(id, source(define, body));
      return writeFile(join(cwd, "evals", `${id}.eval.ts`), sources.get(id)!);
    });
  const experiment = (id: string, evals: Record<string, readonly string[]>, target = "agent") =>
    writeFile(
      join(cwd, "experiments", `${id}.ts`),
      [
        `import { defineExperiment } from "niceeval";`,
        `import adapter from "../adapter.ts";`,
        `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";`,
        `const agent = defineAgent({ name: "quiet", evidenceCoverage: completeEvidenceCoverage,`,
        `  send: async ({ text }) => {`,
        `    if (text === "throw") throw new Error("agent failure");`,
        `    return { status: text === "fail" ? "failed" : "completed", events: [] };`,
        `  } });`,
        `export default defineExperiment({ adapter: ${target}, evals: ${JSON.stringify(Object.keys(evals))}, attempts: 1 });`,
      ].join("\n"),
    );
  await Promise.all([
    ...write("defineEval", PASS),
    ...write("defineScoreEval", SCORE),
    ...write("adapter.defineEval", ADAPTER),
    experiment("pass", PASS),
    experiment("score", SCORE),
    experiment("bare", ADAPTER, "adapter"),
  ]);
  runs = [await cli(["exp", "pass", "--json"]), await cli(["exp", "score", "--json"]), await cli(["exp", "bare", "--json"])];
}, 60_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

interface Line {
  readonly event?: string;
  readonly evalId?: string;
  readonly verdict?: string;
  readonly code?: string;
  readonly message?: string;
  readonly reason?: string;
  readonly locator?: string;
}
const lines = (): Line[] =>
  runs.flatMap(({ stdout }) => stdout.trim().split("\n")).map((line) => JSON.parse(line) as Line);
const verdict = (id: string) => lines().find((line) => line.event === "eval" && line.evalId === id)?.verdict;
const warnings = (id: string) =>
  lines().flatMap((line) => (line.code === "assertion-not-awaited" && line.evalId === id ? [line.message!] : []));
const reason = (id: string) => lines().find((line) => line.event === "error" && line.evalId === id)?.reason;

// @feature docs/feature/assertions/README.md#missing-await
test.each([
  ["unmet", "failed"],
  ["unmet-last", "failed"],
  ["lazy", "failed"],
  ["group", "failed"],
  ["adapter-unmet", "failed"],
  ["satisfied", "passed"],
  ["send-failed", "failed"],
  ["send-failed-last", "failed"],
  ["send-ok", "passed"],
  ["score-unmet", "scored"],
])("%s keeps its own verdict %s and names the line that misses await", (id, expected) => {
  expect(verdict(id)).toBe(expected);
  expect(reason(id)).toBeUndefined();
  const line = lineOf(sources.get(id)!);
  expect(warnings(id)).toEqual([expect.stringMatching(`^Missing await at evals/${id}.eval.ts:${line}: `)]);
});

// @feature docs/feature/assertions/README.md#missing-await
test.each([
  ["threw", "author failure"],
  ["group-threw", "group failure"],
  ["send-threw", "agent failure"],
  ["send-file", "missing.png"],
  ["respond", "exactly one pending input request"],
  ["respond-all", "no pending input request"],
])("%s reports the author's own error", (id, message) => {
  expect(verdict(id)).toBe("errored");
  expect(reason(id)).toContain(message);
  expect(warnings(id)).toHaveLength(1);
});

// @feature docs/feature/assertions/README.md#missing-await
test("Evals beside a missing await still finish, and a Promise awaited later is not reported", () => {
  expect(verdict("normal")).toBe("passed");
  expect(verdict("later")).toBe("passed");
  expect(verdict("caught")).toBe("failed");
  expect(verdict("send-later")).toBe("passed");
  expect(verdict("send-allowed")).toBe("passed");
  expect(verdict("send-awaited")).toBe("failed");
  for (const id of ["normal", "later", "caught", "send-later", "send-allowed", "send-awaited"]) expect(warnings(id)).toEqual([]);
  expect(runs.map(({ code }) => code)).toEqual([1, 0, 1]);
});

// @feature docs/feature/assertions/README.md#missing-await
test("show repeats the missing await and does not claim that later steps were stopped", async () => {
  const locator = lines().find((line) => line.event === "eval" && line.evalId === "unmet")!.locator!;
  const shown = (await cli(["show", locator])).stdout.replace(/\s+/g, " ");
  expect(shown).toContain(warnings("unmet")[0]);
  expect(shown).not.toContain("later steps did not run");
});
