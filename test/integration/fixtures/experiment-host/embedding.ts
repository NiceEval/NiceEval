// Child process for experiment-host-interruption.test.ts: argv is the project directory and the mode.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Cause, Effect, Exit, Fiber } from "effect";
import {
  experimentHost,
  type ExperimentHostError,
  type ExperimentHostInvocationPlanResult,
  type ExperimentHostInvocationResult,
} from "niceeval/experiment/host";

const cwd = process.argv[2]!;
const mode = process.argv[3] === "interruption" ? "interruption" : "success";
const INTERRUPTOR = 73421;

async function waitFor(ready: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 10_000;
  while (!(await ready())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(10);
  }
}

async function request(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (response += chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(response));
  });
}

const selection = {
  cwd,
  experimentSelector: mode,
  config: { timeoutMs: 60_000, maxConcurrency: 1 },
  overrides: { rerun: "all" as const },
};
// The annotations prove that the caller has no service left to provide.
const planning: Effect.Effect<ExperimentHostInvocationPlanResult, ExperimentHostError> =
  experimentHost.invocation.plan(selection);
const planned = await Effect.runPromise(planning);
if (planned.status !== "ready") throw new Error(`Expected a ready plan, got ${planned.status}`);
const running: Effect.Effect<ExperimentHostInvocationResult, ExperimentHostError> = experimentHost.invocation.run({
  plan: planned.plan,
});

if (mode === "success") {
  const result = await Effect.runPromise(running);
  assert.equal(result.status, "finished");
  assert.equal(result.receipt.completion, "completed");
  assert.equal(result.receipt.createdRunIds.length, 1);
  assert.deepEqual([result.summary.total, result.summary.passed, result.summary.errored], [1, 1, 0]);
} else {
  const fiber = Effect.runFork(running);
  await waitFor(() => {
    const exit = fiber.pollUnsafe();
    if (exit !== undefined)
      throw new Error(`Host exited early: ${Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "succeeded"}`);
    return existsSync(join(cwd, "interruption.entered"));
  }, "the Adapter test entry");
  assert.equal(await request(Number(await readFile(join(cwd, "interruption.port"), "utf8"))), "host-resource\n");
  await Effect.runPromise(Fiber.interruptAs(fiber, INTERRUPTOR));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  if (!Exit.isFailure(exit)) throw new Error("Host swallowed the interruption");
  assert.ok(Exit.hasInterrupts(exit));
  assert.equal(Exit.hasFails(exit), false, "interruption must not become a typed Host error");
  assert.equal(Exit.hasDies(exit), false, "cleanup must not replace the interruption with a defect");
  assert.ok(Cause.interruptors(exit.cause).has(INTERRUPTOR), "the original interruptor was lost");
}

// Cleanup may finish just after its deadline race.
await waitFor(
  async () => (await readFile(join(cwd, `${mode}.journal`), "utf8")).endsWith("released\n"),
  "the Adapter resource release",
);
const port = Number(await readFile(join(cwd, `${mode}.port`), "utf8"));
await assert.rejects(request(port), { code: "ECONNREFUSED" });
for (let read = 0; read < 2; read += 1) {
  assert.equal((await Effect.runPromise(experimentHost.catalog(selection))).status, "listed");
  const { sessions } = await Effect.runPromise(experimentHost.invocationStatus.list({ cwd, all: true }));
  assert.equal(sessions.some((session) => session.status === "active"), false);
}
// No process.exit: the parent checks that nothing keeps this process alive.
