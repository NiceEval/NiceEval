const emulateApiPath = process.env.EMULATE_API_PATH || "/opt/emulate/dist/api.js";
const hostname = process.env.EMULATE_HOSTNAME || "0.0.0.0";
const port = Number(process.env.EMULATE_PORT || "4014");
const baseUrl = process.env.EMULATE_BASE_URL || `http://emulator:${port}`;

const { createEmulator } = await import(emulateApiPath);

const MARKER_A = "niceeval-e2e-marker-alpha-926";
const MARKER_B = "niceeval-e2e-marker-beta-926";

const rules = [
  // 1. coding-task: Write -> Edit -> Bash -> text
  {
    id: "coding-write",
    match: { textContains: MARKER_A, tool: "Write", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "Write",
        arguments: { file_path: "/workspace/notes.txt", content: `${MARKER_A}\n` },
      },
    ],
  },
  {
    id: "coding-edit",
    match: { textContains: MARKER_A, tool: "Edit", hasToolResult: true },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "Edit",
        arguments: {
          file_path: "/workspace/notes.txt",
          old_string: MARKER_A,
          new_string: `${MARKER_A}\n${MARKER_B}`,
        },
      },
    ],
  },
  {
    id: "coding-bash",
    match: { textContains: MARKER_A, tool: "Bash", hasToolResult: true },
    times: 1,
    reply: [{ type: "tool_call", name: "Bash", arguments: { command: "cat /workspace/notes.txt" } }],
  },
  {
    id: "coding-done",
    match: { textContains: MARKER_A, tool: "Bash", hasToolResult: true },
    reply: [{ type: "text", text: `${MARKER_A}\n${MARKER_B}` }],
  },

  // 2. session-resume (also drives test/live-progress.test.ts)
  // ttftMs gives the TTY renderer a deterministic window to display each `user:` frame before `tool:`.
  {
    id: "session-resume-turn1-bash",
    match: { textContains: "claude-live-user-one-sentinel", tool: "Bash", hasToolResult: false },
    timing: { ttftMs: 1500 },
    reply: [
      {
        type: "tool_call",
        name: "Bash",
        arguments: { command: "printf '%s\\n' claude-live-command-one-sentinel; sleep 10" },
      },
    ],
  },
  {
    id: "session-resume-turn1-done",
    match: { textContains: "claude-live-user-one-sentinel", tool: "Bash", hasToolResult: true },
    reply: [{ type: "text", text: "好的，我记住你叫 Ada。" }],
  },
  {
    id: "session-resume-turn2-bash",
    match: { textContains: "claude-live-user-two-sentinel", tool: "Bash", hasToolResult: false },
    timing: { ttftMs: 1500 },
    reply: [
      {
        type: "tool_call",
        name: "Bash",
        arguments: { command: "printf '%s\\n' claude-live-command-two-sentinel; sleep 10" },
      },
    ],
  },
  {
    id: "session-resume-turn2-done",
    match: { textContains: "claude-live-user-two-sentinel", tool: "Bash", hasToolResult: true },
    reply: [{ type: "text", text: "Ada" }],
  },

  // 3. hitl-options (positive & negative control)
  {
    id: "hitl-ask",
    match: { textContains: "Use AskUserQuestion exactly once.", tool: "AskUserQuestion", hasToolResult: false },
    reply: [
      {
        type: "tool_call",
        name: "AskUserQuestion",
        arguments: {
          questions: [
            {
              question: "Which runtime should we use?",
              header: "Runtime",
              options: [
                { label: "Node.js", description: "Node.js runtime" },
                { label: "Bun", description: "Bun runtime" },
              ],
              multiSelect: false,
            },
          ],
        },
      },
    ],
  },
  {
    id: "hitl-done",
    match: { textContains: "Use AskUserQuestion exactly once.", tool: "AskUserQuestion", hasToolResult: true },
    reply: [{ type: "text", text: "selected:Node.js" }],
  },
  {
    id: "hitl-ordinary-content",
    match: { textContains: "ordinary-content", hasToolResult: false },
    reply: [{ type: "text", text: "ordinary-content" }],
  },

  // 4. local skills: skill-used, skill-checklist, skill-unused
  // Claude Code attaches installed skill descriptions in a <system-reminder> on every user message,
  // so match the prompt-specific instruction text (not topic phrases from SKILL.md frontmatter) for the call rules.
  // After executing Skill, Claude Code injects the SKILL.md body as the latest user message alongside the tool result.
  {
    id: "skill-unused",
    match: { textContains: "CLAUDE_SKILL_UNUSED_604", hasToolResult: false },
    reply: [{ type: "text", text: "CLAUDE_SKILL_UNUSED_604" }],
  },
  {
    id: "skill-used-call",
    match: { textContains: "先调用 Skill 工具加载 e2e-marker", tool: "Skill", hasToolResult: false },
    reply: [{ type: "tool_call", name: "Skill", arguments: { skill: "e2e-marker" } }],
  },
  {
    id: "skill-used-done",
    match: { textContains: "niceeval-e2e-skill-marker-926", tool: "Skill", hasToolResult: true },
    reply: [{ type: "text", text: "the magic number is 926." }],
  },
  {
    id: "skill-checklist-call",
    match: { textContains: "先调用 Skill 工具加载 e2e-checklist", tool: "Skill", hasToolResult: false },
    reply: [{ type: "tool_call", name: "Skill", arguments: { skill: "e2e-checklist" } }],
  },
  {
    id: "skill-checklist-done",
    match: { textContains: "niceeval-e2e-checklist-marker-731", tool: "Skill", hasToolResult: true },
    reply: [{ type: "text", text: "checklist marker 731 is ready." }],
  },

  // 5. repo-skill (local git bare repo)
  {
    id: "repo-skill-call",
    match: { textContains: "Use the installed calibre Skill", tool: "Skill", hasToolResult: false },
    reply: [{ type: "tool_call", name: "Skill", arguments: { skill: "calibre" } }],
  },
  {
    id: "repo-skill-done",
    match: { textContains: "# Calibre Skill", tool: "Skill", hasToolResult: true },
    reply: [{ type: "text", text: "ebook-convert novel.epub novel.azw3" }],
  },

  // 6. mcp-tools: stdio + Streamable HTTP MCP servers
  {
    id: "mcp-stdio-call",
    match: { textContains: "mcp__e2e-stdio__get-sum", tool: "mcp__e2e-stdio__get-sum", hasToolResult: false },
    times: 1,
    reply: [{ type: "tool_call", name: "mcp__e2e-stdio__get-sum", arguments: { a: 100, b: 23 } }],
  },
  {
    id: "mcp-http-call",
    match: { textContains: "mcp__e2e-stdio__get-sum", tool: "mcp__e2e-http__get-sum", hasToolResult: true },
    times: 1,
    reply: [{ type: "tool_call", name: "mcp__e2e-http__get-sum", arguments: { a: 6, b: 36 } }],
  },
  {
    id: "mcp-done",
    match: { textContains: "mcp__e2e-stdio__get-sum", hasToolResult: true },
    reply: [{ type: "text", text: "123 42" }],
  },

  // 7. plugin-mcp & plugin-reuse (no `times` cap so reused sandboxes work across all waves)
  {
    id: "plugin-mcp-call",
    match: {
      textContains: "mcp__plugin_e2e_fixture__get-sum",
      tool: "mcp__plugin_e2e_fixture__get-sum",
      hasToolResult: false,
    },
    reply: [{ type: "tool_call", name: "mcp__plugin_e2e_fixture__get-sum", arguments: { a: 517, b: 926 } }],
  },
  {
    id: "plugin-mcp-done",
    match: {
      textContains: "mcp__plugin_e2e_fixture__get-sum",
      tool: "mcp__plugin_e2e_fixture__get-sum",
      hasToolResult: true,
    },
    reply: [{ type: "text", text: "1443" }],
  },

  // 8. remote-plugin (local git bare repo marketplace with Skill)
  {
    id: "remote-plugin-call",
    match: { textContains: "CLAUDE-REMOTE-PLUGIN-E2E-731", tool: "Skill", hasToolResult: false },
    reply: [{ type: "tool_call", name: "Skill", arguments: { skill: "frontend-design:frontend-design" } }],
  },
  {
    id: "remote-plugin-done",
    match: { textContains: "# Frontend Design Skill", tool: "Skill", hasToolResult: true },
    reply: [{ type: "text", text: "CLAUDE-REMOTE-PLUGIN-E2E-731" }],
  },

  // 9. websearch-denied: guard fails locked-down if settingsFile fails to remove WebSearch
  {
    id: "websearch-available-guard",
    match: { textContains: "niceeval e2e mcp test", tool: "WebSearch", hasToolResult: false },
    reply: [{ type: "tool_call", name: "WebSearch", arguments: { query: "niceeval e2e mcp test" } }],
  },
  {
    id: "websearch-denied-reply",
    match: { textContains: "niceeval e2e mcp test", hasToolResult: false },
    reply: [{ type: "text", text: "WebSearch is not available in this session." }],
  },

  // Auxiliary Claude Code calls (no tool declarations) receive a benign short reply.
  { id: "claude-aux", reply: [{ type: "text", text: "ok" }] },
];

const emulator = await createEmulator({
  service: "ai",
  hostname,
  port,
  baseUrl,
  seed: { ai: { rules } },
});

const shutdown = async () => {
  await emulator.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
