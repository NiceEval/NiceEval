import { rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { afterAll, beforeAll, expect, test } from "vitest";
import { planBatch } from "./fixtures/record-harness/experiment-batch.ts";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

let cwd: string;
let committed: Awaited<ReturnType<typeof inspect>>;
const recoveryKey = "inspection-under-write-lock";
const inspect = () =>
  Effect.runPromise(
    experimentHost.after.inspect({ cwd, experimentSelector: "runs", recoveryKey, currentHost: hostname() }),
  );

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-recovery-inspection-", { held: false });
  await writeFile(
    join(cwd, "experiments", "runs.ts"),
    `
    import { defineExperiment } from "niceeval";
    import adapter from "../adapter.ts";
    export default defineExperiment({ adapter, evals: ["first"], sharedState: { key: ${JSON.stringify(recoveryKey)} } });
  `,
  );
  const plan = await planBatch(cwd, ["runs"]);
  await Effect.runPromise(experimentHost.invocation.run({ plan }));
  committed = await inspect();
});

afterAll(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/state/README.md#shared-state-recovery
test("recovery inspection reads committed owner evidence while another connection holds the write lock", async () => {
  expect(committed).toMatchObject({ status: "ready", evidence: { key: recoveryKey, heartbeatAt: expect.any(String) } });
  const writer = new DatabaseSync(join(cwd, ".niceeval", "record-4.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(await inspect()).toEqual(committed);
  } finally {
    writer.close();
  }
});
