import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

const SCORE = "assertion/score-eval-dangling-check";
const PASS = "assertion/score-in-pass-eval";

/** Every Attempt that reaches the end of these is errored. PROBLEM marks each reported line. */
const BLOCKED_SCORE = {
  root: [`await t.send("go");`, `t.check(1, equals(1)); // PROBLEM`, `t.score(1);`],
  turn: [`const turn = await t.send("go");`, `turn.noFailedActions().label("clean"); // PROBLEM`],
  inline: [`(await t.send("go")).succeeded(); // PROBLEM`],
  session: [`const other = t.newSession();`, `await other.send("go");`, `other.usedNoTools(); // PROBLEM`],
  main: [`await t.send("go");`, `t.main.succeeded(); // PROBLEM`, `t.main.usedNoTools(); // PROBLEM`],
  sandbox: [`await t.send("go");`, `t.sandbox.inDiff(/x/); // PROBLEM`],
  helper: [`note(t);`, `t.check(1, equals(1)); // PROBLEM`],
  "after-stop": [
    `if (Math.random() > 2) throw new Error("never");`,
    `await t.check(1, equals(1)).require();`,
    `try { t.check(1, equals(1)); } finally { await t.send("go"); } // PROBLEM`,
  ],
};
const BLOCKED_PASS = {
  "pass-handle": [`const turn = await t.send("go");`, `turn.succeeded().score(2); // PROBLEM`],
  "pass-root": [`await t.send("go");`, `t.score(1); // PROBLEM`],
};
/** Each of these has a run that ends normally, so none may be blocked. */
const ALLOWED_SCORE = {
  used: [`t.check(1, equals(1)).score(1);`, `t.check(1, equals(1)).recordOnly();`],
  branch: [`if (Math.random() > 2) t.check(1, equals(1));`, `t.score(1);`],
  "early-return": [`t.score(1);`, `if (Math.random() < 2) return;`, `t.check(1, equals(1));`],
  "skip-before": [`if (Math.random() < 2) t.skip("not here");`, `t.check(1, equals(1));`],
  "skip-after": [`t.check(1, equals(1));`, `t.skip("not here");`],
  "skip-helper": [`t.check(1, equals(1));`, `skipIt(t);`],
  "skip-alias": [`const alias = t;`, `t.check(1, equals(1));`, `alias.skip("alias");`],
  "other-receiver": [`const schema = { check: (_value: number) => undefined };`, `schema.check(1);`, `t.score(1);`],
  shadowed: [`{ const t = { check: (_value: number) => undefined }; t.check(1); }`],
  stored: [`const kept = t.check(1, equals(1));`, `kept.score(1);`],
  passed: [`giveOne(t.check(1, equals(1)));`],
  callback: [`[].forEach(() => { t.check(1, equals(1)); });`, `t.score(1);`],
  optional: [`const none = undefined as typeof t | undefined;`, `none?.check(1, equals(1));`, `t.score(1);`],
};
const ALLOWED_PASS = {
  caught: [`try { t.check(1, equals(1)).score(1); } catch {}`],
  "finally-return": [`try { t.check(1, equals(1)).score(1); } finally { return; }`],
};

const HEADER = [
  `// @ts-nocheck`,
  `import { defineEval, defineScoreEval } from "niceeval";`,
  `import { equals } from "niceeval/expect";`,
  `import { note } from "../lib/note.ts";`,
  `const giveOne = (handle) => handle.score(1);`,
];
type Bodies = Readonly<Record<string, readonly string[]>>;
const source = (define: string, body: readonly string[]) =>
  [
    ...(body.join().includes("skipIt") ? [`import { skipIt } from "../lib/skip-it.ts";`] : []),
    ...HEADER,
    `export default ${define}({ async test(t) {`, ...body, `} });`, ``,
  ].join("\n");

let cwd: string;
let agentCalledByBlocked: boolean;
const runs = new Map<string, Awaited<ReturnType<typeof cli>>>();
const ran = (command: string) => runs.get(command)!;

