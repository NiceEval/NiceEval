import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { Schema } from "effect";
import fc from "fast-check";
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
test("static rules detect core assertion and taste patterns deterministically with strict mode and suppressions", async () => {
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
    const doneItems = items.filter((x) => x.done);
    t.check(doneItems.length, greaterThan(0)).score(5);
    while (turn.status === "waiting") {
      await turn.respond("yes");
    }
    const criteria = "accurate";
    turn.judge(\`Y 当且仅当回答 \${criteria}，否则判 N\`).score(5);
    turn.grade("Score from 0 to 1 for quality").score(5);
    const diffOut = await t.sandbox.runShell("git status --short");
    const cmdOut = await t.sandbox.runCommand("git", ["diff", "--stat"]);
    for (let i = 0; i < RUBRICS.length; i++) {
      const [label, points, rubric] = RUBRICS[i]!;
      t.judge({ reply: turn.reply }, rubric).score(points).label(label);
    }
    const spent = Date.now() - startedAt;
    void elapsed;
    void total;
    void spent;
    void diffOut;
    void cmdOut;
  },
});
`;

  const wrappedExp = `import { defineExperiment } from "niceeval";
import { makeConfig } from "./helper.ts";
export default defineExperiment(makeConfig("v1"));
`;

  // Zero-FP regression cases: hitl.eval.ts (t.respond({ request, optionId })), .recordOnly(),
  // Object.fromEntries(...map(...)) dataset record pattern, and anchored .grade()
  const cleanEval = `import { defineScoreEval } from "niceeval";
import { atMost, countWhere, equals } from "niceeval/expect";

const CASES = [{ id: "a", prompt: "hello" }] as const;

export default Object.fromEntries(
  CASES.map((item) => [
    item.id,
    defineScoreEval({
      description: "clean score eval with HITL respond and recordOnly",
      async test(t) {
        const turn = await t.send(item.prompt, { user: "use celsius" });
        await turn.succeeded().require();
        const request = t.requireInputRequest({ action: "deploy" });
        const resumed = await t.respond({ request, optionId: "approve" });
        resumed.succeeded().gate();
        const items = [{ done: true }];
        t.check(items, countWhere(equals({ done: true }), equals(1))).score(5).label("completed item count");
        t.check(items, countWhere(equals({ done: true }), equals(1))).recordOnly().label("observed only");
        t.grade({ reply: turn.reply }, "Score from 0 to 1 with anchors", {
          anchors: [
            { measurement: 0, description: "missing" },
            { measurement: 1, description: "complete" },
          ],
        }).score(5).label("anchored grade");
        t.check(t.elapsedMs, atMost(30_000)).gate().label("duration budget");
        t.sandbox.noChanges().gate();
      },
    }),
  ]),
);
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

  const cleanDiagnostics = doc.diagnostics.filter(
    (item) => item.file !== "evals/dirty.eval.ts" && item.file !== "experiments/wrapped.ts",
  );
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

  // Verify both runShell("git status") and runCommand("git", ["diff"]) were caught
  const gitHits = doc.diagnostics.filter((d) => d.ruleId === "taste/manual-git-diff-check");
  expect(gitHits).toHaveLength(2);

  // Verify both interpolated Y/N judge rubric and unanchored prose 0-1 grade rubric were caught
  const protocolHits = doc.diagnostics.filter((d) => d.ruleId === "taste/judge-protocol-in-rubric");
  expect(protocolHits).toHaveLength(2);

  // Verify score-eval-dangling-check is reported as error (runtime Attempt is errored)
  const danglingHits = doc.diagnostics.filter((d) => d.ruleId === "assertion/score-eval-dangling-check");
  expect(danglingHits).toHaveLength(1);
  expect(danglingHits[0]?.severity).toBe("error");

  // Deterministic sort invariant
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
  expect(decodeLintDocument(warningOnly.stdout).diagnostics[0]?.ruleId).toBe("taste/wrapped-definition");
  expect((await runLint(cwd, ["experiments/wrapped.ts", "--strict"])).code).toBe(1);

  // Suppressions: real comments suppress only named rule on next line; string text does not suppress
  const suppressedDir = await createTempProject({
    "evals/suppressed.eval.ts": `import { defineScoreEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineScoreEval({
  async test(t) {
    const fake = "// niceeval-lint-disable-next-line assertion/constant-check";
    t.check(false, equals(true)).score(1);
    // niceeval-lint-disable-next-line assertion/constant-check -- intentional regression check
    t.check(true, equals(true)).score(1);
    void fake;
  },
});
`,
  });
  const suppressedRun = await runLint(suppressedDir, ["--json"]);
  expect(suppressedRun.code).toBe(1);
  const suppressedDoc = decodeLintDocument(suppressedRun.stdout);
  expect(suppressedDoc.diagnostics).toHaveLength(1);
  expect(suppressedDoc.diagnostics[0]?.line).toBe(7);
  expect(suppressedDoc.diagnostics[0]?.ruleId).toBe("assertion/constant-check");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("filtering by any non-empty subset of rules returns strictly matching diagnostics", async () => {
  const cwd = await createTempProject({
    "evals/sample.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
export default defineEval({
  async test(t) {
    await t.check(false, equals(true));
    t.check(items.filter((x) => x).length, equals(1)).score(2);
  },
});
`,
  });
  const baseline = decodeLintDocument((await runLint(cwd, ["--json"])).stdout);
  expect(baseline.diagnostics.length).toBeGreaterThanOrEqual(4);

  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom(...LINT_RULE_IDS), { minLength: 1, maxLength: 6 }),
      async (subset) => {
        const flags = subset.flatMap((id) => ["--rule", id]);
        const filtered = await runLint(cwd, [...flags, "--json"]);
        const filteredDoc = decodeLintDocument(filtered.stdout);
        const subsetSet = new Set<string>(subset);
        const expected = baseline.diagnostics.filter((item) => subsetSet.has(item.ruleId));
        expect(filteredDoc.diagnostics).toEqual(expected);
        const expectedExit = expected.some((item) => item.severity === "error") ? 1 : 0;
        expect(filtered.code).toBe(expectedExit);
      },
    ),
    { numRuns: 6 },
  );
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("detects extended assertion, config, security, sandbox, helper, and taste rules with zero false positives", async () => {
  const cwd = await createTempProject({
    "niceeval.config.ts": `import { loadEnvFile } from "node:process";
import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
import { Remote } from "niceeval/reporters";

loadEnvFile();

export default defineConfig({
  reporters: [Remote({ url: "https://eval.example-prod.org", project: "demo" })],
  judgeProvider: OpenAIProvider({ model: "custom", baseUrl: "https://gw.invalid/v1" }),
});
`,
    "evals/missing-default.eval.ts": `import { defineEval } from "niceeval";
export const orphan = defineEval({ test() {} });
`,
    "evals/pass-violations.eval.ts": `import { defineEval } from "niceeval";
import { and, equals, isDefined, mapValue } from "niceeval/expect";

export default defineEval({
  async test(t) {
    await t.sandbox.runShellOrThrow("npm install");
    await t.sandbox.runShell("mkdir -p /tmp/work");
    await t.sandbox.writeText(".env", \`SECRET=\${process.env.OPENAI_API_KEY}\`);
    const turn = await t.send(\`token=\${process.env.SERVICE_TOKEN}\`);
    await t.check(turn.reply, equals("ok"));
    t.check(turn.reply, mapValue("name", (v: any) => v.name, isDefined())).score(5);
    t.check(turn.reply, equals(meta?.id));
    t.check(turn.reply, and(isDefined(), equals(meta?.safeId)));
    t.check(turn.reply, equals(meta?.fallbackId ?? "__missing__"));
    const used = turn.trajectory.toolCalls?.some((c: any) => c.name === "x") ?? false;
    const text = await t.sandbox.readText("out.txt").catch(() => "");
    t.check(rating ?? 99, equals(1));
    t.check(count > 0, equals(true));
    t.check(used, equals(true));
    void text;
  },
});
`,
    "evals/score-violations.eval.ts": `import { defineScoreEval } from "niceeval";
import { defineJudgeAgent, equals } from "niceeval/expect";

const FULL_RECOVERY = 0.6;
const reviewer = defineJudgeAgent({ instructions: "review carefully" });

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    const dynamicWeight = turn.ok ? 10 : 15;
    t.score(turn.count > 0 ? 1 : 0, { weight: dynamicWeight }).label(\`Status \${turn.status}\`);
    t.score(1).label(\`Target \${FULL_RECOVERY * 100}%\`);
    if (turn.ok) {
      t.check(turn.reply, equals("ok")).score(5).label("conditional only");
    }
    if (turn.ok) {
      t.score(1).label("same label");
    } else {
      t.score(0).label("same label");
    }
    t.grade({ speeches: turn.speeches.filter((s: any) => s.ok) }, ["item A", "item B"]).score(5);
    t.judge(turn.reply.slice(0, 200), turn.ok ? "rubric A" : "rubric B").score(5);
    const review = reviewer(t);
    review.judge("passes").score(5);
  },
});
`,
    "adapter/custom.ts": `import { defineAdapter } from "niceeval/adapter";

export const helperBad = (raw: any, t: any) => {
  const c = raw.cachedTokens ?? 0;
  const zeroCheck = (raw.session?.errors ?? 0) === 0;
  const okMap = (raw.readyInMs?.[id] ?? 0) === 0;
  const storePath = ".niceeval/record.sqlite";
  const cloneDir = ".niceeval-clone";
  t.judge("hidden criterion").score(5);
  return { c, zeroCheck, okMap, storePath, cloneDir };
};

export const myAdapter = defineAdapter({
  name: "clean-adapter",
  assertions({ check }) {
    return {
      ok(value: boolean) {
        return check(value, { name: "ok", test: (v) => v });
      },
    };
  },
});
`,
  });

  const res = await runLint(cwd, ["--json"]);
  expect(res.code).toBe(1);
  expect(res.stderr).toBe("");
  const doc = decodeLintDocument(res.stdout);

  const byRule = new Map<string, number>();
  for (const d of doc.diagnostics) {
    byRule.set(d.ruleId, (byRule.get(d.ruleId) ?? 0) + 1);
  }

  expect(byRule.get("config/non-declarative-env-load")).toBe(1);
  expect(byRule.get("config/hardcoded-remote-url")).toBe(1);
  expect(byRule.get("config/judge-missing-context-window")).toBe(1);
  expect(byRule.get("eval/missing-default-export")).toBe(1);
  expect(byRule.get("sandbox/setup-in-test")).toBe(1);
  expect(byRule.get("eval/unchecked-sandbox-setup")).toBe(1);
  expect(doc.diagnostics.find((d) => d.ruleId === "eval/unchecked-sandbox-setup")?.severity).toBe("error");
  expect(byRule.get("security/secret-env-in-prompt-or-layer")).toBe(2);
  expect(byRule.get("assertion/awaited-non-control")).toBe(1);
  expect(byRule.get("assertion/map-value-is-defined")).toBe(1);
  expect(byRule.get("assertion/score-in-pass-eval")).toBe(1);
  // Only meta?.id fires; and(isDefined(), equals(meta?.safeId)) and ?? "__missing__" do NOT fire
  expect(byRule.get("assertion/nullable-equals-expected")).toBe(1);
  // 4 coercions: toolCalls?.some ?? false, readText().catch(""), rating ?? 99, (raw.session?.errors ?? 0) === 0
  // (raw.readyInMs?.[id] ?? 0) === 0 does NOT fire
  expect(byRule.get("assertion/missing-evidence-coercion")).toBe(4);
  // count > 0 + t.score(cond ? 1 : 0); plain boolean identifier `used` does NOT fire
  expect(byRule.get("taste/boolean-collapsed-check")).toBe(2);
  expect(byRule.get("assertion/dynamic-score-weight")).toBe(1);
  // Only `Status ${turn.status}` fires; `Target ${FULL_RECOVERY * 100}%` does NOT fire
  expect(byRule.get("assertion/dynamic-label")).toBe(1);
  // Only `if (turn.ok)` without else fires; symmetric `same label` if/else does NOT fire
  expect(byRule.get("assertion/conditional-registration")).toBe(1);
  expect(byRule.get("taste/judge-truncated-or-filtered-material")).toBe(2);
  expect(byRule.get("assertion/dynamic-grade-criteria")).toBe(1);
  expect(byRule.get("assertion/missing-data-zero-fallback")).toBe(1);
  // Only .niceeval/record.sqlite fires; .niceeval-clone does NOT fire
  expect(byRule.get("taste/private-store-access")).toBe(1);
  // Hidden helper .judge()/.score() fires, while defineAdapter assertions({ check }) does NOT fire
  expect(byRule.get("taste/hidden-assertion-helper")).toBeGreaterThanOrEqual(1);
});

