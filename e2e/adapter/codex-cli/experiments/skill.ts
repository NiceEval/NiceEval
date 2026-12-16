import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  configFile: "configs/shell-enabled.toml",
  skills: [
    { kind: "local", path: "skills/niceeval-status-report", name: "niceeval-status-report" },
    { kind: "local", path: "skills/niceeval-release-note", name: "niceeval-release-note" },
    { kind: "local", path: "skills/niceeval-decoy", name: "niceeval-decoy" },
  ],
});

export default defineExperiment({
  description: "codex-cli Skill 闭环:三个互斥 Skill 的目标读取、反选与产出约定",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox,
  evals: ["status-report", "skill-release-note"],
  attempts: 1,
  budget: 3,
});
