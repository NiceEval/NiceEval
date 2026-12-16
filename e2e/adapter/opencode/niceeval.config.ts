import { defineConfig } from "niceeval";

export default defineConfig({
  name: { "zh-CN": "opencode E2E", en: "opencode E2E" },
  timeoutMs: 180_000,
  maxConcurrency: 4,
});
