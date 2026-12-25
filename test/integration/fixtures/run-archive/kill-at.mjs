// Preloaded into the CLI and its workers: acts around one file system call on an archive or a new store.
// NICEEVAL_TEST_KILL_AT is "<module>.<function> <before|after> <text in the path>" and ends the process with SIGKILL.
// NICEEVAL_TEST_RUN_AT has the same form and first runs another CLI process to its end, once. Its arguments are the
// JSON array NICEEVAL_TEST_RUN, where "{run}" is the Run whose unfinished archive the path names.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import threads from "node:worker_threads";

function around(at, act) {
  if (at === undefined) return;
  const [call, when, text] = at.split(" ");
  const [name, method] = call.split(".");
  const target = name === "promises" ? promises : fs;
  const original = target[method];
  target[method] = (...args) => {
    const path = args.find((arg) => typeof arg === "string" && arg.includes(text));
    if (path !== undefined && when === "before") act(path);
    const result = original(...args);
    if (path === undefined || when === "before") return result;
    return result instanceof Promise ? result.then((value) => (act(path), value)) : (act(path), result);
  };
}

const { NICEEVAL_TEST_KILL_AT, NICEEVAL_TEST_RUN_AT, NICEEVAL_TEST_RUN, ...env } = process.env;
let ran = false;
around(NICEEVAL_TEST_RUN_AT, (path) => {
  if (ran) return;
  ran = true;
  const run = /\.([^/]+)~/u.exec(path)?.[1];
  const argv = JSON.parse(NICEEVAL_TEST_RUN).map((arg) => arg.replace("{run}", run));
  // Without the two calls in its environment, this file does nothing there.
  spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...argv], { env, stdio: "ignore" });
});
around(NICEEVAL_TEST_KILL_AT, () => {
  process.kill(process.pid, "SIGKILL");
  // The signal can arrive after this thread has already gone on.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
// Storage workers replace the options of this process by their own.
threads.Worker = class extends threads.Worker {
  constructor(url, options) {
    super(url, { ...options, execArgv: [...(options?.execArgv ?? []), "--import", import.meta.url] });
  }
};
syncBuiltinESMExports();
