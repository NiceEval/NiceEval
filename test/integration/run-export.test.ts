import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { withInspectionReader } from "niceeval/inspection/host";
import { decodeRunDocument } from "niceeval/run";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";

async function runProjectExperiment(cwd: string, experimentSelector: string) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      config: { maxConcurrency: 1 },
      overrides: { rerun: "all" },
    }),
  );
  if (planned.status !== "ready") throw new Error(`Could not plan ${experimentSelector}: ${JSON.stringify(planned)}`);
  return Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
}

async function invokeCli(cwd: string, argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runCliInProcess({
    argv,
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

async function stagingDirsIn(directory: string): Promise<string[]> {
  const entries = await readdir(directory);
  return entries.filter((name) => name.startsWith(".niceeval-export-"));
}

describe("run export overwrite, atomicity, and guard rails", () => {
  let cwd = "";
  let studyRunId = "";
  let otherRunId = "";
  let seededOtherExportPath = "";

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-run-export-"));
    await mkdir(join(cwd, "evals"), { recursive: true });
    await mkdir(join(cwd, "experiments", "study"), { recursive: true });
    await mkdir(join(cwd, "experiments", "other"), { recursive: true });

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(join(cwd, ".env"), "EXPORT_TEST_API_KEY=secret-export-token-123456\n");

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export const echoAgent = defineAgent({
  name: "echo-agent",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    const text = "Reply for " + input.text + " using secret-export-token-123456";
    return {
      status: "completed",
      data: text,
      events: [{ type: "message", role: "assistant", text }],
    };
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "alpha.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("alpha");
    t.check(turn.reply, includes("alpha")).score(5).label("contains alpha");
  },
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "study", "alpha.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Study Alpha",
  adapter: echoAgent,
  model: "mock-v1",
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "other", "beta.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Other Beta",
  adapter: echoAgent,
  model: "mock-v0",
});
`,
    );

    studyRunId = (await runProjectExperiment(cwd, "study/alpha")).receipt.createdRunIds[0]!;
    otherRunId = (await runProjectExperiment(cwd, "other/beta")).receipt.createdRunIds[0]!;
    seededOtherExportPath = join(cwd, "seeded-other.sqlite");
    const seeded = await invokeCli(cwd, ["run", "export", "--experiment", "other", "--out", seededOtherExportPath, "--json"]);
    if (seeded.code !== 0) throw new Error(`Seed export failed: ${seeded.stderr}`);
  }, 60_000);

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("default export fails cleanly on an existing file without modifying it or leaving staging dirs", async () => {
    const outPath = join(cwd, "existing-default.sqlite");
    await writeFile(outPath, "sentinel-existing-content");

    const res = await invokeCli(cwd, ["run", "export", "--experiment", "study", "--public", "--out", outPath, "--json"]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Export output file already exists");
    expect(res.stderr).toContain("--overwrite");
    expect(await readFile(outPath, "utf8")).toBe("sentinel-existing-content");
    expect(await stagingDirsIn(dirname(outPath))).toEqual([]);
  });

  test("--overwrite atomically replaces an existing file, clears stale sidecars, redacts --public, and validates receipt", async () => {
    const outDir = join(cwd, "overwrite-case");
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, "published.sqlite");

    // Seed an existing portable export containing `other/beta` plus stale WAL/SHM sidecars.
    await writeFile(outPath, await readFile(seededOtherExportPath));
    await writeFile(`${outPath}-wal`, "stale-wal-bytes");
    await writeFile(`${outPath}-shm`, "stale-shm-bytes");

    // Overwrite with `--public --overwrite` selecting `study/alpha`.
    const second = await invokeCli(cwd, [
      "run",
      "export",
      "--experiment",
      "study",
      "--public",
      "--out",
      outPath,
      "--overwrite",
      "--json",
    ]);
    expect(second.code, second.stderr).toBe(0);
    expect(decodeRunDocument(JSON.parse(second.stdout))).toEqual({
      success: true,
      value: {
        operation: "run.export",
        outcome: "exported",
        runIds: [studyRunId],
        experimentIds: ["study/alpha"],
      },
    });

    // Staging dir and stale sidecars are gone.
    expect(await readdir(outDir)).toEqual(["published.sqlite"]);

    // Content was replaced and redacted.
    const rawBytes = await readFile(outPath, "latin1");
    expect(rawBytes).not.toContain("secret-export-token-123456");

    const runs = await withInspectionReader({ cwd, recordPath: outPath }, (reader) => reader.listRuns());
    expect(runs.map((run) => run.experimentId)).toEqual(["study/alpha"]);
    expect(runs.map((run) => run.runId)).toEqual([studyRunId]);
    expect(studyRunId).not.toBe(otherRunId);
  });

  test("failed --overwrite export preserves the existing target file and cleans up temp staging dir", async () => {
    const outDir = join(cwd, "failed-overwrite-case");
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, "keep-me.sqlite");
    await writeFile(outPath, "preserve-this-bytes");

    const res = await invokeCli(cwd, [
      "run",
      "export",
      "--run",
      "00000000-0000-0000-0000-000000000000",
      "--out",
      outPath,
      "--overwrite",
      "--json",
    ]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(await readFile(outPath, "utf8")).toBe("preserve-this-bytes");
    expect(await stagingDirsIn(outDir)).toEqual([]);
  });

  test("auto-creates missing parent directories for --out and rejects unsafe targets or missing --env-file", async () => {
    const nestedOut = join(cwd, "nested", "exports", "published.sqlite");
    const created = await invokeCli(cwd, ["run", "export", "--experiment", "study", "--out", nestedOut]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain(`Exported 1 Runs to ${nestedOut}.`);
    expect(await stagingDirsIn(dirname(nestedOut))).toEqual([]);

    // Reject directory target even with --overwrite.
    const dirTarget = join(cwd, "existing-dir");
    await mkdir(dirTarget, { recursive: true });
    const dirRes = await invokeCli(cwd, ["run", "export", "--experiment", "study", "--out", dirTarget, "--overwrite"]);
    expect(dirRes.code).toBe(1);
    expect(dirRes.stderr).toContain("Export output path is a directory");

    // Reject targeting the live project Record database (directly and via symlink), even with --overwrite.
    const liveDb = join(cwd, ".niceeval", "record-4.sqlite");
    const liveRes = await invokeCli(cwd, ["run", "export", "--experiment", "study", "--out", liveDb, "--overwrite"]);
    expect(liveRes.code).toBe(1);
    expect(liveRes.stderr).toContain("cannot use a result store name in the project .niceeval directory");

    const olderName = await invokeCli(cwd, ["run", "export", "--experiment", "study", "--out", join(cwd, ".niceeval", "record.sqlite"), "--overwrite", "--json"]);
    expect(olderName.code).toBe(1);
    expect(olderName.stderr).toContain("cannot use a result store name in the project .niceeval directory");

    const liveSymlink = join(cwd, "link-to-live.sqlite");
    await symlink(liveDb, liveSymlink);
    const symlinkRes = await invokeCli(cwd, [
      "run",
      "export",
      "--experiment",
      "study",
      "--out",
      liveSymlink,
      "--overwrite",
    ]);
    expect(symlinkRes.code).toBe(1);
    expect(symlinkRes.stderr).toContain("cannot use a result store name in the project .niceeval directory");

    // Fail closed when explicit --env-file does not exist.
    const missingEnvOut = join(cwd, "should-not-exist.sqlite");
    const missingEnvRes = await invokeCli(cwd, [
      "run",
      "export",
      "--experiment",
      "study",
      "--public",
      "--env-file",
      "does-not-exist.env",
      "--out",
      missingEnvOut,
    ]);
    expect(missingEnvRes.code).toBe(1);
    expect(missingEnvRes.stderr).toContain("Export env file does not exist");
  });
});
