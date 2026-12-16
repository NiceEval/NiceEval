// Plugin 安装收敛 × Sandbox 复用。四个沙箱并发承接八条 attempt；第二波复用第一波的沙箱，workdir 回到
// 题间重置点，$HOME 带着上一条 attempt 的 marketplace 注册与插件安装进场。
//
// 残留由 after 种下:本条 attempt 的证据收完之后,把同名 marketplace 改注册成另一处本地目录。
// codex 把「同名、来源字符串不同」的 add 直接判错
// (`Error: marketplace 'niceeval-e2e-plugins' is already added from a different source`),
// 第二条 attempt 因此只有在安装步骤先摘除同名注册与同名安装、再按声明的 source 重装时才跑得起来。
import { defineExperiment } from "niceeval";
import { codexAgent } from "niceeval/adapter";
import type { SandboxCommand } from "niceeval/sandbox";
import {
  EMULATE_API_KEY,
  MARKETPLACE_ALT_DIR,
  MARKETPLACE_DIR,
  REUSE_LOCAL_BASE_URL,
  reuseSandbox,
} from "../sandbox.ts";

const MARKETPLACE = "niceeval-e2e-plugins";
const PLUGIN = "hook-demo";

const rewriteMarketplaceSource: SandboxCommand = async (sb) => {
  const res = await sb.runShell(
    [
      "set -e",
      `codex plugin remove ${PLUGIN}@${MARKETPLACE}`,
      `codex plugin marketplace remove ${MARKETPLACE}`,
      `codex plugin marketplace add ${MARKETPLACE_ALT_DIR}`,
      `codex plugin add ${PLUGIN}@${MARKETPLACE}`,
    ].join("\n"),
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `给下一条 attempt 种同名不同源的 marketplace 残留失败(exit ${res.exitCode}):\n${res.stdout}\n${res.stderr}`,
    );
  }
};

const agent = codexAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: REUSE_LOCAL_BASE_URL,
  configFile: "configs/shell-enabled.toml",
  plugins: [{ marketplace: { name: MARKETPLACE, source: MARKETPLACE_DIR }, name: PLUGIN }],
  after: [rewriteMarketplaceSource],
});

export default defineExperiment({
  description: "codex-cli Plugin 安装收敛:复用沙箱的第二条 attempt 面对同名不同源的 marketplace 残留,仍按声明装出插件",
  adapter: agent,
  model: "gpt-6-luna",
  sandbox: reuseSandbox,
  evals: ["plugin-hook"],
  attempts: 8,
  sandboxReuse: true,
  // 并发宽度与 CI runner 的 4 vCPU 对齐；八条 attempt 保证每个并发槽都有复用波次。
  maxConcurrency: 4,
  budget: 4,
});
