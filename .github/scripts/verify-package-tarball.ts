import { strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const candidateArg = process.argv[2];
const expectedVersion = process.argv[3];

if (!candidateArg || !expectedVersion) {
  throw new Error("Usage: node .github/scripts/verify-package-tarball.ts <tarball-path> <expected-version>");
}

const candidate = realpathSync(candidateArg);
const tempRoot = process.env.RUNNER_TEMP || process.env.TMPDIR || tmpdir();
const consumer = mkdtempSync(join(tempRoot, "niceeval-package-verify-"));

function run(command: string, args: readonly string[], cwd: string): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function runInherited(command: string, args: readonly string[], cwd: string): void {
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
  });
}

try {
  runInherited("pnpm", ["init"], consumer);
  runInherited("pnpm", ["add", candidate], consumer);

  runInherited(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { strictEqual } from "node:assert";',
        'import { withInspectionQuery } from "niceeval/inspection/host";',
        'const runs = await withInspectionQuery({ cwd: process.cwd() }, async (query) => query.inspect({ kind: "run.list" }));',
        'strictEqual(runs.operation, "run.list");',
        "strictEqual(runs.runs.length, 0);",
      ].join("\n"),
    ],
    consumer,
  );

  runInherited("pnpm", ["--silent", "exec", "niceeval", "--help"], consumer);
  const actualVersion = run("pnpm", ["--silent", "exec", "niceeval", "--version"], consumer).trim();
  strictEqual(actualVersion, expectedVersion, `Expected niceeval --version "${expectedVersion}", got "${actualVersion}"`);
  runInherited("pnpm", ["--silent", "exec", "niceeval", "init"], consumer);

  for (const dir of ["agents", "evals", "experiments"]) {
    mkdirSync(join(consumer, dir), { recursive: true });
  }

  writeFileSync(
    join(consumer, "agents/verify.ts"),
    [
      'import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";',
      "export const verifyAgent = defineAgent({",
      '  name: "verify",',
      "  evidenceCoverage: completeEvidenceCoverage,",
      "  async send() {",
      '    return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] };',
      "  },",
      "});",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(consumer, "evals/verify.eval.ts"),
    [
      'import { defineEval } from "niceeval";',
      'import { isTrue } from "niceeval/expect";',
      "export default defineEval({",
      "  async test(t) {",
      '    t.check(true, isTrue("NiceEval can load an installed package"));',
      "  },",
      "});",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(consumer, "experiments/verify.ts"),
    [
      'import { defineExperiment } from "niceeval";',
      'import { verifyAgent } from "../agents/verify.ts";',
      'export default defineExperiment({ adapter: verifyAgent, evals: ["verify"] });',
      "",
    ].join("\n"),
  );

  runInherited("pnpm", ["--silent", "exec", "niceeval", "exp", "list", "--evals"], consumer);
  runInherited("pnpm", ["--silent", "exec", "niceeval", "exp", "verify", "--dry"], consumer);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
