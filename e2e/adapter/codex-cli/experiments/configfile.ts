import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  configFile: "configs/shell-disabled.toml",
});

export default defineExperiment({
  description: "codex-cli configFile 闭环:shell_tool = false 生效后调不到 shell(反例)",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox,
  flags: { shellTool: false },
  evals: ["configfile"],
  attempts: 1,
  budget: 3,
});
