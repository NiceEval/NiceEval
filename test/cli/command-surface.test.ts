// The daily surface is init / exp / show / compare / view. Every former command must stop before it
// runs anything and name its replacement, and a mistyped subcommand must never start a paid Run.
import { execFileSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

let cwd: string;
const smokeOnly = "smoke";

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-command-surface-", { held: false });
  await writeFile(
    join(cwd, "evals", "tagged.eval.ts"),
    `import adapter from "../adapter.ts";
     export default adapter.defineEval({ description: "tagged one", tags: [${JSON.stringify(smokeOnly)}], test(t) { t.ready(); } });`,
  );
  await writeFile(
    join(cwd, "experiments", "both.ts"),
    `import { defineExperiment } from "niceeval";
     import adapter from "../adapter.ts";
     export default defineExperiment({ adapter, evals: ["first", "tagged"], attempts: 1 });`,
  );
}, 30_000);

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function runCount(): Promise<number> {
  const listed = await invokeCli(cwd, ["run", "list", "--json"]);
  expect(listed.code, listed.stderr).toBe(0);
  return (JSON.parse(listed.stdout) as { runs: unknown[] }).runs.length;
}

/** Let a real shell split the suggested command, so quoting is judged by what the user would run. */
function suggestedArgv(stderr: string): string[] {
  const command = /\. Run: (niceeval [\s\S]*)\n$/u.exec(stderr)?.[1];
  if (command === undefined) throw new Error(`No suggested command in ${JSON.stringify(stderr)}`);
  return execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
}

// @feature docs/feature/experiments/cli/README.md
test("root help lists the five daily commands and names the maintenance commands on one line", async () => {
  const help = await invokeCli(cwd, ["--help"]);
  expect(help.code).toBe(0);
  const commands = [...help.stdout.matchAll(/^  niceeval ([a-z]+) /gmu)].map((match) => match[1]);
  expect(commands).toEqual(["init", "exp", "show", "compare", "view"]);
  expect(help.stdout.trimEnd().split("\n").at(-1)).toBe(
    "Maintenance: run, sandbox, docker. Run `niceeval <command> --help` for usage.",
  );
  expect(help.stdout).not.toMatch(/recover-shared-state|owner-token/u);
});

// @feature docs/feature/experiments/cli/README.md
test("a mistyped exp subcommand matches no Experiment and starts nothing", async () => {
  const before = await runCount();
  const verbs = ["list", "status", "accept", "recover"] as const;
  const typo = fc
    .tuple(fc.constantFrom(...verbs), fc.nat(), fc.constantFrom("drop", "swap", "double"))
    .map(([verb, position, edit]) => {
      const at = position % (verb.length - 1);
      if (edit === "drop") return verb.slice(0, at) + verb.slice(at + 1);
      if (edit === "swap") return verb.slice(0, at) + verb[at + 1]! + verb[at]! + verb.slice(at + 2);
      return verb.slice(0, at) + verb[at]! + verb.slice(at);
    })
    .filter((word) => !(verbs as readonly string[]).includes(word));
  await fc.assert(
    fc.asyncProperty(typo, async (word) => {
      const result = await invokeCli(cwd, ["exp", word]);
      expect(result).toMatchObject({ code: 2, stdout: "" });
      expect(result.stderr).toContain(`No experiment matched: ${word}.`);
      expect(await runCount()).toBe(before);
    }),
    { numRuns: 6, examples: [["stauts"]] },
  );
  // The same counter does see a Run once a real Experiment is named.
  const started = await invokeCli(cwd, ["exp", "runs"]);
  expect(started.code, started.stderr).toBe(0);
  expect(await runCount()).toBe(before + 1);
}, 60_000);

// @feature docs/feature/experiments/cli/README.md
test("--dry=check links exactly the pairs that --dry plans, including under --tag", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom([], ["both"], ["runs"], ["both", "first"]),
      fc.constantFrom([], ["--tag", smokeOnly]),
      async (selection, tag) => {
        const checked = await invokeCli(cwd, ["exp", ...selection, ...tag, "--dry=check"]);
        const planned = await invokeCli(cwd, ["exp", ...selection, ...tag, "--dry", "--json"]);
        expect(checked.code, checked.stderr).toBe(planned.code);
        if (planned.code !== 0) {
          expect(checked.stderr).toBe(planned.stderr);
          return;
        }
        const { matrix } = JSON.parse(planned.stdout) as { matrix: { slots: unknown[] }[] };
        const pairs = matrix.reduce((sum, entry) => sum + entry.slots.length, 0);
        expect(checked.stdout).toBe(`Sandbox layers linked: ${pairs} pairs.\n`);
      },
    ),
    { numRuns: 4, examples: [[["both"], ["--tag", smokeOnly]]] },
  );
}, 60_000);

