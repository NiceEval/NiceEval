// 跨进程保证：外部程序与 Provider——真实 Docker Compose Sandbox 内官方 CLI（Claude Code、OpenCode、Codex）经共享网络与 emulate@0.15.0 完成离线确定性协议闭环
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import {
  NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE,
  NICEEVAL_CODEX_DOCKER_IMAGE,
  NICEEVAL_OPENCODE_DOCKER_IMAGE,
} from "niceeval/sandbox";
import { beforeAll, describe, expect, test } from "vitest";
import {
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  showJsonDocuments,
} from "../integration/fixtures/judge-harness/harness.ts";

const EMULATE_PACKAGE_DIR = realpathSync(fileURLToPath(new URL("../../node_modules/emulate", import.meta.url)));

const OFFICIAL_IMAGES = [
  NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE,
  NICEEVAL_OPENCODE_DOCKER_IMAGE,
  NICEEVAL_CODEX_DOCKER_IMAGE,
] as const;

beforeAll(async () => {
  for (const image of OFFICIAL_IMAGES) {
    const local = await execa("docker", ["image", "inspect", image], { reject: false });
    if (local.exitCode !== 0) {
      await execa("docker", ["pull", image], { timeout: 180_000 });
    }
  }
}, 240_000);

function composeYaml(image: string): string {
  return `services:
  emulator:
    image: ${image}
    command: ["node", "/opt/sidecar.mjs"]
    volumes:
      - ${EMULATE_PACKAGE_DIR}:/opt/emulate:ro
      - ./emulate-sidecar.mjs:/opt/sidecar.mjs:ro
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:4014/v1/models').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 500ms
      timeout: 2s
      retries: 20
      start_period: 200ms
  workspace:
    image: ${image}
    command: ["sleep", "120"]
    working_dir: /workspace
    tmpfs:
      - /workspace:rw,exec,uid=1000,gid=1000
    depends_on:
      emulator:
        condition: service_healthy
`;
}

function directEmulateSidecar(rules: readonly Record<string, unknown>[]): string {
  return `import { createEmulator } from "/opt/emulate/dist/api.js";

const emulator = await createEmulator({
  service: "ai",
  hostname: "0.0.0.0",
  port: 4014,
  baseUrl: "http://emulator:4014",
  seed: { ai: { rules: ${JSON.stringify(rules)} } },
});

const shutdown = async () => {
  await emulator.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
}

/**
 * Codex CLI 0.178.0 sends `type: "namespace"` (e.g. `message_user` wrapping
 * `request_user_input`, `multi_agent_v1`, `goals`), `type: "web_search"`, and
 * `type: "custom"` (`apply_patch`) on POST /v1/responses. `emulate@0.15.0`
 * rejects any `tool.type !== "function"` with HTTP 400 `unsupported_feature`.
 * This thin shim flattens `namespace` tools into plain `function` tools and
 * strips unsupported non-function tool declarations so `emulate@0.15.0` can
 * drive real `codex app-server` turns, while also exposing `/_shim/raw-probe`
 * to confirm `emulate@0.15.0` still rejects the unadapted Codex tool payload.
 */
function codexCompatEmulateSidecar(rules: readonly Record<string, unknown>[]): string {
  return `import http from "node:http";
import { createEmulator } from "/opt/emulate/dist/api.js";

const emulator = await createEmulator({
  service: "ai",
  hostname: "127.0.0.1",
  port: 4015,
  seed: { ai: { rules: ${JSON.stringify(rules)} } },
});

const strippedTypes = new Set();
let rawRejectStatus = null;
let rawRejectCode = null;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    if (req.url === "/_shim/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ strippedTypes: [...strippedTypes], rawRejectStatus, rawRejectCode }));
      return;
    }

    let rawBody = Buffer.concat(chunks).toString("utf8");
    const targetUrl = new URL(req.url || "/", emulator.url);
    const headers = { ...req.headers, host: targetUrl.host };
    delete headers["accept-encoding"];
    delete headers["content-length"];

    if (req.method === "POST" && targetUrl.pathname.endsWith("/responses") && rawBody) {
      const parsed = JSON.parse(rawBody);
      if (rawRejectStatus === null && Array.isArray(parsed.tools)) {
        const probe = await fetch(targetUrl, { method: "POST", headers, body: rawBody });
        rawRejectStatus = probe.status;
        try {
          const probeJson = await probe.json();
          rawRejectCode = probeJson?.error?.code ?? null;
        } catch {}
      }
      if (Array.isArray(parsed.tools)) {
        const flattened = [];
        for (const tool of parsed.tools) {
          if (tool?.type === "function") {
            flattened.push(tool);
          } else if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
            strippedTypes.add("namespace");
            for (const sub of tool.tools) {
              if (sub?.type === "function") flattened.push(sub);
            }
          } else if (tool?.type) {
            strippedTypes.add(String(tool.type));
          }
        }
        parsed.tools = flattened;
        rawBody = JSON.stringify(parsed);
      }
    }

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
    });
    const outHeaders = {};
    upstream.headers.forEach((value, key) => {
      if (key !== "transfer-encoding" && key !== "content-encoding") outHeaders[key] = value;
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, outHeaders);
    res.end(body);
  });
});

