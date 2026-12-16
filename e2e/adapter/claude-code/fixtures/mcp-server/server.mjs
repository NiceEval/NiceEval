import { randomUUID } from "node:crypto";
import http from "node:http";
import readline from "node:readline";

const SERVER_INFO = { name: "niceeval-e2e-mcp-fixture", version: "1.0.0" };
const TOOLS = [
  {
    name: "get-sum",
    description: "Returns the sum of two numbers",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "number", description: "First number" },
        b: { type: "number", description: "Second number" },
      },
      required: ["a", "b"],
    },
  },
];

function handleRpc(message) {
  if (!message || typeof message !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params } = message;
  const isNotification = id === undefined;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "initialize") {
    const protocolVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    if (params?.name === "get-sum") {
      const a = Number(params?.arguments?.a);
      const b = Number(params?.arguments?.b);
      if (Number.isNaN(a) || Number.isNaN(b)) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Invalid numeric arguments for get-sum." }],
          },
        };
      }
      const sum = a + b;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `The sum of ${a} and ${b} is ${sum}.` }],
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` },
    };
  }

  if (isNotification) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    const response = handleRpc(parsed);
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

function startStreamableHttp() {
  const port = Number(process.env.PORT ?? "3001");
  const sessions = new Set();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }

    if (req.method === "DELETE") {
      const sessionId = req.headers["mcp-session-id"];
      if (typeof sessionId === "string") sessions.delete(sessionId);
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }

      const incoming = Array.isArray(parsed) ? parsed : [parsed];
      let sessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
      if (!sessionId && incoming.some((msg) => msg?.method === "initialize")) {
        sessionId = randomUUID();
        sessions.add(sessionId);
      }

      const responses = incoming.map((msg) => handleRpc(msg)).filter((item) => item !== null);
      const headers = {};
      if (sessionId) headers["mcp-session-id"] = sessionId;

      if (responses.length === 0) {
        res.writeHead(202, headers);
        res.end();
        return;
      }

      const payload = Array.isArray(parsed) ? responses : responses[0];
      const accept = String(req.headers.accept ?? "");
      if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
        headers["content-type"] = "text/event-stream";
        res.writeHead(200, headers);
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return;
      }

      headers["content-type"] = "application/json";
      res.writeHead(200, headers);
      res.end(JSON.stringify(payload));
    });
  });

  server.listen(port, "127.0.0.1");
}

if (process.argv.includes("streamableHttp")) {
  startStreamableHttp();
} else {
  startStdio();
}