// @feature docs/feature/experiments/cli/README.md
test("no --dry level starts a Run, and options a level cannot honour are refused", async () => {
  const before = await runCount();
  const steps = await invokeCli(cwd, ["exp", "runs", "first", "--dry=steps", "--json"]);
  expect(steps.code, steps.stderr).toBe(0);
  expect(JSON.parse(steps.stdout)).toMatchObject({ experimentId: "runs", evalId: "first" });
  const refused = [
    [["exp", "runs", "--dry=check", "--json"], "--json"],
    [["exp", "runs", "--dry=check", "--rerun"], "--rerun"],
    [["exp", "runs", "--dry=steps", "--tag", smokeOnly], "--tag"],
    [["exp", "runs", "--dry=chekc"], "--dry"],
    [["exp", "--dry=steps"], "one Experiment"],
  ] as const;
  for (const [argv, named] of refused) {
    const result = await invokeCli(cwd, [...argv]);
    expect(result, argv.join(" ")).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain(named);
  }
  expect(await runCount()).toBe(before);
}, 60_000);

// @feature docs/feature/eval/README.md
test("exp list --evals lists Evals, filtered by tag or by the Experiment that selects them", async () => {
  const all = await invokeCli(cwd, ["exp", "list", "--evals"]);
  expect(all.code, all.stderr).toBe(0);
  expect(all.stdout).toBe("Discovered 3 evals:\n  first\n  held\n  tagged  — tagged one\n");
  expect((await invokeCli(cwd, ["exp", "list", "--evals", "--tag", smokeOnly])).stdout).toBe(
    "Discovered 1 evals:\n  tagged  — tagged one\n",
  );
  expect((await invokeCli(cwd, ["exp", "list", "runs", "--evals"])).stdout).toBe("Discovered 1 evals:\n  first\n");
});

// @feature docs/feature/experiments/cli/README.md
test("a former command does nothing and suggests the equivalent command with the user's own arguments", async () => {
  // Prove that nothing is loaded: this project cannot even read its configuration.
  const broken = await createRecordProject("niceeval-command-surface-broken-", { held: false });
  await writeFile(join(broken, "niceeval.config.ts"), `throw new Error("configuration was loaded");\n`);
  try {
    const unknown = await invokeCli(broken, ["nonsense"]);
    const fixed: [string[], string[]][] = [
      [["list", "--tag", "x"], ["exp", "list", "--evals", "--tag", "x"]],
      [["accept", "--run", "r", "--dry"], ["exp", "accept", "--run", "r", "--dry"]],
      [["exp", "rename", "new", "--run", "r", "--json"], ["exp", "accept", "--run", "r", "--json", "--to", "new"]],
      [["exp", "rename", "--run=r", "new"], ["exp", "accept", "--run=r", "--to", "new"]],
      [["invocation"], ["exp", "status"]],
      [["invocation", "list", "--all"], ["exp", "status", "--all"]],
      [["invocation", "list", "a/b", "--json"], ["exp", "status", "--experiment", "a/b", "--json"]],
      [["session", "list"], ["exp", "status"]],
      [["session", "show", "i", "--json"], ["exp", "status", "i", "--json"]],
      [["exp", "a", "--after"], ["exp", "recover", "a"]],
      [["exp", "--teardown", "a"], ["exp", "recover", "a"]],
      [
        ["exp", "a", "--after", "--recover-shared-state", "k y", "--owner-token", "t"],
        ["exp", "recover", "a", "--recover-shared-state", "k y", "--owner-token", "t"],
      ],
    ];
    for (const [former, replacement] of fixed) {
      const result = await invokeCli(broken, former);
      expect(result, former.join(" ")).toMatchObject({ code: unknown.code, stdout: "" });
      expect(suggestedArgv(result.stderr), former.join(" ")).toEqual(["niceeval", ...replacement]);
    }
    const word = fc.oneof(fc.constantFrom("a b", "it's", "$HOME", "--tag", "*"), fc.string({ minLength: 1 })).filter(
      (value) => !value.includes("\0") && value !== "--",
    );
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("check", "debug"), fc.array(word, { maxLength: 4 }), async (former, args) => {
        const result = await invokeCli(broken, [former, ...args]);
        expect(result).toMatchObject({ code: unknown.code, stdout: "" });
        const level = former === "check" ? "check" : "steps";
        expect(suggestedArgv(result.stderr)).toEqual(["niceeval", "exp", ...args, `--dry=${level}`]);
      }),
      { numRuns: 30, examples: [["check", ["a", "--tag", "x"]]] },
    );
    // Everything after -- is positional, so the added option must come first.
    const terminated = await invokeCli(broken, ["check", "--", "-x"]);
    expect(suggestedArgv(terminated.stderr)).toEqual(["niceeval", "exp", "--dry=check", "--", "-x"]);
  } finally {
    await rm(broken, { recursive: true, force: true });
  }
}, 60_000);

