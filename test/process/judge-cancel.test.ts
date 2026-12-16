// 跨进程保证：进程终止与信号——中断真实 niceeval CLI 进程时终止在途 Judge HTTP 请求与 Sandbox 工具进程并退出，不发出后续模型请求
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { describe, expect, test } from "vitest";
import {
  Effect,
  HOST_SANDBOX_SOURCE,
  createJudgeProject,
  narrowInspectionSuccess,
  runHost,
  showJsonDocuments,
} from "../integration/fixtures/judge-harness/harness.ts";
import { startModelEmulator } from "../integration/fixtures/model-emulator.ts";

const cli = fileURLToPath(new URL("../../packages/niceeval/bin/niceeval.js", import.meta.url));

describe("Judge real-process SIGINT cancellation", () => {
  // @feature docs/feature/judge/README.md#failures-and-cancellation
  test.each(["cancel-tool", "cancel-http"] as const)(
    "SIGINT terminates in-flight Judge process (%s) without further requests",
    async (mode) => {
      const markerDir = await mkdtemp(join(await realpath(tmpdir()), "niceeval-judge-marker-"));
      const markerPath = join(markerDir, "judge-running");
      const server = await startModelEmulator([
        mode === "cancel-http"
          ? {
              id: "stall-model-request",
              match: { model: "proc-cancel", stream: true },
              reply: [{ type: "text", text: "Delayed answer." }],
              fault: { kind: "stall", afterChunks: 0, stallMs: 30_000 },
            }
          : {
              id: "run-marker-command",
              match: { model: "proc-cancel", stream: true, tool: "bash", hasToolResult: false },
              reply: [
                {
                  type: "tool_call",
                  name: "bash",
                  arguments: {
                    command: `touch ${JSON.stringify(markerPath)}; sleep 30; touch ${JSON.stringify(`${markerPath}.late`)}`,
                  },
                },
              ],
            },
      ]);

      const cwd = await createJudgeProject(`niceeval-proc-${mode}-`, {
        config: `
          import { defineConfig } from "niceeval";
          import { OpenAIProvider } from "niceeval/judge";
          export default defineConfig({
            timeoutMs: 30_000,
            judgeProvider: OpenAIProvider({
              model: "proc-cancel",
              baseUrl: ${JSON.stringify(server.baseUrl)},
              apiKey: "fixture-key",
              timeoutMs: 25_000,
              maxOutputTokens: 1024,
            }),
          });
        `,
        agent: `
          import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
          import { shell } from "niceeval/sandbox";
          export default defineSandboxAgent({
            name: "proc-agent",
            evidenceCoverage: completeEvidenceCoverage,
            install: { identity: { agent: "proc-agent", version: "1", revision: "1" }, probe: shell("true") },
            send: async () => ({ status: "completed", events: [] }),
          });
        `,
        sandbox: HOST_SANDBOX_SOURCE,
        evals: {
          "cancel.eval.ts": `
            import { defineScoreEval } from "niceeval";
            import { defineJudgeAgent } from "niceeval/expect";
            export default defineScoreEval({
              async test(t) {
                await t.send("go");
                defineJudgeAgent({ timeoutMs: 20_000 })(t, { context: { mode: ${JSON.stringify(mode)} } }).judge("Cancel").score(1);
              },
            });
          `,
        },
        experiments: {
          "cancel.ts": `
            import { defineExperiment } from "niceeval";
            import agent from "../agent.ts";
            import sandbox from "../sandbox.ts";
            export default defineExperiment({ adapter: agent, sandbox, evals: ["cancel"], attempts: 1 });
          `,
        },
      });
      const child = execa(process.execPath, [...process.execArgv, cli, "exp", "cancel", "--rerun", "all", "--json"], {
        cwd,
        env: { ...process.env, NO_COLOR: "1" },
        reject: false,
      });
      let childSettled = false;
      void child.finally(() => {
        childSettled = true;
      });

      try {
        const ready = () =>
          mode === "cancel-http"
            ? server.calls().then((calls) => calls.length > 0)
            : access(markerPath).then(() => true, () => false);
        const deadline = Date.now() + 8_000;
        while (!childSettled && Date.now() < deadline && !(await ready())) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(await ready()).toBe(true);

        const countAtInterrupt = (await server.calls()).length;
        child.kill("SIGINT");
        const finished = await child;
        const receiptEvent = finished.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line) as { type?: string; receipt?: { completion?: string; createdRunIds?: string[] } };
            } catch {
              return undefined;
            }
          })
          .find((ev) => ev?.type === "receipt");
        expect(receiptEvent?.receipt?.completion, finished.stderr + "\n" + finished.stdout).toBe("interrupted");
        expect(await server.calls()).toHaveLength(countAtInterrupt);

        // No late write happened from the killed bash process
        expect(
          await access(`${markerPath}.late`).then(
            () => true,
            () => false,
          ),
        ).toBe(false);

        const runId = receiptEvent?.receipt?.createdRunIds?.[0];
        if (mode === "cancel-http" && runId) {
          const runDetail = await Effect.runPromise(runHost.get({ cwd, runId }));
          const slot = runDetail.run.slots[0];
          if (slot?.publication.state === "published") {
            const [timingDoc] = await showJsonDocuments(cwd, [slot.publication.attemptLocator, "timing"]);
            const timing = narrowInspectionSuccess(timingDoc!, "attempt.timing");
            if (timing.success) {
              expect(timing.value.timing.activities).toEqual(
                expect.arrayContaining([expect.objectContaining({ label: "judge.request", outcome: "cancelled" })]),
              );
            }
          }
        }
      } finally {
        if (!childSettled) child.kill("SIGKILL");
        await server.close();
        await Promise.all([cwd, markerDir].map((dir) => rm(dir, { recursive: true, force: true })));
      }
    },
    15_000,
  );
});
