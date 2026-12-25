import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFixtureProject, type FixtureProject } from "../adapter-trace-usage-harness/harness.ts";
import { invokeCli } from "../judge-harness/harness.ts";

const evalFile = (kind: "defineEval" | "defineScoreEval", body: string) => `
  import { equals } from "niceeval/expect";
  import agent from "../agent.ts";
  export default agent.${kind}({ async test(t) { ${body} } });
`;
const experiment = (evals: readonly string[], fields = "") => `
  import { defineExperiment } from "niceeval";
  import agent from "../../agent.ts";
  export default defineExperiment({ adapter: agent, labels: { team: "a" }, evals: ${JSON.stringify(evals)}${fields} });
`;

/** Every Verdict, a zeroed and a kept Score, one Attempt with a conversation, tokens and a cost. */
const FILES = {
  "niceeval.config.ts": `import { defineConfig } from "niceeval"; export default defineConfig({ maxConcurrency: 1 });`,
  "agent.ts": `
    import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
    export default defineAgent({
      name: "echo",
      evidenceCoverage: completeEvidenceCoverage,
      async send(input) {
        return {
          status: "completed",
          usage: { inputTokens: 11, outputTokens: 7, costUSD: 0.25 },
          events: [{ type: "message", role: "assistant", text: "echo " + input.text }],
        };
      },
    });
  `,
  "evals/passes.eval.ts": evalFile(
    "defineEval",
    `const turn = await t.send("question"); t.check(turn.reply, equals("echo question")).label("echoes");`,
  ),
  "evals/fails.eval.ts": evalFile("defineEval", `t.check(1, equals(2)).label("adds up");`),
  "evals/skips.eval.ts": evalFile("defineEval", `t.skip("no network");`),
  "evals/throws.eval.ts": evalFile("defineEval", `throw new Error("broken");`),
  "evals/scores.eval.ts": evalFile("defineScoreEval", `t.score(3).label("part"); t.check(1, equals(1)).gate();`),
  "evals/zeroed.eval.ts": evalFile("defineScoreEval", `t.score(4); t.check(1, equals(2)).gate().label("must hold");`),
  "experiments/all/verdicts.ts": experiment(["passes", "fails", "skips", "throws"], `, displayName: "Verdicts"`),
  "experiments/all/scores.ts": experiment(["scores", "zeroed"]),
  "experiments/other/renamed.ts": experiment(["scores", "zeroed"]),
};

export interface ArchiveProject extends FixtureProject {
  readonly results: string;
  readonly store: string;
  readonly archive: string;
  readonly cli: (...argv: readonly string[]) => ReturnType<typeof invokeCli>;
  /** Runs a command that must succeed and returns what its JSON documents contain. */
  readonly json: <Document = any>(...argv: readonly string[]) => Promise<Document>;
}

export async function createArchiveProject(
  prefix: string,
  files: Readonly<Record<string, string>> = {},
): Promise<ArchiveProject> {
  const { cwd, dispose } = await createFixtureProject(prefix, { ...FILES, ...files });
  await mkdir(join(cwd, "node_modules"));
  const effect = dirname(fileURLToPath(import.meta.resolve("effect/package.json")));
  await symlink(effect, join(cwd, "node_modules/effect"), "dir");
  const results = join(cwd, ".niceeval");
  const cli = (...argv: readonly string[]) => invokeCli(cwd, argv);
  return {
    cwd,
    dispose,
    results,
    store: join(results, "record-4.sqlite"),
    archive: join(results, "archive"),
    cli,
    json: async (...argv) => {
      const { code, stdout, stderr } = await cli(...argv, "--json");
      if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}\n${stdout}\n${stderr}`);
      // `show <locator>` prints one document for each part of the Attempt.
      return Object.assign({}, ...stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)));
    },
  };
}

/** The bytes and modification time of every file below a directory. */
export function filesOf(directory: string): Record<string, string> {
  if (!existsSync(directory)) return {};
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => {
        const path = join(directory, name);
        const { mtimeMs } = statSync(path);
        return [name, statSync(path).isDirectory() ? "directory" : `${mtimeMs} ${readFileSync(path, "base64")}`];
      }),
  );
}

/** Facts that only full evidence has. */
const WITHOUT_ARCHIVE = new Set(["coverage", "stoppedAt"]);
const kept = (value: any): any =>
  Array.isArray(value)
    ? value.map(kept)
    : value === null || typeof value !== "object"
      ? value
      : Object.fromEntries(
          Object.entries(value).flatMap(([key, item]) => (WITHOUT_ARCHIVE.has(key) ? [] : [[key, kept(item)]])),
        );

/** What an archive keeps about the current results: the selection, Verdicts, Scores, usage and the reuse plan. */
export async function conclusionsOf({ cli, json }: ArchiveProject) {
  const { project } = await json("show");
  const { runs } = await json("run", "list");
  // Runs also name errored and skipped Attempts, which are not part of the current results.
  const locators = new Set<string>();
  for (const { runId } of runs)
    for (const ref of (await json("show", `run:${runId}`)).evidence.refs) locators.add(ref);
  const attempts = [];
  for (const locator of locators) {
    const { attempt } = await json("show", locator);
    const { verdict, score, skip, core, originRun, targets } = attempt;
    attempts.push({ locator, verdict, score, skip, core, originRun: originRun.runId, targets });
  }
  return {
    project: kept(project),
    runs: runs.map(({ archive: _, ...run }: any) => run),
    attempts,
    plan: (await cli("exp", "all", "--dry")).stdout,
    // The suggested commands open assertions, which only full evidence has.
    comparison: (await cli("compare", "exp:all/scores", "--", "exp:other/renamed")).stdout
      .replace(/^Reading .* archived runs?\..*\n/, "")
      .split("\nNext\n")[0],
  };
}
