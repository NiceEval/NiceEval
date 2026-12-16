import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, SKILLS_REPO_REF, SKILLS_REPO_URL, sandbox } from "../sandbox.ts";

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  configFile: "configs/shell-enabled.toml",
  skills: [
    {
      kind: "repo",
      source: SKILLS_REPO_URL,
      ref: SKILLS_REPO_REF,
      skills: ["calibre"],
    },
    { kind: "local", path: "skills/niceeval-decoy", name: "niceeval-decoy" },
  ],
});

export default defineExperiment({
  description: "codex-cli Repo Skill:从钉定本地裸 Git 仓库 commit 安装 calibre 并按发现指引读取",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox,
  evals: ["repo-skill"],
  attempts: 1,
  budget: 2,
});
