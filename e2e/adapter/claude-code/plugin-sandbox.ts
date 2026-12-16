import { pathToFileURL } from "node:url";
import { uploadDirectory, uploadFile } from "niceeval/sandbox";
import { emulatePackageDir, reusableDockerSandbox, sandbox } from "./sandbox.ts";

export const pluginMarketplacePath = "/tmp/niceeval-e2e-plugin-marketplace";
export const mcpFixtureRoot = "/tmp/niceeval-e2e-mcp-fixture";
export const reuseEmulateRoot = "/tmp/niceeval-e2e-emulate";
export const reuseSidecarEntry = "/tmp/niceeval-e2e-emulate-sidecar.mjs";

export const pluginSandbox = sandbox
  .before(
    uploadDirectory({
      id: "plugin-marketplace",
      source: new URL("./fixtures/plugin-marketplace/", import.meta.url),
      to: pluginMarketplacePath,
    }),
  )
  .before(
    uploadDirectory({
      id: "plugin-mcp-fixture",
      source: new URL("./fixtures/mcp-server/", import.meta.url),
      to: mcpFixtureRoot,
    }),
  );

// dockerComposeSandbox 尚未实现 ensureLifetime，无法满足 sandboxReuse: true；
// plugin-reuse 使用 dockerSandbox 并在容器内本地回环端口运行同一份 emulate@0.15.0 sidecar，
// 从而在完全离线的前提下保留 4 并发 × 8 attempts 的真实两波 Sandbox 复用验证。
export const pluginReuseSandbox = reusableDockerSandbox
  .before(
    uploadDirectory({
      id: "plugin-marketplace",
      source: new URL("./fixtures/plugin-marketplace/", import.meta.url),
      to: pluginMarketplacePath,
    }),
  )
  .before(
    uploadDirectory({
      id: "plugin-mcp-fixture",
      source: new URL("./fixtures/mcp-server/", import.meta.url),
      to: mcpFixtureRoot,
    }),
  )
  .before(
    uploadDirectory({
      id: "plugin-reuse-emulate-dist",
      source: pathToFileURL(`${emulatePackageDir}/dist/`),
      to: `${reuseEmulateRoot}/dist`,
    }),
  )
  .before(
    uploadFile({
      id: "plugin-reuse-emulate-pkg",
      source: pathToFileURL(`${emulatePackageDir}/package.json`),
      to: `${reuseEmulateRoot}/package.json`,
    }),
  )
  .before(
    uploadFile({
      id: "plugin-reuse-emulate-sidecar",
      source: new URL("./emulate-sidecar.mjs", import.meta.url),
      to: reuseSidecarEntry,
    }),
  );
