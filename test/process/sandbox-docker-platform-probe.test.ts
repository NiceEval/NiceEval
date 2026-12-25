// 跨进程保证：外部程序与 Provider——Docker 无响应时，真实 CLI 在有界时间内说明原因，仍能读取已有结果，不留下探测进程
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));

// The descendant keeps stdout open, like a Docker CLI wrapper whose real client is stuck.
const UNRESPONSIVE = `sleep 45 &\necho $! >> "$PROBE_LOG.descendant"\nwait`;
const DAEMON_ERROR = `echo "Cannot connect to the Docker daemon" >&2\nexit 1`;

let root: string;

async function runWithDocker(name: string, script: string | undefined, args: string[], platform?: string) {
  const bin = join(root, name);
  const log = join(root, `${name}.log`);
  await mkdir(bin);
  if (script !== undefined) {
    await writeFile(join(bin, "docker"), `#!/bin/sh\necho "$$ $*" >> "$PROBE_LOG"\n${script}\n`);
    await chmod(join(bin, "docker"), 0o755);
  }
  const result = await execa(process.execPath, [...process.execArgv, cli, ...args], {
    cwd: join(root, "project"),
    env: {
      // Linux hosts can have a real Docker in /usr/bin, so a missing CLI gets no system directories.
      PATH: script === undefined ? bin : `${bin}:/usr/bin:/bin`,
      HOME: join(root, "home"),
      NICEEVAL_HOME: join(root, "home", name),
      NO_COLOR: "1",
      PROBE_LOG: log,
      DOCKER_DEFAULT_PLATFORM: platform ?? "",
    },
    reject: false,
    timeout: 35_000,
    killSignal: "SIGKILL",
  });
  const calls = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const descendants = (await readFile(`${log}.descendant`, "utf8").catch(() => "")).split("\n").filter(Boolean);
  for (const pid of descendants) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return { ...result, output: `${result.stdout}\n${result.stderr}`, calls };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "niceeval-docker-probe-"));
  const project = join(root, "project");
  await Promise.all(["evals", "experiments"].map((directory) => mkdir(join(project, directory), { recursive: true })));
  await mkdir(join(root, "home"));
  const experiment = `import { defineExperiment } from "niceeval";
import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
import { dockerSandbox, shell } from "niceeval/sandbox";

const name = "platform-fixture";
export default defineExperiment({
  adapter: defineSandboxAgent({
    name,
    evidenceCoverage: completeEvidenceCoverage,
    install: { identity: { agent: name, version: "1", revision: "1" }, probe: shell("true") },
    send: async () => ({ status: "completed", events: [] }),
  }),
  sandbox: dockerSandbox({ source: { type: "image", image: "fixture@sha256:${"a".repeat(64)}" } }),
  evals: "*",
});`;
  const recorded = `import { defineExperiment } from "niceeval";
import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

export default defineExperiment({
  adapter: defineAgent({
    name: "recorded-fixture",
    behaviorRevision: "1",
    evidenceCoverage: completeEvidenceCoverage,
    send: async () => ({ status: "completed", events: [] }),
  }),
  evals: "*",
});`;
  await Promise.all([
    writeFile(join(project, "package.json"), JSON.stringify({ type: "module" })),
    writeFile(join(project, "niceeval.config.ts"), 'import { defineConfig } from "niceeval";\nexport default defineConfig({});\n'),
    // Several pairs prove that one unanswered probe is not paid once per planned pair.
    ...["one", "two", "three"].map((id) =>
      writeFile(join(project, `evals/${id}.eval.ts`), 'import { defineEval } from "niceeval";\nexport default defineEval({ test() {} });\n'),
    ),
    ...["platform", "direct"].map((id) => writeFile(join(project, `experiments/${id}.ts`), recorded)),
  ]);
  // The history comes from a declaration that needs no Docker; the same Experiment then moves to a Docker Sandbox.
  for (const id of ["platform", "direct"]) {
    const run = await runWithDocker(`record-${id}`, UNRESPONSIVE, ["exp", id]);
    if (run.exitCode !== 0) throw new Error(`Could not record ${id}: ${run.output}`);
  }
  await writeFile(join(project, "experiments/platform.ts"), experiment);
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Docker build platform", () => {
  type Run = Awaited<ReturnType<typeof runWithDocker>>;
  let unanswered: Record<"show" | "dry" | "experiment" | "json", Run>;
  let platformRunId: string;
  let exactReads: Record<"runs" | "run" | "record" | "locator", Run>;
  let daemonError: Run;
  let missingCli: Run;
  let pinned: Run;
  let healthy: Run;

  beforeAll(async () => {
    const dry = ["exp", "platform", "--dry"];
    const [hangShow, hangDry, hangExperiment, hangJson, hangRuns, ...others] = await Promise.all([
      runWithDocker("hang-show", UNRESPONSIVE, ["show"]),
      runWithDocker("hang-dry", UNRESPONSIVE, dry),
      runWithDocker("hang-experiment", UNRESPONSIVE, ["show", "exp:platform"]),
      runWithDocker("hang-json", UNRESPONSIVE, ["show", "exp:platform", "--json"]),
      runWithDocker("hang-runs", UNRESPONSIVE, ["show", "runs", "--json"]),
      runWithDocker("daemon-error", DAEMON_ERROR, dry),
      runWithDocker("missing-cli", undefined, dry),
      runWithDocker("pinned", UNRESPONSIVE, ["show"], "linux/amd64"),
      runWithDocker("healthy", "echo linux/arm64", dry),
    ]);
    unanswered = { show: hangShow, dry: hangDry, experiment: hangExperiment, json: hangJson };
    platformRunId = (JSON.parse(hangRuns.stdout) as { runs: { runId: string; experimentId: string }[] }).runs.find(
      (run) => run.experimentId === "platform",
    )!.runId;
    const [run, record] = await Promise.all([
      runWithDocker("hang-run", UNRESPONSIVE, ["show", `run:${platformRunId}`]),
      runWithDocker("hang-record", UNRESPONSIVE, ["show", "--record", ".niceeval/record-4.sqlite"]),
    ]);
    const locator = await runWithDocker("hang-locator", UNRESPONSIVE, ["show", /@\w+/u.exec(run.stdout)![0]]);
    exactReads = { runs: hangRuns, run, record, locator };
    [daemonError, missingCli, pinned, healthy] = others as [Run, Run, Run, Run];
  }, 40_000);

  // @feature docs/feature/sandbox/README.md#docker-build-platform
  test.each(["show", "dry"] as const)("%s ends with the cause when Docker never answers", (name) => {
    const result = unanswered[name];
    expect(result.timedOut, result.output).toBe(false);
    if (name === "show") expect(result.exitCode, result.output).toBe(0);
    else expect(result.exitCode, result.output).not.toBe(0);
    expect(result.output).toContain("Docker did not respond within");
    expect(result.output).toContain("DOCKER_DEFAULT_PLATFORM");
    expect(result.calls).toHaveLength(1);
    expect(processExists(Number(result.calls[0]!.split(" ")[0]))).toBe(false);
  });

  // @feature docs/feature/inspection/cli.md#当前-results
  test("show keeps recorded results readable and other Experiments current while Docker never answers", () => {
    const { output } = unanswered.show;
    expect(output).toMatch(/Up to date\s+3\/6/u);
    expect(output).toMatch(/Cannot tell\s+3/u);
    // The latest recorded results stay reachable, and no command that needs Docker is suggested.
    for (const id of ["one", "two", "three"]) expect(output).toMatch(new RegExp(`${id}\\s+@\\w+\\s+passed`, "u"));
    expect(output).not.toContain("niceeval exp platform");
    expect(output).toContain("Cannot tell if it still applies");
    expect(output).not.toContain("Need a run");
    expect(output).not.toContain("Needs rerun");
    expect(output.split("Docker did not respond within")).toHaveLength(2);
  });

  // @feature docs/feature/inspection/cli.md#当前-results
  test("show exp:<id> keeps the recorded plan and explains why its results are undetermined", () => {
    const { output, exitCode } = unanswered.experiment;
    expect(exitCode, output).toBe(0);
    expect(output).toMatch(/Observed\s+3\/3/u);
    expect(output).toContain("platform  3 cannot tell");
    expect(output).not.toContain("Need a run");
    expect(output.split("Docker did not respond within")).toHaveLength(2);
    // JSON names the Runs that the recorded results came from.
    const document = JSON.parse(unanswered.json.stdout.split("\n")[0]!) as { selection: { selectedRunIds: string[] } };
    expect(document.selection.selectedRunIds).toEqual([platformRunId]);
  });

  // @feature docs/feature/inspection/cli.md#当前-results
  test.each(["runs", "run", "record", "locator"] as const)("reading recorded %s never asks Docker", (name) => {
    const read = exactReads[name];
    expect(read.exitCode, read.output).toBe(0);
    expect(read.calls).toEqual([]);
    expect(read.output).toContain("platform");
  });

  // @feature docs/feature/sandbox/README.md#docker-build-platform
  test("a failed or missing Docker is not replaced by the host platform", () => {
    for (const [result, cause] of [
      [daemonError, "Cannot connect to the Docker daemon"],
      [missingCli, "ENOENT"],
    ] as const) {
      expect(result.exitCode, result.output).not.toBe(0);
      expect(result.output).toContain("Cannot determine the Docker build platform");
      expect(result.output).toContain(cause);
    }
  });

  // @feature docs/feature/sandbox/README.md#docker-build-platform
  test("an explicit platform needs no Docker response", () => {
    expect(pinned.exitCode, pinned.output).toBe(0);
    expect(pinned.calls).toEqual([]);
  });

  // @feature docs/feature/sandbox/README.md#docker-build-platform
  test("a daemon answer completes planning", () => {
    expect(healthy.exitCode, healthy.output).toBe(0);
  });
});
