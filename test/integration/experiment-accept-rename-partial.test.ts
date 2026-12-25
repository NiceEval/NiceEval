import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Effect, Result } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { runHost } from "niceeval/run/host";

const config = { maxConcurrency: 2, maxRetries: 0 };

let cwd: string;
let originRunId: string;
const locatorsByEval = new Map<string, string>();

async function writeProjectFile(root: string, rel: string, content: string) {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
}

beforeAll(async () => {
  cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-accept-rename-partial-"));

  await writeProjectFile(
    cwd,
    "package.json",
    JSON.stringify({ name: "accept-rename-partial-fixture", private: true, type: "module" }),
  );
  await writeProjectFile(
    cwd,
    "support/rates.ts",
    `export const EXPECTED_TAX = "10%";\n`,
  );
  await writeProjectFile(
    cwd,
    "agents/bot.ts",
    `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({
  name: "billing-bot",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return {
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "ok:" + input.text }],
    };
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "evals/billing/invoice.eval.ts",
    `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";
export default defineEval({
  async test(t) {
    const turn = await t.send("invoice");
    t.check(turn.reply, includes("invoice"));
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "evals/billing/refund.eval.ts",
    `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";
export default defineEval({
  async test(t) {
    const turn = await t.send("refund");
    t.check(turn.reply, includes("refund"));
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "evals/billing/tax.eval.ts",
    `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";
import { EXPECTED_TAX } from "../../support/rates.ts";
export default defineEval({
  async test(t) {
    const turn = await t.send("tax-" + EXPECTED_TAX);
    t.check(turn.reply, includes("tax-"));
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "experiments/billing-v1.ts",
    `import { defineExperiment } from "niceeval";
import bot from "../agents/bot.ts";
export default defineExperiment({
  description: "Billing v1",
  adapter: bot,
  evals: ["billing/"],
});
`,
  );

  // 1. Run baseline under billing-v1
  const planned = await Effect.runPromise(
    experimentHost.invocation.plan({ cwd, experimentSelector: "billing-v1", config }),
  );
  if (planned.status !== "ready") throw new Error(`Could not plan billing-v1: ${JSON.stringify(planned)}`);
  const executed = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
  expect(executed.receipt.completion).toBe("completed");
  originRunId = executed.receipt.createdRunIds[0]!;
  const originRun = (await Effect.runPromise(runHost.get({ cwd, runId: originRunId }))).run;
  for (const slot of originRun.slots) {
    if (slot.publication.state !== "published") throw new Error(`Expected published slot for ${slot.evalId}`);
    locatorsByEval.set(slot.evalId, slot.publication.attemptLocator);
  }

  // 2. Rename experiment billing-v1 -> billing AND mutate shared module support/rates.ts (only affects billing/tax)
  await rm(join(cwd, "experiments/billing-v1.ts"));
  await writeProjectFile(
    cwd,
    "experiments/billing.ts",
    `import { defineExperiment } from "niceeval";
import bot from "../agents/bot.ts";
export default defineExperiment({
  description: "Billing renamed",
  adapter: bot,
  evals: ["billing/"],
});
`,
  );
  await writeProjectFile(
    cwd,
    "support/rates.ts",
    `export const EXPECTED_TAX = "15%";\n`,
  );
}, 30_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

describe("selective locator acceptance across renamed Experiment (--to)", () => {
  test("whole-Run rename rejects partial invalidation with guidance to accept --to", async () => {
    const plan = await Effect.runPromise(
      experimentHost.rename.plan({ cwd, sourceRunId: originRunId, newId: "billing", config }),
    );
    expect(plan.blocked?.reason).toBe("rename-identity-mismatch");
    expect(plan.blocked?.detail).toContain("niceeval exp accept @<locator>... --to billing");
  });

  test("accept without targetExperimentId explains --to when origin Experiment was renamed", async () => {
    const invoiceLoc = locatorsByEval.get("billing/invoice")!;
    const res = await Effect.runPromise(
      Effect.result(experimentHost.accept({ cwd, locators: [invoiceLoc], config })),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) {
      expect(res.failure.code).toBe("adoption-target-experiment-not-found");
      expect(res.failure.message).toContain("--to <target-experiment-id>");
    }
  });

  test("accept with targetExperimentId still rejects changed Eval under experiment-rename/v1", async () => {
    const taxLoc = locatorsByEval.get("billing/tax")!;
    const res = await Effect.runPromise(
      Effect.result(experimentHost.accept({ cwd, locators: [taxLoc], targetExperimentId: "billing", config })),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) {
      expect(res.failure.code).toBe("accept-ineligible");
    }
  });

  test("accept with targetExperimentId adopts unchanged locators and subsequent plan reuses them", async () => {
    const invoiceLoc = locatorsByEval.get("billing/invoice")!;
    const refundLoc = locatorsByEval.get("billing/refund")!;
    const accepted = await Effect.runPromise(
      experimentHost.accept({
        cwd,
        locators: [invoiceLoc, refundLoc],
        targetExperimentId: "billing",
        config,
      }),
    );
    expect(accepted).toHaveLength(2);
    expect(accepted.map((a) => a.sourceLocator).sort()).toEqual([invoiceLoc, refundLoc].sort());

    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({ cwd, experimentSelector: "billing", config, preview: true }),
    );
    if (planned.status !== "ready" || !planned.dry) throw new Error(`Expected ready dry plan: ${JSON.stringify(planned)}`);
    const byEval = new Map(planned.dry.slots.map((s) => [s.target.evalId, s]));
    expect(byEval.get("billing/invoice")?.state).toBe("reuse");
    expect(byEval.get("billing/refund")?.state).toBe("reuse");
    expect(byEval.get("billing/tax")?.state).toBe("gap");
  });
});
