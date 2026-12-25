import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";

describe("defineAgent with per-Attempt create(ctx)", () => {
  let projectDir: string;
  let logFile: string;
  let booksRunId: string;
  let passRunId: string;
  let collisionRunId: string;

  beforeAll(async () => {
    projectDir = await createJudgeProject("niceeval-direct-agent-create-", {
      config: `
        import { defineConfig } from "niceeval";
        export default defineConfig({});
      `,
      agent: `
        import { appendFileSync } from "node:fs";
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

        const LOG_FILE = ${JSON.stringify("__LOG_FILE__")};
        const INTERNAL_STATE = Symbol("internalState");
        const clients = new WeakMap<object, { id: string; books: string[]; turns: number }>();

        export const bookAgent = defineAgent({
          name: "book-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async create(ctx) {
            const state = { id: ctx.evalId + "#" + String(ctx.attempt?.index ?? 0), books: [] as string[], turns: 0 };
            ctx.onCleanup(async () => {
              appendFileSync(ctx.flags.logFile as string, "cleanup:create:" + state.id + "\\n");
            });
            const app = {
              addBook(title: string) {
                state.books.push(title);
                return [...state.books];
              },
              getState() {
                return { id: state.id, books: [...state.books], turns: state.turns };
              },
              [INTERNAL_STATE]: state,
            };
            clients.set(app, state);
            return app;
          },
          async send(input, ctx) {
            const state = clients.get(ctx.app);
            if (!state) throw new Error("ctx.app missing in send");
            if ((ctx.app as Record<PropertyKey, unknown>)[INTERNAL_STATE] !== state) {
              throw new Error("private symbol missing on ctx.app");
            }
            state.turns += 1;
            const summary = state.id + ":" + state.books.join(",") + ":" + input.text;
            return {
              status: "completed",
              events: [{ type: "message", role: "assistant", text: summary }],
            };
          },
          async after(ctx) {
            const id = ctx.app ? ctx.app.getState().id : "missing";
            appendFileSync(ctx.flags.logFile as string, "after:" + id + "\\n");
          },
        });

        export const otherAgent = defineAgent({
          name: "other-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async send(input) {
            return {
              status: "completed",
              events: [{ type: "message", role: "assistant", text: "other:" + input.text }],
            };
          },
        });

        export const collidingAgent = defineAgent({
          name: "colliding-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async create() {
            return { send: () => "boom" } as unknown as { ok: true };
          },
          async send() {
            return { status: "completed", events: [{ type: "message", role: "assistant", text: "ok" }] };
          },
        });
      `,
      evals: {
        "bound-a.eval.ts": `
          import { appendFileSync } from "node:fs";
          import { equals } from "niceeval/expect";
          import { bookAgent } from "../agent.ts";

          export default bookAgent.defineScoreEval({
            description: "bound eval A with per-Attempt state and LIFO cleanup",
            async test(t) {
              t.onCleanup(() => {
                // Runs before create() cleanup (LIFO).
                appendFileSync(t.flags.logFile as string, "cleanup:test:" + t.getState().id + "\\n");
              });
              t.addBook("Dune");
              await new Promise((r) => setTimeout(r, 25));
              const turn = await t.send("inspect");
              t.check(turn.reply, equals("bound-a#0:Dune:inspect")).gate().score(2).label("reply sees Attempt A state");
              t.check(t.getState().turns, equals(1)).score(1).label("send updated Attempt A state");
              t.check(Object.getOwnPropertySymbols(t).length, equals(0)).gate().label("private symbol not leaked onto t");
            },
          });
        `,
        "bound-b.eval.ts": `
          import { equals } from "niceeval/expect";
          import { bookAgent } from "../agent.ts";

          export default bookAgent.defineScoreEval({
            description: "bound eval B runs concurrently without cross-talk",
            async test(t) {
              t.addBook("Foundation");
              await new Promise((r) => setTimeout(r, 10));
              const turn = await t.send("summarize");
              t.check(turn.reply, equals("bound-b#0:Foundation:summarize")).gate().score(1).label("reply sees Attempt B state");
            },
          });
        `,
        "bound-pass.eval.ts": `
          import { equals } from "niceeval/expect";
          import { bookAgent } from "../agent.ts";

          export default bookAgent.defineEval({
            description: "bound pass eval via agent.defineEval",
            async test(t) {
              t.addBook("Neuromancer");
              const turn = await t.send("check");
              t.check(turn.reply, equals("bound-pass#0:Neuromancer:check")).label("reply sees pass eval state");
            },
          });
        `,
        "unbound.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals } from "niceeval/expect";

          export default defineScoreEval({
            description: "plain defineScoreEval still runs on DirectAgent with create",
            async test(t) {
              const turn = await t.send("hello");
              t.check(turn.reply, equals("unbound#0::hello")).gate().score(1).label("unbound eval runs with create()");
            },
          });
        `,
      },
      experiments: {
        "books.ts": `
          import { defineExperiment } from "niceeval";
          import { bookAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: bookAgent,
            evals: ["bound-a", "bound-b", "unbound"],
            flags: { logFile: ${JSON.stringify("__LOG_FILE__")} },
          });
        `,
        "books-pass.ts": `
          import { defineExperiment } from "niceeval";
          import { bookAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: bookAgent,
            evals: ["bound-pass"],
            flags: { logFile: ${JSON.stringify("__LOG_FILE__")} },
          });
        `,
        "mismatch.ts": `
          import { defineExperiment } from "niceeval";
          import { otherAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: otherAgent,
            evals: ["bound-a"],
          });
        `,
        "collision.ts": `
          import { defineExperiment } from "niceeval";
          import { collidingAgent } from "../agent.ts";
          export default defineExperiment({
            adapter: collidingAgent,
            evals: ["unbound"],
          });
        `,
      },
    });

    logFile = join(projectDir, "lifecycle.log");
    // Patch __LOG_FILE__ placeholder in generated experiment files.
    const { writeFile } = await import("node:fs/promises");
    for (const file of ["books.ts", "books-pass.ts"]) {
      const expPath = join(projectDir, "experiments", file);
      const expSrc = await readFile(expPath, "utf8");
      await writeFile(expPath, expSrc.replaceAll("__LOG_FILE__", logFile));
    }

    const books = await planAndRunExperiment(projectDir, "books");
    if (books.status !== "ready" || !books.run) throw new Error(`Expected books run, got ${books.status}`);
    booksRunId = books.run.runId;

    const pass = await planAndRunExperiment(projectDir, "books-pass");
    if (pass.status !== "ready" || !pass.run) throw new Error(`Expected pass run, got ${pass.status}`);
    passRunId = pass.run.runId;

    const collision = await planAndRunExperiment(projectDir, "collision");
    if (collision.status !== "ready" || !collision.run) throw new Error(`Expected collision run, got ${collision.status}`);
    collisionRunId = collision.run.runId;
  }, 30_000);

  afterAll(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  test("isolates per-Attempt state across concurrent evals, runs LIFO cleanup, and supports unbound evals", async () => {
    const [raw] = await showJsonDocuments(projectDir, [`run:${booksRunId}`]);
    const [rawPass] = await showJsonDocuments(projectDir, [`run:${passRunId}`]);
    const narrowed = narrowInspectionSuccess(raw!, "run.get");
    if (!narrowed.success) throw new Error(narrowed.reason);

    const verdicts = Object.fromEntries(narrowed.value.run.plannedAttempts.map((a) => [a.evalId, a.verdict]));
    expect(verdicts).toEqual({
      "bound-a": "scored",
      "bound-b": "scored",
      unbound: "scored",
    });

    const lines = (await readFile(logFile, "utf8")).trim().split("\n");
    const testCleanupIdx = lines.indexOf("cleanup:test:bound-a#0");
    const createCleanupIdx = lines.indexOf("cleanup:create:bound-a#0");
    expect(testCleanupIdx).toBeGreaterThanOrEqual(0);
    expect(createCleanupIdx).toBeGreaterThan(testCleanupIdx);
    expect(lines).toContain("after:bound-a#0");
    expect(lines).toContain("after:bound-b#0");
    expect(lines).toContain("after:unbound#0");

    const passNarrowed = narrowInspectionSuccess(rawPass!, "run.get");
    if (!passNarrowed.success) throw new Error(passNarrowed.reason);
    expect(passNarrowed.value.run.plannedAttempts[0]?.verdict).toBe("passed");
  });

  test("rejects agent-bound Eval when paired with a different Agent", async () => {
    await expect(planAndRunExperiment(projectDir, "mismatch")).rejects.toThrow(/cannot execute Adapter Eval/u);
  });

  test("fails cleanly when create() returns a key that collides with TestContext", async () => {
    const [raw] = await showJsonDocuments(projectDir, [`run:${collisionRunId}`]);
    const narrowed = narrowInspectionSuccess(raw!, "run.get");
    if (!narrowed.success) throw new Error(narrowed.reason);
    expect(narrowed.value.run.plannedAttempts[0]?.verdict).toBe("errored");
  });
});
