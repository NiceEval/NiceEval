import { PassThrough } from "node:stream";
import fc from "fast-check";
import { codexAgent, createNiceEvalCredentials, shared, type SandboxAgent } from "niceeval/adapter";
import type { Sandbox } from "niceeval/sandbox";
import { describe, expect, test } from "vitest";
import { bindAttemptResources } from "../../packages/niceeval/src/context/attempt-resources.ts";
import { ManagedAttemptResources } from "../../packages/niceeval/src/runner/attempt-resources.ts";
import {
  noSandboxBackendCapabilities,
  registerSandboxCapabilities,
  supportedBackendCapability,
} from "../../packages/niceeval/src/sandbox/backend.ts";
import type { ManagedProcess, ProgressUpdate, StreamEvent } from "../../packages/niceeval/src/types.ts";

const COLLAB_TOOLS = [
  "spawnAgent",
  "sendInput",
  "resumeAgent",
  "wait",
  "closeAgent",
  "sendMessage",
  "followupTask",
  "interruptAgent",
  "listAgents",
] as const;

const COLLAB_TERMINAL_STATUSES = ["completed", "failed", "interrupted"] as const;
const SUBAGENT_ACTIVITY_KINDS = ["started", "interacted", "interrupted", "completed"] as const;

const noop = () => {};
const unsupported = () => {
  throw new Error("Unexpected Sandbox operation");
};

function startFakeAppServer(turnFrames: readonly Record<string, unknown>[]): ManagedProcess {
  const stdout = new PassThrough();
  const emit = (frame: object) => stdout.write(`${JSON.stringify(frame)}\n`);
  const exited = Promise.withResolvers<{ exitCode: number; signal: undefined }>();
  const end = async () => {
    stdout.end();
    exited.resolve({ exitCode: 0, signal: undefined });
  };
  return {
    output: (async function* () {
      for await (const bytes of stdout) yield { _tag: "Stdout", bytes };
    })(),
    async writeStdin(bytes) {
      const frame = JSON.parse(Buffer.from(bytes).toString("utf8"));
      if (frame.id === undefined) return;
      if (frame.method === "initialize") {
        emit({ id: frame.id, result: {} });
        return;
      }
      if (frame.method === "thread/start") {
        emit({ id: frame.id, result: { thread: { id: "thread-1" } } });
        return;
      }
      if (frame.method === "turn/start") {
        emit({ id: frame.id, result: { turn: { id: "turn-1" } } });
        for (const notification of turnFrames) emit(notification);
        emit({
          method: "turn/completed",
          params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed" } },
        });
        return;
      }
      if (frame.method === "shutdown") {
        emit({ id: frame.id, result: {} });
        await end();
      }
    },
    closeStdin: end,
    wait: () => exited.promise,
    terminate: end,
  };
}

async function runAppServerTurn(turnFrames: readonly Record<string, unknown>[]): Promise<{
  readonly events: readonly StreamEvent[];
  readonly progress: readonly ProgressUpdate[];
  readonly evidenceCoverage: Awaited<ReturnType<SandboxAgent["send"]>>["evidenceCoverage"];
}> {
  const sandbox: Sandbox = {
    sandboxId: "codex-protocol-items",
    workdir: "/workspace",
    otlpHost: null,
    runShell: async (script) => ({
      stdout: script.includes("codex") ? "/fixture/codex" : "",
      stderr: "",
      exitCode: 0,
    }),
    runCommand: unsupported,
    runCommandOrThrow: unsupported,
    runShellOrThrow: unsupported,
    startCommand: unsupported,
    startShell: unsupported,
    readText: unsupported,
    readBytes: unsupported,
    writeText: unsupported,
    writeBytes: unsupported,
    pathExists: unsupported,
    upload: unsupported,
    uploadFile: unsupported,
    uploadDirectory: unsupported,
    downloadFile: unsupported,
    downloadDirectory: unsupported,
    stop: unsupported,
  };
  registerSandboxCapabilities(sandbox, {
    ...noSandboxBackendCapabilities,
    managedProcess: supportedBackendCapability(async () => startFakeAppServer(turnFrames)),
  });

  const agent = codexAgent({ apiKey: "fixture-token" });
  if (agent.kind !== "sandbox") throw new Error("Expected Sandbox Agent");

  const resources = new ManagedAttemptResources();
  const state = new Map<unknown, unknown>();
  const progress: ProgressUpdate[] = [];
  type SendContext = Parameters<SandboxAgent["send"]>[1];
  const ctx = bindAttemptResources<SendContext>(
    {
      sandbox,
      model: "gpt-5.4",
      flags: {},
      signal: new AbortController().signal,
      credentials: createNiceEvalCredentials(),
      turnId: "codex-protocol-turn" as SendContext["turnId"],
      session: {
        capture: noop,
        get: (key) => state.get(key) as never,
        set: (key, value) => {
          state.set(key, value);
        },
        take: (key) => {
          const value = state.get(key);
          state.delete(key);
          return value as never;
        },
      },
      progress: (update) => {
        progress.push(update);
      },
      diagnostic: noop,
      log: noop,
    },
    resources,
  );

  try {
    const turn = await agent.send({ text: "Run structured items." }, ctx);
    return { events: turn.events, progress, evidenceCoverage: turn.evidenceCoverage };
  } finally {
    await resources.shutdownAll(new AbortController().signal);
  }
}

