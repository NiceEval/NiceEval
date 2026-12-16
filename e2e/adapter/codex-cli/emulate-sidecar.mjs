import http from "node:http";
import { createEmulator } from "/opt/emulate/dist/api.js";

const RULES = [
  // coding-task: native apply_patch (custom tool) -> exec_command -> final text
  {
    id: "coding-task-patch",
    match: { textContains: "niceeval-e2e-coding-task.txt", tool: "apply_patch", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "apply_patch",
        arguments: {
          input:
            "*** Begin Patch\n*** Update File: niceeval-e2e-coding-task.txt\n@@\n alpha\n-niceeval-e2e-old-914\n+niceeval-e2e-new-914\n omega\n*** End Patch\n",
        },
      },
    ],
  },
  {
    id: "coding-task-shell",
    match: { textContains: "niceeval-e2e-coding-task.txt", tool: "exec_command", hasToolResult: true },
    times: 1,
    reply: [{ type: "tool_call", name: "exec_command", arguments: { cmd: "echo niceeval-e2e-run-914" } }],
  },
  {
    id: "coding-task-done",
    match: { textContains: "niceeval-e2e-coding-task.txt", hasToolResult: true },
    reply: [
      {
        type: "text",
        text: "Updated niceeval-e2e-coding-task.txt and ran command. Output: niceeval-e2e-run-914",
      },
    ],
  },

  // configfile: shell_tool=true declares exec_command; shell_tool=false omits it
  {
    id: "configfile-shell",
    match: { textContains: "niceeval-configfile-shell-731", tool: "exec_command", hasToolResult: false },
    times: 1,
    reply: [{ type: "tool_call", name: "exec_command", arguments: { cmd: "printf niceeval-configfile-shell-731" } }],
  },
  {
    id: "configfile-shell-done",
    match: { textContains: "niceeval-configfile-shell-731", tool: "exec_command", hasToolResult: true },
    reply: [{ type: "text", text: "niceeval-configfile-shell-731" }],
  },
  {
    id: "configfile-disabled",
    match: { textContains: "niceeval-configfile-shell-731" },
    reply: [{ type: "text", text: "exec_command is unavailable." }],
  },

  // session: multi-turn thread resumption
  {
    id: "session-remember",
    match: { textContains: "niceeval-e2e-tester" },
    reply: [{ type: "text", text: "好的，我记住了你叫 niceeval-e2e-tester。" }],
  },
  {
    id: "session-recall",
    match: { textContains: "我刚才说我叫什么名字" },
    reply: [{ type: "text", text: "你刚才说你叫 niceeval-e2e-tester。" }],
  },

  // usage: reasoning + answer with non-zero usage
  {
    id: "usage-math",
    match: { textContains: "9 乘以 7" },
    reply: [{ type: "text", text: "9 乘以 7 表示 9 个 7 相加，最终结果是 63。" }],
  },

  // hitl-options: positive (request_user_input) and negative (ordinary-content)
  {
    id: "hitl-ask",
    match: { textContains: "Use request_user_input exactly once.", tool: "request_user_input", hasToolResult: false },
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
    id: "hitl-done",
    match: { textContains: "Use request_user_input exactly once.", hasToolResult: true },
    reply: [{ type: "text", text: "selected:Node.js" }],
  },
  {
    id: "hitl-content",
    match: { textContains: "ordinary-content" },
    reply: [{ type: "text", text: "ordinary-content" }],
  },

  // mcp: stdio (namespace mcp__e2e -> get_sum) + Streamable HTTP (namespace mcp__deepwiki -> read_wiki_structure)
  {
    id: "mcp-stdio",
    match: { textContains: "e2e.get-sum", tool: "get_sum", hasToolResult: false },
    times: 1,
    reply: [{ type: "tool_call", name: "get_sum", arguments: { a: 100, b: 23 } }],
  },
  {
    id: "mcp-http",
    match: {
      textContains: "deepwiki.read_wiki_structure",
      tool: "read_wiki_structure",
      hasToolResult: true,
    },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "read_wiki_structure",
        arguments: { repoName: "openai/codex" },
      },
    ],
  },
  {
    id: "mcp-done",
    match: { textContains: "deepwiki.read_wiki_structure", hasToolResult: true },
    reply: [{ type: "text", text: "123 — Overview, Architecture, CLI Usage" }],
  },

  // skill: status-report
  {
    id: "skill-status-read",
    match: { textContains: "niceeval-status-report/SKILL.md", tool: "exec_command", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "exec_command",
        arguments: { cmd: "cat .agents/skills/niceeval-status-report/SKILL.md" },
      },
    ],
  },
  {
    id: "skill-status-write",
    match: { textContains: "niceeval-status-report/SKILL.md", tool: "exec_command", hasToolResult: true },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "exec_command",
        arguments: {
          cmd: "printf 'STATUS-REPORT-FORMAT-NICEEVAL-E2E-914\\nall systems nominal\\n' > status.txt && cat status.txt",
        },
      },
    ],
  },
  {
    id: "skill-status-done",
    match: { textContains: "niceeval-status-report/SKILL.md", hasToolResult: true },
    reply: [{ type: "text", text: "Created status.txt with STATUS-REPORT-FORMAT-NICEEVAL-E2E-914." }],
  },

  // skill: release-note
  {
    id: "skill-release-read",
    match: { textContains: "niceeval-release-note/SKILL.md", tool: "exec_command", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "exec_command",
        arguments: { cmd: "cat .agents/skills/niceeval-release-note/SKILL.md" },
      },
    ],
  },
  {
    id: "skill-release-write",
    match: { textContains: "niceeval-release-note/SKILL.md", tool: "exec_command", hasToolResult: true },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "exec_command",
        arguments: {
          cmd: "printf 'RELEASE-NOTE-FORMAT-NICEEVAL-E2E-731\\nadapter skill matrix expanded\\n' > release-note.txt && cat release-note.txt",
        },
      },
    ],
  },
  {
    id: "skill-release-done",
    match: { textContains: "niceeval-release-note/SKILL.md", hasToolResult: true },
    reply: [{ type: "text", text: "Created release-note.txt with RELEASE-NOTE-FORMAT-NICEEVAL-E2E-731." }],
  },

  // repo-skill: calibre
  {
    id: "repo-skill-read",
    match: { textContains: ".agents/skills/calibre/SKILL.md", tool: "exec_command", hasToolResult: false },
    times: 1,
    reply: [{ type: "tool_call", name: "exec_command", arguments: { cmd: "cat .agents/skills/calibre/SKILL.md" } }],
  },
  {
    id: "repo-skill-done",
    match: { textContains: ".agents/skills/calibre/SKILL.md", hasToolResult: true },
    reply: [{ type: "text", text: "ebook-convert novel.epub novel.azw3" }],
  },

  // plugin-hook
  {
    id: "plugin-ok",
    match: { textContains: 'Say "ok" and nothing else.' },
    reply: [{ type: "text", text: "ok" }],
  },
];

