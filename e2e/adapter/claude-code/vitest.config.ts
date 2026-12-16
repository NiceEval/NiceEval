import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // 真实 Claude Code + Docker Compose sandbox + emulate@0.15.0 离线 sidecar，
    // 覆盖 10 个 experiment / 13 条离线 Eval（含本地 git bare repo Skill/Plugin 与 sandboxReuse）及 TTY live-progress。
    testTimeout: 12 * 60_000,
    hookTimeout: 120_000,
  },
});