// @feature docs/feature/lint/README.md#duplicate-experiment-detection
test("detects duplicate Experiments purely statically without executing user modules or side effects", async () => {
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
    "package.json": JSON.stringify({ name: "lint-dup-pure-static", type: "module" }),
    "shared/agent.ts": `throw new Error("SIDE_EFFECT_MUST_NOT_EXECUTE");\nexport const demoAgent = {};\n`,
    "experiments/shared/helper.ts": `export const SHARED_MODEL = "model-a";\n`,
    "experiments/group-a/alpha.ts": expBase(
      "../../shared/agent.ts",
      '  displayName: "Alpha",\n  labels: { group: "a" },',
    ),
    "experiments/group-b/nested/beta.ts": `export const id = "custom/beta-id";\n${expBase(
      "../../../shared/agent.ts",
      '  displayName: "Beta (copy)",\n  description: "different description only",\n  labels: { group: "b" }',
    )}`,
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

  const result = await runLint(cwd, ["--rule", "experiment/duplicate-config", "--json"]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const doc = decodeLintDocument(result.stdout);
  // experiments/shared/helper.ts has no default export and is skipped cleanly
  expect(doc.filesScanned).toBe(4);
  expect(doc.summary).toEqual({ errors: 0, warnings: 1 });
  expect(doc.diagnostics).toHaveLength(1);
  expect(doc.diagnostics[0]?.ruleId).toBe("experiment/duplicate-config");
  expect(doc.diagnostics[0]?.file).toBe("experiments/group-b/nested/beta.ts");
  expect(doc.diagnostics[0]?.message).toContain("group-a/alpha");

  const strictResult = await runLint(cwd, ["--rule", "experiment/duplicate-config", "--strict"]);
  expect(strictResult.code).toBe(1);

  // Symlinked project root must report identical relative paths inside the symlinked cwd
  const linkParent = await mkdtemp(join(tmpdir(), "niceeval-lint-symlink-"));
  tempDirs.push(linkParent);
  const linkedCwd = join(linkParent, "linked-project");
  await symlink(cwd, linkedCwd, "dir");
  const symlinkResult = await runLint(linkedCwd, ["--rule", "experiment/duplicate-config", "--json"]);
  expect(symlinkResult.stderr).toBe("");
  expect(symlinkResult.code).toBe(0);
  const symlinkDoc = decodeLintDocument(symlinkResult.stdout);
  expect(symlinkDoc.diagnostics).toHaveLength(1);
  expect(symlinkDoc.diagnostics[0]?.file).toBe("experiments/group-b/nested/beta.ts");
});

// @feature docs/feature/lint/README.md#cross-file-and-compose-checks
test("resolves nested evals/niceeval.config.ts roots, enforces stopAtCase, and checks cross-file and Compose YAML rules", async () => {
  const cwd = await createTempProject({
    "evals/niceeval.config.ts": `import { defineConfig } from "niceeval";
export default defineConfig({ name: "nested-project" });
`,
    "evals/.runtime/stale.eval.ts": `export default broken(`,
    "evals/adapter/partial-agent.ts": `import { defineAgent } from "niceeval/adapter";
export const partialAgent = defineAgent({
  name: "partial",
  evidenceCoverage: {
    messages: { status: "partial", reason: "truncated" },
    status: { status: "complete" },
  },
  async send() { return { status: "completed", reply: "ok" }; },
});
`,
    "evals/evals/pass-case.eval.ts": `import { defineEval } from "niceeval";
import { partialAgent } from "../adapter/partial-agent.ts";
export default defineEval({
  timeoutMs: 120_000,
  async test(t) {
    void partialAgent;
    t.judge("Check everything", { evidence: "history" });
  },
});
`,
    "evals/evals/score-case.eval.ts": `import { defineScoreEval } from "niceeval";
export default defineScoreEval({
  async test(t) {
    t.score(1).label("ok");
  },
});
`,
    "evals/evals/mixed/eval-group.ts": `import { defineEvalGroup } from "niceeval";
import passEval from "../pass-case.eval.ts";
import scoreEval from "../score-case.eval.ts";
export default defineEvalGroup({
  evals: [passEval, scoreEval],
});
`,
    "evals/evals/compose-task/eval.ts": `import { defineEval } from "niceeval";
import { dockerComposeSandbox } from "niceeval/sandbox";
export default defineEval({
  sandbox: dockerComposeSandbox({ file: new URL("./docker-compose.yaml", import.meta.url) }),
  async test(t) {
    await t.send("solve");
  },
});
`,
    "evals/evals/compose-task/tests/fixture.eval.ts": `export default syntaxError(`,
    "evals/evals/compose-task/docker-compose.yaml": `services:
  app:
    container_name: fixed-app
    image: alpine
    volumes:
      - .:/workspace
    ports:
      - "8080:80"
      - 9000
`,
    "evals/experiments/mixed-short.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  timeoutMs: 30_000,
  evals: ["pass-case", "score-case"],
});
`,
  });

  const run = await runLint(cwd, ["--json"]);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(1);
  const doc = decodeLintDocument(run.stdout);

  // Neither .runtime/stale.eval.ts nor compose-task/tests/fixture.eval.ts was scanned (dot-dir skip + stopAtCase)
  expect(doc.diagnostics.filter((d) => d.ruleId === "lint/parse-error")).toEqual([]);

  const hits = doc.diagnostics.map((d) => `${d.file}:${d.ruleId}:${d.severity}`);
  expect(hits).toContain("evals/evals/pass-case.eval.ts:assertion/judge-evidence-partial-coverage:error");
  expect(hits).toContain("evals/evals/mixed/eval-group.ts:experiment/mixed-evaluation-kind:error");
  expect(hits).toContain("evals/experiments/mixed-short.ts:experiment/mixed-evaluation-kind:error");
  expect(hits).toContain("evals/experiments/mixed-short.ts:experiment/timeout-truncates-eval:warning");
  expect(hits).toContain("evals/evals/compose-task/docker-compose.yaml:sandbox/compose-unsafe-config:error");
  expect(hits).toContain("evals/evals/compose-task/docker-compose.yaml:sandbox/compose-fixed-host-port:warning");

  // Exactly 2 unsafe compose issues (container_name + .:/workspace) and 1 fixed host port (8080:80, NOT bare 9000)
  expect(doc.diagnostics.filter((d) => d.ruleId === "sandbox/compose-unsafe-config")).toHaveLength(2);
  expect(doc.diagnostics.filter((d) => d.ruleId === "sandbox/compose-fixed-host-port")).toHaveLength(1);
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

  // --help exits 0 and lists all built-in rules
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

test("respond() is accepted once the test asserts the pending request, and flagged when the reply is guessed", async () => {
  const evalSource = (body: string) => `import { defineEval } from "niceeval";
export default defineEval({
  async test(t) {
    const turn = await t.send("delete the branch");
${body}
  },
});
`;
  const cwd = await createTempProject({
    "evals/approve.eval.ts": evalSource(`    t.requireInputRequest({ action: "delete" });
    (await t.respond("approve")).succeeded();`),
    "evals/approve-all.eval.ts": evalSource(`    t.requireInputRequest({ action: "delete" });
    (await t.respond(turn.inputRequests.map((request) => ({ request, optionId: "approve" })))).succeeded();`),
    "evals/guessed.eval.ts": evalSource(`    (await t.respond("yes")).succeeded();`),
    "evals/branch.eval.ts": evalSource(`    if (turn.status === "waiting") {
      t.requireInputRequest({ action: "delete" });
      (await t.respond("approve")).succeeded();
    }`),
  });

  const result = await runLint(cwd, ["--rule", "taste/manual-waiting-loop", "--json"]);
  const files = decodeLintDocument(result.stdout).diagnostics.map((item) => item.file);
  expect([...new Set(files)]).toEqual(["evals/branch.eval.ts", "evals/guessed.eval.ts"]);
});

/** Diagnostics of one rule as `file:line`, for projects that hold a hit and its counterexamples side by side. */
async function ruleHits(cwd: string, rule: string) {
  const result = await runLint(cwd, ["--rule", rule, "--json"]);
  return decodeLintDocument(result.stdout).diagnostics;
}

// @feature docs/feature/lint/README.md#static-rules-determinism
test("a definition factory is reported once, and a suppressed file leaves the count", async () => {
  const wrapped = (factory: string, from: string, comment = "") =>
    `import { ${factory} } from "${from}";\n${comment}export default ${factory}("a");\n`;
  const files = {
    "evals/shared/scale.ts": "export const scale = (name: string) => name;\n",
    "evals/a.eval.ts": wrapped("scale", "./shared/scale.ts"),
    "evals/b.eval.ts": wrapped("scale", "./shared/scale"),
    "evals/nested/c.eval.ts": wrapped("scale", "../shared/scale.ts"),
    // The same name from another module is another factory.
    "evals/z.eval.ts": wrapped("scale", "./shared/other.ts"),
  };
  const hits = await ruleHits(await createTempProject(files), "taste/wrapped-definition");
  expect(hits.map((item) => item.file)).toEqual(["evals/a.eval.ts", "evals/z.eval.ts"]);
  expect(hits[0]?.message).toContain("Other files using it: 2.");
  expect(hits[1]?.message).not.toContain("Other files");

  const suppressed = await ruleHits(
    await createTempProject({
      ...files,
      "evals/a.eval.ts": wrapped(
        "scale",
        "./shared/scale.ts",
        "// niceeval-lint-disable-next-line taste/wrapped-definition\n",
      ),
    }),
    "taste/wrapped-definition",
  );
  expect(suppressed.map((item) => item.file)).toEqual(["evals/b.eval.ts", "evals/z.eval.ts"]);
  expect(suppressed[0]?.message).toContain("Other files using it: 1.");
});

/** One Eval file whose `test(t)` holds `body`; the hit line is found by its trailing `// hit` marker. */
function evalFile(body: string, imports = "", definition = "defineEval") {
  return `import { ${definition} } from "niceeval";\n${imports}export default ${definition}({\n  async test(t) {\n${body}\n  },\n});\n`;
}

/** Every line that holds a `hit` comment must be reported, and no other line may be. */
async function expectMarkedHits(
  files: Readonly<Record<string, string>>,
  rule: string,
  expectedSeverity: "warning" | "error" = "warning",
) {
  const hits = await ruleHits(await createTempProject(files), rule);
  const expected = Object.entries(files).flatMap(([file, source]) =>
    source.split("\n").flatMap((line, index) => (/\/[/*] hit/u.test(line) ? [`${file}:${index + 1}`] : [])),
  );
  expect(hits.map((item) => `${item.file}:${item.line}`).toSorted()).toEqual(expected.toSorted());
  expect(hits.every((item) => item.severity === expectedSeverity)).toBe(true);
  return hits;
}

// @feature docs/feature/lint/README.md#static-rules-determinism
test("a reply check is reported only when the prompt of the same Turn already satisfies it", async () => {
  const imports = `import { and, equals, includes, not, or, pattern } from "niceeval/expect";\nconst PROMPT = "Run echo marker-926";\n`;
  await expectMarkedHits(
    {
      "evals/echo.eval.ts": evalFile(
        `    const turn = await t.send(PROMPT);
    t.check(turn.reply, includes("marker-926")); // hit
    t.check(t.reply, pattern(/MARKER-\\d+/i)); // hit
    await t.require(turn.reply, and(includes("marker"), pattern(/926/))); // hit
    const reply = turn.reply;
    t.check(reply, or(includes("elsewhere"), includes("echo"))); // hit
    t.check((await t.send({ text: "say blue" })).reply, includes("blue")); // hit
    const other = t.newSession();
    await other.send(\`Order \${t.model} is red\`);
    t.check(other.reply, includes("is red")); // hit`,
        imports,
      ),
      "evals/earned.eval.ts": evalFile(
        `    await t.send("My name is Ada");
    const recall = await t.send("What is my name?");
    t.check(recall.reply, includes("Ada"));
    t.check(t.reply, includes("Ada"));
    const turn = await t.send(PROMPT);
    const output = await t.sandbox.runShell("cat out.txt");
    t.check(output.stdout, includes("marker-926"));
    t.check(await t.sandbox.readText("out.txt"), includes("marker-926"));
    t.check(turn.reply, and(includes("marker-926"), includes("done")));
    t.check(turn.reply, not(includes("marker-926")));
    t.check(turn.reply, equals("marker-926"));
    const split = await t.send(\`left \${t.model} right\`);
    t.check(split.reply, pattern(/left.*right/));
    t.check(split.reply, pattern(/right$/));
    const guided = await t.send("Ask me for the colour blue", { user: "blue" });
    t.check(guided.reply, includes("blue"));
    if (t.model) await t.send("The code is violet");
    t.check(t.reply, includes("violet"));`,
        imports,
      ),
    },
    "assertion/answer-in-prompt",
  );
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("an Eval without any check is reported unless other code may add one", async () => {
  const marked = (body: string, definition = "defineEval", imports = "") =>
    evalFile(body, imports, definition).replace(/^(export default .*)$/mu, "$1 // hit");
  const hits = await expectMarkedHits(
    {
      "evals/empty-pass.eval.ts": marked(`    const turn = await t.send("fix the bug");
    t.note("reply", turn.reply);`),
      "evals/empty-score.eval.ts": marked(`    await t.send("fix the bug");`, "defineScoreEval"),
      "evals/setup-only.eval.ts": marked(`    await t.sandbox.runShellOrThrow("npm test");`),
      "evals/turn.eval.ts": evalFile(`    (await t.send("go")).succeeded();`),
      "evals/events.eval.ts": evalFile(`    const turn = await t.send("go");
    await t.group("safe", () => { turn.noFailedActions(); });`),
      "evals/files.eval.ts": evalFile(`    const { sandbox } = t;
    await t.send("go");
    sandbox.noChanges();`),
      "evals/score.eval.ts": evalFile("    t.score(1);", "", "defineScoreEval"),
      "evals/helper.eval.ts": evalFile("    await expectClean(t);", `import { expectClean } from "./helper.ts";\n`),
      "evals/helper-turn.eval.ts": evalFile(
        `    const turn = await t.send("go");
    expectReply(turn.reply);`,
        `import { expectReply } from "./helper.ts";\n`,
      ),
      "evals/destructured.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({ async test({ send, check }) { check((await send("go")).reply, isDefined()); } });
`,
      "evals/skipped.eval.ts": evalFile(`    t.skip("needs a real account");`),
      "evals/thrown.eval.ts": evalFile(`    if ((await t.send("go")).reply === "") throw new Error("empty reply");`),
      "evals/shared-test.eval.ts": `import { defineEval } from "niceeval";
import { test } from "./helper.ts";
export default defineEval({ test });
`,
      "evals/factory.eval.ts": `import { questionnaire } from "./helper.ts";
export default questionnaire({ async test(t) { await t.send("go"); } });
`,
    },
    "eval/no-checks",
  );
  expect(hits.find((item) => item.file === "evals/empty-pass.eval.ts")?.message).toContain("passes");
  expect(hits.find((item) => item.file === "evals/empty-score.eval.ts")?.message).toContain("scores 0");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("a label is a duplicate only when one Attempt adds both checks in the same group", async () => {
  const hits = await expectMarkedHits(
    {
      "evals/duplicate.eval.ts": evalFile(`    const turn = await t.send("go");
    turn.succeeded().label("done");
    turn.noFailedActions().label("done"); // hit
    await t.group("files", () => {
      t.sandbox.noChanges().label("clean");
      if (turn.reply) t.sandbox.fileChanged("a").label("clean"); // hit
    });
    t.sandbox.noChanges().label("tidy").group("outer");
    t.sandbox.noChanges().group("outer").label("tidy"); // hit`),
      "evals/distinct.eval.ts": evalFile(`    const turn = await t.send("go");
    turn.succeeded().label("same");
    await t.group("files", () => { t.sandbox.noChanges().label("same"); });
    await t.group("other", () => { t.sandbox.noChanges().label("same"); });
    turn.noFailedActions().group("inline").label("same");
    if (turn.reply === "a") { t.check(1, equals(1)).label("branch"); }
    else if (turn.reply === "b") { t.check(2, equals(2)).label("branch"); }
    else { t.check(3, equals(3)).label("branch"); }
    switch (turn.reply) {
      case "a": t.check(1, equals(1)).label("case"); break;
      default: t.check(2, equals(2)).label("case");
    }
    for (const step of [1, 2]) t.check(step, equals(step)).label("step");
    t.check(1, equals(1)).label(\`run \${turn.reply}\`);
    t.check(2, equals(2)).label(\`run \${turn.reply}\`);
    if (turn.status === "failed") {
      t.check(1, equals(1)).label("late");
      return;
    }
    t.check(2, equals(2)).label("late");`),
      "evals/rows.eval.ts": `import { defineEval } from "niceeval";
export default {
  a: defineEval({ test(t) { t.succeeded().label("done"); } }),
  b: defineEval({ test(t) { t.succeeded().label("done"); } }),
};
`,
    },
    "assertion/duplicate-label",
  );
  expect(hits[0]?.message).toContain('Label "done" is already used on line 5');
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("a setup script is reported from its second slow step on", async () => {
  const setup = (body: string) => `import { defineEvalGroup } from "niceeval";
import { sandboxLayer, shell } from "niceeval/sandbox";
${body}
`;
  await expectMarkedHits(
    {
      "evals/packed/eval-group.ts": setup(`export default defineEvalGroup({
  sandbox: sandboxLayer()
    .before(shell("npm ci && npm run build")) // hit
    .before(shell({ // hit
      command: [
        "set -eu",
        "if command -v apt-get; then",
        "  sudo apt-get -qq install -y curl",
        "fi",
        "curl -sSf https://sh.rustup.rs | sh -s -- -y",
      ].join("\\n"),
    }))
    .before(async (sandbox) => {
      await sandbox.runShellOrThrow(/* hit */ \`git clone https://example.invalid/a.git \\\\
  app
CI=1 pnpm --dir app install || true; cargo build\`);
    }),
  evals: [],
});`),
      "evals/split/eval-group.ts": setup(`const python = shell(\`python3 - <<'PY'
npm install
npm run build
PY
node -e 'npm install; npm run build'\`);
export default defineEvalGroup({
  sandbox: sandboxLayer()
    .before(python)
    .before(shell(\`set -eu
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
curl -fsSL https://example.invalid/tool.tar.gz -o "$d/tool.tar.gz"
echo "abc  $d/tool.tar.gz" | sha256sum -c -
tar -xzf "$d/tool.tar.gz" -C "$d" # then npm install, npm run build
install -m 0755 "$d/tool" /usr/local/bin/tool\`))
    .before(shell("npm ci || npm install"))
    .before(shell("if command -v apk; then apk add git; else apt-get update && apt-get install -y git; fi")),
  evals: [],
});`),
      "evals/in-test.eval.ts": evalFile(`    await t.sandbox.runShellOrThrow("npm ci && npm run build");
    t.sandbox.noChanges();`),
    },
    "sandbox/multi-step-setup",
  );
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("long static t.send() prompts warn above 15 word-equivalent units and honor suppressions", async () => {
  const cwd = await createTempProject({
    "evals/short.eval.ts": `import { defineEval } from "niceeval";
import { loadText } from "niceeval/loaders";

const loaded = await loadText("./prompt.txt");
const dynamicPrompt = () => "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen";

export default defineEval({
  async test(t) {
    // Exactly 30 CJK characters (Math.ceil(30 / 2) = 15, punctuation ignored)
    await t.send("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度使用摄氏度。");
    // Exactly 15 English words (contractions, hyphens, underscores stay single words)
    await t.send("Don't break user_id or order-item while checking all nine remaining words right here today!");
    // Mixed CJK (23 -> 12 units) + non-CJK words (1) = 13 <= 15
    await t.send("帮我建下周周报，目标写休假放松和远程跟进 Atlas 首周数据。");
    // Mixed CJK (26 -> 13 units) + non-CJK words (2) = 15 <= 15
    await t.send("给 bank_support 接上 NiceEval 做完整对照实验，先对齐全部核心需求再一起动手实现！");
    // Dynamic inputs must not false-positive
    await t.send(loaded);
    await t.send(dynamicPrompt());
    let reassigned = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen";
    reassigned = loaded;
    await t.send(reassigned);
    t.succeeded();
  },
});
`,
    "evals/long.eval.ts": `import { defineEval } from "niceeval";

const TOP_LEVEL_SPEC = [
  "请先阅读整个仓库并实现完整适配器，",
  "然后运行所有对照实验并输出详细报告。",
].join("");

export default defineEval({
  async test(t) {
    // 31 CJK chars (Math.ceil(31 / 2) = 16)
    await t.send("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度请使用摄氏度。"); // hit
    // 16 English words
    await t.send("Please inspect this repository and write a complete evaluation suite with detailed scoring criteria for release."); // hit
    // Mixed: 32 CJK (16 units) + 2 non-CJK = 18
    await t.send("给 bank_support 接上 NiceEval 做完整对照实验，先对齐全部需求并整理评分细则后再一起动手实现！"); // hit
    // Top-level const array join (33 CJK chars -> 17 units)
    await t.send(TOP_LEVEL_SPEC); // hit
    // Local const + concatenation
    const localPart = "Please review every module and";
    const localFull = localPart + " refactor all error handling, logging, configuration, and retry policies before running tests.";
    await t.send(localFull); // hit
    // Object form { text }
    await t.send({ text: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen" }); // hit
    // Secondary session + template literal static segments
    const other = t.newSession();
    await other.send(\`Check \${t.model} after reading the repository and implement all sixteen remaining words in this static prompt right now.\`); // hit
    // Suppressed with reason
    // niceeval-lint-disable-next-line taste/long-send-prompt -- intentional long ticket input
    await t.send("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen");
    t.succeeded();
  },
});
`,
    "evals/suppressed-file.eval.ts": `// niceeval-lint-disable-file taste/long-send-prompt -- legacy fixture prompt
import { defineEval } from "niceeval";

export default defineEval({
  async test(t) {
    await t.send("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen");
    t.succeeded();
  },
});
`,
    "evals/dataset.eval.ts": `import { defineEval } from "niceeval";

const rows = [{ prompt: "a" }];
export default rows.map((row) =>
  defineEval({
    async test(t) {
      await t.send(row.prompt);
      t.succeeded();
    },
  }),
);
`,
  });

  const hits = await ruleHits(cwd, "taste/long-send-prompt");
  const expectedLines = [11, 13, 15, 17, 21, 23, 26];
  expect(hits.map((item) => `${item.file}:${item.line}`)).toEqual(
    expectedLines.map((line) => `evals/long.eval.ts:${line}`),
  );
  expect(hits.every((item) => item.severity === "warning" && item.tasteRef === "T-27")).toBe(true);
  expect(hits[0]?.message).toContain("16 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
  expect(hits[1]?.message).toContain("16 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
  expect(hits[2]?.message).toContain("18 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
  expect(hits[0]?.suggestion).toContain("~15 words / ~30 CJK chars");
  expect(hits[0]?.suggestion).toContain("niceeval-lint-disable-next-line taste/long-send-prompt -- <reason>");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("taste/non-inline-prompt flags imported prompt dictionaries and long/multiline top-level constants while exempting loaders, fanout rows, and reused short constants", async () => {
  const cwd = await createTempProject({
    "evals/bad.eval.ts": `import { defineEval } from "niceeval";
import { PROMPTS } from "./prompts.ts";
import prompts from "./more-prompts.ts";

const MULTI_LINE_PROMPT = \`查一下我的余额
并列出最近三笔账单\`;

const ARRAY_JOIN_PROMPT = [
  "请先查看账户状态",
  "然后告诉我是否异常",
].join("\\n");

const LONG_SINGLE_LINE =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen";

const ALIAS_FROM_DICT = PROMPTS.caseA;

export default defineEval({
  async test(t) {
    const key = "caseA";
    await t.send(PROMPTS[key]); // hit
    await t.send(prompts.caseA); // hit
    await t.send({ text: PROMPTS.caseA }); // hit
    const other = t.newSession();
    await other.send(prompts.nested.caseB.trim()); // hit
    await t.send(MULTI_LINE_PROMPT); // hit
    await t.send(ARRAY_JOIN_PROMPT); // hit
    await t.send(LONG_SINGLE_LINE); // hit
    await t.send(LONG_SINGLE_LINE); // hit
    await t.send(ALIAS_FROM_DICT); // hit
    // niceeval-lint-disable-next-line taste/non-inline-prompt -- shared regression fixture
    await t.send(PROMPTS.caseB);
    t.succeeded();
  },
});
`,
    "evals/clean.eval.ts": `import { defineEval } from "niceeval";
import { loadJson, loadText, loadYaml } from "niceeval/loaders";
import { CFG } from "./config.ts";

const loadedText = await loadText("./prompt.txt");
const loadedJson = await loadJson("./cases.json");
const loadedYaml = await loadYaml("./suite.yaml");
const SHORT_SINGLE = "查下我余额";
const SHARED_SHORT = "ping";
const SHARED_SHORT_MULTI = "line one\\nline two";

export default defineEval({
  async test(t) {
    await t.send("查下我余额");
    await t.send(\`Check \${CFG.service} status\`);
    await t.send(loadedText);
    await t.send(loadedJson[0].prompt);
    await t.send(loadedYaml.prompt);
    await t.send(await loadText("./inline.txt"));
    await t.send(SHORT_SINGLE);
    await t.send(SHARED_SHORT);
    await t.send(SHARED_SHORT);
    await t.send(SHARED_SHORT_MULTI);
    await t.send(SHARED_SHORT_MULTI);
    t.succeeded();
  },
});
`,
    "evals/fanout.eval.ts": `import { defineEval } from "niceeval";
import { loadJson } from "niceeval/loaders";

const rows = await loadJson("./rows.json");
export default rows.map((row) =>
  defineEval({
    async test(t) {
      await t.send(row.prompt);
      t.succeeded();
    },
  }),
);
`,
    "evals/suppressed-file.eval.ts": `// niceeval-lint-disable-file taste/non-inline-prompt -- legacy external prompt pack
import { defineEval } from "niceeval";
import { PROMPTS } from "./prompts.ts";

export default defineEval({
  async test(t) {
    await t.send(PROMPTS.caseA);
    t.succeeded();
  },
});
`,
  });

  const hits = await ruleHits(cwd, "taste/non-inline-prompt");
  const expectedLines = [21, 22, 23, 25, 26, 27, 28, 29, 30];
  expect(hits.map((item) => `${item.file}:${item.line}`)).toEqual(
    expectedLines.map((line) => `evals/bad.eval.ts:${line}`),
  );
  expect(hits.every((item) => item.severity === "warning" && item.tasteRef === "T-26")).toBe(true);
  expect(hits[0]?.suggestion).toContain("niceeval-lint-disable-next-line taste/non-inline-prompt -- <reason>");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("taste/multi-eval-in-single-file flags packed explicit eval exports and exempts data-driven fanout", async () => {
  const hits = await expectMarkedHits(
    {
      "evals/packed-object.eval.ts": `import { defineEval } from "niceeval";
export default { // hit
  a: defineEval({ async test(t) { await t.send("a"); t.succeeded(); } }),
  b: defineEval({ async test(t) { await t.send("b"); t.succeeded(); } }),
};
`,
      "evals/packed-array.eval.tsx": `import { defineEval, defineScoreEval } from "niceeval";
export default [ // hit
  defineEval({ async test(t) { await t.send("a"); t.succeeded(); } }),
  defineScoreEval({ async test(t) { await t.send("b"); t.score(1); } }),
];
`,
      "evals/packed-consts.eval.ts": `import { defineEval } from "niceeval";
const first = defineEval({ async test(t) { await t.send("a"); t.succeeded(); } });
const second = defineEval({ async test(t) { await t.send("b"); t.succeeded(); } });
const suite = { first, second };
export default suite; // hit
`,
      "evals/suppressed.eval.ts": `import { defineEval } from "niceeval";
// niceeval-lint-disable-next-line taste/multi-eval-in-single-file -- tightly coupled pair
export default {
  a: defineEval({ async test(t) { await t.send("a"); t.succeeded(); } }),
  b: defineEval({ async test(t) { await t.send("b"); t.succeeded(); } }),
};
`,
      "evals/single.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({ async test(t) { await t.send("a"); t.succeeded(); } });
`,
      "evals/single-wrapped.eval.ts": `import { defineEval } from "niceeval";
export default { only: defineEval({ async test(t) { await t.send("a"); t.succeeded(); } }) };
`,
      "evals/json-fanout.eval.ts": `import { defineEval } from "niceeval";
import { loadJson } from "niceeval/loaders";
const rows = await loadJson("./cases.json");
export default rows.map((row) =>
  defineEval({ async test(t) { await t.send(row.prompt); t.succeeded(); } }),
);
`,
      "evals/yaml-fanout.eval.ts": `import { defineEval } from "niceeval";
import { loadYaml } from "niceeval/loaders";
const rows = await loadYaml("./cases.yaml");
export default Object.fromEntries(
  rows.map((row) => [row.id, defineEval({ async test(t) { await t.send(row.prompt); t.succeeded(); } })]),
);
`,
    },
    "taste/multi-eval-in-single-file",
  );

  expect(hits.every((item) => item.tasteRef === "T-26")).toBe(true);
  expect(hits[0]?.message).toContain("2 explicit eval definitions");
  expect(hits[0]?.suggestion).toContain("evals/<suite>/<case>.eval.ts");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("sandbox/cache-bypass flags hardcoded bypass across config, experiments, and evals and honors suppressions", async () => {
  const hits = await expectMarkedHits(
    {
      "niceeval.config.ts": `import { defineConfig } from "niceeval";
export default defineConfig({
  sandboxCache: { before: "bypass" }, // hit
});
`,
      "experiments/bypass-direct.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  evals: "*",
  sandboxCache: { before: "bypass" }, // hit
});
`,
      "experiments/bypass-const.ts": `import { defineExperiment } from "niceeval";
const BEFORE_MODE = "bypass";
const cachePolicy = { before: BEFORE_MODE } as const;
export default defineExperiment({
  model: "demo",
  evals: "*",
  sandboxCache: cachePolicy, // hit
});
`,
      "experiments/clean.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  evals: "*",
  sandboxCache: { before: "use" },
});
`,
      "experiments/dynamic-env.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  evals: "*",
  sandboxCache: { before: process.env.COLD ? "bypass" : "use" },
});
`,
      "experiments/suppressed.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  evals: "*",
  // niceeval-lint-disable-next-line sandbox/cache-bypass -- cold start benchmark
  sandboxCache: { before: "bypass" },
});
`,
      "experiments/suppressed-multiline.ts": `import { defineExperiment } from "niceeval";
export default defineExperiment({
  model: "demo",
  evals: "*",
  sandboxCache: {
    // niceeval-lint-disable-next-line sandbox/cache-bypass -- cold start benchmark
    before: "bypass",
  },
});
`,
      "evals/case.eval.ts": `import { defineEval } from "niceeval";
const preset = {
  sandboxCache: { before: "bypass" }, // hit
};
export default defineEval({
  async test(t) {
    void preset;
    t.succeeded();
  },
});
`,
    },
    "sandbox/cache-bypass",
  );

  expect(hits.every((item) => item.tasteRef === "T-5")).toBe(true);
  expect(hits[0]?.suggestion).toContain("--sandbox-before-cache bypass");
  expect(hits[0]?.suggestion).toContain("niceeval-lint-disable-next-line sandbox/cache-bypass -- <reason>");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("assertion/dynamic-label allows imported constants and outer dataset fanout params while catching runtime expressions", async () => {
  await expectMarkedHits(
    {
      "evals/imported-and-fanout.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
import { SUITE_TAG, META } from "./constants.ts";
import DEFAULT_TAG from "./default-tag.ts";
import * as NS from "./ns.ts";

const rows = [{ id: "c1", prompt: "go" }];

export default rows.map((row) => {
  const slug = row.id;
  return defineEval({
    async test(t) {
      const turn = await t.send(row.prompt);
      const localStatic = row.id;
      t.check(turn.reply, equals("ok")).label(\`\${SUITE_TAG}: ok\`);
      t.check(turn.reply, equals("ok")).label(\`\${DEFAULT_TAG}: \${META.name} \${NS.ver}\`);
      t.check(turn.reply, equals("ok")).label(\`case \${row.id}\`);
      t.check(turn.reply, equals("ok")).label(\`slug \${slug} \${localStatic}\`);
      const runtimeStatus = turn.status;
      t.check(turn.reply, equals("ok")).label(\`case \${row.id} \${runtimeStatus}\`); // hit
      t.check(turn.reply, equals("ok")).label(turn.ok ? "yes" : "no"); // hit
      t.check(turn.reply, equals("ok")).label(\`\${META[turn.mode]}\`); // hit
    },
  });
});
`,
      "evals/destructured-fanout.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
import { SUITE_TAG } from "./constants.ts";

const rows = [{ id: "c1", prompt: "go" }];

export default Object.fromEntries(
  rows.map(({ id, prompt }) => [
    id,
    defineEval({
      async test(t) {
        const turn = await t.send(prompt);
        t.check(turn.reply, equals("ok")).label(\`case \${id}\`);
        const SUITE_TAG = turn.status;
        t.check(turn.reply, equals("ok")).label(\`shadowed \${SUITE_TAG}\`); // hit
      },
    }),
  ]),
);
`,
    },
    "assertion/dynamic-label",
  );
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("taste/loop-registered-assertions detects Object.entries/keys/values over static objects while ignoring runtime objects", async () => {
  const hits = await expectMarkedHits(
    {
      "evals/object-loops.eval.ts": `import { defineEval } from "niceeval";
import { equals, includes, isDefined } from "niceeval/expect";
import { loadJson } from "niceeval/loaders";
import { IMPORTED_EXPECTED } from "./expected.ts";
import * as FIXTURES from "./fixtures.ts";

const STATIC_EXPECTED = { status: "ok", count: 2 } as const;
const LOADED_EXPECTED = await loadJson("./expected.json");

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const actual: Record<string, unknown> = JSON.parse(turn.reply);
    for (const [key, val] of Object.entries(STATIC_EXPECTED)) { // hit
      t.check(actual[key], equals(val)).label(\`field \${key}\`);
    }
    for (const key of Object.keys(IMPORTED_EXPECTED)) { // hit
      t.check(actual[key], equals(IMPORTED_EXPECTED[key]));
    }
    for (const val of Object.values({ first: "a", second: "b" })) { // hit
      await t.require(turn.reply, includes(val));
    }
    Object.entries(FIXTURES.expected).forEach(([key, val]) => { // hit
      t.check(actual[key], equals(val));
    });
    // Suppressed
    // niceeval-lint-disable-next-line taste/loop-registered-assertions -- dynamic checklist
    for (const [key, val] of Object.entries(STATIC_EXPECTED)) {
      t.check(actual[key], equals(val));
    }
    // Counterexamples: runtime object, loader data, and non-assertion loop
    for (const [key, val] of Object.entries(actual)) {
      t.check(val, isDefined());
    }
    for (const [key, val] of Object.entries(LOADED_EXPECTED)) {
      t.check(actual[key], equals(val));
    }
    for (const [key, val] of Object.entries(STATIC_EXPECTED)) {
      void key;
      void val;
    }
  },
});
`,
      "evals/fanout-runtime.eval.ts": `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
const rows = [{ id: "a", expected: { x: 1 } }];
export default rows.map((row) =>
  defineEval({
    async test(t) {
      const actual: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(row.expected)) {
        t.check(actual[key], equals(val));
      }
    },
  }),
);
`,
    },
    "taste/loop-registered-assertions",
  );

  expect(hits[0]?.suggestion).toContain("equals(...)");
  expect(hits[0]?.suggestion).toContain("jsonMatch(...)");
});

// @feature docs/feature/lint/README.md#static-rules-determinism
test("CLI reports taste/dynamic-agent-judge-instructions and boolean-array taste/boolean-collapsed-check", async () => {
  const judgeHits = await expectMarkedHits(
    {
      "evals/agent-judge.eval.ts": `import { defineScoreEval } from "niceeval";
import { defineJudgeAgent } from "niceeval/expect";
import { importedReviewer } from "./judges.ts";

const TOP_CONST = "evals/target.eval.ts";
const localReviewer = defineJudgeAgent({
  instructions: \`Static base prompt for \${TOP_CONST}\`,
});

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("run");
    const r1 = defineJudgeAgent({
      instructions: \`Review reply: \${turn.reply}\`, // hit
    })(turn);
    r1.judge("ok").score(5);
    const r2 = importedReviewer(t, {
      instructions: "Static call-site override", // hit
    } as any);
    r2.judge("ok").score(5);
    const r3 = localReviewer(t, {
      context: { reply: turn.reply },
    });
    r3.judge("ok").score(5);
  },
});
`,
    },
    "taste/dynamic-agent-judge-instructions",
  );
  expect(judgeHits.every((d) => d.severity === "warning" && d.tasteRef === "T-38")).toBe(true);
  expect(judgeHits[0]?.suggestion).toContain("context");

  const boolArrayHits = await expectMarkedHits(
    {
      "evals/shared/scoring.ts": `import { defineScoreMatch } from "niceeval/expect";
export function processRatio(name: string) {
  return defineScoreMatch<readonly boolean[]>({
    name,
    score(checks) {
      return checks.filter(Boolean).length / checks.length; // hit
    },
  });
}
`,
      "evals/bool-array.eval.ts": `import { defineScoreEval } from "niceeval";
import { equals, every } from "niceeval/expect";
import { processRatio } from "./shared/scoring.ts";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("run");
    t.check([turn.status === "completed", turn.reply.includes("ok")], processRatio("checks")).score(10); // hit
    t.check([turn.a === 1, turn.b === 2], every(equals(true))).score(5); // hit
    const checks = [turn.a === 1, turn.b === 2];
    t.score(checks.filter(Boolean).length / checks.length, { weight: 10 }); // hit
    t.check([true, false], equals([true, false])).score(5);
  },
});
`,
    },
    "taste/boolean-collapsed-check",
    "error",
  );
  expect(boolArrayHits.every((d) => d.severity === "error" && d.tasteRef === "T-9")).toBe(true);
});
