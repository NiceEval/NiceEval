import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { decodeExpPlanDocument } from "niceeval/experiment/host";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

let root: string;

async function invoke(cwd: string, ...argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runCliInProcess({ cwd, argv, env: { NO_COLOR: "1" }, stdin: Readable.from([]), stdout, stderr });
  return { code, stdout: stdout.read()?.toString() ?? "", stderr: stderr.read()?.toString() ?? "" };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "niceeval-root-symlink-")));
  const project = join(root, "physical");
  await Promise.all(["evals", "experiments"].map((dir) => mkdir(join(project, dir), { recursive: true })));
  await symlink(project, join(root, "linked"));
  await Promise.all([
    writeFile(join(project, "package.json"), JSON.stringify({ type: "module" })),
    writeFile(join(project, "eval.txt"), "eval"),
    writeFile(join(project, "experiment.txt"), "experiment"),
    writeFile(join(project, "config.txt"), "config"),
    writeFile(
      join(project, "niceeval.config.ts"),
      `
      import { loadText } from "niceeval/loaders";
      const name = "config.txt";
      await loadText(name);
      export default {};
    `,
    ),
    writeFile(
      join(project, "adapter.ts"),
      `
      import { defineAdapter } from "niceeval/adapter";
      import { equals } from "niceeval/expect";
      export default defineAdapter({
        name: "root-fixture", behaviorRevision: "1", create: () => ({}),
        assertions: ({ check }) => ({ ready: () => check(1, equals(1)) }),
      });
    `,
    ),
    writeFile(
      join(project, "evals", "root.eval.ts"),
      `
      import adapter from "../adapter.ts";
      import { loadText } from "niceeval/loaders";
      const name = "eval.txt";
      const input = await loadText(name);
      export default adapter.defineEval({ test(t) { if (input) t.ready(); } });
    `,
    ),
    writeFile(
      join(project, "experiments", "root.ts"),
      `
      import { defineExperiment } from "niceeval";
      import { loadText } from "niceeval/loaders";
      import adapter from "../adapter.ts";
      const name = "experiment.txt";
      await loadText(name);
      export default defineExperiment({ adapter, evals: ["root"], attempts: 1 });
    `,
    ),
  ]);
  const execution = await invoke(join(root, "linked"), "exp", "root", "--rerun", "all", "--json");
  expect(execution.code, execution.stderr + execution.stdout).toBe(0);
});

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

// @feature docs/feature/experiments/README.md#partial-reuse
test("a result recorded through a symlink to the project is reused through every path to it", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("physical", "linked"), async (spelling) => {
      const preview = await invoke(join(root, spelling), "exp", "root", "--dry", "--json");
      expect(preview.code, preview.stderr).toBe(0);
      const slot = decodeExpPlanDocument(JSON.parse(preview.stdout)).matrix[0]?.slots[0];
      expect(slot?.state, JSON.stringify(slot)).toBe("reused");
    }),
    { numRuns: 2, examples: [["physical"], ["linked"]] },
  );
});
