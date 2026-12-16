import { defineExperiment } from "niceeval";
import { openCodeAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

const agent = openCodeAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  skills: [
    { kind: "local", path: "skills/niceeval-opencode-status-report", name: "niceeval-opencode-status-report" },
    { kind: "local", path: "skills/niceeval-opencode-decoy", name: "niceeval-opencode-decoy" },
  ],
});

export default defineExperiment({
  description: "opencode:Skill 安装、原生发现、目标选择与 decoy 反选闭环",
  adapter: agent,
  model: "gpt-5.4-mini",
  sandbox,
  evals: ["skills/status-report"],
  attempts: 1,
});
