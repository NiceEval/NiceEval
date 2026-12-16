// Plugin + hook 信任闭环。通过沙箱内本地 marketplace 目录离线安装插件并验证 SessionStart hook 生效。
import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, MARKETPLACE_DIR, sandbox } from "../sandbox.ts";

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
  configFile: "configs/shell-enabled.toml",
  plugins: [
    {
      marketplace: {
        name: "niceeval-e2e-plugins",
        source: MARKETPLACE_DIR,
      },
      name: "hook-demo",
    },
  ],
});

export default defineExperiment({
  description: "codex-cli Plugin + hook 信任闭环:marketplace 安装可观察,SessionStart hook 在 bypass 姿态下真实执行",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox,
  evals: ["plugin-hook"],
  attempts: 1,
  budget: 2,
});
