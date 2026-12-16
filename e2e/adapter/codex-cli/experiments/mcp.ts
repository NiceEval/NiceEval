import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { DEEPWIKI_MCP_URL, EMULATE_API_KEY, EMULATE_BASE_URL, STDIO_MCP_ENTRY, sandbox } from "../sandbox.ts";

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  configFile: "configs/shell-enabled.toml",
  mcpServers: [
    { name: "e2e", command: "node", args: [STDIO_MCP_ENTRY] },
    { name: "deepwiki", url: DEEPWIKI_MCP_URL },
  ],
});

export default defineExperiment({
  description: "codex-cli MCP 闭环:stdio 与 Streamable HTTP 两种传输形态",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox,
  evals: ["mcp"],
  attempts: 1,
  budget: 3,
});
