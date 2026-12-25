import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { Schema } from "effect";
import { afterEach, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { LINT_RULE_IDS } from "../../packages/niceeval/src/lint/catalog.ts";

const LintDocumentSchema = Schema.Struct({
  filesScanned: Schema.Number,
  rulesRun: Schema.Array(Schema.String),
  summary: Schema.Struct({
    errors: Schema.Number,
    warnings: Schema.Number,
  }),
  diagnostics: Schema.Array(
    Schema.Struct({
      ruleId: Schema.String,
      severity: Schema.Literals(["error", "warning"]),
      file: Schema.String,
      line: Schema.Number,
      column: Schema.Number,
      message: Schema.String,
      suggestion: Schema.String,
      tasteRef: Schema.String,
    }),
  ),
});

const decodeLintDocument = Schema.decodeUnknownSync(Schema.fromJsonString(LintDocumentSchema));

const tempDirs: string[] = [];

async function createTempProject(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "niceeval-lint-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

async function runLint(cwd: string, argv: readonly string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runCliInProcess({
    argv: ["lint", ...argv],
    cwd,
    env: { NO_COLOR: "1" },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  return {
    code,
    stdout: stdout.read()?.toString() ?? "",
    stderr: stderr.read()?.toString() ?? "",
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("static rules detect all error and warning patterns deterministically with strict mode and suppressions", async () => {
  const dirtyEval = `import { defineScoreEval } from "niceeval";
import { equals, greaterThan } from "niceeval/expect";

const RUBRICS = [
  ["clarity", 5, "Is it clear?"],
  ["accuracy", 5, "Is it accurate?"],
];

export default defineScoreEval({
  description: "dirty score eval exercising lint rules",
  async test(t) {
    const startedAt = Date.now();
    const elapsed = performance.now();
    const turn = await t.send("hello");
    turn.succeeded().gate().require();
    turn.succeeded().label("Turn 成功");
    t.check(false, equals(true)).score(5);
    const total = t.usage.totalTokens ?? 0;
    t.check(items.filter((x) => x.done).length, greaterThan(0)).score(5);
    while (turn.status === "waiting") {
      await turn.respond("yes");
    }
    turn.judge("Y 当且仅当回答准确，否则判 N").score(5);
    await t.sandbox.runShell("git status --short");
    await t.sandbox.runCommand("git", ["diff", "--stat"]);
    for (const [label, points, rubric] of RUBRICS) {
      turn.judge(rubric).score(points).label(label);
    }
    const spent = Date.now() - startedAt;
    void elapsed;
    void total;
    void spent;
  },
});
`;

  const wrappedExp = `import { makeExperiment } from "./helper.ts";
export default makeExperiment("v1");
`;

  const cleanEval = `import { defineScoreEval } from "niceeval";
import { atMost, countWhere, equals } from "niceeval/expect";

export default defineScoreEval({
  description: "clean score eval",
  async test(t) {
    const turn = await t.send("hello", { user: "use celsius" });
    await turn.succeeded().require();
    const items = [{ done: true }];
    t.check(items, countWhere(equals({ done: true }), equals(1))).score(5).label("completed item count");
    turn.judge("The reply reports the current temperature clearly.").score(5).label("clear reply");
    t.check(t.elapsedMs, atMost(30_000)).gate().label("duration budget");
    t.sandbox.noChanges().gate();
    t.check(items, countWhere(equals({ done: true }), equals(1))).recordOnly().label("observed only");
  },
});
`;

  const cwd = await createTempProject({
    "evals/dirty.eval.ts": dirtyEval,
    "evals/clean.eval.ts": cleanEval,
    "evals/rows.eval.ts": `import { defineEval } from "niceeval";
const rows = [{ id: "a", prompt: "A" }, { id: "b", prompt: "B" }];
export default Object.fromEntries(rows.map((row) => [row.id, defineEval({
  async test(t) {
    await t.send(row.prompt);
    t.succeeded();
  },
})]));
`,
    "experiments/wrapped.ts": wrappedExp,
  });

  const first = await runLint(cwd, ["--json"]);
  const second = await runLint(cwd, ["--json"]);
  expect(first.code).toBe(1);
  expect(first.stderr).toBe("");
  expect(first.stdout).toBe(second.stdout);

  const doc = decodeLintDocument(first.stdout);
  expect(doc.filesScanned).toBe(4);
  expect(doc.rulesRun).toEqual([...LINT_RULE_IDS]);

  const cleanDiagnostics = doc.diagnostics.filter((item) => item.file !== "evals/dirty.eval.ts" && item.file !== "experiments/wrapped.ts");
  expect(cleanDiagnostics).toEqual([]);

  const foundRules = new Set(doc.diagnostics.map((item) => item.ruleId));
  expect([...foundRules].toSorted()).toEqual(
    [
      "assertion/constant-check",
      "assertion/missing-data-zero-fallback",
      "assertion/score-eval-dangling-check",
      "assertion/unawaited-control",
      "taste/judge-protocol-in-rubric",
      "taste/loop-registered-assertions",
      "taste/manual-collection-count",
      "taste/manual-git-diff-check",
      "taste/manual-waiting-loop",
      "taste/manual-wall-clock-timing",
      "taste/redundant-succeeded-label",
      "taste/wrapped-definition",
    ].toSorted(),
  );

  expect(doc.diagnostics.filter((item) => item.ruleId === "taste/manual-git-diff-check")).toHaveLength(2);

  // Verify deterministic sorting invariant
  for (let i = 1; i < doc.diagnostics.length; i++) {
    const prev = doc.diagnostics[i - 1]!;
    const curr = doc.diagnostics[i]!;
    const cmp =
      prev.file.localeCompare(curr.file) ||
      prev.line - curr.line ||
      prev.column - curr.column ||
      prev.ruleId.localeCompare(curr.ruleId);
    expect(cmp).toBeLessThanOrEqual(0);
  }

  // Warning-only file: exit 0 by default, exit 1 under --strict
  const warningOnly = await runLint(cwd, ["experiments/wrapped.ts", "--json"]);
  expect(warningOnly.code).toBe(0);
  const warningDoc = decodeLintDocument(warningOnly.stdout);
  expect(warningDoc.summary).toEqual({ errors: 0, warnings: 1 });
  expect(warningDoc.diagnostics[0]?.ruleId).toBe("taste/wrapped-definition");

  const warningStrict = await runLint(cwd, ["experiments/wrapped.ts", "--strict"]);
  expect(warningStrict.code).toBe(1);
  expect(warningStrict.stdout).toContain("taste/wrapped-definition");

  // Suppressions: real comments suppress only the named rule on the next line; string text does not suppress
  const suppressedEval = `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineScoreEval({
  description: "suppressions test",
  async test(t) {
    const fake = "// niceeval-lint-disable-next-line assertion/constant-check";
    t.check(false, equals(true)).score(1);
    // niceeval-lint-disable-next-line assertion/constant-check -- intentional regression check
    t.check(true, equals(true)).score(1);
    void fake;
  },
});
`;
  const suppressedDir = await createTempProject({ "evals/suppressed.eval.ts": suppressedEval });
  const suppressedRun = await runLint(suppressedDir, ["--json"]);
  expect(suppressedRun.code).toBe(1);
  const suppressedDoc = decodeLintDocument(suppressedRun.stdout);
  expect(suppressedDoc.diagnostics).toHaveLength(1);
  expect(suppressedDoc.diagnostics[0]?.line).toBe(8);
  expect(suppressedDoc.diagnostics[0]?.ruleId).toBe("assertion/constant-check");

  // Property: filtering by any non-empty subset of built-in rules returns strictly the matching subset
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom(...LINT_RULE_IDS), { minLength: 1, maxLength: 5 }),
      async (subset) => {
        const flags = subset.flatMap((id) => ["--rule", id]);
        const filtered = await runLint(cwd, [...flags, "--json"]);
        const filteredDoc = decodeLintDocument(filtered.stdout);
        const subsetSet = new Set<string>(subset);
        const expected = doc.diagnostics.filter((item) => subsetSet.has(item.ruleId));
        expect(filteredDoc.diagnostics).toEqual(expected);
        const expectedExit = expected.some((item) => item.severity === "error") ? 1 : 0;
        expect(filtered.code).toBe(expectedExit);
      },
    ),
    { numRuns: 10 },
  );
});

// @feature docs/feature/lint/README.md#duplicate-experiment-detection
test("detects duplicate Experiments across directories while ignoring metadata and avoiding false positives", async () => {
  const evalFile = `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  description: "sample eval",
  async test(t) {
    t.check(1, equals(1));
  },
});
`;

  const sharedAgentFile = `import { defineAgent } from "niceeval/adapter";
export const demoAgent = defineAgent({
  name: "demo",
  evidenceCoverage: {
    events: { status: "complete" },
    actions: { status: "complete" },
    messages: { status: "complete" },
    usage: { status: "complete" },
    status: { status: "complete" },
    data: { status: "complete" },
  },
  async send() {
    return { status: "completed", reply: "ok" };
  },
});
`;

  const expBase = (importPath: string, extra: string) => `import { defineExperiment } from "niceeval";
import { demoAgent } from ${JSON.stringify(importPath)};

export default defineExperiment({
  adapter: demoAgent,
  model: "model-a",
  attempts: 1,
  evals: "*",
${extra}
});
`;

  const cwd = await createTempProject({
    "package.json": JSON.stringify({ name: "lint-dup-fixture", type: "module" }),
    "evals/sample.eval.ts": evalFile,
    "shared/agent.ts": sharedAgentFile,
    "experiments/group-a/alpha.ts": expBase("../../shared/agent.ts", '  displayName: "Alpha",\n  labels: { group: "a" },'),
    "experiments/group-b/nested/beta.ts": expBase(
      "../../../shared/agent.ts",
      '  displayName: "Beta (copy)",\n  description: "different description only",\n  labels: { group: "b" },',
    ),
    "experiments/group-b/distinct-flag.ts": expBase(
      "../../shared/agent.ts",
      '  displayName: "With flag",\n  flags: { skill: true },',
    ),
    "experiments/group-b/suppressed.ts": `import { defineExperiment } from "niceeval";
import { demoAgent } from "../../shared/agent.ts";

// niceeval-lint-disable-next-line experiment/duplicate-config
export default defineExperiment({
  adapter: demoAgent,
  model: "model-a",
  attempts: 1,
  evals: "*",
  displayName: "Suppressed copy",
});
`,
  });
  await mkdir(join(cwd, "node_modules"), { recursive: true });
  await symlink(join(process.cwd(), "packages/niceeval"), join(cwd, "node_modules/niceeval"), "dir");

  const result = await runLint(cwd, ["--rule", "experiment/duplicate-config", "--json"]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const doc = decodeLintDocument(result.stdout);
  expect(doc.summary).toEqual({ errors: 0, warnings: 1 });
  expect(doc.diagnostics).toHaveLength(1);
  expect(doc.diagnostics[0]?.ruleId).toBe("experiment/duplicate-config");
  expect(doc.diagnostics[0]?.file).toBe("experiments/group-b/nested/beta.ts");
  expect(doc.diagnostics[0]?.message).toContain("group-a/alpha");

  const strictResult = await runLint(cwd, ["--rule", "experiment/duplicate-config", "--strict"]);
  expect(strictResult.code).toBe(1);
});

// @feature docs/feature/lint/README.md#read-only-execution
test("lint is read-only, reports parse errors per file, and validates options and rules before scanning", async () => {
  const emptyDir = await createTempProject({});
  const cleanRun = await runLint(emptyDir, ["--json"]);
  expect(cleanRun.code).toBe(0);
  expect(cleanRun.stderr).toBe("");
  const cleanDoc = decodeLintDocument(cleanRun.stdout);
  expect(cleanDoc.filesScanned).toBe(0);
  expect(cleanDoc.diagnostics).toEqual([]);
  await expect(access(join(emptyDir, ".niceeval"))).rejects.toThrow();

  // --help exits 0 and lists built-in rules
  const helpRun = await runLint(emptyDir, ["--help"]);
  expect(helpRun.code).toBe(0);
  expect(helpRun.stderr).toBe("");
  for (const ruleId of LINT_RULE_IDS) {
    expect(helpRun.stdout).toContain(ruleId);
  }

  // Unknown option fails before scanning
  const unknownFlag = await runLint(emptyDir, ["--nonexistent"]);
  expect(unknownFlag.code).toBe(1);
  expect(unknownFlag.stdout).toBe("");
  expect(unknownFlag.stderr).toContain("--nonexistent");

  // Unknown rule fails before scanning and lists valid rules
  const unknownRule = await runLint(emptyDir, ["--rule", "bogus/rule"]);
  expect(unknownRule.code).toBe(1);
  expect(unknownRule.stdout).toBe("");
  expect(unknownRule.stderr).toContain("bogus/rule");
  expect(unknownRule.stderr).toContain("assertion/unawaited-control");

  // Unmatched target fails
  const missingTarget = await runLint(emptyDir, ["evals/does-not-exist.eval.ts"]);
  expect(missingTarget.code).toBe(1);
  expect(missingTarget.stderr).toContain("does-not-exist");

  // Parse error in one file reports lint/parse-error while still scanning valid siblings
  const brokenDir = await createTempProject({
    "evals/broken.eval.ts": "export default defineEval({ test(t) { if ( } });\n",
    "evals/sibling.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({
  test(t) {
    t.check(false, equals(true));
  },
});
`,
  });
  const brokenRun = await runLint(brokenDir, ["--json"]);
  expect(brokenRun.code).toBe(1);
  const brokenDoc = decodeLintDocument(brokenRun.stdout);
  expect(brokenDoc.filesScanned).toBe(2);
  expect(brokenDoc.diagnostics.map((d) => `${d.file}:${d.ruleId}`)).toEqual([
    "evals/broken.eval.ts:lint/parse-error",
    "evals/sibling.eval.ts:assertion/constant-check",
  ]);
  await expect(access(join(brokenDir, ".niceeval"))).rejects.toThrow();
});