const emulator = await createEmulator({
  service: "ai",
  hostname: "127.0.0.1",
  port: 4015,
  seed: { ai: { rules: RULES } },
});

function extractCustomInput(argsStr) {
  if (typeof argsStr !== "string") return "";
  try {
    const parsed = JSON.parse(argsStr);
    if (parsed && typeof parsed === "object" && typeof parsed.input === "string") {
      return parsed.input;
    }
  } catch {
    // Fall back to raw string when arguments are not JSON-wrapped.
  }
  return argsStr;
}

function rewriteOutputItem(item, customToolNames, mcpNamespaceByTool) {
  if (item?.type !== "function_call") return item;
  if (customToolNames.has(item.name)) {
    return {
      id: item.id,
      type: "custom_tool_call",
      status: item.status ?? "completed",
      call_id: item.call_id,
      name: item.name,
      input: extractCustomInput(item.arguments ?? ""),
    };
  }
  const ns = mcpNamespaceByTool.get(item.name);
  if (ns) {
    return { ...item, namespace: ns };
  }
  return item;
}

function rewriteSseBody(text, customToolNames, mcpNamespaceByTool) {
  const rawFrames = text.split(/\r?\n\r?\n/);
  const customItemIds = new Set();
  const customOutputIndices = new Set();
  const outFrames = [];
  let seq = 0;

  const emit = (eventName, payload) => {
    const nextPayload =
      payload && typeof payload === "object" && "sequence_number" in payload
        ? { ...payload, sequence_number: seq++ }
        : payload;
    outFrames.push(`event: ${eventName}\ndata: ${JSON.stringify(nextPayload)}`);
  };

  for (const frame of rawFrames) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    let eventName = null;
    const dataLines = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    const rawData = dataLines.join("\n");
    if (!rawData || rawData === "[DONE]") {
      outFrames.push(trimmed);
      continue;
    }
    let data;
    try {
      data = JSON.parse(rawData);
    } catch {
      outFrames.push(trimmed);
      continue;
    }
    const type = data?.type ?? eventName;

    if (type === "response.output_item.added" && data.item?.type === "function_call") {
      if (customToolNames.has(data.item.name)) {
        if (data.item.id) customItemIds.add(data.item.id);
        if (typeof data.output_index === "number") customOutputIndices.add(data.output_index);
        emit("response.output_item.added", {
          ...data,
          item: {
            id: data.item.id,
            type: "custom_tool_call",
            status: data.item.status ?? "in_progress",
            call_id: data.item.call_id,
            name: data.item.name,
            input: "",
          },
        });
        continue;
      }
      const ns = mcpNamespaceByTool.get(data.item.name);
      if (ns) {
        emit("response.output_item.added", {
          ...data,
          item: { ...data.item, namespace: ns },
        });
        continue;
      }
    }

    if (
      type === "response.function_call_arguments.delta" &&
      (customItemIds.has(data.item_id) || customOutputIndices.has(data.output_index))
    ) {
      continue;
    }

    if (
      type === "response.function_call_arguments.done" &&
      (customItemIds.has(data.item_id) || customOutputIndices.has(data.output_index))
    ) {
      const patchInput = extractCustomInput(data.arguments ?? "");
      emit("response.custom_tool_call_input.delta", {
        type: "response.custom_tool_call_input.delta",
        item_id: data.item_id,
        output_index: data.output_index,
        delta: patchInput,
        sequence_number: 0,
      });
      emit("response.custom_tool_call_input.done", {
        type: "response.custom_tool_call_input.done",
        item_id: data.item_id,
        output_index: data.output_index,
        input: patchInput,
        sequence_number: 0,
      });
      continue;
    }

    if (type === "response.output_item.done" && data.item?.type === "function_call") {
      emit("response.output_item.done", {
        ...data,
        item: rewriteOutputItem(data.item, customToolNames, mcpNamespaceByTool),
      });
      continue;
    }

    if ((type === "response.completed" || type === "response.incomplete") && Array.isArray(data.response?.output)) {
      emit(type, {
        ...data,
        response: {
          ...data.response,
          output: data.response.output.map((item) => rewriteOutputItem(item, customToolNames, mcpNamespaceByTool)),
        },
      });
      continue;
    }

    emit(eventName ?? type, data);
  }

  return `${outFrames.join("\n\n")}\n\n`;
}

