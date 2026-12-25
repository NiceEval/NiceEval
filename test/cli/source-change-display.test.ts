// @feature docs/feature/inspection/cli.md#缺口的变化
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";

let cwd: string;
const output = { dry: "", dryJson: "", show: "", showJson: "" };

async function run(...args: string[]) {
  const result = await invokeCli(cwd, args);
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
}

beforeAll(async () => {
  cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-source-change-"));
  await Promise.all(["evals", "experiments"].map((dir) => mkdir(join(cwd, dir))));
  await writeFile(join(cwd, "niceeval.config.ts"), "export default {};");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(
    join(cwd, "experiments", "read.ts"),
    `import { defineExperiment } from "niceeval";
import { defineAgent, completeEvidenceCoverage } from "niceeval/adapter";
const adapter = defineAgent({ name: "reader", evidenceCoverage: completeEvidenceCoverage,
  send: async () => ({ status: "completed", events: [] }) });
export default defineExperiment({ adapter, evals: "*" });`,
  );
  for (const id of ["one", "two"])
    await writeFile(
      join(cwd, "evals", `${id}.eval.ts`),
      `import { defineScoreEval } from "niceeval";
import { points } from "../support.ts";
export default defineScoreEval({ test(t) { t.score(points); } });`,
    );
  // Each Eval records a different earlier hash of the same file.
  const edit = (points: number) => writeFile(join(cwd, "support.ts"), `export const points = ${points};`);
  await edit(1);
  await run("exp", "read", "one", "--json");
  await edit(2);
  await run("exp", "read", "two", "--json");
  await edit(3);
  output.dry = await run("exp", "read", "--dry");
  output.dryJson = await run("exp", "read", "--dry", "--json");
  output.show = await run("show", "exp:read");
  output.showJson = await run("show", "--json");
}, 60_000);

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

test("exp --dry names a changed source file without its hashes", () => {
  expect(output.dry).toContain("source:support.ts changed");
  expect(output.dry).not.toMatch(/source:support\.ts changed \(|→/u);
});

test("show names a changed source file once when only the recorded hashes differ", () => {
  expect(output.show).toMatch(/Changed {2}source:support\.ts · all 2 attempts/u);
  expect(output.show.match(/Changed {2}source:support\.ts/gu)).toHaveLength(1);
  expect(output.show).not.toContain("→");
});

test("JSON keeps both content hashes of a changed source file", () => {
  for (const json of [output.dryJson, output.showJson]) {
    const delta = /\{[^{}]*"selector":\s*"source:support\.ts"[^{}]*\}/u.exec(json)?.[0];
    expect(JSON.parse(delta ?? "{}")).toMatchObject({
      kind: "changed",
      from: expect.stringMatching(/^[a-f0-9]{12}$/u),
      to: expect.stringMatching(/^[a-f0-9]{12}$/u),
    });
  }
});
