import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // 单文件垂直 Journey：真实 OpenCode CLI + Docker Compose sandbox + emulate@0.15.0 离线闭环，
    // 覆盖 compat 基线、Skill 原生选择，以及提供 OPENCODE_API_KEY 时的 OpenCode Go 原生 provider。
    testTimeout: 10 * 60_000,
    hookTimeout: 120_000,
  },
});
