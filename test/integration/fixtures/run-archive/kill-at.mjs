// Preloaded into the CLI and its workers: ends the process with SIGKILL around one file system call on an archive
// or a new store. NICEEVAL_TEST_KILL_AT is "<module>.<function> <before|after> <text in the path>".
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import threads from "node:worker_threads";

const [call, when, text] = process.env.NICEEVAL_TEST_KILL_AT.split(" ");
const [name, method] = call.split(".");
const target = name === "promises" ? promises : fs;
const original = target[method];
const die = () => {
  process.kill(process.pid, "SIGKILL");
  // The signal can arrive after this thread has already gone on.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
target[method] = (...args) => {
  const hit = args.some((arg) => typeof arg === "string" && arg.includes(text));
  if (hit && when === "before") die();
  const result = original(...args);
  if (!hit) return result;
  return result instanceof Promise ? result.then(die) : die();
};
// Storage workers replace the options of this process by their own.
threads.Worker = class extends threads.Worker {
  constructor(url, options) {
    super(url, { ...options, execArgv: [...(options?.execArgv ?? []), "--import", import.meta.url] });
  }
};
syncBuiltinESMExports();