// @feature docs/feature/experiments/cli/README.md
test("status and recover have their own help, and recovery options appear only there", async () => {
  const exp = await invokeCli(cwd, ["exp", "--help"]);
  expect(exp.stdout).not.toContain("--recover-shared-state");
  expect(exp.stdout).toContain("niceeval exp recover --help");
  const recover = await invokeCli(cwd, ["exp", "recover", "--help"]);
  for (const name of ["--recover-shared-state", "--owner-token", "--confirm-owner-terminated", "--confirm-remote-quiesced"])
    expect(recover.stdout).toContain(name);
  expect((await invokeCli(cwd, ["exp", "status", "--help"])).stdout).toContain("niceeval exp status <invocation-id>");
  // An Experiment named like a subcommand stays reachable, and never becomes that subcommand.
  const named = await invokeCli(cwd, ["exp", "--experiment", "status"]);
  expect(named).toMatchObject({ code: 2 });
  expect(named.stderr).toContain("No experiment matched: status.");
  const scoped = await invokeCli(cwd, ["exp", "status", "--experiment", "runs", "--all", "--json"]);
  expect(scoped.code, scoped.stderr).toBe(0);
  expect((JSON.parse(scoped.stdout) as { sessions: unknown[] }).sessions).toBeInstanceOf(Array);
});

// @feature docs/feature/experiments/cli/README.md
test("recover names one Experiment instead of running every after hook", async () => {
  const result = await invokeCli(cwd, ["exp", "recover"]);
  expect(result).toMatchObject({ code: 1, stdout: "" });
  expect(result.stderr).toContain("niceeval exp recover <experiment>");
  const json = await invokeCli(cwd, ["exp", "recover", "runs", "--json"]);
  expect(json).toMatchObject({ code: 1, stdout: "" });
  expect(json.stderr).toContain("does not support --json");
});

// @feature docs/feature/experiments/README.md#exact-adoption
test("accepting a whole Run into another Experiment keeps the rename proof and references the source Run", async () => {
  const experiment = (fields: string) =>
    `import { defineExperiment } from "niceeval";
     import adapter from "../adapter.ts";
     export default defineExperiment({ adapter, evals: ["first"], attempts: 1${fields} });`;
  await writeFile(join(cwd, "experiments", "moved.ts"), experiment(""));
  await writeFile(join(cwd, "experiments", "changed.ts"), experiment(", flags: { phase: 2 }"));
  const started = await invokeCli(cwd, ["exp", "runs", "--rerun=all", "--json"]);
  expect(started.code, started.stderr).toBe(0);
  const listed = await invokeCli(cwd, ["run", "list", "--json"]);
  const runId = (JSON.parse(listed.stdout) as { runs: { runId: string }[] }).runs[0]!.runId;
  const before = await runCount();

  const refused = [
    [["--to", "changed", "--json"], /"reason":"rename-identity-mismatch"/u],
    [["--to", "runs"], /niceeval exp accept --run without --to/u],
    [["--to", "moved", "--confirm-source", "x"], /--confirm-source does not apply/u],
    [["--json"], /supports --json only for --run with --to/u],
  ] as const;
  for (const [options, reason] of refused) {
    const result = await invokeCli(cwd, ["exp", "accept", "--run", runId, ...options]);
    expect(result.code, options.join(" ")).toBe(1);
    expect(result.stdout + result.stderr).toMatch(reason);
  }
  // Every preview ends with the exact command that applies it.
  const unchanged = await invokeCli(cwd, ["exp", "accept", "--run", runId, "--dry"]);
  expect(unchanged.code, unchanged.stderr).toBe(0);
  expect(unchanged.stdout).toContain(`niceeval exp accept --run ${runId}`);
  const preview = await invokeCli(cwd, ["exp", "accept", "--run", runId, "--to", "moved", "--dry"]);
  expect(preview.code, preview.stderr).toBe(0);
  expect(preview.stdout).toContain(`niceeval exp accept --run ${runId} --to moved\n`);
  expect(await runCount()).toBe(before);

  const accepted = await invokeCli(cwd, ["exp", "accept", "--run", runId, "--to", "moved", "--json"]);
  expect(accepted.code, accepted.stdout + accepted.stderr).toBe(0);
  const receipt = JSON.parse(accepted.stdout) as { runId: string };
  expect(receipt).toMatchObject({
    status: "done",
    sourceRunId: runId,
    oldId: "runs",
    newId: "moved",
    migrated: [{ evalId: "first" }],
  });
  expect(await runCount()).toBe(before + 1);
  const shown = await invokeCli(cwd, ["show", `run:${receipt.runId}`, "--json"]);
  const { members } = (JSON.parse(shown.stdout) as { run: { members: unknown[] } }).run;
  expect(members).toEqual([
    expect.objectContaining({ action: "accepted", attempt: expect.objectContaining({ originRunId: runId }) }),
  ]);
}, 60_000);
