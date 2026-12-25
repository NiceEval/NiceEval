// 跨进程保证：进程终止与信号——Experiment Host 完成或被中断后，宿主进程不留监听端口与数据库线程，自然退出。
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

const host = fileURLToPath(new URL("../integration/fixtures/experiment-host/embedding.ts", import.meta.url));
let cwd: string;

beforeAll(async () => {
  cwd = await createRecordProject("niceeval-host-interruption-", { held: false });
  await writeFile(
    join(cwd, "resource-adapter.ts"),
    `
    import { appendFileSync, writeFileSync } from "node:fs";
    import { createServer } from "node:net";
    import { defineAdapter } from "niceeval";
    const file = (name: string) => new URL("./" + name, import.meta.url);
    export const resourceAdapter = (mode: "success" | "interruption") => defineAdapter({
      name: "resource-" + mode,
      behaviorRevision: "1",
      cleanupTimeoutMs: 1_000,
      async create(context) {
        const record = (event: string) => appendFileSync(file(mode + ".journal"), event + "\\n");
        const resource = createServer((socket) => socket.end("host-resource\\n"));
        await new Promise<void>((resolve) => resource.listen(0, "127.0.0.1", resolve));
        const cleanupBegan = Promise.withResolvers<void>();
        const lateCheck = Promise.withResolvers<void>();
        const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        context.onCleanup(async (cleanup) => {
          record(context.signal.aborted === (mode === "interruption") && !cleanup.signal.aborted &&
            cleanup.signal !== context.signal && Object.isFrozen(cleanup) && cleanup.timeoutMs === 1_000
            ? "cleanup-independent-live-frozen" : "cleanup-invalid-context");
          cleanupBegan.resolve();
          if (mode === "interruption") {
            await lateCheck.promise;
            await aborted(cleanup.signal);
            record("cleanup-window-aborted");
          }
          await new Promise<void>((resolve) => resource.close(() => resolve()));
          record("released");
        });
        context.signal.addEventListener("abort", () => {
          const reason = context.signal.reason;
          record(reason?.kind === "cancelled" && Object.isFrozen(reason) ? "attempt-cancelled" : "invalid-attempt-reason");
        }, { once: true });
        writeFileSync(file(mode + ".port"), String((resource.address() as { port: number }).port));
        record("acquired");
        return {
          entered() { record("test-entered"); writeFileSync(file(mode + ".entered"), "ready"); },
          onAbort(callback: () => void) { context.signal.addEventListener("abort", callback, { once: true }); },
          async waitForCleanup() { await aborted(context.signal); await cleanupBegan.promise; },
          journal: { record, lateCheckDone: () => lateCheck.resolve() },
        };
      },
    });
  `,
  );
  for (const mode of ["success", "interruption"]) {
    await writeFile(
      join(cwd, "experiments", `${mode}.ts`),
      `
      import { defineExperiment } from "niceeval";
      import adapter from "../evals/${mode}.adapter.ts";
      export default defineExperiment({ adapter, evals: ["${mode}"], attempts: 1 });
    `,
    );
    await writeFile(
      join(cwd, "evals", `${mode}.adapter.ts`),
      `import { resourceAdapter } from "../resource-adapter.ts";\nexport default resourceAdapter("${mode}");\n`,
    );
  }
  await writeFile(
    join(cwd, "evals", "success.eval.ts"),
    `
    import { equals } from "niceeval/expect";
    import adapter from "./success.adapter.ts";
    export default adapter.defineEval({ test(t) { t.entered(); t.check(1, equals(1)); } });
  `,
  );
  await writeFile(
    join(cwd, "evals", "interruption.eval.ts"),
    `
    import { equals } from "niceeval/expect";
    import adapter from "./interruption.adapter.ts";
    export default adapter.defineEval({
      async test(t) {
        const { journal } = t;
        const attempt = (name: string) => {
          try { t.check(1, equals(1)); journal.record(name + "-accepted"); }
          catch { journal.record(name + "-rejected"); }
        };
        t.onAbort(() => attempt("abort-check"));
        const cleanup = t.waitForCleanup();
        t.entered();
        await cleanup;
        attempt("late-check");
        journal.lateCheckDone();
      },
    });
  `,
  );
});

afterAll(() => rm(cwd, { recursive: true, force: true }));

// @use-case docs/feature/eval/use-case/eval-native-operations.md
test("a Host caller can interrupt an Invocation, keep its own Cause, and run again", { timeout: 60_000 }, async () => {
  for (const mode of ["success", "interruption", "success"]) {
    const run = await execa(process.execPath, [...process.execArgv, host, cwd, mode], { reject: false, timeout: 30_000 });
    expect(run.exitCode, run.stderr).toBe(0);
  }
  const journal = async (mode: string) => (await readFile(join(cwd, `${mode}.journal`), "utf8")).trim().split("\n");
  const success = ["acquired", "test-entered", "cleanup-independent-live-frozen", "released"];
  expect(await journal("success")).toEqual([...success, ...success]);
  expect(await journal("interruption")).toEqual([
    "acquired",
    "test-entered",
    "attempt-cancelled",
    "abort-check-rejected",
    "cleanup-independent-live-frozen",
    "late-check-rejected",
    "cleanup-window-aborted",
    "released",
  ]);
});
