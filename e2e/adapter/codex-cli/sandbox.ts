import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dockerComposeSandbox, dockerSandbox, NICEEVAL_CODEX_DOCKER_IMAGE } from "niceeval/sandbox";
import modelCatalog from "./configs/model-catalog.json" with { type: "json" };

export const EMULATE_BASE_URL = "http://emulator:4014/v1";
export const REUSE_LOCAL_BASE_URL = "http://127.0.0.1:4014/v1";
export const EMULATE_API_KEY = "emulate-test-key";
export const DEEPWIKI_MCP_URL = "http://emulator:4014/mcp/deepwiki";
export const STDIO_MCP_ENTRY = "/tmp/niceeval-e2e-mcp-stdio.mjs";
export const SKILLS_REPO_URL = "file:///tmp/niceeval-e2e-skills-repo.git";
export const SKILLS_REPO_REF = "84e832262b178628c68195e31f97c346cbb38d3a";
export const MARKETPLACE_DIR = "/tmp/niceeval-e2e-marketplace";
export const MARKETPLACE_ALT_DIR = "/tmp/niceeval-e2e-marketplace-alt";

const EMULATE_PACKAGE_DIR = realpathSync(fileURLToPath(new URL("./node_modules/emulate", import.meta.url)));

const STDIO_MCP_SERVER_SOURCE = `import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.id === undefined || message.id === null) return;

  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "e2e-offline", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "ping") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }
  if (message.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "get-sum",
            description: "Return the sum of two numbers.",
            inputSchema: {
              type: "object",
              properties: { a: { type: "number" }, b: { type: "number" } },
              required: ["a", "b"],
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "get-sum") {
    const a = Number(message.params?.arguments?.a ?? 0);
    const b = Number(message.params?.arguments?.b ?? 0);
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: \`The sum of \${a} and \${b} is \${a + b}.\` }],
      },
    });
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, result: {} });
});
`;

const LOCAL_REUSE_RESPONSES_SOURCE = `import http from "node:http";

let counter = 0;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const url = new URL(req.url || "/", "http://127.0.0.1:4014");
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6-luna", object: "model" }] }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/responses")) {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const id = \`resp_reuse_\${++counter}\`;
      const msgId = \`msg_reuse_\${counter}\`;
      const model = body.model || "gpt-6-luna";
      const text = "ok";
      const outputItem = {
        id: msgId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
      };
      const baseResponse = {
        id,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "in_progress",
        error: null,
        incomplete_details: null,
        model,
        output: [],
      };
      const completedResponse = {
        ...baseResponse,
        status: "completed",
        output: [outputItem],
        usage: {
          input_tokens: 64,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 4,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 68,
        },
      };
      const frames = [
        { type: "response.created", response: baseResponse },
        { type: "response.in_progress", response: baseResponse },
        { type: "response.output_item.added", output_index: 0, item: { ...outputItem, status: "in_progress", content: [] } },
        {
          type: "response.content_part.added",
          item_id: msgId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [], logprobs: [] },
        },
        { type: "response.output_text.delta", item_id: msgId, output_index: 0, content_index: 0, delta: text, logprobs: [] },
        { type: "response.output_text.done", item_id: msgId, output_index: 0, content_index: 0, text, logprobs: [] },
        {
          type: "response.content_part.done",
          item_id: msgId,
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text, annotations: [], logprobs: [] },
        },
        { type: "response.output_item.done", output_index: 0, item: outputItem },
        { type: "response.completed", response: completedResponse },
      ];
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.end(
        frames
          .map((frame, seq) => \`event: \${frame.type}\\ndata: \${JSON.stringify({ ...frame, sequence_number: seq })}\`)
          .join("\\n\\n") + "\\n\\n",
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found" } }));
  });
});

server.listen(4014, "127.0.0.1");
`;