describe("Codex app-server v2 structured ThreadItem normalization", () => {
  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("normalizes hookPrompt fragments on completion only and omits empty injections", () => {
    const jsonl = [
      {
        type: "item.started",
        item: {
          id: "hook-1",
          type: "hookPrompt",
          fragments: [{ hookRunId: "run-1", text: "ignored before completion" }],
        },
      },
      {
        type: "item.completed",
        item: {
          id: "hook-1",
          type: "hookPrompt",
          fragments: [
            { hookRunId: "run-1", text: "First hook block" },
            { hookRunId: "run-2", text: "" },
            { hookRunId: "run-3", text: "   \n  " },
            { hookRunId: "run-4", text: "Second hook block" },
          ],
        },
      },
      {
        type: "item.completed",
        item: {
          id: "hook-empty",
          type: "hook_prompt",
          fragments: [{ hookRunId: "run-5", text: "" }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const parsed = shared.parseCodex(jsonl);
    expect(parsed.parseSuccess).toBe(true);
    expect(parsed.unrecognizedEvents).toEqual({});
    expect(parsed.events).toEqual([
      {
        type: "context.injected",
        text: "First hook block\nSecond hook block",
        source: "hookPrompt",
      },
    ]);
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("normalizes collabAgentToolCall across all CollabAgentTool and terminal CollabAgentToolCallStatus values", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...COLLAB_TOOLS),
        fc.constantFrom(...COLLAB_TERMINAL_STATUSES),
        fc.boolean(),
        (tool, status, emitStart) => {
          const baseItem = {
            id: `collab-${tool}-${status}`,
            type: "collabAgentToolCall",
            tool,
            prompt: "Audit protocol coverage",
            senderThreadId: "thread-main",
            receiverThreadIds: ["thread-worker-1"],
            agentsStates: { "thread-worker-1": { status: "running", message: "Working" } },
          };
          const frames = [
            ...(emitStart ? [{ type: "item.started", item: { ...baseItem, status: "inProgress" } }] : []),
            { type: "item.completed", item: { ...baseItem, status } },
          ];
          const parsed = shared.parseCodex(frames.map((frame) => JSON.stringify(frame)).join("\n"));
          expect(parsed.parseSuccess).toBe(true);
          expect(parsed.unrecognizedEvents).toEqual({});
          expect(parsed.events).toEqual([
            {
              type: "operation.started",
              operationId: baseItem.id,
              operation: { kind: "subagent", name: tool },
            },
            {
              type: "operation.finished",
              operationId: baseItem.id,
              kind: "subagent",
              status: status === "completed" ? "completed" : "failed",
              output: {
                tool,
                status,
                prompt: "Audit protocol coverage",
                senderThreadId: "thread-main",
                receiverThreadIds: ["thread-worker-1"],
                agentsStates: { "thread-worker-1": { status: "running", message: "Working" } },
              },
            },
          ]);
        },
      ),
      { numRuns: 30 },
    );
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("recognizes subAgentActivity cleanly across all SubAgentActivityKind values without unrecognizedEvents", () => {
    const frames = SUBAGENT_ACTIVITY_KINDS.flatMap((kind, index) => {
      const item = {
        id: `activity-${index}`,
        type: index % 2 === 0 ? "subAgentActivity" : "sub_agent_activity",
        agentPath: "/root/reviewer",
        agentThreadId: "thread-sub-1",
        kind,
        model: kind === "started" ? "gpt-5.4" : null,
      };
      return [
        { type: "item.started", item },
        { type: "item.completed", item },
      ];
    });
    const parsed = shared.parseCodex(frames.map((frame) => JSON.stringify(frame)).join("\n"));
    expect(parsed.parseSuccess).toBe(true);
    expect(parsed.unrecognizedEvents).toEqual({});
    expect(parsed.events).toEqual([]);
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("normalizes imageView, imageGeneration, contextCompaction, and preserves commandActions skill.loaded", () => {
    const frames = [
      { type: "item.started", item: { id: "img-v1", type: "imageView", path: "/workspace/chart.png" } },
      { type: "item.completed", item: { id: "img-v1", type: "imageView", path: "/workspace/chart.png" } },
      { type: "item.started", item: { id: "img-g1", type: "imageGeneration", status: "in_progress" } },
      {
        type: "item.completed",
        item: {
          id: "img-g1",
          type: "imageGeneration",
          status: "completed",
          revisedPrompt: "Minimalist line diagram",
          savedPath: "/workspace/diagram.png",
          failure: null,
        },
      },
      {
        type: "item.completed",
        item: {
          id: "img-g2",
          type: "image_generation",
          status: "failed",
          revisedPrompt: "Blocked render",
          savedPath: null,
          failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: 1_700_000_000 },
        },
      },
      { type: "item.started", item: { id: "cmp-1", type: "contextCompaction" } },
      { type: "item.completed", item: { id: "cmp-1", type: "contextCompaction" } },
      {
        type: "item.completed",
        item: {
          id: "cmd-skill",
          type: "command_execution",
          command: "cat .agents/skills/logseq-cli/SKILL.md",
          commandActions: [
            {
              type: "read",
              command: "cat .agents/skills/logseq-cli/SKILL.md",
              name: "SKILL.md",
              path: ".agents/skills/logseq-cli/SKILL.md",
            },
          ],
          exitCode: 0,
          aggregatedOutput: "# skill",
          status: "completed",
        },
      },
    ];

    const parsed = shared.parseCodex(frames.map((frame) => JSON.stringify(frame)).join("\n"));
    expect(parsed.parseSuccess).toBe(true);
    expect(parsed.unrecognizedEvents).toEqual({});
    expect(parsed.compactions).toBe(1);
    expect(parsed.events).toEqual([
      {
        type: "operation.started",
        operationId: "img-v1",
        operation: {
          kind: "tool",
          name: "image_view",
          tool: "file_read",
          input: { path: "/workspace/chart.png" },
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "img-v1",
        kind: "tool",
        output: { path: "/workspace/chart.png" },
        status: "completed",
      },
      {
        type: "operation.started",
        operationId: "img-g1",
        operation: {
          kind: "tool",
          name: "image_generation",
          tool: "unknown",
          input: {},
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "img-g1",
        kind: "tool",
        output: {
          status: "completed",
          revisedPrompt: "Minimalist line diagram",
          savedPath: "/workspace/diagram.png",
        },
        status: "completed",
      },
      {
        type: "operation.started",
        operationId: "img-g2",
        operation: {
          kind: "tool",
          name: "image_generation",
          tool: "unknown",
          input: { revisedPrompt: "Blocked render" },
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "img-g2",
        kind: "tool",
        output: {
          status: "failed",
          revisedPrompt: "Blocked render",
          failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: 1_700_000_000 },
        },
        status: "failed",
      },
      { type: "compaction" },
      {
        type: "operation.started",
        operationId: "cmd-skill",
        operation: {
          kind: "tool",
          name: "command_execution",
          tool: "shell",
          input: { command: "cat .agents/skills/logseq-cli/SKILL.md" },
          command: {
            kind: "command",
            original: {
              state: "available",
              executable: "cat",
              args: [".agents/skills/logseq-cli/SKILL.md"],
            },
            logical: {
              state: "available",
              executable: "cat",
              args: [".agents/skills/logseq-cli/SKILL.md"],
              normalizer: "logical-command/v1",
              normalization: "identity",
            },
          },
        },
      },
      {
        type: "operation.finished",
        operationId: "cmd-skill",
        kind: "tool",
        output: { output: "# skill", exit_code: 0 },
        status: "completed",
      },
      {
        type: "skill.loaded",
        skill: "logseq-cli",
        operationId: "cmd-skill",
      },
    ]);
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("codexAgent app-server normalizes all structured items and emits clean progress strings without raw native type names", async () => {
    const scope = { threadId: "thread-1", turnId: "turn-1" };
    const { events, progress, evidenceCoverage } = await runAppServerTurn([
      {
        method: "item/started",
        params: {
          ...scope,
          item: {
            id: "hook-1",
            type: "hookPrompt",
            fragments: [{ hookRunId: "h1", text: "Injected context" }],
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "hook-1",
            type: "hookPrompt",
            fragments: [{ hookRunId: "h1", text: "Injected context" }],
          },
        },
      },
      {
        method: "item/started",
        params: {
          ...scope,
          item: {
            id: "collab-1",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "inProgress",
            prompt: "Verify docs",
            senderThreadId: "thread-1",
            receiverThreadIds: [],
            agentsStates: {},
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "act-1",
            type: "subAgentActivity",
            agentPath: "/root/docs-worker",
            agentThreadId: "thread-sub-1",
            kind: "started",
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "collab-1",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "completed",
            prompt: "Verify docs",
            senderThreadId: "thread-1",
            receiverThreadIds: ["thread-sub-1"],
            agentsStates: { "thread-sub-1": { status: "completed", message: "All good" } },
          },
        },
      },
      {
        method: "item/started",
        params: { ...scope, item: { id: "view-1", type: "imageView", path: "/workspace/ui.png" } },
      },
      {
        method: "item/completed",
        params: { ...scope, item: { id: "view-1", type: "imageView", path: "/workspace/ui.png" } },
      },
      {
        method: "item/started",
        params: { ...scope, item: { id: "gen-1", type: "imageGeneration", status: "in_progress" } },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "gen-1",
            type: "imageGeneration",
            status: "completed",
            revisedPrompt: "Architecture chart",
            savedPath: "/workspace/arch.png",
            failure: null,
          },
        },
      },
      {
        method: "item/started",
        params: { ...scope, item: { id: "cmp-1", type: "contextCompaction" } },
      },
      {
        method: "item/completed",
        params: { ...scope, item: { id: "cmp-1", type: "contextCompaction" } },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "cat .codex/skills/review/SKILL.md",
            commandActions: [
              {
                type: "read",
                command: "cat .codex/skills/review/SKILL.md",
                name: "SKILL.md",
                path: ".codex/skills/review/SKILL.md",
              },
            ],
            exitCode: 0,
            aggregatedOutput: "# review",
            status: "completed",
          },
        },
      },
      {
        method: "item/completed",
        params: { ...scope, item: { id: "msg-1", type: "agentMessage", text: "Done." } },
      },
    ]);

    expect(evidenceCoverage?.actions).toBeUndefined();
    expect(events).toEqual([
      { type: "context.injected", text: "Injected context", source: "hookPrompt" },
      { type: "operation.started", operationId: "collab-1", operation: { kind: "subagent", name: "spawnAgent" } },
      {
        type: "operation.finished",
        operationId: "collab-1",
        kind: "subagent",
        status: "completed",
        output: {
          tool: "spawnAgent",
          status: "completed",
          prompt: "Verify docs",
          senderThreadId: "thread-1",
          receiverThreadIds: ["thread-sub-1"],
          agentsStates: { "thread-sub-1": { status: "completed", message: "All good" } },
        },
      },
      {
        type: "operation.started",
        operationId: "view-1",
        operation: {
          kind: "tool",
          name: "image_view",
          tool: "file_read",
          input: { path: "/workspace/ui.png" },
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "view-1",
        kind: "tool",
        output: { path: "/workspace/ui.png" },
        status: "completed",
      },
      {
        type: "operation.started",
        operationId: "gen-1",
        operation: {
          kind: "tool",
          name: "image_generation",
          tool: "unknown",
          input: {},
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "gen-1",
        kind: "tool",
        output: {
          status: "completed",
          revisedPrompt: "Architecture chart",
          savedPath: "/workspace/arch.png",
        },
        status: "completed",
      },
      { type: "compaction" },
      {
        type: "operation.started",
        operationId: "cmd-1",
        operation: {
          kind: "tool",
          name: "command_execution",
          tool: "shell",
          input: { command: "cat .codex/skills/review/SKILL.md" },
          command: {
            kind: "command",
            original: {
              state: "available",
              executable: "cat",
              args: [".codex/skills/review/SKILL.md"],
            },
            logical: {
              state: "available",
              executable: "cat",
              args: [".codex/skills/review/SKILL.md"],
              normalizer: "logical-command/v1",
              normalization: "identity",
            },
          },
        },
      },
      {
        type: "operation.finished",
        operationId: "cmd-1",
        kind: "tool",
        output: { output: "# review", exit_code: 0 },
        status: "completed",
      },
      { type: "skill.loaded", skill: "review", operationId: "cmd-1" },
      { type: "message", role: "assistant", text: "Done." },
    ]);

    const messages = progress.map((update) => update.message);
    expect(messages).toEqual([
      "injecting hook context",
      "hook context injected",
      "subagent spawn: Verify docs",
      "subagent /root/docs-worker · started",
      "subagent spawn: Verify docs · completed",
      "tool: image view: /workspace/ui.png",
      "tool: image view: /workspace/ui.png · completed",
      "tool: image generation",
      "tool: image generation: /workspace/arch.png · completed",
      "compacting context",
      "context compacted",
      "tool: cat .codex/skills/review/SKILL.md · completed",
      "assistant response",
    ]);
    for (const message of messages) {
      expect(message).not.toMatch(
        /collabAgentToolCall|subAgentActivity|imageGeneration|imageView|hookPrompt|contextCompaction|commandExecution|agentMessage/,
      );
    }
  });

  // @feature docs/feature/adapters/README.md#protocol-normalization
  test("codexAgent app-server handles interrupted collabAgentToolCall, failed imageGeneration, and empty hookPrompt cleanly", async () => {
    const scope = { threadId: "thread-1", turnId: "turn-1" };
    const { events, progress, evidenceCoverage } = await runAppServerTurn([
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "hook-empty",
            type: "hookPrompt",
            fragments: [{ hookRunId: "h0", text: "   " }],
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "collab-int",
            type: "collabAgentToolCall",
            tool: "wait",
            status: "interrupted",
            prompt: null,
            senderThreadId: "thread-1",
            receiverThreadIds: ["thread-sub-2"],
            agentsStates: { "thread-sub-2": { status: "interrupted", message: null } },
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: {
            id: "gen-fail",
            type: "imageGeneration",
            status: "failed",
            revisedPrompt: "Diagram retry",
            savedPath: null,
            failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: null },
          },
        },
      },
      {
        method: "item/completed",
        params: {
          ...scope,
          item: { id: "cmp-only", type: "contextCompaction" },
        },
      },
    ]);

    expect(evidenceCoverage?.actions).toBeUndefined();
    expect(events).toEqual([
      { type: "operation.started", operationId: "collab-int", operation: { kind: "subagent", name: "wait" } },
      {
        type: "operation.finished",
        operationId: "collab-int",
        kind: "subagent",
        status: "failed",
        output: {
          tool: "wait",
          status: "interrupted",
          senderThreadId: "thread-1",
          receiverThreadIds: ["thread-sub-2"],
          agentsStates: { "thread-sub-2": { status: "interrupted", message: null } },
        },
      },
      {
        type: "operation.started",
        operationId: "gen-fail",
        operation: {
          kind: "tool",
          name: "image_generation",
          tool: "unknown",
          input: { revisedPrompt: "Diagram retry" },
          command: { kind: "not-command" },
        },
      },
      {
        type: "operation.finished",
        operationId: "gen-fail",
        kind: "tool",
        output: {
          status: "failed",
          revisedPrompt: "Diagram retry",
          failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: null },
        },
        status: "failed",
      },
      { type: "compaction" },
    ]);
    expect(progress.map((update) => update.message)).toEqual([
      "hook context injected",
      "subagent wait · completed",
      "tool: image generation: Diagram retry · completed",
      "context compacted",
    ]);
  });
});
