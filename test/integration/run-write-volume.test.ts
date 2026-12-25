import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { beforeAll, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { runHost } from "niceeval/run/host";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

/** Every stored row, keyed by table and content, so an insert and an update both appear as one new row. */
function storedRows(cwd: string): Map<string, number> {
  const database = new DatabaseSync(join(cwd, ".niceeval", "record-4.sqlite"), { readOnly: true });
  try {
    database.exec("BEGIN");
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
    const rows = new Map<string, number>();
    for (const { name } of tables) {
      for (const row of database.prepare(`SELECT * FROM "${String(name)}"`).iterate()) {
        const values = Object.values(row).map((value) =>
          value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value,
        );
        const key = `${String(name)}\n${JSON.stringify(values)}`;
        rows.set(key, key.length);
      }
    }
    return rows;
  } finally {
    database.close();
  }
}

function written(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>) {
  const rows: Record<string, number> = {};
  let bytes = 0;
  for (const [key, size] of after) {
    if (before.has(key)) continue;
    const table = key.slice(0, key.indexOf("\n"));
    rows[table] = (rows[table] ?? 0) + 1;
    bytes += size;
  }
  return { rows, bytes };
}

async function until(boundary: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await setTimeout(10)) if (await ready()) return;
  throw new Error(`Timed out waiting until ${boundary}`);
}

/** Publishes two of `planned` Attempts, one at a time, and measures what each publication wrote. */
async function measure(planned: number) {
  const cwd = await createRecordProject("niceeval-write-volume-", { held: false });
  const abort = new AbortController();
  let running: Promise<unknown> | undefined;
  try {
    const gates = join(cwd, "gates");
    await writeFile(
      join(cwd, "evals", "first.eval.ts"),
      `
        import { existsSync, writeFileSync } from "node:fs";
        import { setTimeout } from "node:timers/promises";
        import adapter from "../adapter.ts";
        let started = 0;
        export default adapter.defineEval({
          async test(t) {
            const turn = ++started;
            writeFileSync(${JSON.stringify(gates)} + "/entered-" + turn, "1");
            while (!existsSync(${JSON.stringify(gates)} + "/release-" + turn) && !existsSync(${JSON.stringify(gates)} + "/stop")) await setTimeout(5);
            t.ready();
          },
        });
      `,
    );
    await writeFile(
      join(cwd, "experiments", "runs.ts"),
      `
        import { defineExperiment } from "niceeval";
        import adapter from "../adapter.ts";
        export default defineExperiment({ adapter, evals: ["first"], attempts: ${planned} });
      `,
    );
    const plan = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd,
        experimentSelector: "runs",
        config: { maxConcurrency: 1 },
        overrides: { rerun: "all", earlyExit: false },
      }),
    );
    if (plan.status !== "ready") throw new Error("Expected a ready Experiment plan");
    running = Effect.runPromise(experimentHost.invocation.run({ plan: plan.plan, signal: abort.signal }));
    running.catch(() => undefined);
    const publications = [];
    await until("the first Attempt starts", () => existsSync(join(gates, "entered-1")));
    const { runs } = await Effect.runPromise(runHost.list({ cwd }));
    expect(runs[0]?.coverage).toMatchObject({ expected: planned, published: 0 });
    let before = storedRows(cwd);
    for (const turn of [1, 2]) {
      await writeFile(join(gates, `release-${turn}`), "1");
      await until(`${turn} Attempts are published`, async () => (await Effect.runPromise(runHost.list({ cwd }))).runs[0]?.coverage.published === turn);
      await until(`Attempt ${turn + 1} starts`, () => existsSync(join(gates, `entered-${turn + 1}`)));
      const after = storedRows(cwd);
      publications.push(written(before, after));
      before = after;
    }
    return publications;
  } finally {
    await writeFile(join(cwd, "gates", "stop"), "1").catch(() => undefined);
    abort.abort();
    await running?.catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  }
}

let small: Awaited<ReturnType<typeof measure>>;
let large: Awaited<ReturnType<typeof measure>>;

beforeAll(async () => {
  small = await measure(50);
  large = await measure(500);
}, 60_000);

// @feature docs/feature/result-retention/README.md#bounded-writes
test("one publication writes the same rows and bytes however many Attempts the Run plans", () => {
  expect(large.map(({ rows }) => rows)).toEqual(small.map(({ rows }) => rows));
  // Identities and timings vary by a few characters; 450 more planned positions must not show up.
  for (const [index, publication] of large.entries()) {
    expect(publication.bytes - small[index]!.bytes).toBeLessThan(450);
  }
});
