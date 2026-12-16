import { defineConfig } from "niceeval";

export default defineConfig({
  name: {
    "zh-CN": "e2e: claude-code(沙箱型内置 agent,docker compose + emulate 离线)",
    en: "e2e: claude-code (built-in sandbox agent, docker compose + emulate offline)",
  },
  timeoutMs: 180_000,
  maxConcurrency: 4,
});
