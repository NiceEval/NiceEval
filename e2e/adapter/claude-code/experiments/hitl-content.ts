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
  description: "hitl-content:Claude Code 只输出普通内容时，HITL Eval 必须判为 failed",
  adapter: claudeCodeAgent({
    apiKey: claudeCodeEmulateApiKey,
    baseUrl: claudeCodeEmulateBaseUrl,
    env: claudeCodeProviderEnv,
  }),
  model: claudeCodeEmulateModel,
  sandbox,
  flags: { requestHitl: false },
  evals: ["hitl-options"],
  attempts: 1,
});
