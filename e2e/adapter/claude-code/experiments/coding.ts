import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import {
  claudeCodeEmulateApiKey,
  claudeCodeEmulateBaseUrl,
  claudeCodeEmulateModel,
  claudeCodeLiveModel,
  claudeCodeProviderEnv,
  isLiveE2E,
} from "../provider.ts";
import { liveSandbox, sandbox } from "../sandbox.ts";

const agent = claudeCodeAgent(
  isLiveE2E
    ? {
        apiKey: process.env.ANTHROPIC_API_KEY,
        baseUrl: process.env.ANTHROPIC_BASE_URL,
        env: claudeCodeProviderEnv,
      }
    : {
        apiKey: claudeCodeEmulateApiKey,
        baseUrl: claudeCodeEmulateBaseUrl,
        env: claudeCodeProviderEnv,
      },
);

// 基线 agent:coding-task(文件/shell 工具轨)+ session-resume(原生 resume + usage)。
// coding/websearch-denied 正例强依赖 Anthropic hosted web_search 服务端执行，仅在 NICEEVAL_LIVE_E2E=1 时启用。
export default defineExperiment({
  description: "coding:基线 claude-code agent —— coding-task、session resume/usage（live 模式下含 WebSearch 正例）",
  adapter: agent,
  model: isLiveE2E ? claudeCodeLiveModel : claudeCodeEmulateModel,
  flags: { webResearch: true, expectedWebSearch: true },
  sandbox: isLiveE2E ? liveSandbox : sandbox,
  attempts: 1,
  evals: (e) => e.id === "coding-task" || e.id === "session-resume" || (isLiveE2E && e.id === "websearch-denied"),
});
