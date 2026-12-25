// 跨进程保证：进程终止与信号——被强杀且附件缺失的 Run 不能收口，只能由用户删除
import { cp, mkdtemp, realpath, rm, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Effect, Result } from "effect";
import { execa } from "execa";
import { experimentHost } from "niceeval/experiment/host";
import { runHost } from "niceeval/run/host";
import { afterAll, beforeAll, expect, test } from "vitest";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

const packageRoot = new URL("../../packages/niceeval/", import.meta.url);
const require = createRequire(new URL("package.json", packageRoot));
const { createRunWriterGeneration } =
  require("./src/run/storage/owner-identity.ts") as typeof import("../../packages/niceeval/src/run/storage/owner-identity.ts");
const { currentProcessOwnerIdentity } =
  require("./src/coordination/platform/node-process-identity.ts") as typeof import("../../packages/niceeval/src/coordination/platform/node-process-identity.ts");
const { makeProjectDatabasePortable } =
  require("./src/record/sqlite/database.ts") as typeof import("../../packages/niceeval/src/record/sqlite/database.ts");

/** Two unfinished Runs of one killed Invocation. Each published `first` and was still executing `held`. */
let killed: string;
let runIds: [string, string];
let invocationId: string;
const copies: string[] = [];

beforeAll(async () => {
  killed = await createRecordProject("niceeval-damage-", { held: true });
  copies.push(killed);
  await copyFile(join(killed, "experiments/runs.ts"), join(killed, "experiments/sibling.ts"));
  await writeFile(
    join(killed, "niceeval.config.ts"),
    `import { defineConfig } from "niceeval";\nexport default defineConfig({ maxConcurrency: 4, maxRetries: 0 });\n`,
  );
  const cli = fileURLToPath(new URL("bin/niceeval.js", packageRoot));
  const owner = execa(
    process.execPath,
    [...process.execArgv, cli, "exp", "--experiment", "runs", "--experiment", "sibling", "--json"],
    { cwd: killed, reject: false },
  );
  let exited = false;
  void owner.then(() => { exited = true; });
  try {
    for (;;) {
      if (exited) throw new Error(`exp exited before both Runs published\n${(await owner).stderr}`);
      const listed = await Effect.runPromise(Effect.result(runHost.list({ cwd: killed })));
      if (Result.isSuccess(listed) && listed.success.runs.length === 2 && publishedRuns(killed) === 2) {
        const [one, two] = listed.success.runs;
        runIds = [one!.runId, two!.runId];
        invocationId = one!.invocationId;
        break;
      }
      await delay(50);
    }
  } finally {
    owner.kill("SIGKILL");
    await owner;
  }
}, 30_000);
afterAll(() => Promise.all(copies.map((cwd) => rm(cwd, { recursive: true, force: true }))));

const recordOf = (cwd: string) => join(cwd, ".niceeval", "record-4.sqlite");
function read(cwd: string, sql: string) {
  const database = new DatabaseSync(recordOf(cwd), { readOnly: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}
const publishedRuns = (cwd: string) =>
  Number(read(cwd, "SELECT count(DISTINCT run_id) count FROM ne19_attempts WHERE phase='published'")[0]!.count);

/** Edits rows the store protects, as a disk or an earlier producer could have left them. */
function rewrite(cwd: string, edit: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(recordOf(cwd));
  try {
    const triggers = database.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
    for (const { name } of triggers) database.exec(`DROP TRIGGER "${String(name)}"`);
    edit(database);
    for (const { sql } of triggers) database.exec(String(sql));
  } finally {
    database.close();
  }
}
const dropReferenced = (runId: string) => (database: DatabaseSync) => {
  const target = database.prepare(`SELECT t.attachment_id id FROM ne19_attachments a
    JOIN ne19_attachment_references r USING(attachment_id)
    JOIN ne19_attachments t ON t.run_id=a.run_id AND t.owner_kind=r.target_owner_kind AND t.family=r.target_family
    WHERE a.run_id=? AND a.canonical_payload IS NOT NULL AND t.attachment_id<>a.attachment_id LIMIT 1`).get(runId);
  if (target === undefined) throw new Error("The Run has no referenced Attachment");
  database.prepare("DELETE FROM ne19_attachments WHERE attachment_id=?").run(target.id!);
};
const dropRunChunk = (runId: string) => (database: DatabaseSync) => {
  const target = database.prepare(`SELECT c.content_id id FROM ne19_contents c JOIN ne19_attachments a USING(attachment_id)
    WHERE a.run_id=? AND a.owner_kind='run' AND a.canonical_payload IS NOT NULL AND c.chunk_count>0 LIMIT 1`).get(runId);
  if (target === undefined) throw new Error("The Run has no finished Content");
  database.prepare("DELETE FROM ne19_content_chunks WHERE content_id=? AND ordinal=0").run(target.id!);
};

async function copyOf(...damage: ((database: DatabaseSync) => void)[]) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-damage-copy-"));
  copies.push(cwd);
  await cp(killed, cwd, { recursive: true, verbatimSymlinks: true });
  rewrite(cwd, (database) => { for (const edit of damage) edit(database); });
  return cwd;
}
const contents = (cwd: string) => [
  "ne19_runs", "ne19_run_recoveries", "ne19_run_tombstones", "ne19_case_locks", "ne19_invocation_sessions",
  "ne19_bindings", "ne19_run_publication_clock",
].map((table) => read(cwd, `SELECT * FROM ${table}`));
const deleting = async (cwd: string, runId: string) => {
  const result = await Effect.runPromise(Effect.result(runHost.delete({ cwd, runId })));
  return Result.isSuccess(result) ? result.success.state : result.failure.code;
};
const sessionOf = async (cwd: string) =>
  (await Effect.runPromise(experimentHost.invocationStatus.show({ cwd, invocationSelector: invocationId }))).session;

// @feature docs/feature/run/architecture/lifecycle.md
test.each([["a referenced Attachment", dropReferenced], ["a Content chunk", dropRunChunk]] as const)(
  "a dead Run without %s is reported unchanged each time it is recovered",
  { timeout: 15_000 },
  async (_, damage) => {
    const [runId] = runIds;
    const cwd = await copyOf(damage(runId));
    const before = contents(cwd);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await invokeCli(cwd, ["run", "recover", runId, "--yes", "--json"]);
      expect(refused.code, refused.stderr).toBe(1);
      expect(JSON.parse(refused.stdout)).toEqual({
        operation: "run.recover",
        outcome: "failed",
        error: { code: "run-damaged", runId, missing: [expect.objectContaining({ family: expect.any(String) })] },
      });
      expect(contents(cwd)).toEqual(before);
    }
  },
);

