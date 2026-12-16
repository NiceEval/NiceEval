import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dockerComposeSandbox, dockerSandbox, NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE } from "niceeval/sandbox";

export const emulatePackageDir = realpathSync(fileURLToPath(new URL("./node_modules/emulate", import.meta.url)));

// 所有离线 Claude Code Experiment 显式共享这一层，使镜像参与 link pairing 并通过 Compose
// 共享网络连接同组 emulate@0.15.0 sidecar。
export const sandbox = dockerComposeSandbox({
  file: new URL("./compose.yaml", import.meta.url),
  workspaceService: "workspace",
  user: "node",
  lifetimeMs: 30 * 60_000,
  env: {
    CLAUDE_CODE_IMAGE: NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE,
    EMULATE_PACKAGE_DIR: emulatePackageDir,
  },
});

// 供需要 sandboxReuse: true（依赖 docker provider 的 ensureLifetime）的 plugin-reuse 以及
// NICEEVAL_LIVE_E2E=1 门控的真实 Anthropic WebSearch 正例使用。
export const reusableDockerSandbox = dockerSandbox({
  source: { type: "image", image: NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE },
  user: "node",
  lifetimeMs: 30 * 60_000,
  resources: {
    cpus: 2,
    memoryBytes: 4 * 1024 ** 3,
    pidsLimit: 512,
  },
});

export const liveSandbox = reusableDockerSandbox;
