import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { rerunCommand } from "../../packages/niceeval/src/experiment/host/cli/rerun-command.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

let cwd: string;

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-rerun-command-", { held: false });
  await Promise.all(["evals/group", "experiments/set"].map((path) => mkdir(join(cwd, path))));
  const evaluation = (tags: string) =>
    `import adapter from "../../adapter.ts";\nexport default adapter.defineEval({ tags: ${tags}, test(t) { t.ready(); } });\n`;
  const experiment = (attempts: number) =>
    `import { defineExperiment } from "niceeval";\nimport adapter from "../../adapter.ts";\nexport default defineExperiment({ adapter, evals: "*", attempts: ${attempts}, earlyExit: false });\n`;
  await Promise.all([
    writeFile(join(cwd, "evals/group/one.eval.ts"), evaluation(`["slow one", "it's $HOME"]`)),
    writeFile(join(cwd, "evals/group/two.eval.ts"), evaluation(`["slow one", "-dash"]`)),
    writeFile(join(cwd, "experiments/set/a.ts"), experiment(3)),
    writeFile(join(cwd, "experiments/set/b.ts"), experiment(1)),
  ]);
});

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

/** Every (Experiment, Eval, attempt) a command would cover; undefined when it selects nothing. */
async function planned(argv: readonly string[]): Promise<Set<string> | undefined> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let output = "";
  let errors = "";
  stdout.on("data", (chunk) => (output += chunk));
  stderr.on("data", (chunk) => (errors += chunk));
  const separator = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const code = await runCliInProcess({
    argv: [...argv.slice(0, separator), "--dry", "--json", ...argv.slice(separator)],
    cwd,
    env: { NO_COLOR: "1", HOME: join(cwd, "home") },
    stdin: Readable.from([]),
    stdout,
    stderr,
  });
  if (code !== 0) {
    expect(errors).toMatch(/No (experiment|eval)s? (matched|selected)/);
    return undefined;
  }
  const plan = JSON.parse(output) as {
    matrix: { slots: { experimentId: string; evalId: string; attempt: number }[] }[];
  };
  return new Set(
    plan.matrix.flatMap((row) => row.slots.map((slot) => `${slot.experimentId} ${slot.evalId} ${slot.attempt}`)),
  );
}

/** What one real shell passes on for each suggestion that is pasted into it. */
function shellWords(commands: readonly string[]): string[][] {
  const output = execFileSync("sh", ["-c", `niceeval() { printf '%s\\0' "$#" "$@"; }\n${commands.join("\n")}`], {
    encoding: "utf8",
    env: { HOME: "/expanded" },
  });
  const fields = output.split("\0").slice(0, -1);
  const words: string[][] = [];
  for (let at = 0; at < fields.length; at += Number(fields[at]) + 1)
    words.push(fields.slice(at + 1, at + 1 + Number(fields[at])));
  return words;
}

const optional = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined });
const commands = fc.record({
  experiment: optional(fc.uniqueArray(fc.constantFrom("set/", "set/a", "set/b", "runs"), { minLength: 1 })),
  selector: optional(fc.constantFrom("set", "set/a", "runs")),
  evals: fc.uniqueArray(fc.constantFrom("group/", "group/one", "first"), { maxLength: 2 }),
  values: fc.record({
    tag: optional(fc.constantFrom("slow one", "it's $HOME", "-dash")),
    attempts: optional(fc.constantFrom("1", "2")),
    budget: optional(fc.constantFrom("0.5", "3")),
    timeout: optional(fc.constant("60000")),
    "max-concurrency": optional(fc.constant("1")),
    "early-exit": optional(fc.constant(true)),
    "no-pause": optional(fc.constant(true)),
    "keep-sandbox": optional(fc.constantFrom("failed", "all")),
    rerun: optional(fc.constantFrom("failed", "all")),
    junit: optional(fc.constant("out.xml")),
  }),
});

const coverage: { original: string[]; selected: Set<string> | undefined; rerun: Set<string> | undefined }[] = [];

beforeAll(async () => {
  for (const { experiment, selector, evals, values } of fc.sample(commands, 20)) {
    const positionals = experiment !== undefined ? evals : selector === undefined ? [] : [selector, ...evals];
    const original = [
      "exp",
      ...positionals,
      ...(experiment ?? []).flatMap((id) => ["--experiment", id]),
      ...Object.entries(values).flatMap(([name, value]) =>
        value === undefined ? [] : [value === true ? `--${name}` : `--${name}=${value}`],
      ),
    ];
    coverage.push({
      original,
      selected: await planned(original),
      rerun: await planned(shellWords([rerunCommand({ ...values, experiment }, positionals)])[0]!),
    });
  }
}, 120_000);

// @feature docs/feature/experiments/README.md#cli-failures
test("the suggested rerun covers exactly what the original command selected", () => {
  expect(coverage).toHaveLength(20);
  for (const { original, selected, rerun } of coverage) expect(rerun, original.join(" ")).toEqual(selected);
});

// @feature docs/feature/experiments/README.md#cli-failures
test("the suggested rerun survives the shell and keeps every selection and spending limit", () => {
  const text = fc.string({ unit: "grapheme", minLength: 1 }).filter((value) => !value.includes("\0"));
  const limits = ["attempts", "budget", "timeout", "max-concurrency", "max-build-concurrency"] as const;
  const samples = fc.sample(fc.tuple(fc.array(text), fc.array(text), text, text), 60);
  const pasted = shellWords(
    samples.map(([positionals, experiment, tag, limit]) => {
      const values = { experiment, tag, ...Object.fromEntries(limits.map((name) => [name, limit])) };
      return rerunCommand({ ...values, "no-early-exit": true, "keep-sandbox": "all" }, positionals);
    }),
  );
  expect(pasted).toHaveLength(samples.length);
  for (const [index, [positionals, experiment, tag, limit]] of samples.entries()) {
    const option = (name: string, value: string) =>
      value.startsWith("-") ? [`--${name}=${value}`] : [`--${name}`, value];
    const options = [
      ...experiment.flatMap((id) => option("experiment", id)),
      ...option("tag", tag),
      ...option("attempts", limit),
      "--no-early-exit",
      ...limits.slice(1).flatMap((name) => option(name, limit)),
    ];
    expect(pasted[index]).toEqual(
      positionals.some((value) => value.startsWith("-"))
        ? ["exp", ...options, "--rerun", "--", ...positionals]
        : ["exp", ...positionals, ...options, "--rerun"],
    );
  }
});

// @feature docs/feature/experiments/README.md#cli-failures
test("an Eval prefix named like a subcommand still selects Evals in the suggested rerun", () => {
  fc.assert(
    fc.property(fc.constantFrom("help", "list", "status", "accept", "recover"), (word) => {
      const words = rerunCommand({ experiment: ["set/a"] }, [word]).split(" ");
      expect(words).toContain(word);
      expect(words.indexOf("--experiment")).toBeLessThan(words.indexOf(word));
    }),
  );
});
