import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import {
  claudeCodeEmulateApiKey,
  claudeCodeEmulateBaseUrl,
  claudeCodeEmulateModel,
  claudeCodeProviderEnv,
} from "../provider.ts";
import { sandbox } from "../sandbox.ts";

export default defineExperiment({
  description: "hitl:Claude Code 原生选项请求、结构化选择与会话恢复",
  adapter: claudeCodeAgent({
    apiKey: claudeCodeEmulateApiKey,
    baseUrl: claudeCodeEmulateBaseUrl,
    env: claudeCodeProviderEnv,
  }),
  model: claudeCodeEmulateModel,
  sandbox,
  flags: { requestHitl: true },
  evals: ["hitl-options"],
  attempts: 1,
});
