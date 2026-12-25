import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Effect, Result } from "effect";
import { beforeAll, expect, test } from "vitest";
import type { InspectionSuccessDocumentFor } from "niceeval/inspection";
import { makeRecordRoot, NodeRecordLive, recordHost } from "../../packages/niceeval/src/record/index.ts";
import { NiceEvalRecordAttachments } from "../../packages/niceeval/src/record/family/current.ts";
import {
  chatToolResponse,
  createJudgeProject,
  invokeCli,
  OpenAIProvider,
  planAndRunExperiment,
  showJsonDocuments,
  startHttpServer,
} from "./fixtures/judge-harness/harness.ts";

/** The Judge takes as many milliseconds as its rubric says, and is satisfied unless the rubric says "never". */
const judge = (milliseconds: number, rubric = "ok") => `t.judge("answer", "${rubric} after ${milliseconds} ms")`;
const timer = `new Promise((resolve) => setTimeout(resolve, 30))`;

const EVALS = {
  absent: { body: `${judge(1)}.gate(0.5);`, control: ["none"] },
  // Deferred until awaited, so this one never starts.
  "never-started": { body: `t.require(1, equals(1));`, control: ["none"] },
  awaited: { body: `await ${judge(100)}.require(0.5);`, control: ["continued"] },
  unmet: { body: `await ${judge(1, "never")}.require(0.5);`, control: ["stopped"] },
  // The timer wins, so how long the Judge took decided what ran next.
  raced: { body: `await Promise.race([${judge(600)}.require(0.5), ${timer}]); t.check(1, equals(1));`, control: ["pending", "none"] },
  "raced-unmet": { body: `await Promise.race([${judge(600, "never")}.require(0.5), ${timer}]);`, control: ["pending"] },
  "raced-returned": {
    body: `await Promise.race([${judge(100)}.require(0.5), ${timer}]); await new Promise((resolve) => setTimeout(resolve, 600));`,
    control: ["continued"],
  },
  // Nobody waits for the first, the second loses a race, and both return after the test.
  crossed: {
    body: `${judge(100)}.require(0.5); await Promise.race([${judge(1500)}.require(0.5), ${timer}]);`,
    control: ["continued", "pending"],
  },
  interrupted: { body: `await ${judge(20_000)}.require(0.5);`, fields: `timeoutMs: 1_000,`, control: ["pending"] },
} as const satisfies Record<string, { body: string; fields?: string; control: readonly string[] }>;

let controls: Record<string, readonly unknown[]>;
const stops: Record<string, unknown> = {};
const calls: string[] = [];

beforeAll(async () => {
  const server = await startHttpServer(async (_request, body, response) => {
    const payload = JSON.parse(body);
    const [, rubric, milliseconds] = /(ok|never) after (\d+) ms/u.exec(body)!;
    calls.push(`${rubric} ${milliseconds}`);
    await delay(Number(milliseconds), undefined, { ref: false });
    const { evidenceIds } = JSON.parse(payload.messages[2].content);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      chatToolResponse(
        "record_score_match",
        {
          choice: rubric === "ok" ? "satisfied" : "not-satisfied",
          rationale: "fixture",
          ...(evidenceIds === undefined ? {} : { citations: [evidenceIds[0]] }),
        },
        payload.model,
      ),
    );
  });
  let cwd: string | undefined;
  try {
    cwd = await createJudgeProject("niceeval-require-control-", {
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({ name: "quiet", evidenceCoverage: completeEvidenceCoverage,
          send: async () => ({ status: "completed", events: [] }) });
      `,
      evals: Object.fromEntries(
        Object.entries(EVALS).map(([id, spec]) => [
          `${id}.eval.ts`,
          `import { defineEval } from "niceeval";
           import { equals } from "niceeval/expect";
           export default defineEval({ ${"fields" in spec ? spec.fields : ""} async test(t) { ${spec.body} } });`,
        ]),
      ),
      experiments: {
        "all.ts": `
          import { defineExperiment } from "niceeval";
          import agent from "../agent.ts";
          export default defineExperiment({ adapter: agent, attempts: 1 });
        `,
      },
    });
    const judgeProvider = OpenAIProvider({ model: "control-fixture", baseUrl: server.baseUrl, apiKey: "fixture-key" });
    const { run } = await planAndRunExperiment(cwd, "all", { config: { maxConcurrency: 9, judgeProvider }, rerun: "all" });
    controls = await readControls(cwd);
    for (const { evalId, publication } of run!.slots) {
      if (publication.state !== "published" || !["raced", "awaited", "unmet"].includes(evalId)) continue;
      const [document] = await showJsonDocuments(cwd, [publication.attemptLocator]);
      const shown = await invokeCli(cwd, ["show", publication.attemptLocator, "assertions"]);
      const { stoppedAt } = (document as InspectionSuccessDocumentFor<"attempt.get">).attempt;
      stops[evalId] = { shown: shown.code, stopped: stoppedAt.state === "available" && stoppedAt.value !== null };
    }
  } finally {
    await server.close();
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);

function readControls(cwd: string): Promise<Record<string, readonly unknown[]>> {
  const root = makeRecordRoot(join(cwd, ".niceeval"));
  if (Result.isFailure(root)) throw new Error("Invalid fixture root");
  return Effect.runPromise(
    Effect.gen(function* () {
      const reader = yield* recordHost.openRead({ root: root.success });
      const found: Record<string, readonly unknown[]> = {};
      for (const ref of (yield* reader.selectRuns()).runRefs) {
        const run = yield* reader.readRun(ref);
        if (run.state !== "available") throw new Error("Missing Run");
        for (const { attempt: member } of run.value.members) {
          if (member === undefined) continue;
          const attempt = yield* reader.readAttempt(member);
          if (attempt.state !== "available") throw new Error("Missing Attempt");
          const read = yield* reader.read(attempt.value.grading.owner, NiceEvalRecordAttachments.assertions);
          if (read.state !== "available") throw new Error(`Missing Assertions: ${read.state}`);
          found[attempt.value.document.evalId] = read.value.entries.map(({ control }) =>
            control.state === "available" ? control.value : control,
          );
        }
      }
      return found;
    }).pipe(Effect.scoped, Effect.provide(NodeRecordLive)),
  );
}

// @feature docs/feature/assertions/architecture/README.md
test.each(Object.entries(EVALS).map(([id, { control }]) => [id, control] as const))(
  "%s is stored with what require() did to the later steps: %j",
  (id, control) => {
    expect(controls[id]).toEqual(control);
  },
);

// @feature docs/feature/assertions/architecture/README.md
test("a Judge that is still running when the test ends is not asked again", () => {
  for (const call of ["ok 600", "never 600", "ok 1500"]) expect(calls.filter((made) => made === call)).toHaveLength(1);
});

// @feature docs/feature/assertions/architecture/README.md
test("show opens an Attempt with a pending require() and does not name it as the place where the test stopped", () => {
  expect(stops).toEqual({
    raced: { shown: 0, stopped: false },
    awaited: { shown: 0, stopped: false },
    unmet: { shown: 0, stopped: true },
  });
});
