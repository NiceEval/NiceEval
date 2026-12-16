import { join, resolve } from "node:path";
import { command, createE2EContext, type ExpEvalEvent, type ProcessReceipt, only } from "@niceeval/testkit";
import { createEmulator } from "emulate";
import { expect } from "vitest";

const EMULATE_API_KEY = "emulate-test-key";
const niceevalBin = [join(process.cwd(), "node_modules", ".bin", "niceeval")] as const;

const e2e = createE2EContext({
  repoId: "openai-compat",
  project: {
    from: process.cwd(),
    prefix: "niceeval-e2e-openai-compat-",
    omitTopLevel: [".e2e-artifacts", ".niceeval", "junit", "node_modules", "test"],
    links: [{ from: resolve("node_modules"), to: "node_modules", type: "dir" }],
  },
  commands: {
    niceeval: niceevalBin,
  },
});

// query 读回发生在 case 之外：artifact 保留真实 operational Record，
// 完整 request 与 cwd 语义留在调用点，不进入 Testkit。
const niceevalQuery = command(niceevalBin);

export interface EmulateRule {
  readonly id: string;
  readonly match: {
    readonly model?: string;
    readonly format?: "openai-chat" | "openai-responses";
    readonly stream?: boolean;
    readonly textContains?: string;
    readonly tool?: string;
    readonly hasToolResult?: boolean;
  };
  readonly reply: readonly (
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "tool_call"; readonly name: string; readonly arguments: Record<string, unknown> }
  )[];
}

export interface EmulateCallRecord {
  readonly format: string;
  readonly stream: boolean;
  readonly status: number;
  readonly matched: { readonly id?: string } | null;
}

export interface OpenAiLiveEvidence {
  readonly receipt: ProcessReceipt;
  readonly evalEvent: ExpEvalEvent;
  readonly evalEvents: readonly ExpEvalEvent[];
  readonly experimentId: string;
  readonly evalId: string;
  readonly traceMarkers: readonly string[];
  readonly recordRoot: string;
  readonly emulatorCalls: readonly EmulateCallRecord[];
}

async function fetchEmulatorCalls(emulatorUrl: string): Promise<readonly EmulateCallRecord[]> {
  const response = await fetch(`${emulatorUrl}/_ai/calls`);
  if (!response.ok) throw new Error(`Cannot read emulate calls: HTTP ${response.status}`);
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Expected array from /_ai/calls");
  return payload as readonly EmulateCallRecord[];
}

export async function runOpenAiLiveEvidence(options: {
  experimentId: string;
  evalId: string;
  caseName: string;
  traceMarkers: readonly string[];
  emulateRules: readonly EmulateRule[];
}): Promise<OpenAiLiveEvidence> {
  const emulator = await createEmulator({
    service: "ai",
    port: 0,
    seed: { ai: { strict: true, rules: options.emulateRules } },
  });
  let evidence: OpenAiLiveEvidence | undefined;

  try {
    await e2e.case(
      options.caseName,
      {
        artifacts: [{ source: ".niceeval", target: ".niceeval", optional: true }],
      },
      async ({ commands: { niceeval }, paths }) => {
        const run = await niceeval.run(["exp", options.experimentId, "--rerun", "all", "--json"], {
          timeoutMs: 4 * 60_000,
          env: {
            OPENAI_API_KEY: EMULATE_API_KEY,
            OPENAI_BASE_URL: `${emulator.url}/v1`,
          },
        });
        expect(run.exitCode, run.diagnostic()).toBe(0);
        const evalEvents = run.expEvalEvents();
        const evalEvent = only(
          evalEvents,
          (event) => event.evalId === options.evalId,
          () => run.diagnostic(),
        );
        const emulatorCalls = await fetchEmulatorCalls(emulator.url);
        evidence = {
          receipt: run,
          evalEvent,
          evalEvents,
          experimentId: options.experimentId,
          evalId: options.evalId,
          traceMarkers: options.traceMarkers,
          recordRoot: paths.artifactRoot,
          emulatorCalls,
        };
      },
    );
  } finally {
    await emulator.close();
  }

  if (evidence === undefined) throw new Error(`emulated ${options.evalId} evidence was not produced`);
  return evidence;
}

export async function queryOpenAiLiveEvidence(evidence: OpenAiLiveEvidence): Promise<ProcessReceipt> {
  return await niceevalQuery.run(["show", evidence.evalEvent.locator, "execution", "--json"], {
    cwd: evidence.recordRoot,
  });
}
