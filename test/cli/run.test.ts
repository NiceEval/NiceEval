import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

// @use-case docs/feature/run/use-case/查看运行.md#list
test("run list rejects nonpositive limits before emitting a machine document", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ max: 0 }), async (limit) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await runCliInProcess({
        argv: ["run", "list", "--json", "--limit", String(limit)],
        cwd: process.cwd(),
        env: { NO_COLOR: "1" },
        stdin: Readable.from([]),
        stdout,
        stderr,
      });
      expect(code).toBe(1);
      expect(stdout.read()).toBeNull();
      expect(stderr.read()?.toString()).toContain("--limit");
    }),
    { numRuns: 12, examples: [[0]] },
  );
});

test("run help documents --overwrite for run export", async () => {
  for (const argv of [["run", "--help"], ["run", "export", "--help"]]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCliInProcess({
      argv,
      cwd: process.cwd(),
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(stderr.read()).toBeNull();
    expect(stdout.read()?.toString() ?? "").toContain(
      "niceeval run export [--run <run-id>...] [--experiment <id-prefix>...] --out <file> [--overwrite] [--public] [--env-file <file>] [--json]",
    );
  }
});

test("run rejects --overwrite on non-export actions and rejects empty --env-file", async () => {
  const cases: readonly { argv: string[]; expected: string }[] = [
    { argv: ["run", "list", "--overwrite"], expected: "--overwrite is not valid with niceeval run list." },
    { argv: ["run", "import", "record.sqlite", "--overwrite"], expected: "--overwrite is not valid with niceeval run import." },
    {
      argv: ["run", "export", "--experiment", "study", "--out", "out.sqlite", "--public", "--env-file", ""],
      expected: "--env-file requires a non-empty file path",
    },
  ];
  for (const item of cases) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCliInProcess({
      argv: item.argv,
      cwd: process.cwd(),
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout,
      stderr,
    });
    expect(code).toBe(1);
    expect(stdout.read()).toBeNull();
    expect(stderr.read()?.toString() ?? "").toContain(item.expected);
  }
});
