import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

type CliResult = Awaited<ReturnType<typeof invokeCli>>;

const refusals = [
  { options: ["--to", "changed", "--json"], reason: /"reason":"rename-identity-mismatch"/u },
  { options: ["--to", "runs"], reason: /niceeval exp accept --run without --to/u },
  { options: ["--to", "moved", "--confirm-source", "x"], reason: /--confirm-source does not apply/u },
  { options: ["--json"], reason: /supports --json only for --run with --to/u },
];

let cwd: string;
let runId: string;
let refused: CliResult[];
let samePreview: CliResult;
let movedPreview: CliResult;
let accepted: CliResult;
let shown: CliResult;
const runs = { before: 0, afterPreviews: 0, afterAccept: 0 };

async function listRuns(): Promise<{ runId: string }[]> {
  const listed = await invokeCli(cwd, ["run", "list", "--json"]);
  expect(listed.code, listed.stderr).toBe(0);
  return (JSON.parse(listed.stdout) as { runs: { runId: string }[] }).runs;
}

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-accept-whole-run-", { held: false });
  const experiment = (fields: string) =>
    `import { defineExperiment } from "niceeval";
     import adapter from "../adapter.ts";
     export default defineExperiment({ adapter, evals: ["first"], attempts: 1${fields} });`;
  await writeFile(join(cwd, "experiments", "moved.ts"), experiment(""));
  await writeFile(join(cwd, "experiments", "changed.ts"), experiment(", flags: { phase: 2 }"));
  const started = await invokeCli(cwd, ["exp", "runs", "--rerun=all", "--json"]);
  expect(started.code, started.stderr).toBe(0);
  const listed = await listRuns();
  runId = listed[0]!.runId;
  runs.before = listed.length;

  const accept = (...options: string[]) => invokeCli(cwd, ["exp", "accept", "--run", runId, ...options]);
  refused = [];
  for (const { options } of refusals) refused.push(await accept(...options));
  samePreview = await accept("--dry");
  movedPreview = await accept("--to", "moved", "--dry");
  runs.afterPreviews = (await listRuns()).length;

  accepted = await accept("--to", "moved", "--json");
  expect(accepted.code, accepted.stdout + accepted.stderr).toBe(0);
  runs.afterAccept = (await listRuns()).length;
  const receipt = JSON.parse(accepted.stdout) as { runId: string };
  shown = await invokeCli(cwd, ["show", `run:${receipt.runId}`, "--json"]);
}, 60_000);

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/experiments/README.md#exact-adoption
test("accepting a whole Run into another Experiment keeps the rename checks", () => {
  for (const [index, { options, reason }] of refusals.entries()) {
    const result = refused[index]!;
    expect(result.code, options.join(" ")).toBe(1);
    expect(result.stdout + result.stderr).toMatch(reason);
  }
});

// @feature docs/feature/experiments/README.md#exact-adoption
test("every whole-Run preview ends with the command that applies it and publishes nothing", () => {
  expect(samePreview.code, samePreview.stderr).toBe(0);
  expect(samePreview.stdout).toContain(`niceeval exp accept --run ${runId}`);
  expect(movedPreview.code, movedPreview.stderr).toBe(0);
  expect(movedPreview.stdout).toContain(`niceeval exp accept --run ${runId} --to moved\n`);
  expect(runs.afterPreviews).toBe(runs.before);
});

// @feature docs/feature/experiments/README.md#exact-adoption
test("the accepted Run references the source Run", () => {
  expect(JSON.parse(accepted.stdout)).toMatchObject({
    status: "done",
    sourceRunId: runId,
    oldId: "runs",
    newId: "moved",
    migrated: [{ evalId: "first" }],
  });
  expect(runs.afterAccept).toBe(runs.before + 1);
  const { members } = (JSON.parse(shown.stdout) as { run: { members: unknown[] } }).run;
  expect(members).toEqual([
    expect.objectContaining({ action: "accepted", attempt: expect.objectContaining({ originRunId: runId }) }),
  ]);
});