const OFFLINE_FIXTURES_SETUP = `set -e
rm -rf /tmp/niceeval-e2e-skills-work /tmp/niceeval-e2e-skills-repo.git ${MARKETPLACE_DIR} ${MARKETPLACE_ALT_DIR}

mkdir -p /tmp/niceeval-e2e-skills-work/skills/calibre
cat <<'EOF' > /tmp/niceeval-e2e-skills-work/skills/calibre/SKILL.md
---
name: calibre
description: Convert e-book formats with Calibre CLI.
---

# Calibre Skill

To convert \`novel.epub\` to \`novel.azw3\`, run:

\`\`\`sh
ebook-convert novel.epub novel.azw3
\`\`\`
EOF
git -C /tmp/niceeval-e2e-skills-work init -q -b main
git -C /tmp/niceeval-e2e-skills-work add -A
GIT_AUTHOR_NAME="niceeval" \\
GIT_AUTHOR_EMAIL="e2e@niceeval.local" \\
GIT_AUTHOR_DATE="2026-01-01T00:00:00Z" \\
GIT_COMMITTER_NAME="niceeval" \\
GIT_COMMITTER_EMAIL="e2e@niceeval.local" \\
GIT_COMMITTER_DATE="2026-01-01T00:00:00Z" \\
git -C /tmp/niceeval-e2e-skills-work commit -q -m "Add calibre skill fixture"
git clone -q --bare /tmp/niceeval-e2e-skills-work /tmp/niceeval-e2e-skills-repo.git
rm -rf /tmp/niceeval-e2e-skills-work

for dir in ${MARKETPLACE_DIR} ${MARKETPLACE_ALT_DIR}; do
  mkdir -p "$dir/.agents/plugins" "$dir/plugins/hook-demo/.codex-plugin"
  cat <<'EOF' > "$dir/.agents/plugins/marketplace.json"
{
  "name": "niceeval-e2e-plugins",
  "interface": { "displayName": "NiceEval E2E Plugins" },
  "plugins": [
    {
      "name": "hook-demo",
      "source": { "source": "local", "path": "./plugins/hook-demo" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Development"
    }
  ]
}
EOF
  cat <<'EOF' > "$dir/plugins/hook-demo/.codex-plugin/plugin.json"
{
  "name": "hook-demo",
  "version": "0.1.0",
  "description": "Hook demo fixture",
  "hooks": "./hooks.json"
}
EOF
  cat <<'EOF' > "$dir/plugins/hook-demo/hooks.json"
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "echo NICEEVAL_HOOK_SENTINEL_926" }
        ]
      }
    ]
  }
}
EOF
done
`;

// 默认共享 Compose 沙箱：经私有网络直连离线 emulate@0.15.0 + Responses/MCP sidecar。
export const sandbox = dockerComposeSandbox({
  file: new URL("./compose.yaml", import.meta.url),
  workspaceService: "workspace",
  user: "node",
  lifetimeMs: 30 * 60_000,
  env: {
    EMULATE_PACKAGE_DIR,
    NICEEVAL_CODEX_DOCKER_IMAGE,
  },
}).before(async (sb) => {
  // The pinned CLI predates this model and otherwise omits native apply_patch.
  // Every experiment config selects the same fixture-owned tool catalog.
  await sb.writeText("/tmp/niceeval-codex-model-catalog.json", JSON.stringify(modelCatalog));
  await sb.writeText(STDIO_MCP_ENTRY, STDIO_MCP_SERVER_SOURCE);
  await sb.runShellOrThrow(OFFLINE_FIXTURES_SETUP);
});

// plugin-reuse 使用 sandboxReuse: true（需 provider 实现 ensureLifetime）；dockerComposeSandbox 暂未
// 实现 ensureLifetime，因此 plugin-reuse 使用 dockerSandbox 并在容器内拉起 127.0.0.1:4014 离线端点。
export const reuseSandbox = dockerSandbox({
  source: { type: "image", image: NICEEVAL_CODEX_DOCKER_IMAGE },
  user: "node",
  lifetimeMs: 30 * 60_000,
  resources: {
    cpus: 2,
    memoryBytes: 3 * 1024 ** 3,
    pidsLimit: 512,
  },
}).before(async (sb) => {
  await sb.writeText("/tmp/niceeval-codex-model-catalog.json", JSON.stringify(modelCatalog));
  await sb.writeText("/tmp/niceeval-e2e-local-responses.mjs", LOCAL_REUSE_RESPONSES_SOURCE);
  await sb.runShellOrThrow(
    [
      OFFLINE_FIXTURES_SETUP,
      "nohup node /tmp/niceeval-e2e-local-responses.mjs >/tmp/niceeval-local-responses.log 2>&1 </dev/null &",
      "for i in $(seq 1 40); do node -e \"fetch('http://127.0.0.1:4014/v1/models').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))\" && break; sleep 0.1; done",
    ].join("\n"),
  );
});
