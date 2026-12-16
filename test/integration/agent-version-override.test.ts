import { expect, test } from "vitest";
import { ampAgent, claudeCodeAgent, codexAgent } from "../../packages/niceeval/src/agents/index.ts";
import {
  DEFAULT_AMP_CLI_VERSION,
  DEFAULT_CLAUDE_CODE_CLI_VERSION,
  DEFAULT_CODEX_CLI_VERSION,
} from "../../packages/niceeval/src/agents/coding-cli-versions.ts";
import { extendCodingAgent } from "../../packages/niceeval/src/agents/plugin-extensions.ts";
import type { Agent, AgentInstall, SandboxAgent } from "../../packages/niceeval/src/types.ts";

function primaryInstall(agent: Agent): AgentInstall {
  const { install } = agent as SandboxAgent;
  return Array.isArray(install) ? (install as readonly AgentInstall[])[0]! : (install as AgentInstall);
}

// @feature docs/feature/adapters/library/sdk/claude-code/README.md
// @feature docs/feature/adapters/library/sdk/codex-cli/README.md
// @feature docs/feature/adapters/library/sdk/amp/README.md
test("defaults to pinned versions and accepts exact version overrides for claudeCodeAgent, codexAgent, and ampAgent", () => {
  expect(primaryInstall(claudeCodeAgent()).identity.version).toBe(DEFAULT_CLAUDE_CODE_CLI_VERSION);
  expect(primaryInstall(codexAgent()).identity.version).toBe(DEFAULT_CODEX_CLI_VERSION);
  expect(primaryInstall(ampAgent()).identity.version).toBe(DEFAULT_AMP_CLI_VERSION);

  const claudeCustom = claudeCodeAgent({ version: "2.1.300" });
  expect(primaryInstall(claudeCustom).identity.version).toBe("2.1.300");
  expect((claudeCustom as SandboxAgent).installers?.[0]?.identity.version).toBe("2.1.300");

  const codexCustom = codexAgent({ version: "0.165.0" });
  expect(primaryInstall(codexCustom).identity.version).toBe("0.165.0");
  expect((codexCustom as SandboxAgent).installers?.[0]?.identity.version).toBe("0.165.0");

  const ampCustom = ampAgent({ version: "0.0.1790000000-gabcdef" });
  expect(primaryInstall(ampCustom).identity.version).toBe("0.0.1790000000-gabcdef");
  expect((ampCustom as SandboxAgent).installers?.[0]?.identity.version).toBe("0.0.1790000000-gabcdef");

  // Plugin extension reconstruction preserves custom version overrides.
  const extendedClaude = extendCodingAgent(claudeCustom, [
    { source: "test-plugin", extension: { skills: [{ kind: "local", path: "skills/a/SKILL.md" }] } },
  ]);
  expect(primaryInstall(extendedClaude).identity.version).toBe("2.1.300");

  const extendedCodex = extendCodingAgent(codexCustom, [
    { source: "test-plugin", extension: { skills: [{ kind: "local", path: "skills/a/SKILL.md" }] } },
  ]);
  expect(primaryInstall(extendedCodex).identity.version).toBe("0.165.0");
});

// @feature docs/feature/adapters/architecture/agent-install.md
test("rejects floating tags, empty strings, and version ranges at construction", () => {
  const invalidVersions = ["", "   ", "latest", "LATEST", "next", "canary", "^2.1.0", "~0.171.0", "2.1.*", ">=2.1.0", "2.1.0 beta"];
  for (const version of invalidVersions) {
    expect(() => claudeCodeAgent({ version }), `claudeCodeAgent(${JSON.stringify(version)})`).toThrow(TypeError);
    expect(() => codexAgent({ version }), `codexAgent(${JSON.stringify(version)})`).toThrow(TypeError);
    expect(() => ampAgent({ version }), `ampAgent(${JSON.stringify(version)})`).toThrow(TypeError);
  }
});