await new Promise((resolve) => server.listen(4014, "0.0.0.0", resolve));

const shutdown = async () => {
  await new Promise((resolve) => server.close(resolve));
  await emulator.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
}

async function expectPassedAttempt(
  cwd: string,
  experimentId: string,
): Promise<{ readonly locator: string; readonly traceJson: string }> {
  const outcome = await planAndRunExperiment(cwd, experimentId, { rerun: "all" });
  expect(outcome.status, JSON.stringify(outcome.planned)).toBe("ready");
  expect(outcome.run?.state).toBe("completed");
  const slot = outcome.run?.slots[0];
  if (slot?.publication.state !== "published") {
    throw new Error(`Experiment ${experimentId} did not publish an attempt: ${JSON.stringify(slot)}`);
  }
  const [runDoc] = await showJsonDocuments(cwd, [`run:${outcome.run!.runId}`]);
  const narrowedRun = narrowInspectionSuccess(runDoc!, "run.get");
  if (!narrowedRun.success) throw new Error(narrowedRun.reason);
  const attempt = narrowedRun.value.run.plannedAttempts[0];
  const locator = slot.publication.attemptLocator;
  const [traceDoc] = await showJsonDocuments(cwd, [locator, "execution"]);
  const narrowedTrace = narrowInspectionSuccess(traceDoc!, "attempt.trace");
  if (!narrowedTrace.success) throw new Error(narrowedTrace.reason);
  const traceJson = JSON.stringify(narrowedTrace.value.trace);
  if (attempt?.verdict !== "passed") {
    const [assertDoc] = await showJsonDocuments(cwd, [locator, "assertions"]);
    throw new Error(
      `Experiment ${experimentId} verdict was ${attempt?.verdict}\n` +
        `assertions: ${JSON.stringify(assertDoc)}\n` +
        `diagnostics: ${JSON.stringify(narrowedTrace.value.trace.diagnostics)}\n` +
        `conversation: ${JSON.stringify(narrowedTrace.value.trace.conversation).slice(0, 1500)}`,
    );
  }
  return { locator, traceJson };
}

