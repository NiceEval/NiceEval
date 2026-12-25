// `runs` is an object of `show` only. View must not open the Results overview in its place.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

let cwd: string;

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-view-address-", { held: false });
  const experiment = await invokeCli(cwd, ["exp", "runs", "--json"]);
  expect(experiment.code, experiment.stderr).toBe(0);
  // View takes no path, so a directory with this name changes nothing.
  await mkdir(join(cwd, "runs"));
}, 30_000);

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/insight/cli.md
test("view runs names the supported commands instead of opening the overview", async () => {
  const opened = await invokeCli(cwd, ["view", "runs", "--no-open", "--port", "0"]);
  expect(opened).toMatchObject({ code: 1, stdout: "" });
  expect(opened.stderr).toContain("niceeval view run:<run-id>");
  expect(opened.stderr).toContain("niceeval show runs");
});

// @feature docs/feature/inspection/cli.md
test("show runs does not suggest a View address that View rejects", async () => {
  const shown = await invokeCli(cwd, ["show", "runs"]);
  expect(shown.code, shown.stderr).toBe(0);
  expect(shown.stdout).toContain("  completed\n");
  expect(shown.stdout).not.toContain("niceeval view");
});
