import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import {
  type InspectionOperationFor,
  PublicRedactionError,
  assertNoUnredactedSecrets,
  redactPublicText,
  redactPublicValue,
} from "niceeval/inspection";
import { collectEnvRedactionSecrets, withInspectionReader } from "niceeval/inspection/host";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { exportRuns } from "../../packages/niceeval/src/run/host/transfer.ts";
import { ProjectStateDatabaseLive } from "../../packages/niceeval/src/record/sqlite/project-state-database.ts";

async function runProjectExperiment(
  cwd: string,
  experimentSelector: string,
  options: {
    readonly rerun?: "all" | "failed";
    readonly evalSelectors?: readonly string[];
  } = {},
) {
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({
      cwd,
      experimentSelector,
      ...(options.evalSelectors === undefined ? {} : { evalSelectors: [...options.evalSelectors] }),
      config: { maxConcurrency: 1 },
      overrides: { rerun: options.rerun ?? "all" },
    }),
  );
  if (planned.status !== "ready") throw new Error(`Could not plan ${experimentSelector}: ${JSON.stringify(planned)}`);
  return Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
}

describe("Inspection SDK reader, eval presentation, redaction, and experiment export", () => {
  let cwd = "";
  let fullRunId = "";
  let partialRunId = "";
  let otherRunId = "";
  let exportedPath = "";

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "niceeval-sdk-reader-"));
    await mkdir(join(cwd, "evals"), { recursive: true });
    await mkdir(join(cwd, "experiments", "study"), { recursive: true });
    await mkdir(join(cwd, "experiments", "other"), { recursive: true });

    await writeFile(
      join(cwd, "niceeval.config.ts"),
      `import { defineConfig } from "niceeval";
export default defineConfig({ maxConcurrency: 1 });
`,
    );

    await writeFile(
      join(cwd, ".env"),
      `CUSTOM_API_KEY=super-secret-value-987654321
PLAIN_NAME=not-a-secret-value
`,
    );

    await writeFile(
      join(cwd, "agent.ts"),
      `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export const echoAgent = defineAgent({
  name: "echo-agent",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return {
      status: "completed",
      data: "Reply for " + input.text + " with key super-secret-value-987654321 at /home/alice/project",
      events: [
        {
          type: "message",
          role: "assistant",
          text: "Reply for " + input.text + " with key super-secret-value-987654321 at /home/alice/project",
        },
      ],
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
  description: "Checks alpha reply behavior",
  tags: ["core", "fast"],
  async test(t) {
    const turn = await t.send("alpha");
    t.check(turn.reply, includes("alpha")).score(5).label("contains alpha");
  },
});
`,
    );

    await writeFile(
      join(cwd, "evals", "beta.eval.ts"),
      `import { defineScoreEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineScoreEval({
  description: "Checks beta score projection",
  tags: ["score", "regression"],
  async test(t) {
    const turn = await t.send("beta");
    t.check(turn.reply, includes("beta")).score(10).label("contains beta");
  },
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "study", "alpha-exp.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Study Alpha Experiment",
  adapter: echoAgent,
  model: "mock-model-v1",
  flags: { variant: "with-skill" },
  labels: { study: "skill-ab", track: "main" },
});
`,
    );

    await writeFile(
      join(cwd, "experiments", "other", "unrelated.ts"),
      `import { defineExperiment } from "niceeval";
import { echoAgent } from "../../agent.ts";

export default defineExperiment({
  displayName: "Unrelated Experiment",
  adapter: echoAgent,
  model: "mock-model-v0",
  flags: { variant: "baseline" },
  labels: { study: "other" },
});
`,
    );

    const fullResult = await runProjectExperiment(cwd, "study/alpha-exp");
    fullRunId = fullResult.receipt.createdRunIds[0]!;

    const partialResult = await runProjectExperiment(cwd, "study/alpha-exp", {
      evalSelectors: ["beta"],
      rerun: "all",
    });
    partialRunId = partialResult.receipt.createdRunIds[0]!;

    const alphaPath = join(cwd, "evals", "alpha.eval.ts");
    await writeFile(alphaPath, (await readFile(alphaPath, "utf8")).replace('t.send("alpha")', 't.send("alpha revised")'));
    const otherResult = await runProjectExperiment(cwd, "other/unrelated");
    otherRunId = otherResult.receipt.createdRunIds[0]!;

    exportedPath = join(cwd, "exported-study.sqlite");
    await Effect.runPromise(
      Effect.scoped(exportRuns(cwd, [], exportedPath, ["study"]).pipe(Effect.provide(ProjectStateDatabaseLive))),
    );
  }, 60_000);

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test("run export CLI accepts --experiment prefix and returns exported runIds and experimentIds", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const cliOut = join(cwd, "cli-exported-study.sqlite");
    const code = await runCliInProcess({
      argv: ["run", "export", "--experiment", "study/", "--out", cliOut, "--json"],
      cwd,
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    const payload = JSON.parse(stdout.read()?.toString() ?? "{}") as {
      operation: string;
      outcome: string;
      runIds: string[];
      experimentIds: string[];
    };
    expect(payload.operation).toBe("run.export");
    expect(payload.outcome).toBe("exported");
    expect(payload.experimentIds).toEqual(["study/alpha-exp"]);
    expect(payload.runIds).toContain(fullRunId);
    expect(payload.runIds).toContain(partialRunId);
    expect(payload.runIds).not.toContain(otherRunId);
  });

  // @feature docs/feature/inspection/README.md#latest-recorded-results
  test("default Run discovery never reintroduces superseded plans through a filter", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      await fc.assert(
        fc.asyncProperty(
          fc.record(
            {
              includeHistory: fc.boolean(),
              runIds: fc.subarray([fullRunId, partialRunId, otherRunId]),
              experimentPrefix: fc.constantFrom("study", "other"),
            },
            { requiredKeys: [] },
          ),
          async (filter) => {
            const candidates: [string, string][] = [
              [partialRunId, "study"],
              [otherRunId, "other"],
            ];
            if (filter.includeHistory) candidates.push([fullRunId, "study"]);
            const expected = candidates
              .filter(([, prefix]) => filter.experimentPrefix === undefined || prefix === filter.experimentPrefix)
              .filter(([id]) => filter.runIds === undefined || filter.runIds.includes(id))
              .map(([id]) => id);
            const runs = await reader.listRuns(filter);
            expect(runs.map((run) => run.runId).sort()).toEqual(expected.sort());
          },
        ),
        {
          numRuns: 8,
          examples: [
            [{}],
            [{ includeHistory: false, runIds: [fullRunId], experimentPrefix: "study" }],
            [{ includeHistory: true, runIds: [fullRunId], experimentPrefix: "study" }],
          ],
        },
      );
    });
  });

  // @feature docs/feature/inspection/README.md#latest-recorded-results
  test("an export with an older full Run defaults to just the latest plan, with exact history still readable", async () => {
    await withInspectionReader({ cwd, recordPath: exportedPath }, async (reader) => {
      const current = await reader.readExperimentSnapshot("study/alpha-exp");
      expect(current.cells.map((cell) => cell.evalId)).toEqual(["beta"]);
      expect(Object.keys(current.evals)).toEqual(["beta"]);
      expect(current.sourceRunIds).toEqual([partialRunId]);
      expect([current.score.earned, current.score.possible]).toEqual([10, 10]);
      expect((await reader.listRuns()).map((run) => run.runId)).toEqual([partialRunId]);
      expect((await reader.readRunSnapshot(fullRunId)).score.possible).toBe(15);
    });
  });

  // @feature docs/feature/inspection/README.md#latest-recorded-results
  test("the list, overview, Experiment and assertions use exactly the latest plan unless history is requested", async () => {
    await withInspectionReader({ cwd, recordPath: exportedPath }, async ({ query, readRunSnapshot }) => {
      const experimentId = "study/alpha-exp" as InspectionOperationFor<"experiment.get">["experimentId"];
      const full = await readRunSnapshot(fullRunId);
      const removed = full.cells.find((cell) => cell.evalId === "alpha")!.locator!;
      await fc.assert(
        fc.asyncProperty(fc.option(fc.boolean(), { nil: undefined }), async (includeHistory) => {
          const options = includeHistory === undefined ? {} : { includeHistory };
          const ids = (includeHistory ? [fullRunId, partialRunId] : [partialRunId]).sort();
          const evalIds = includeHistory ? ["alpha", "beta"] : ["beta"];
          const runs = await query.inspect({ kind: "run.list", ...options });
          expect(runs.runs.map(({ runId }) => runId).sort()).toEqual(ids);
          const all = await query.inspect({ kind: "overview.get", ...options });
          const exact = await query.inspect({ kind: "experiment.get", experimentId, ...options });
          const matrix = await query.inspect({ kind: "experiments.assertions", experimentIds: [experimentId], ...options });
          for (const document of [all, exact, matrix]) {
            expect([...document.selection.selectedRunIds].sort()).toEqual(ids);
            expect(document.evidence.refs.includes(removed)).toBe(Boolean(includeHistory));
            expect(document.links.some(({ command }) => command.includes(removed))).toBe(Boolean(includeHistory));
          }
          expect(all.overview.cells.map(({ evalId }) => evalId)).toEqual(evalIds);
          expect(exact.experiment.cells.map(({ evalId }) => evalId)).toEqual(evalIds);
          expect(exact.experiment.costSummary.coverage.plannedAttemptCount).toBe(evalIds.length);
          expect(matrix.matrix.evals.map(({ evalId }) => evalId)).toEqual(evalIds);
        }),
        { examples: [[undefined], [false], [true]], numRuns: 3 },
      );
      const runIds = [fullRunId as InspectionOperationFor<"run.get">["runId"]];
      const historical = await query.inspect({ kind: "overview.get", runIds });
      expect(historical.selection.selectedRunIds).toEqual([fullRunId]);
      expect(historical.overview.cells.map(({ evalId }) => evalId)).toEqual(["alpha", "beta"]);
    });
  });

  // @feature docs/feature/inspection/library.md#high-level-reader
  test("definition digests distinguish a changed question from a changed experiment", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const full = await reader.readRunSnapshot(fullRunId);
      const other = await reader.readRunSnapshot(otherRunId);
      fc.assert(
        fc.property(fc.constantFrom("alpha", "beta"), (evalId) => {
          const original = full.evals[evalId]?.definitionDigest;
          const revised = other.evals[evalId]?.definitionDigest;
          expect(original).toMatch(/^[a-f0-9]{64}$/);
          expect(revised).toMatch(/^[a-f0-9]{64}$/);
          expect(original === revised).toBe(evalId === "beta");
        }),
        { examples: [["beta"], ["alpha"]] },
      );
    });
  });

  test("explicit history merges experiment cells, exposes eval presentation, and redacts secrets", async () => {
    const sdkResult = await withInspectionReader(
      {
        cwd,
        recordPath: exportedPath,
        redaction: { envFile: ".env", includeProcessEnv: false },
      },
      async (reader) => {
        const runs = await reader.listRuns({ experimentPrefix: "study", labels: { study: "skill-ab" }, includeHistory: true });
        const exp = await reader.readExperimentSnapshot("study/alpha-exp", { includeHistory: true });
        const alphaCell = exp.cells.find((c) => c.evalId === "alpha");
        const betaCell = exp.cells.find((c) => c.evalId === "beta");
        const alphaDetail = alphaCell?.locator ? await reader.readAttemptDetail(alphaCell.locator) : null;
        return { runs, exp, alphaCell, betaCell, alphaDetail, cutoff: reader.publicationCutoff };
      },
    );

    expect(sdkResult.cutoff).not.toBeNull();
    expect(sdkResult.runs.map((r) => r.runId).sort()).toEqual([fullRunId, partialRunId].sort());
    expect(sdkResult.runs[0]?.displayName).toBe("Study Alpha Experiment");
    expect(sdkResult.runs[0]?.labels).toEqual({ study: "skill-ab", track: "main" });

    expect(sdkResult.exp.experimentId).toBe("study/alpha-exp");
    expect(sdkResult.exp.displayName).toBe("Study Alpha Experiment");
    expect(sdkResult.exp.latestRunId).toBe(partialRunId);
    expect(sdkResult.exp.sourceRunIds).toContain(fullRunId);
    expect(sdkResult.exp.sourceRunIds).toContain(partialRunId);
    expect(sdkResult.alphaCell?.originRunId).toBe(fullRunId);
    expect(sdkResult.betaCell?.originRunId).toBe(partialRunId);
    expect(sdkResult.betaCell?.scoreEarned).toBe(10);
    expect(sdkResult.betaCell?.scoreMax).toBe(10);

    expect(sdkResult.exp.evals["alpha"]).toEqual({
      evalId: "alpha",
      description: "Checks alpha reply behavior",
      definitionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      tags: ["core", "fast"],
    });
    expect(sdkResult.exp.evals["beta"]).toEqual({
      evalId: "beta",
      description: "Checks beta score projection",
      definitionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      tags: ["score", "regression"],
    });

    expect(sdkResult.alphaDetail).not.toBeNull();
    const serializedDetail = JSON.stringify(sdkResult.alphaDetail);
    expect(serializedDetail).not.toContain("super-secret-value-987654321");
    expect(serializedDetail).not.toContain("/home/alice/");
    expect(serializedDetail).toContain("[redacted-custom_api_key]");
    expect(serializedDetail).toContain("/home/[user]/");
  });

  test("run export --public produces a redacted, validly sealed portable Record readable by withInspectionReader", async () => {
    const publicOut = join(cwd, "public-study.sqlite");
    const pubStdout = new PassThrough();
    const pubStderr = new PassThrough();
    const pubCode = await runCliInProcess({
      argv: ["run", "export", "--experiment", "study", "--public", "--out", publicOut, "--json"],
      cwd,
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout: pubStdout,
      stderr: pubStderr,
    });
    expect(pubCode, pubStderr.read()?.toString() ?? "").toBe(0);
    const publicReceipt = JSON.parse(pubStdout.read()?.toString() ?? "{}") as {
      operation: string;
      outcome: string;
      runIds: string[];
      experimentIds: string[];
    };
    expect(publicReceipt.operation).toBe("run.export");
    expect(publicReceipt.outcome).toBe("exported");
    expect(publicReceipt.experimentIds).toEqual(["study/alpha-exp"]);

    const rawPublicBytes = await readFile(publicOut, "latin1");
    expect(rawPublicBytes).not.toContain("super-secret-value-987654321");
    expect(rawPublicBytes).not.toContain("/home/alice/");

    const publicSdk = await withInspectionReader({ cwd, recordPath: publicOut }, async (reader) => {
      const exp = await reader.readExperimentSnapshot("study/alpha-exp", { includeHistory: true });
      const alphaCell = exp.cells.find((c) => c.evalId === "alpha");
      const alphaDetail = alphaCell?.locator ? await reader.readAttemptDetail(alphaCell.locator) : null;
      return { exp, alphaDetail };
    });
    expect(publicSdk.exp.experimentId).toBe("study/alpha-exp");
    expect(publicSdk.exp.score.earned).toBe(15);
    expect(publicSdk.exp.score.possible).toBe(15);
    expect(publicSdk.exp.evals["alpha"]?.description).toBe("Checks alpha reply behavior");
    expect(publicSdk.alphaDetail).not.toBeNull();
    const publicDetailJson = JSON.stringify(publicSdk.alphaDetail);
    expect(publicDetailJson).toContain("[redacted-custom_api_key]");
    expect(publicDetailJson).toContain("/home/[user]/");
  });

  test("collectEnvRedactionSecrets and fail-closed redaction property hold for arbitrary secrets", async () => {
    const collected = collectEnvRedactionSecrets({
      cwd,
      envFile: ".env",
      includeProcessEnv: false,
    });
    expect(collected).toEqual([{ key: "CUSTOM_API_KEY", value: "super-secret-value-987654321" }]);

    // Node util.parseEnv handles export syntax and inline comments consistently across CLI and redaction.
    const { mkdtemp, rm, writeFile: writeFileFs } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { Effect } = await import("effect");
    const { ProjectCredentials, projectCredentialsLayer } = await import(
      "../../packages/niceeval/src/cli/project-configuration.ts"
    );
    const dotenvDir = await mkdtemp(join(tmpdir(), "niceeval-dotenv-parse-"));
    try {
      await writeFileFs(
        join(dotenvDir, ".env"),
        [
          "# comment",
          "export EXPORTED_API_KEY=\"exported-secret-123456\" # inline comment",
          "PLAIN_TOKEN='plain-secret-654321'",
          "PREEXISTING_TOKEN=from-file-ignored",
        ].join("\n"),
      );
      const redactedFromExport = collectEnvRedactionSecrets({
        cwd: dotenvDir,
        envFile: ".env",
        includeProcessEnv: false,
      });
      expect(redactedFromExport).toEqual(
        expect.arrayContaining([
          { key: "EXPORTED_API_KEY", value: "exported-secret-123456" },
          { key: "PLAIN_TOKEN", value: "plain-secret-654321" },
        ]),
      );

      const targetEnv: NodeJS.ProcessEnv = { PREEXISTING_TOKEN: "from-process" };
      await Effect.runPromise(
        Effect.gen(function* () {
          const creds = yield* ProjectCredentials;
          yield* creds.prepare(dotenvDir);
        }).pipe(Effect.provide(projectCredentialsLayer(targetEnv))),
      );
      expect(targetEnv.EXPORTED_API_KEY).toBe("exported-secret-123456");
      expect(targetEnv.PLAIN_TOKEN).toBe("plain-secret-654321");
      expect(targetEnv.PREEXISTING_TOKEN).toBe("from-process");
    } finally {
      await rm(dotenvDir, { recursive: true, force: true });
    }

    expect(() =>
      assertNoUnredactedSecrets("leaked super-secret-value-987654321 here", collected, "summary.json"),
    ).toThrow(PublicRedactionError);

    expect(
      redactPublicText("Bearer tok_abcdefgh12345 sk-testkey123456 /Users/bob/work/repo"),
    ).toBe("Bearer [redacted] [redacted-key] /Users/[user]/work/repo");

    fc.assert(
      fc.property(
        fc.string({ minLength: 10, maxLength: 32 }).filter((s) => /^[A-Za-z0-9_-]+$/.test(s)),
        fc.string({ minLength: 2, maxLength: 16 }).filter((s) => /^[a-z][a-z0-9_-]*$/.test(s)),
        (secretVal, username) => {
          const secrets = [{ key: "TEST_API_KEY", value: secretVal }];
          const payload = {
            nested: {
              message: `token=${secretVal} path=/home/${username}/secret.txt`,
              items: [secretVal, `/Users/${username}/file.ts`],
            },
          };
          const redacted = redactPublicValue(payload, { secrets });
          const serialized = JSON.stringify(redacted);
          assertNoUnredactedSecrets(serialized, secrets, "property-test");
          expect(serialized).not.toContain(`/home/${username}/`);
          expect(serialized).not.toContain(`/Users/${username}/`);
        },
      ),
      { numRuns: 50 },
    );
  });
});
