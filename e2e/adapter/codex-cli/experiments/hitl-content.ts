import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

export default defineExperiment({
  description: "hitl-content:Codex 只输出普通内容时，HITL Eval 必须判为 failed",
  adapter: codexAgent({
    apiKey: EMULATE_API_KEY,
    baseUrl: EMULATE_BASE_URL,
    configFile: "configs/shell-enabled.toml",
  }),
  model: "gpt-6-luna",
  sandbox,
  flags: { requestHitl: false },
  evals: ["hitl-options"],
  attempts: 1,
  budget: 1,
});
