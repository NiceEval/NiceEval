export const isLiveE2E = process.env.NICEEVAL_LIVE_E2E === "1";

export const claudeCodeEmulateModel = "claude-sonnet-4-6";
export const claudeCodeEmulateApiKey = "emulate-test-key";
export const claudeCodeEmulateBaseUrl = "http://emulator:4014";

export const claudeCodeLiveModel = "deepseek-v4.1-flash";

// Keep Claude Code requests on the supported offline emulate / gateway surface:
// prompt caching is disabled and full tool schemas (including MCP tools) are sent directly.
export const claudeCodeProviderEnv = Object.freeze({
  DISABLE_PROMPT_CACHING: "1",
  ENABLE_TOOL_SEARCH: "false",
});
