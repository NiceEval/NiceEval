import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { completeEvidenceCoverage, noopAgent } from "../../packages/niceeval/src/agents/index.ts";
import { decodeExpTerminalEvent } from "../../packages/niceeval/src/experiment/host/cli/output-protocol.ts";
import { withInspectionReader } from "../../packages/niceeval/src/inspection/host.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_BIN = join(REPO_ROOT, "packages/niceeval/bin/niceeval.js");

describe("noopAgent option validation and contract", () => {
  test("rejects non-plain objects, unknown keys, accessors, invalid name, kind, and reply", () => {
    expect(() => noopAgent(null as never)).toThrow(TypeError);
    expect(() => noopAgent("noop" as never)).toThrow(TypeError);
    expect(() => noopAgent(42 as never)).toThrow(TypeError);
    expect(() => noopAgent([] as never)).toThrow(TypeError);
    expect(() => noopAgent(new Date() as never)).toThrow(TypeError);
    expect(() => noopAgent(new Map() as never)).toThrow(TypeError);

    class CustomOptions {
      name = "custom";
    }
    expect(() => noopAgent(new CustomOptions() as never)).toThrow(TypeError);

    expect(() => noopAgent({ extra: true } as never)).toThrow(TypeError);
    expect(() => noopAgent({ [Symbol("extra")]: 1 } as never)).toThrow(TypeError);

    let getterCalled = false;
    const withGetter = Object.defineProperty({}, "name", {
      enumerable: true,
      get() {
        getterCalled = true;
        return "lazy";
      },
    });
    expect(() => noopAgent(withGetter as never)).toThrow(TypeError);
    expect(getterCalled).toBe(false);

    expect(() => noopAgent({ name: "" })).toThrow(TypeError);
    expect(() => noopAgent({ name: "   " })).toThrow(TypeError);
    expect(() => noopAgent({ name: 123 as never })).toThrow(TypeError);

    expect(() => noopAgent({ kind: "remote" as never })).toThrow(TypeError);
    expect(() => noopAgent({ kind: "" as never })).toThrow(TypeError);
    expect(() => noopAgent({ kind: 0 as never })).toThrow(TypeError);

    expect(() => noopAgent({ reply: 123 as never })).toThrow(TypeError);
    expect(() => noopAgent({ reply: null as never })).toThrow(TypeError);
  });

  test("returns SandboxAgent by default and DirectAgent when kind is direct, with complete evidenceCoverage", async () => {
    const defaultSandbox = noopAgent();
    expect(defaultSandbox.kind).toBe("sandbox");
    expect(defaultSandbox.name).toBe("noop");
    expect(defaultSandbox.evidenceCoverage).toBe(completeEvidenceCoverage);
    expect(defaultSandbox.before).toBeUndefined();
    expect(defaultSandbox.after).toBeUndefined();
    expect(defaultSandbox.sandbox).toBeUndefined();
    expect(defaultSandbox.install).toHaveLength(1);
    expect(defaultSandbox.install[0]?.identity).toEqual({ agent: "noop", version: "1", revision: "1" });

    const nullProtoOptions = Object.assign(Object.create(null), {
      name: "null-proto-noop",
      kind: "direct" as const,
      reply: "fixed reply",
    });
    const direct = noopAgent(nullProtoOptions);
    expect(direct.kind).toBe("direct");
    expect(direct.name).toBe("null-proto-noop");
    expect(direct.evidenceCoverage).toBe(completeEvidenceCoverage);
    expect(direct.before).toBeUndefined();
    expect(direct.after).toBeUndefined();

    const firstTurn = await direct.send({ text: "hello" }, {} as never);
    const secondTurn = await direct.send({ text: "second" }, {} as never);
    expect(firstTurn).toEqual({
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "fixed reply" }],
    });
    expect(firstTurn.usage).toBeUndefined();
    expect(firstTurn.events).not.toBe(secondTurn.events);

    const emptyTurn = await defaultSandbox.send({ text: "hello" }, {} as never);
    expect(emptyTurn).toEqual({
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "" }],
    });
  });
});

