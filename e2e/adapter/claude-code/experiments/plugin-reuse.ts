// Plugin 安装收敛 × Sandbox 复用。四个沙箱并发承接八条 attempt；第二波复用第一波的沙箱，workdir 回到
// 题间重置点，$HOME 保留上一波安装。八条 attempt 都必须调用 Plugin MCP 工具成功。
import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import { pluginMarketplacePath, pluginReuseSandbox, reuseEmulateRoot, reuseSidecarEntry } from "../plugin-sandbox.ts";
import { claudeCodeEmulateApiKey, claudeCodeEmulateModel, claudeCodeProviderEnv } from "../provider.ts";

const EMULATE_LOCAL_PORT = 4014;
const EMULATE_LOCAL_PID = "/tmp/niceeval-e2e-emulate.pid";
const EMULATE_LOCAL_LOG = "/tmp/niceeval-e2e-emulate.log";

const agent = claudeCodeAgent({
  apiKey: claudeCodeEmulateApiKey,
  baseUrl: `http://127.0.0.1:${EMULATE_LOCAL_PORT}`,
  env: claudeCodeProviderEnv,
  plugins: [
    {
      marketplace: {
        name: "niceeval-e2e",
        source: pluginMarketplacePath,
      },
      name: "e2e",
    },
  ],
  before: [
    async (sb, context) => {
      context.onCleanup(async (cleanupSandbox) => {
        await cleanupSandbox.runShellOrThrow(`
          set -eu
          if [ -s ${EMULATE_LOCAL_PID} ]; then
            pid="$(cat ${EMULATE_LOCAL_PID})"
            case "$pid" in
              *[!0-9]*|'') ;;
              *)
                kill "$pid" 2>/dev/null || true
                for attempt in $(seq 1 20); do
                  kill -0 "$pid" 2>/dev/null || break
                  sleep 0.1 2>/dev/null || sleep 1
                done
                kill -9 "$pid" 2>/dev/null || true
                ;;
            esac
          fi
          rm -f ${EMULATE_LOCAL_PID} ${EMULATE_LOCAL_LOG}
        `);
      });
      await sb.runShellOrThrow(`
        set -eu
        nohup env \
          EMULATE_API_PATH=${reuseEmulateRoot}/dist/api.js \
          EMULATE_HOSTNAME=127.0.0.1 \
          EMULATE_PORT=${EMULATE_LOCAL_PORT} \
          EMULATE_BASE_URL=http://127.0.0.1:${EMULATE_LOCAL_PORT} \
          node ${reuseSidecarEntry} >${EMULATE_LOCAL_LOG} 2>&1 &
        echo "$!" >${EMULATE_LOCAL_PID}
        for attempt in $(seq 1 60); do
          if curl --silent --fail --connect-timeout 1 --max-time 2 http://127.0.0.1:${EMULATE_LOCAL_PORT}/v1/models >/dev/null 2>&1; then
            exit 0
          fi
          sleep 0.2 2>/dev/null || sleep 1
        done
        cat ${EMULATE_LOCAL_LOG} >&2 || true
        exit 1
      `);
    },
  ],
});

export default defineExperiment({
  description: "plugin 复用:四路并发的两波 attempt 都能调用签入的 MCP Plugin 的 MCP 工具",
  adapter: agent,
  model: claudeCodeEmulateModel,
  sandbox: pluginReuseSandbox,
  evals: (e) => e.id === "plugin-mcp",
  attempts: 8,
  sandboxReuse: true,
  // 并发宽度与 CI runner 的 4 vCPU 对齐；八条 attempt 保证每个并发槽都有复用波次。
  maxConcurrency: 4,
});