async function cli(argv: string[]) {
  const [stdout, stderr] = [new PassThrough(), new PassThrough()];
  let [out, err] = ["", ""];
  stdout.on("data", (chunk) => {
    out += chunk.toString();
  });
  stderr.on("data", (chunk) => {
    err += chunk.toString();
  });
  const code = await runCliInProcess({
    argv,
    cwd,
    env: { NO_COLOR: "1", HOME: join(cwd, "home") },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return { code, out, err };
}

const BLOCKED_JSON = [
  "blocked-score --json",
  "blocked-score --dry --json",
  "blocked-score --regrade only --json",
  "blocked-score --regrade all --dry --json",
];
const BLOCKED_HUMAN = ["blocked-score", "blocked-score --dry", "--dry=check --experiment blocked-score"];
const BLOCKED_COMMANDS = [...BLOCKED_JSON, ...BLOCKED_HUMAN, "blocked-pass --json"];

interface Diagnostic {
  readonly ruleId?: string;
  readonly file?: string;
  readonly line?: number;
  readonly message: string;
}
/** The whole stdout must be one event. */
const failed = (out: string) => {
  const event = JSON.parse(out) as { readonly event: string; readonly diagnostics: readonly Diagnostic[] };
  expect(event.event).toBe("preflight-failed");
  return event.diagnostics;
};
const problems = (define: string, ruleId: string, bodies: Bodies) =>
  Object.entries(bodies).flatMap(([id, body]) =>
    source(define, body)
      .split("\n")
      .flatMap((line, index) =>
        line.includes("// PROBLEM") ? [`evals/${id}.eval.ts:${index + 1} ${ruleId}`] : [],
      ),
  );
const reported = (diagnostics: readonly Diagnostic[]) =>
  diagnostics.map(({ file, line, ruleId }) => `${file}:${line} ${ruleId}`).sort();

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-exp-preflight-", { held: false });
  await mkdir(join(cwd, "evals"), { recursive: true });
  const write = (define: string, bodies: Bodies) =>
    Object.entries(bodies).map(([id, body]) =>
      writeFile(join(cwd, "evals", `${id}.eval.ts`), source(define, body)),
    );
  const experiment = (id: string, evals: readonly string[]) =>
    writeFile(
      join(cwd, "experiments", `${id}.ts`),
      [
        `import { writeFileSync } from "node:fs";`,
        `import { defineExperiment } from "niceeval";`,
        `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";`,
        `const agent = defineAgent({ name: "quiet", evidenceCoverage: completeEvidenceCoverage, send: async () => {`,
        `  writeFileSync(${JSON.stringify(join(cwd, "agent-called"))}, "");`,
        `  return { status: "completed", events: [] };`,
        `} });`,
        `export default defineExperiment({ adapter: agent, evals: ${JSON.stringify(evals)}, attempts: 1 });`,
      ].join("\n"),
    );
  const suppressed = [
    `await t.send("go");`,
    `// niceeval-lint-disable-next-line ${SCORE}`,
    `t.check(1, equals(1));`,
  ];
  await mkdir(join(cwd, "lib"));
  await writeFile(join(cwd, "lib", "note.ts"), `export const note = (t: any) => t.note("fact", 1);\n`);
  await writeFile(join(cwd, "lib", "skip-it.ts"), `export const skipIt = (t: any) => t.skip("helper");\n`);
  await Promise.all([
    ...write("defineScoreEval", { ...BLOCKED_SCORE, ...ALLOWED_SCORE, suppressed }),
    ...write("defineEval", { ...BLOCKED_PASS, ...ALLOWED_PASS }),
    experiment("blocked-score", Object.keys(BLOCKED_SCORE)),
    experiment("blocked-pass", Object.keys(BLOCKED_PASS)),
    experiment("allowed-score", Object.keys(ALLOWED_SCORE)),
    experiment("allowed-pass", Object.keys(ALLOWED_PASS)),
    experiment("suppressed", ["suppressed"]),
    experiment("mixed", ["used", "caught"]),
  ]);
  const run = async (command: string) => runs.set(command, await cli(["exp", ...command.split(" ")]));
  for (const command of BLOCKED_COMMANDS) await run(command);
  agentCalledByBlocked = existsSync(join(cwd, "agent-called"));
  for (const id of ["allowed-score", "allowed-pass", "suppressed", "mixed", "nowhere"]) await run(`${id} --json`);
  await writeFile(join(cwd, "evals", "broken.eval.ts"), `export default ((;\n`);
  await run("allowed-pass --dry --json");
}, 60_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/experiments/cli/README.md#preflight
test("exp and --dry list every certain error at once and call no Agent", () => {
  const score = problems("defineScoreEval", SCORE, BLOCKED_SCORE).sort();
  for (const command of BLOCKED_JSON) {
    expect(ran(command).code).toBe(1);
    expect(reported(failed(ran(command).out))).toEqual(score);
  }
  expect(reported(failed(ran("blocked-pass --json").out))).toEqual(problems("defineEval", PASS, BLOCKED_PASS).sort());
  for (const command of BLOCKED_HUMAN) {
    expect(ran(command)).toMatchObject({ code: 1, out: "" });
    for (const problem of score) expect(ran(command).err).toContain(problem.split(" ")[0]);
  }
  expect(agentCalledByBlocked).toBe(false);
});

// @feature docs/feature/experiments/cli/README.md#preflight
test("an Eval that can end normally is never blocked", () => {
  const verdicts = (id: string) =>
    Object.fromEntries(
      ran(`${id} --json`)
        .out.trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event?: string; evalId: string; verdict: string })
        .flatMap((line) => (line.event === "eval" ? [[line.evalId, line.verdict]] : [])),
    );
  const skipped = ["skip-before", "skip-after", "skip-helper", "skip-alias"];
  expect(verdicts("allowed-score")).toEqual(
    Object.fromEntries(Object.keys(ALLOWED_SCORE).map((id) => [id, skipped.includes(id) ? "skipped" : "scored"])),
  );
  expect(verdicts("allowed-pass")).toEqual(Object.fromEntries(Object.keys(ALLOWED_PASS).map((id) => [id, "passed"])));
  expect(verdicts("suppressed")).toEqual({ suppressed: "errored" });
});

// @feature docs/feature/experiments/cli/README.md#preflight
test.each([
  ["mixed --json", 1, "selects both pass and score Evals", undefined],
  ["nowhere --json", 2, "nowhere", undefined],
  ["allowed-pass --dry --json", 1, "Unexpected token", "evals/broken.eval.ts"],
])("%s reports its plan failure on stdout", (command, code, message, file) => {
  expect(ran(command).code).toBe(code);
  const [problem] = failed(ran(command).out);
  expect(problem!.message).toContain(message);
  expect(problem!.file).toBe(file);
});