function handleDeepWikiMcp(req, res, rawBody) {
  if (req.method === "DELETE") {
    res.writeHead(200);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Method Not Allowed" }));
    return;
  }

  let message;
  try {
    message = JSON.parse(rawBody);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    return;
  }

  const respond = (payload) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": "deepwiki-offline-session-1",
    });
    res.end(JSON.stringify(payload));
  };

  if (message.id === undefined || message.id === null) {
    res.writeHead(202, { "mcp-session-id": "deepwiki-offline-session-1" });
    res.end();
    return;
  }

  if (message.method === "initialize") {
    respond({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "deepwiki-offline", version: "1.0.0" },
      },
    });
    return;
  }

  if (message.method === "ping") {
    respond({ jsonrpc: "2.0", id: message.id, result: {} });
    return;
  }

  if (message.method === "tools/list") {
    respond({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "read_wiki_structure",
            description: "Get a list of documentation topics for a GitHub repository.",
            inputSchema: {
              type: "object",
              properties: {
                repoName: { type: "string", description: "GitHub repository in owner/repo format." },
              },
              required: ["repoName"],
            },
          },
        ],
      },
    });
    return;
  }

  if (message.method === "tools/call" && message.params?.name === "read_wiki_structure") {
    const repoName = String(message.params?.arguments?.repoName ?? "unknown/repo");
    respond({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [
          {
            type: "text",
            text: `Available pages for ${repoName}:\n- 1 Overview\n- 2 Architecture\n- 3 CLI Usage`,
          },
        ],
      },
    });
    return;
  }

  respond({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `Unsupported MCP method: ${String(message.method)}` },
  });
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    let rawBody = Buffer.concat(chunks).toString("utf8");
    const targetUrl = new URL(req.url || "/", emulator.url);

    if (targetUrl.pathname === "/mcp/deepwiki") {
      handleDeepWikiMcp(req, res, rawBody);
      return;
    }

    const headers = { ...req.headers, host: targetUrl.host };
    delete headers["accept-encoding"];
    delete headers["content-length"];

    const customToolNames = new Set();
    const mcpNamespaceByTool = new Map();
    if (req.method === "POST" && targetUrl.pathname.endsWith("/responses") && rawBody) {
      const parsed = JSON.parse(rawBody);
      if (Array.isArray(parsed.tools)) {
        const flattened = [];
        for (const tool of parsed.tools) {
          if (tool?.type === "function") {
            flattened.push(tool);
          } else if (tool?.type === "namespace" && Array.isArray(tool.tools)) {
            for (const sub of tool.tools) {
              if (sub?.type === "function") {
                if (typeof tool.name === "string" && tool.name.startsWith("mcp__") && typeof sub.name === "string") {
                  mcpNamespaceByTool.set(sub.name, tool.name);
                }
                flattened.push(sub);
              }
            }
          } else if (tool?.type === "custom" && typeof tool.name === "string") {
            customToolNames.add(tool.name);
            flattened.push({
              type: "function",
              name: tool.name,
              description: tool.description ?? "",
              parameters: {
                type: "object",
                properties: { input: { type: "string" } },
                required: ["input"],
              },
            });
          }
          // Strip unsupported non-function tools such as web_search.
        }
        parsed.tools = flattened;
      }

      if (Array.isArray(parsed.input)) {
        parsed.input = parsed.input.map((item) => {
          if (item?.type === "custom_tool_call") {
            return {
              ...(item.id ? { id: item.id } : {}),
              type: "function_call",
              ...(item.status ? { status: item.status } : {}),
              call_id: item.call_id,
              name: item.name,
              arguments: JSON.stringify({ input: item.input ?? "" }),
            };
          }
          if (item?.type === "custom_tool_call_output") {
            return {
              type: "function_call_output",
              call_id: item.call_id,
              output: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
            };
          }
          if (item?.type === "function_call" && "namespace" in item) {
            const { namespace: _ignored, ...rest } = item;
            return rest;
          }
          return item;
        });
      }

      rawBody = JSON.stringify(parsed);
    }

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
    });

    const outHeaders = {};
    upstream.headers.forEach((value, key) => {
      if (key !== "transfer-encoding" && key !== "content-encoding" && key !== "content-length") {
        outHeaders[key] = value;
      }
    });

    let body = Buffer.from(await upstream.arrayBuffer());
    if ((customToolNames.size > 0 || mcpNamespaceByTool.size > 0) && upstream.status === 200) {
      const contentType = upstream.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        body = Buffer.from(rewriteSseBody(body.toString("utf8"), customToolNames, mcpNamespaceByTool), "utf8");
      } else if (contentType.includes("application/json")) {
        const parsed = JSON.parse(body.toString("utf8"));
        if (Array.isArray(parsed?.output)) {
          parsed.output = parsed.output.map((item) => rewriteOutputItem(item, customToolNames, mcpNamespaceByTool));
          body = Buffer.from(JSON.stringify(parsed), "utf8");
        }
      }
    }

    outHeaders["content-length"] = String(body.length);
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