describe("noopAgent end-to-end zero-op probe in Pass and Score Evals", () => {
  let cwd: string;

  function cli(argv: string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
    return new Promise((done) => {
      execFile(
        process.execPath,
        ["--conditions=niceeval-source", CLI_BIN, ...argv],
        {
          cwd,
          env: { ...process.env, NO_COLOR: "1", HOME: join(cwd, "home") },
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          done({ code, out: stdout, err: stderr });
        },
      );
    });
  }

  function receiptRunId(ndjson: string): string {
    const lines = ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    const receipt = decodeExpTerminalEvent(lines.at(-1));
    expect(receipt.receipt.createdRunIds).toHaveLength(1);
    return receipt.receipt.createdRunIds[0]!;
  }

  beforeAll(async () => {
    cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-noop-agent-"));
    await Promise.all([
      mkdir(join(cwd, "evals"), { recursive: true }),
      mkdir(join(cwd, "experiments"), { recursive: true }),
      mkdir(join(cwd, "sandboxes"), { recursive: true }),
      mkdir(join(cwd, "node_modules"), { recursive: true }),
      mkdir(join(cwd, "home"), { recursive: true }),
    ]);

    await symlink(
      dirname(fileURLToPath(import.meta.resolve("effect/package.json"))),
      join(cwd, "node_modules", "effect"),
      "dir",
    );

    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "noop-agent-fixture", private: true, type: "module" }),
    );
    await writeFile(join(cwd, "niceeval.config.ts"), `export default {};\n`);

    await writeFile(
      join(cwd, "sandboxes", "local-host.ts"),
      [
        `import { execFile } from "node:child_process";`,
        `import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";`,
        `import { tmpdir } from "node:os";`,
        `import { dirname, isAbsolute, join, resolve } from "node:path";`,
        `import { Effect } from "effect";`,
        `import {`,
        `  CustomSandboxMaterializationError,`,
        `  defineSandbox,`,
        `  type CommandOptions,`,
        `  type SandboxTargetPlatform,`,
        `} from "niceeval/sandbox";`,
        ``,
        `function hostPlatform(): SandboxTargetPlatform {`,
        `  if (process.platform === "darwin") return { _tag: "Darwin", os: "darwin", arch: process.arch };`,
        `  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };`,
        `  return {`,
        `    _tag: "Linux",`,
        `    os: "linux",`,
        `    arch: process.arch,`,
        `    libc: report.header?.glibcVersionRuntime === undefined ? "musl" : "gnu",`,
        `  };`,
        `}`,
        ``,
        `async function createLocalSandbox() {`,
        `  const root = await mkdtemp(join(tmpdir(), "niceeval-noop-sandbox-"));`,
        `  const workdir = join(root, "workspace");`,
        `  const privateTmp = join(root, "tmp");`,
        `  await Promise.all([mkdir(workdir), mkdir(privateTmp)]);`,
        `  await writeFile(join(workdir, "baseline.txt"), "unchanged\\n");`,
        `  const map = (value: string) => value.replaceAll("/tmp/.niceeval-ledger", join(privateTmp, ".niceeval-ledger"));`,
        `  const at = (path: string) => (isAbsolute(map(path)) ? map(path) : resolve(workdir, map(path)));`,
        `  const run = (command: string, args: readonly string[] = [], options: CommandOptions = {}) =>`,
        `    new Promise<{ stdout: string; stderr: string; exitCode: number }>((done) => {`,
        `      execFile(`,
        `        map(command),`,
        `        args.map(map),`,
        `        {`,
        `          cwd: at(options.cwd ?? workdir),`,
        `          env: {`,
        `            PATH: process.env.PATH,`,
        `            HOME: root,`,
        `            TMPDIR: privateTmp,`,
        `            LANG: "C.UTF-8",`,
        `            ...Object.fromEntries(`,
        `              Object.entries(options.env ?? {}).flatMap(([key, value]) =>`,
        `                value === undefined ? [] : [[key, map(value)]],`,
        `              ),`,
        `            ),`,
        `          },`,
        `          maxBuffer: 16 * 1024 * 1024,`,
        `        },`,
        `        (error, stdout, stderr) =>`,
        `          done({ stdout, stderr, exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0 }),`,
        `      );`,
        `    });`,
        `  const writeBytes = async (path: string, bytes: Uint8Array) => {`,
        `    await mkdir(dirname(at(path)), { recursive: true });`,
        `    await writeFile(at(path), bytes);`,
        `  };`,
        `  return {`,
        `    sandboxId: \`noop-host-\${root.split("/").at(-1)}\`,`,
        `    workdir,`,
        `    otlpHost: "localhost",`,
        `    runCommand: run,`,
        `    runShell: (script: string, options?: CommandOptions) => run("bash", ["-c", script], options),`,
        `    readText: (path: string) => readFile(at(path), "utf8"),`,
        `    writeText: (path: string, text: string) => writeBytes(path, Buffer.from(text, "utf8")),`,
        `    readBytes: (path: string) => readFile(at(path)),`,
        `    writeBytes,`,
        `    pathExists: (path: string) => access(at(path)).then(() => true, () => false),`,
        `    uploadFile: async (source: string, target: string) => writeBytes(target, await readFile(source)),`,
        `    uploadDirectory: (source: string, target?: string) => cp(source, at(target ?? "."), { recursive: true }),`,
        `    downloadFile: async (source: string, target: string | URL) => {`,
        `      await mkdir(dirname(String(target)), { recursive: true });`,
        `      await writeFile(target, await readFile(at(source)));`,
        `    },`,
        `    downloadDirectory: (source: string, target: string) => cp(at(source), target, { recursive: true }),`,
        `    stop: async () => {`,
        `      await rm(root, { recursive: true, force: true });`,
        `    },`,
        `  };`,
        `}`,
        ``,
        `export default defineSandbox({`,
        `  name: "noop-local-host",`,
        `  targetPlatform: hostPlatform(),`,
        `  exclusive: true,`,
        `  create: () =>`,
        `    Effect.tryPromise({`,
        `      try: createLocalSandbox,`,
        `      catch: (cause) =>`,
        `        new CustomSandboxMaterializationError({ code: "noop-sandbox-failed", message: String(cause), cause }),`,
        `    }),`,
        `});`,
        ``,
      ].join("\n"),
    );

    // Direct Pass Evals: one tautological (free pass), one discriminative (requires answer).
    await writeFile(
      join(cwd, "evals", "direct-tautology.eval.ts"),
      [
        `import { defineEval } from "niceeval";`,
        `import { equals } from "niceeval/expect";`,
        `export default defineEval({`,
        `  async test(t) {`,
        `    const turn = await t.send("Solve the problem");`,
        `    turn.succeeded();`,
        `    t.usedNoTools();`,
        `    t.check(turn.reply, equals(""));`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "evals", "direct-real.eval.ts"),
      [
        `import { defineEval } from "niceeval";`,
        `import { includes } from "niceeval/expect";`,
        `export default defineEval({`,
        `  async test(t) {`,
        `    const turn = await t.send("Return the secret code");`,
        `    t.check(turn.reply, includes("ANSWER-42"));`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    // Direct Score Eval: exposes free baseline points awarded for zero work.
    await writeFile(
      join(cwd, "evals", "direct-leaky-score.eval.ts"),
      [
        `import { defineScoreEval } from "niceeval";`,
        `import { includes } from "niceeval/expect";`,
        `export default defineScoreEval({`,
        `  async test(t) {`,
        `    const turn = await t.send("Solve the problem");`,
        `    turn.succeeded().score(3);`,
        `    t.check(turn.reply, includes("SOLVED")).score(7);`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    // Sandbox Score Eval: proves 0 tools, empty reply, zero file changes, and catches tautological baseline file check.
    await writeFile(
      join(cwd, "evals", "sandbox-probe.eval.ts"),
      [
        `import { defineScoreEval } from "niceeval";`,
        `import { equals, includes } from "niceeval/expect";`,
        `import localHost from "../sandboxes/local-host.ts";`,
        `export default defineScoreEval({`,
        `  sandbox: localHost,`,
        `  async test(t) {`,
        `    const turn = await t.send("Edit baseline.txt and create solution.txt");`,
        `    t.usedNoTools().recordOnly();`,
        `    t.check(turn.reply, equals("")).recordOnly();`,
        `    t.sandbox.noChanges().recordOnly();`,
        `    // Tautological check: baseline.txt already exists before the agent runs.`,
        `    t.check(await t.sandbox.readText("baseline.txt"), includes("unchanged")).score(4);`,
        `    // Discriminative check: requires the agent to edit the workspace.`,
        `    t.sandbox.fileChanged("solution.txt").score(6);`,
        `  },`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "experiments", "direct-pass.ts"),
      [
        `import { defineExperiment } from "niceeval";`,
        `import { noopAgent } from "niceeval/adapter";`,
        `export default defineExperiment({`,
        `  adapter: noopAgent({ kind: "direct" }),`,
        `  evals: ["direct-tautology", "direct-real"],`,
        `  attempts: 1,`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "experiments", "direct-score.ts"),
      [
        `import { defineExperiment } from "niceeval";`,
        `import { noopAgent } from "niceeval/adapter";`,
        `export default defineExperiment({`,
        `  adapter: noopAgent({ kind: "direct" }),`,
        `  evals: ["direct-leaky-score"],`,
        `  attempts: 1,`,
        `});`,
        ``,
      ].join("\n"),
    );

    await writeFile(
      join(cwd, "experiments", "sandbox-score.ts"),
      [
        `import { defineExperiment } from "niceeval";`,
        `import { noopAgent } from "niceeval/adapter";`,
        `export default defineExperiment({`,
        `  adapter: noopAgent(),`,
        `  evals: ["sandbox-probe"],`,
        `  attempts: 1,`,
        `});`,
        ``,
      ].join("\n"),
    );
  });

  afterAll(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  test("direct noopAgent exposes tautological Pass and leaky Score Evals with 0 tools and empty reply", async () => {
    const passRun = await cli(["exp", "direct-pass", "--json"]);
    // direct-real fails, so exit code is non-zero.
    expect(passRun.code, passRun.err + passRun.out).toBe(1);
    const passRunId = receiptRunId(passRun.out);

    const scoreRun = await cli(["exp", "direct-score", "--json"]);
    expect(scoreRun.code, scoreRun.err + scoreRun.out).toBe(0);
    const scoreRunId = receiptRunId(scoreRun.out);

    await withInspectionReader({ cwd }, async (reader) => {
      const passSnapshot = await reader.readRunSnapshot(passRunId);
      const verdictsByEval = new Map(passSnapshot.cells.map((cell) => [cell.evalId, cell.verdict]));
      expect(verdictsByEval.get("direct-tautology")).toBe("passed");
      expect(verdictsByEval.get("direct-real")).toBe("failed");

      const scoreSnapshot = await reader.readRunSnapshot(scoreRunId);
      const scoreCell = scoreSnapshot.cells[0]!;
      expect(scoreCell.evalId).toBe("direct-leaky-score");
      expect(scoreCell.verdict).toBe("scored");
      expect(scoreCell.scoreEarned).toBe(3);
      expect(scoreCell.scoreMax).toBe(10);
    });
  }, 30_000);

  test("sandbox noopAgent runs with 0 tools, empty reply, zero workspace changes, and exposes 0-op baseline points", async () => {
    const run = await cli(["exp", "sandbox-score", "--json"]);
    expect(run.code, run.err + run.out).toBe(0);
    const runId = receiptRunId(run.out);

    await withInspectionReader({ cwd }, async (reader) => {
      const snapshot = await reader.readRunSnapshot(runId);
      const cell = snapshot.cells[0]!;
      expect(cell.evalId).toBe("sandbox-probe");
      expect(cell.verdict).toBe("scored");
      // 4 points leaked by baseline file check; 0 points for fileChanged("solution.txt").
      expect(cell.scoreEarned).toBe(4);
      expect(cell.scoreMax).toBe(10);
      expect(cell.diffFileCount).toBe(0);

      const attempt = await reader.readAttemptDetail(cell.locator!);
      // The three recordOnly checks (usedNoTools, empty reply, sandbox.noChanges) all matched.
      const recordOnly = attempt.assertions.filter((entry) => entry.points === null);
      expect(recordOnly).toHaveLength(3);
      expect(recordOnly.map((entry) => entry.result)).toEqual(["matched", "matched", "matched"]);
      // The two scored checks show 4 leaked points and 0 earned on the real file-change check.
      const scored = attempt.assertions.filter((entry) => entry.points !== null);
      expect(scored.map((entry) => ({ points: entry.points, earned: entry.earned, result: entry.result }))).toEqual([
        { points: 4, earned: 4, result: "matched" },
        { points: 6, earned: 0, result: "mismatched" },
      ]);
    });
  }, 30_000);
});
