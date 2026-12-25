// 跨进程保证：文件与锁——旧版本进程仍在读写旧结果库时建立新库，两份库互不影响
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { expect, test as base } from "vitest";
import { olderStores, otherStore } from "../../packages/niceeval/src/record/sqlite/project-store.ts";
import { placeNewStore } from "../../packages/niceeval/src/run/archive/index.ts";
import { invokeCli } from "../integration/fixtures/judge-harness/harness.ts";

const client = `
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
const [path, readOnly, timeout] = process.argv.slice(1);
const database = new DatabaseSync(path, { readOnly: readOnly === "true", timeout: Number(timeout) });
console.log("open");
for await (const command of createInterface({ input: process.stdin })) {
  try {
    if (command === "read") console.log(database.prepare("SELECT value FROM kept").all().map((row) => row.value).join());
    else if (command === "lock") { database.exec("BEGIN IMMEDIATE"); console.log("locked"); }
    else if (command === "unlock") { database.exec("ROLLBACK"); console.log("unlocked"); }
    else { database.exec("INSERT INTO kept VALUES ('late')"); console.log("written"); }
  } catch (cause) { console.log(cause.message); }
}`;

interface Project {
  readonly cwd: string;
  readonly root: string;
  readonly store: string;
  /** Opens the store in another process without reading it. */
  readonly open: (options?: { readOnly?: boolean; timeout?: number }) => Promise<(command: string) => Promise<string>>;
}

function create(path: string) {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE kept (value TEXT); INSERT INTO kept VALUES ('old')");
  database.close();
}

const test = base.extend<{ project: Project }>({
  project: async ({}, use) => {
    const cwd = await mkdtemp(join(tmpdir(), "niceeval-old-store-"));
    const root = join(cwd, ".niceeval");
    await mkdir(root);
    const store = join(root, "record.sqlite");
    create(store);
    const stops: (() => Promise<unknown>)[] = [];
    await use({
      cwd,
      root,
      store,
      open: async ({ readOnly = false, timeout = 0 } = {}) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "--eval", client, store, String(readOnly), String(timeout)],
          { stdio: ["pipe", "pipe", "inherit"] },
        );
        const closed = new Promise((resolve) => child.once("close", resolve));
        stops.push(() => (child.kill("SIGKILL"), closed));
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        expect((await lines.next()).value).toBe("open");
        return async (command) => {
          child.stdin.write(`${command}\n`);
          return String((await lines.next()).value);
        };
      },
    });
    await Promise.all(stops.map((stop) => stop()));
    await rm(cwd, { recursive: true, force: true });
  },
});

const values = (path: string) => {
  const database = new DatabaseSync(path);
  try {
    expect(database.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    return database
      .prepare("SELECT value FROM kept")
      .all()
      .map((row) => row.value);
  } finally {
    database.close();
  }
};
const oldFiles = async (root: string) =>
  Object.fromEntries(
    await Promise.all(
      ["record.sqlite", "record.sqlite-wal", "record.sqlite-shm"].map(async (name) => [
        name,
        await readFile(join(root, name), "base64").catch(() => null),
      ]),
    ),
  );
const upgrade = (cwd: string) => invokeCli(cwd, ["run", "upgrade"]);

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("processes that hold the old store keep using it during and after an upgrade", async ({
  project: { cwd, root, store, open },
}) => {
  const unread = await open();
  const reader = await open({ readOnly: true });
  expect(await reader("read")).toBe("old");
  const waiter = await open({ timeout: 5_000 });
  expect(await waiter("read")).toBe("old");
  // In its own process: closing any descriptor of a file drops the locks this process holds on it.
  const blocker = await open();
  expect(await blocker("lock")).toBe("locked");
  let written = false;
  const waiting = waiter("write").finally(() => {
    written = true;
  });
  const before = await oldFiles(root);

  expect(await upgrade(cwd)).toMatchObject({ code: 0, stderr: "" });
  expect(await oldFiles(root)).toEqual(before);

  expect(written).toBe(false);
  expect(await blocker("unlock")).toBe("unlocked");
  expect(await waiting).toBe("written");
  expect(await unread("write")).toBe("written");
  expect(await reader("read")).toBe("old,late,late");
  expect(() => values(join(root, "record-4.sqlite"))).toThrow("no such table: kept");
  expect((await invokeCli(cwd, ["run", "list"])).stdout).toBe("No Runs found.\n");
  expect(values(store)).toEqual(["old", "late", "late"]);
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("a process that still writes the newest old store stops the upgrade, an older one does not", async ({
  project: { cwd, root, open },
}) => {
  const writer = await open();
  expect(await writer("write")).toBe("written");
  const before = await oldFiles(root);
  const refused = await upgrade(cwd);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("error: store-in-use\n");
  expect(refused.stderr).toContain("record.sqlite-wal");
  expect(await oldFiles(root)).toEqual(before);
  expect(await readdir(root)).not.toContain("record-4.sqlite");

  // Only the newest old store can still have a Run going.
  await writeFile(join(root, "record-3.sqlite"), "never opened");
  await writeFile(join(root, "record-3.sqlite-wal"), "");
  expect((await upgrade(cwd)).code).toBe(0);
  expect(await writer("read")).toBe("old,late");
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("store files are recognized by name only", async ({ project: { root, store } }) => {
  const current = join(root, "record-4.sqlite");
  expect([olderStores(current), otherStore(current)?.newer]).toEqual([[store], false]);
  for (const name of ["record-2.sqlite", "record-4.sqlite", "record-10.sqlite", "record-04.sqlite", "record-x.sqlite"])
    await writeFile(join(root, name), "not a database");
  expect(olderStores(current)).toEqual([join(root, "record-2.sqlite"), store]);
  expect(otherStore(current)).toEqual({ path: join(root, "record-10.sqlite"), newer: true });
  expect(olderStores(join(root, "missing", "record-4.sqlite"))).toEqual([]);
});

// @feature docs/feature/result-retention/README.md#old-store-untouched
test("without hard links a new store still never replaces an existing one", async ({ project: { root } }) => {
  // No system links a directory, so a directory takes the path of a file system without hard links.
  const fresh = async (name: string) => {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "content"), name);
    return join(root, name);
  };
  const store = join(root, "record-4.sqlite");
  const [first, second] = [await fresh("first"), await fresh("second")];
  await mkdir(`${store}.placing`);
  expect(() => placeNewStore(first, store)).toThrow("another process is creating");
  await rm(`${store}.placing`, { recursive: true });
  expect(placeNewStore(first, store)).toBe("placed");
  expect(placeNewStore(second, store)).toBe("already-exists");
  expect(await readFile(join(store, "content"), "utf8")).toBe("first");
  expect((await readdir(root)).sort()).toEqual(["record-4.sqlite", "record.sqlite", "second"]);
});
