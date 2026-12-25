// The daily surface is init / exp / show / compare / view. Every former command must stop before it
// runs anything and name its replacement, and a mistyped subcommand must never start a paid Run.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

let cwd: string;
const smokeOnly = "smoke";
type CliResult = Awaited<ReturnType<typeof invokeCli>>;

/** One dropped, swapped or doubled letter in a real subcommand. */
function mistypedSubcommands(): string[] {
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
  return ["stauts", ...fc.sample(typo, 6)];
}

const formerCommands: [former: string[], replacement: string[]][] = [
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

/** `check` and `debug` with arbitrary arguments. Everything after -- is positional, so the added option comes first. */
function formerPreviews(): [former: string[], replacement: string[]][] {
  const word = fc
    .oneof(fc.constantFrom("a b", "it's", "$HOME", "--tag", "*"), fc.string({ minLength: 1 }))
    .filter((value) => !value.includes("\0") && value !== "--");
  const sampled = fc.sample(fc.tuple(fc.constantFrom("check", "debug"), fc.array(word, { maxLength: 4 })), 30);
  return [
    ...[["check", ["a", "--tag", "x"]] as const, ...sampled].map(
      ([name, args]): [string[], string[]] => [
        [name, ...args],
        ["exp", ...args, `--dry=${name === "check" ? "check" : "steps"}`],
      ],
    ),
    [["check", "--", "-x"], ["exp", "--dry=check", "--", "-x"]],
  ];
}

const former = {
  unknown: undefined as unknown as CliResult,
  results: [] as { argv: string[]; replacement: string[]; result: CliResult }[],
  words: new Map<string[], string[]>(),
};
const subcommandHelp = {} as Record<"exp" | "recover" | "status" | "reservedName" | "scoped", CliResult>;
const mistyped = {
  results: [] as { word: string; result: CliResult }[],
  runsBefore: 0,
  runsAfter: 0,
  runsAfterRealExperiment: 0,
};
const dryPairs: { argv: string[]; checked: CliResult; planned: CliResult }[] = [];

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

  for (const selection of [[], ["both"], ["runs"], ["both", "first"]])
    for (const tag of [[], ["--tag", smokeOnly]]) {
      const argv = ["exp", ...selection, ...tag];
      dryPairs.push({
        argv,
        checked: await invokeCli(cwd, [...argv, "--dry=check"]),
        planned: await invokeCli(cwd, [...argv, "--dry", "--json"]),
      });
    }

  subcommandHelp.exp = await invokeCli(cwd, ["exp", "--help"]);
  subcommandHelp.recover = await invokeCli(cwd, ["exp", "recover", "--help"]);
  subcommandHelp.status = await invokeCli(cwd, ["exp", "status", "--help"]);
  subcommandHelp.reservedName = await invokeCli(cwd, ["exp", "--experiment", "status"]);
  subcommandHelp.scoped = await invokeCli(cwd, ["exp", "status", "--experiment", "runs", "--all", "--json"]);

  // Prove that a former command loads nothing: this project cannot even read its configuration.
  const broken = await createRecordProject("niceeval-command-surface-broken-", { held: false });
  try {
    await writeFile(join(broken, "niceeval.config.ts"), `throw new Error("configuration was loaded");\n`);
    former.unknown = await invokeCli(broken, ["nonsense"]);
    for (const [argv, replacement] of [...formerCommands, ...formerPreviews()]) {
      const result = await invokeCli(broken, argv);
      former.results.push({ argv, replacement, result });
      former.words.set(argv, suggestedArgv(result.stderr));
    }
  } finally {
    await rm(broken, { recursive: true, force: true });
  }

  mistyped.runsBefore = await runCount();
  for (const word of mistypedSubcommands()) mistyped.results.push({ word, result: await invokeCli(cwd, ["exp", word]) });
  mistyped.runsAfter = await runCount();
  const started = await invokeCli(cwd, ["exp", "runs"]);
  expect(started.code, started.stderr).toBe(0);
  mistyped.runsAfterRealExperiment = await runCount();
}, 60_000);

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
test("root help lists the daily commands and names the maintenance commands on one line", async () => {
  const help = await invokeCli(cwd, ["--help"]);
  expect(help.code).toBe(0);
  const commands = [...help.stdout.matchAll(/^  niceeval ([a-z]+) /gmu)].map((match) => match[1]);
  expect(commands).toEqual(["init", "exp", "lint", "show", "compare", "view"]);
  expect(help.stdout.trimEnd().split("\n").at(-1)).toBe(
    "Maintenance: run, sandbox, docker. Run `niceeval <command> --help` for usage.",
  );
  expect(help.stdout).not.toMatch(/recover-shared-state|owner-token/u);
});

