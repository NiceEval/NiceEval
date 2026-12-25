import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

let cwd: string;

async function cli(argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let output = "";
  for (const stream of [stdout, stderr]) {
    stream.on("data", (chunk) => {
      output += chunk.toString();
    });
  }
  const code = await runCliInProcess({
    argv,
    cwd,
    env: { NO_COLOR: "1", HOME: join(cwd, "home") },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return { code, output };
}

type Outcome = Awaited<ReturnType<typeof cli>>;
let values: Outcome;
let valuesReused: Outcome;
let valuesXml: string;
let reusedXml: string;
let mixedXml: string;
let mixed: Outcome;
let turnXml: string;
let turn: Outcome;
let turnReused: Outcome;
let passed: Outcome;

const reason = (output: string) =>
  output.slice(output.lastIndexOf("FAILURES")).split("\n").slice(2, 3).join("").trim();
const next = (output: string) =>
  output.slice(output.lastIndexOf("NEXT")).split("\n").slice(1).map((line) => line.trim()).filter(Boolean);

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-failure-feedback-", { held: false });
  await Promise.all([
    writeFile(
      join(cwd, "adapter.ts"),
      `
      import { defineAdapter } from "niceeval";
      import { equals } from "niceeval/expect";
      export default defineAdapter({
        name: "failure-feedback", behaviorRevision: "1", create: () => ({}),
        assertions: ({ check }) => ({ same: (actual, expected) => check(actual, equals(expected)) }),
      });
    `,
    ),
    writeFile(
      join(cwd, "evals", "first.eval.ts"),
      `import adapter from "../adapter.ts";\nexport default adapter.defineEval({ test(t) { t.same(1, 1).label("fine"); } });\n`,
    ),
    writeFile(
      join(cwd, "evals", "values.eval.ts"),
      [
        `import adapter from "../adapter.ts";`,
        `export default adapter.defineEval({ test(t) {`,
        `  t.same(1, 1).label("already fine");`,
        `  t.same("a & <b>\\u0001", "say \\"hi\\"").label("quote <one> & two");`,
        `  t.same(3, 4).label("count");`,
        `} });`,
      ].join("\n"),
    ),
    writeFile(
      join(cwd, "evals", "turn.eval.ts"),
      `import { defineEval } from "niceeval";\nexport default defineEval({ async test(t) { (await t.send("go")).succeeded(); } });\n`,
    ),
    writeFile(
      join(cwd, "experiments", "values.ts"),
      `import { defineExperiment } from "niceeval";\nimport adapter from "../adapter.ts";\nexport default defineExperiment({ adapter, evals: ["values"], attempts: 1 });\n`,
    ),
    writeFile(
      join(cwd, "experiments", "more.ts"),
      `import { defineExperiment } from "niceeval";\nimport adapter from "../adapter.ts";\nexport default defineExperiment({ adapter, evals: ["first"], attempts: 2, earlyExit: false });\n`,
    ),
    writeFile(
      join(cwd, "experiments", "turn.ts"),
      `
      import { defineExperiment } from "niceeval";
      import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
      const agent = defineAgent({
        name: "failing-turn", evidenceCoverage: completeEvidenceCoverage,
        send: async () => ({ status: "failed", events: [{ type: "error", message: "upstream \\u0001refused\\nthe <request>" }] }),
      });
      export default defineExperiment({ adapter: agent, evals: ["turn"], attempts: 1 });
    `,
    ),
  ]);
  values = await cli(["exp", "values", "--junit", join(cwd, "fresh.xml")]);
  valuesXml = await readFile(join(cwd, "fresh.xml"), "utf8");
  valuesReused = await cli(["exp", "values", "--junit", join(cwd, "reused.xml")]);
  reusedXml = await readFile(join(cwd, "reused.xml"), "utf8");
  turn = await cli(["exp", "turn", "--junit", join(cwd, "turn.xml")]);
  turnXml = await readFile(join(cwd, "turn.xml"), "utf8");
  turnReused = await cli(["exp", "turn"]);
  passed = await cli(["exp", "runs"]);
  mixed = await cli(["exp", "--experiment", "values", "--experiment", "more", "--junit", join(cwd, "mixed.xml")]);
  mixedXml = await readFile(join(cwd, "mixed.xml"), "utf8");
}, 60_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/experiments/README.md#cli-failures
test("JUnit names every failing assertion with its expected value, received value and source", () => {
  expect(values.code).toBe(1);
  expect(valuesXml).toContain('failures="1"');
  const problems = [...valuesXml.matchAll(/<failure message="([^"]*)">([^<]*)<\/failure>/g)];
  expect(problems).toHaveLength(1);
  const [, message, body] = problems[0]!;
  expect(message).toContain("quote &lt;one&gt; &amp; two");
  expect(message).toContain("count · expected 4 · received 3");
  const [quoted, count] = body!.split("&#10;&#10;").map((text) => text.split("&#10;"));
  expect(quoted!.join("\n")).toContain("a &amp; &lt;b&gt;");
  expect(quoted!.at(-1)).toBe("at evals/values.eval.ts:4");
  expect(count).toEqual(expect.arrayContaining(["count", "expected: 4", "received: 3"]));
  expect(count!.at(-1)).toBe("at evals/values.eval.ts:5");
  expect(valuesXml).not.toContain("already fine");
  expect(turnXml).toContain("expected: completed&#10;received: failed&#10;reason: upstream refused&#10;the &lt;request&gt;");
  // eslint-disable-next-line no-control-regex
  expect(valuesXml + turnXml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
});

// @feature docs/feature/experiments/README.md#cli-failures
test("a reused failure shows the same reason as the run that produced it", () => {
  expect(reason(turn.output)).toContain("expected completed · received failed");
  expect(reason(turnReused.output)).toBe(reason(turn.output));
  expect(reason(values.output)).toContain("expected");
  expect(reason(valuesReused.output)).toBe(reason(values.output));
});

// @feature docs/feature/experiments/README.md#cli-failures
test("the closing feedback offers a failed-only rerun and says when nothing ran again", () => {
  for (const { output } of [values, valuesReused, turn, turnReused]) {
    expect(next(output)).toHaveLength(3);
    expect(next(output)[0]).toMatch(/^rerun: niceeval exp (values|turn) --rerun$/);
  }
  const notRunAgain = "Reused failures: 1 (not run again)";
  expect(valuesReused.output).toContain(notRunAgain);
  expect(turnReused.output).toContain(notRunAgain);
  expect(values.output).not.toContain(notRunAgain);
  expect(next(passed.output)).toHaveLength(2);
});

// @feature docs/feature/experiments/README.md#cli-failures
test("human feedback omits the raw publication cutoff and per-assertion summaries", () => {
  expect(passed.code).toBe(0);
  for (const { output } of [passed, values, turn]) {
    expect(output).not.toMatch(/publicationCutoff|Assertions @|Verdict (passed|failed)/);
  }
});

// @feature docs/feature/experiments/README.md#cli-failures
test("JUnit counts reused Attempts and marks where they came from", () => {
  expect(valuesReused.code).toBe(1);
  expect(reusedXml).toContain('tests="1" failures="1" errors="0" skipped="0"');
  const testcase = /<testcase name="([^"]*)" time="([^"]*)">(.*)<\/testcase>/.exec(reusedXml)!;
  expect(testcase[1]).toBe(/<testcase name="([^"]*)"/.exec(valuesXml)![1]);
  expect(testcase[2]).toBe("0.000");
  const locator = /details: niceeval show (@\w+)/.exec(values.output)![1];
  expect(testcase[3]).toContain(
    `<properties><property name="reused" value="true"/><property name="source-locator" value="${locator}"/></properties><failure `,
  );
  const message = (xml: string) => /<failure message="([^"]*)"/.exec(xml)![1];
  expect(message(reusedXml)).toBe(message(valuesXml));
  expect(valuesXml).not.toContain("reused");

  expect(mixed.code).toBe(1);
  expect(mixed.output).toMatch(/2 passed · 1 failed · 0 errored {2}\(1 reused\)/);
  expect(mixedXml).toContain('tests="3" failures="1" errors="0" skipped="0"');
  expect(mixedXml.match(/name="reused"/g)).toHaveLength(1);
});
