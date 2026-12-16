import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

export default defineExperiment({
  description: "hitl:Codex 原生选项请求、结构化选择与会话恢复",
  adapter: codexAgent({
    apiKey: EMULATE_API_KEY,
    baseUrl: EMULATE_BASE_URL,
    configFile: "configs/shell-enabled.toml",
  }),
  model: "gpt-6-luna",
  sandbox,
  flags: { requestHitl: true },
  evals: ["hitl-options"],
  attempts: 1,
  budget: 1,
});