describe("Docker CLI adapters against emulate@0.15.0 over Compose network", () => {
  test("Claude Code 2.1.330 completes Write/Edit/Bash tool loop and native HITL directly against emulate@0.15.0", async () => {
    const markerA = "claude-emulate-alpha-926";
    const markerB = "claude-emulate-beta-926";
    const rules = [
      {
        id: "claude-write",
        match: { textContains: "TASK_CODING", tool: "Write", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Write",
            arguments: { file_path: "/workspace/notes.txt", content: `${markerA}\n` },
          },
        ],
      },
      {
        id: "claude-edit",
        match: { textContains: "TASK_CODING", tool: "Edit", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "Edit",
            arguments: {
              file_path: "/workspace/notes.txt",
              old_string: markerA,
              new_string: `${markerA}\n${markerB}`,
            },
          },
        ],
      },
      {
        id: "claude-bash",
        match: { textContains: "TASK_CODING", tool: "Bash", hasToolResult: true },
        times: 1,
        reply: [{ type: "tool_call", name: "Bash", arguments: { command: "cat /workspace/notes.txt" } }],
      },
      {
        id: "claude-coding-done",
        match: { textContains: "TASK_CODING", tool: "Bash", hasToolResult: true },
        reply: [{ type: "text", text: `Verified ${markerA} and ${markerB}.` }],
      },
      {
        id: "claude-hitl-ask",
        match: { textContains: "TASK_HITL", tool: "AskUserQuestion", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "AskUserQuestion",
            arguments: {
              questions: [
                {
                  question: "Which runtime should we use?",
                  header: "Runtime",
                  options: [
                    { label: "Node.js", description: "Node.js runtime" },
                    { label: "Bun", description: "Bun runtime" },
                  ],
                  multiSelect: false,
                },
              ],
            },
          },
        ],
      },
      {
        id: "claude-hitl-done",
        match: { textContains: "TASK_HITL", tool: "AskUserQuestion", hasToolResult: true },
        reply: [{ type: "text", text: "selected:Node.js" }],
      },
      // Auxiliary Claude Code calls (no tool declarations) receive a benign short reply.
      { id: "claude-aux", reply: [{ type: "text", text: "ok" }] },
    ];

    const cwd = await createJudgeProject("niceeval-emulate-claude-", {
      config: 'import { defineConfig } from "niceeval"; export default defineConfig({ timeoutMs: 60_000 });\n',
      experiments: {
        "claude.ts": `import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import { dockerComposeSandbox } from "niceeval/sandbox";

export default defineExperiment({
  adapter: claudeCodeAgent({
    apiKey: "emulate-test-key",
    baseUrl: "http://emulator:4014",
    env: { DISABLE_PROMPT_CACHING: "1", ENABLE_TOOL_SEARCH: "false" },
  }),
  model: "claude-sonnet-4-6",
  sandbox: dockerComposeSandbox({
    file: new URL("../compose.yaml", import.meta.url),
    workspaceService: "workspace",
    user: "node",
  }),
  evals: ["claude-emulate"],
  attempts: 1,
});
`,
      },
      evals: {
        "claude-emulate.eval.ts": `import { defineEval } from "niceeval";
import { equals, greaterThan, includes, toolMatch } from "niceeval/expect";

export default defineEval({
  async test(t) {
    const coding = await t.send("TASK_CODING: write, edit, and cat notes.txt.");
    await coding.succeeded().require();
    t.calledTool(toolMatch("file_write", { status: "completed" }));
    t.calledTool(toolMatch("file_edit", { status: "completed" }));
    t.calledTool(toolMatch("shell", { status: "completed" }));
    t.check(coding.usage.inputTotalTokens, greaterThan(0));
    t.check(coding.usage.outputTokens, greaterThan(0));
    t.check(await t.sandbox.readText("notes.txt"), includes(${JSON.stringify(markerA)}));
    t.check(await t.sandbox.readText("notes.txt"), includes(${JSON.stringify(markerB)}));

    const waiting = await t.send("TASK_HITL: ask which runtime to use.");
    t.check(waiting.status, equals("waiting"));
    const request = t.requireInputRequest({
      action: "AskUserQuestion",
      optionIds: ["Node.js", "Bun"],
    });
    const resumed = await t.respond({ request, optionId: "Node.js" });
    await resumed.succeeded().require();
    t.check(resumed.reply, includes("selected:Node.js"));
  },
});
`,
      },
      extra: {
        "compose.yaml": composeYaml(NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE),
        "emulate-sidecar.mjs": directEmulateSidecar(rules),
      },
    });

    try {
      const { traceJson } = await expectPassedAttempt(cwd, "claude");
      expect(traceJson).toContain(markerA);
      expect(traceJson).toContain(markerB);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 60_000);

  test("OpenCode 1.19.6 completes apply_patch/bash tool loop and multi-turn session directly against emulate@0.15.0", async () => {
    const marker = "opencode-emulate-907";
    const rules = [
      {
        id: "oc-patch",
        match: { textContains: "TASK_OC", tool: "apply_patch", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "apply_patch",
            arguments: {
              patchText: `*** Begin Patch\n*** Add File: notes.txt\n+${marker}\n*** End Patch\n`,
            },
          },
        ],
      },
      {
        id: "oc-bash",
        match: { textContains: "TASK_OC", tool: "bash", hasToolResult: true },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "bash",
            arguments: { command: "cat notes.txt", description: "Verify notes.txt" },
          },
        ],
      },
      {
        id: "oc-done",
        match: { textContains: "TASK_OC", tool: "bash", hasToolResult: true },
        reply: [{ type: "text", text: `Verified ${marker}.` }],
      },
      {
        id: "oc-recall",
        match: { textContains: "TASK_RECALL", tool: "bash" },
        reply: [{ type: "text", text: `Recalled ${marker}.` }],
      },
      // Auxiliary OpenCode title call (no tools declared).
      { id: "oc-title", reply: [{ type: "text", text: "OpenCode emulate test" }] },
    ];

    const cwd = await createJudgeProject("niceeval-emulate-opencode-", {
      config: 'import { defineConfig } from "niceeval"; export default defineConfig({ timeoutMs: 60_000 });\n',
      experiments: {
        "opencode.ts": `import { defineExperiment } from "niceeval";
import { openCodeAgent } from "niceeval/adapter";
import { dockerComposeSandbox } from "niceeval/sandbox";

export default defineExperiment({
  adapter: openCodeAgent({
    apiKey: "emulate-test-key",
    baseUrl: "http://emulator:4014/v1",
  }),
  model: "gpt-5.4-mini",
  sandbox: dockerComposeSandbox({
    file: new URL("../compose.yaml", import.meta.url),
    workspaceService: "workspace",
    user: "node",
  }),
  evals: ["opencode-emulate"],
  attempts: 1,
});
`,
      },
      evals: {
        "opencode-emulate.eval.ts": `import { defineEval } from "niceeval";
import { greaterThan, includes, isDefined, toolMatch } from "niceeval/expect";

export default defineEval({
  async test(t) {
    const first = await t.send("TASK_OC: patch notes.txt and verify via bash.");
    await first.succeeded().require();
    t.calledTool(toolMatch("file_write", { status: "completed" }));
    t.calledTool(toolMatch("shell", { status: "completed" }));
    t.check(first.usage.inputTotalTokens, greaterThan(0));
    t.check(first.usage.outputTokens, greaterThan(0));
    t.check(t.main.sessionId, isDefined());
    t.check(await t.sandbox.readText("notes.txt"), includes(${JSON.stringify(marker)}));

    const second = await t.send("TASK_RECALL: repeat the marker.");
    await second.succeeded().require();
    t.check(second.reply, includes(${JSON.stringify(marker)}));
  },
});
`,
      },
      extra: {
        "compose.yaml": composeYaml(NICEEVAL_OPENCODE_DOCKER_IMAGE),
        "emulate-sidecar.mjs": directEmulateSidecar(rules),
      },
    });

    try {
      const { traceJson } = await expectPassedAttempt(cwd, "opencode");
      expect(traceJson).toContain(marker);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 60_000);

  test("Codex CLI 0.178.0 hits emulate@0.15.0 400 on namespace tools raw, and completes shell + HITL + usage with namespace-flattening shim", async () => {
    const marker = "codex-emulate-914";
    const rules = [
      {
        id: "codex-shell",
        match: { textContains: "TASK_CODEX_SHELL", tool: "exec_command", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "exec_command",
            arguments: { cmd: `printf '${marker}\\n' > hello.txt && cat hello.txt` },
          },
        ],
      },
      {
        id: "codex-shell-done",
        match: { textContains: "TASK_CODEX_SHELL", hasToolResult: true },
        reply: [{ type: "text", text: `Created hello.txt with ${marker}.` }],
      },
      {
        id: "codex-hitl-ask",
        match: { textContains: "TASK_CODEX_HITL", tool: "request_user_input", hasToolResult: false },
        times: 1,
        reply: [
          {
            type: "tool_call",
            name: "request_user_input",
            arguments: {
              questions: [
                {
                  id: "runtime",
                  header: "Runtime",
                  question: "Which runtime should we use?",
                  options: [
                    { label: "Node.js", description: "Node.js runtime" },
                    { label: "Bun", description: "Bun runtime" },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        id: "codex-hitl-done",
        match: { textContains: "TASK_CODEX_HITL", hasToolResult: true },
        reply: [{ type: "text", text: "selected:Node.js" }],
      },
    ];

    const cwd = await createJudgeProject("niceeval-emulate-codex-", {
      config: 'import { defineConfig } from "niceeval"; export default defineConfig({ timeoutMs: 60_000 });\n',
      experiments: {
        "codex.ts": `import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { dockerComposeSandbox } from "niceeval/sandbox";

export default defineExperiment({
  adapter: codexAgent({
    apiKey: "emulate-test-key",
    baseUrl: "http://emulator:4014/v1",
  }),
  model: "gpt-5.4-mini",
  sandbox: dockerComposeSandbox({
    file: new URL("../compose.yaml", import.meta.url),
    workspaceService: "workspace",
    user: "node",
  }),
  evals: ["codex-emulate"],
  attempts: 1,
});
`,
      },
      evals: {
        "codex-emulate.eval.ts": `import { defineEval } from "niceeval";
import { equals, greaterThan, includes, isDefined, toolMatch } from "niceeval/expect";

export default defineEval({
  async test(t) {
    const coding = await t.send("TASK_CODEX_SHELL: create and verify hello.txt.");
    await coding.succeeded().require();
    t.calledTool(toolMatch("shell", { status: "completed" }));
    t.check(coding.usage.inputTotalTokens, greaterThan(0));
    t.check(coding.usage.outputTokens, greaterThan(0));
    t.check(t.main.sessionId, isDefined());
    t.check(await t.sandbox.readText("hello.txt"), includes(${JSON.stringify(marker)}));

    const waiting = await t.send("TASK_CODEX_HITL: ask which runtime to use.");
    t.check(waiting.status, equals("waiting"));
    const request = t.requireInputRequest({
      action: "request_user_input",
      optionIds: ["Node.js", "Bun"],
    });
    const resumed = await t.respond({ request, optionId: "Node.js" });
    await resumed.succeeded().require();
    t.check(resumed.reply, includes("selected:Node.js"));

    // Confirm the raw Codex request without shim is rejected by emulate@0.15.0 with 400 unsupported_feature.
    const stats = await t.sandbox.runShellOrThrow("curl -sf http://emulator:4014/_shim/stats");
    const parsed = JSON.parse(stats.stdout);
    t.check(parsed.rawRejectStatus, equals(400));
    t.check(parsed.rawRejectCode, equals("unsupported_feature"));
    t.check(parsed.strippedTypes.includes("namespace"), equals(true));
  },
});
`,
      },
      extra: {
        "compose.yaml": composeYaml(NICEEVAL_CODEX_DOCKER_IMAGE),
        "emulate-sidecar.mjs": codexCompatEmulateSidecar(rules),
      },
    });

    try {
      const { traceJson } = await expectPassedAttempt(cwd, "codex");
      expect(traceJson).toContain(marker);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 60_000);
});
