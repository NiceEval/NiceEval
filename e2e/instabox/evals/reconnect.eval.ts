import { defineEval } from "niceeval";
export default defineEval({
  description: "An EOF process survives a lost connection with exact raw bytes and status",
  async test(t) {
    const started = performance.now();
    for (let i = 0; i < 20; i++) await t.sandbox.runCommandOrThrow("true");
    const total = performance.now() - started;
    await t.sandbox.runCommandOrThrow("true", ["command-timing", String(total)]);
    await t.sandbox.runShellOrThrow("sleep 60 &", { timeoutMs: 10_000 });
    await (await t.send("exercise raw-byte process reconnect")).succeeded().require();
  },
});
