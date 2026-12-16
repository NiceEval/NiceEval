import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dockerComposeSandbox, dockerSandbox, NICEEVAL_OPENCODE_DOCKER_IMAGE } from "niceeval/sandbox";

const EMULATE_PACKAGE_DIR = realpathSync(fileURLToPath(new URL("./node_modules/emulate", import.meta.url)));

export const EMULATE_API_KEY = "emulate-test-key";
export const EMULATE_BASE_URL = "http://emulator:4014/v1";

// 离线确定性 Docker Compose Sandbox：workspace 与 emulate@0.15.0 sidecar 复用官方 OpenCode 镜像。
export const sandbox = dockerComposeSandbox({
  file: new URL("./compose.yaml", import.meta.url),
  workspaceService: "workspace",
  user: "node",
  env: {
    EMULATE_PACKAGE_DIR,
    NICEEVAL_OPENCODE_DOCKER_IMAGE,
  },
});

// 保留给显式提供 OPENCODE_API_KEY 时的 OpenCode Go 云端路由验证。
export const liveSandbox = dockerSandbox({
  source: { type: "image", image: NICEEVAL_OPENCODE_DOCKER_IMAGE },
  resources: {
    cpus: 2,
    memoryBytes: 3 * 1024 ** 3,
    pidsLimit: 512,
  },
});