// @feature docs/feature/experiments/cli/README.md
test("a mistyped exp subcommand matches no Experiment and starts nothing", () => {
  expect(mistyped.results.length).toBeGreaterThan(5);
  for (const { word, result } of mistyped.results) {
    expect(result, word).toMatchObject({ code: 2, stdout: "" });
    expect(result.stderr).toContain(`No experiment matched: ${word}.`);
  }
  expect(mistyped.runsAfter).toBe(mistyped.runsBefore);
  // The same counter does see a Run once a real Experiment is named.
  expect(mistyped.runsAfterRealExperiment).toBe(mistyped.runsBefore + 1);
});

// @feature docs/feature/experiments/cli/README.md
test("--dry=check links exactly the pairs that --dry plans, including under --tag", () => {
  expect(dryPairs.filter(({ planned }) => planned.code === 0).length).toBeGreaterThan(4);
  for (const { argv, checked, planned } of dryPairs) {
    expect(checked.code, argv.join(" ")).toBe(planned.code);
    if (planned.code !== 0) {
      expect(checked.stderr).toBe(planned.stderr);
      continue;
    }
    const { matrix } = JSON.parse(planned.stdout) as { matrix: { slots: unknown[] }[] };
    const pairs = matrix.reduce((sum, entry) => sum + entry.slots.length, 0);
    expect(checked.stdout, argv.join(" ")).toBe(`Sandbox layers linked: ${pairs} pairs.\n`);
  }
});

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

// @feature docs/feature/eval/README.md
test("exp list --evals names the file, reason and fix of an invalid Eval", async () => {
  const broken = await mkdtemp(join(tmpdir(), "niceeval-broken-eval-"));
  try {
    await mkdir(join(broken, "evals"));
    await writeFile(join(broken, "package.json"), '{"type":"module"}');
    await writeFile(join(broken, "niceeval.config.ts"), "export default {};\n");
    await writeFile(join(broken, "evals", "broken.eval.ts"), "export default 42;\n");
    const result = await invokeCli(broken, ["exp", "list", "--evals"]);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain("discovery.invalid-export evals/broken.eval.ts");
    expect(result.stderr).toContain("Default-export defineEval()");
  } finally {
    await rm(broken, { recursive: true, force: true });
  }
});

// @feature docs/feature/experiments/cli/README.md
test("a former command does nothing and suggests the equivalent command with the user's own arguments", () => {
  expect(former.results).toHaveLength(formerCommands.length + 32);
  for (const { argv, replacement, result } of former.results) {
    expect(result, argv.join(" ")).toMatchObject({ code: former.unknown.code, stdout: "" });
    expect(former.words.get(argv), argv.join(" ")).toEqual(["niceeval", ...replacement]);
  }
});

// @feature docs/feature/experiments/cli/README.md
test("status and recover have their own help, and recovery options appear only there", () => {
  const { exp, recover, status, reservedName, scoped } = subcommandHelp;
  expect(exp.stdout).not.toContain("--recover-shared-state");
  expect(exp.stdout).toContain("niceeval exp recover --help");
  for (const name of ["--recover-shared-state", "--owner-token", "--confirm-owner-terminated", "--confirm-remote-quiesced"])
    expect(recover.stdout).toContain(name);
  expect(status.stdout).toContain("niceeval exp status <invocation-id>");
  // An Experiment named like a subcommand stays reachable, and never becomes that subcommand.
  expect(reservedName).toMatchObject({ code: 2 });
  expect(reservedName.stderr).toContain("No experiment matched: status.");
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