// @feature docs/feature/run/architecture/lifecycle.md
test("deleting the last damaged Run of an Invocation ends its Session and frees its locks", { timeout: 15_000 }, async () => {
  const [one, two] = runIds;
  const cwd = await copyOf(dropReferenced(one), dropReferenced(two));
  expect(await deleting(cwd, one)).toBe("deleted");
  expect(await sessionOf(cwd)).toMatchObject({ status: "active" });
  expect(await deleting(cwd, two)).toBe("deleted");
  expect(await sessionOf(cwd)).toMatchObject({ status: "interrupted" });
  expect(read(cwd, "SELECT * FROM ne19_case_locks")).toEqual([]);
  expect(makeProjectDatabasePortable(recordOf(cwd))).toBe(true);
  const opened = await invokeCli(cwd, ["run", "list", "--record", recordOf(cwd), "--json"]);
  expect(opened.code, opened.stderr).toBe(0);
});

// @feature docs/feature/run/architecture/lifecycle.md
test("an unfinished Run is not deleted while it can close, or while its owner may still run", { timeout: 15_000 }, async () => {
  const [runId, sibling] = runIds;
  const alive = createRunWriterGeneration("alive");
  const setWriter = (generation: string) => (database: DatabaseSync) =>
    database.prepare("UPDATE ne19_runs SET writer_generation=? WHERE run_id=?").run(generation, runId);
  const session = (database: DatabaseSync) => {
    database.prepare("DELETE FROM ne19_runs WHERE run_id=?").run(sibling);
    const { host, pid, bootId, processStart } = currentProcessOwnerIdentity();
    database.prepare("UPDATE ne19_invocation_sessions SET owner_host=?,owner_pid=?,owner_boot_id=?,owner_process_start=?")
      .run(host, pid, bootId, processStart);
  };
  for (const [cwd, code] of [
    [await copyOf(), "run-active"],
    [await copyOf(dropReferenced(runId), setWriter(alive)), "run-active"],
    [await copyOf(dropReferenced(runId), setWriter("no-process-identity")), "run-owner-termination-unproven"],
    [await copyOf(dropReferenced(runId), session), "run-delete-failed"],
  ] as const) {
    const before = contents(cwd);
    const result = await deleting(cwd, runId);
    expect(result).toBe(code);
    expect(contents(cwd)).toEqual(before);
  }
});

// @feature docs/feature/run/cli.md
test("recovering every orphan closes the sound Run and fails for the damaged one", { timeout: 15_000 }, async () => {
  const [damaged, sound] = runIds;
  const cwd = await copyOf(dropReferenced(damaged));
  const recovered = await invokeCli(cwd, ["run", "recover", "--orphaned", "--yes", "--json"]);
  expect(recovered.code).not.toBe(0);
  expect(JSON.parse(recovered.stdout).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ runId: damaged, outcome: "failed", reason: "run-damaged" }),
    expect.objectContaining({ runId: sound, outcome: "recovered" }),
  ]));
  expect(await deleting(cwd, damaged)).toBe("deleted");
});
