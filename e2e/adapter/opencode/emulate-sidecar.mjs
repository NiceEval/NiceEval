import { createEmulator } from "/opt/emulate/dist/api.js";

const TOOL_PAYLOAD = "niceeval-opencode-tool-input-907";
const STATUS_SKILL = "niceeval-opencode-status-report";
const STATUS_MARKER = "OPENCODE-STATUS-REPORT-NICEEVAL-E2E-914";

const rules = [
  // coding-task/write-and-verify: file_write (apply_patch) -> bash grep -Fx -> final text
  {
    id: "oc-coding-write",
    match: { textContains: TOOL_PAYLOAD, tool: "apply_patch", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "apply_patch",
        arguments: {
          patchText: `*** Begin Patch\n*** Add File: notes.txt\n+${TOOL_PAYLOAD}\n*** End Patch\n`,
        },
      },
    ],
  },
  {
    id: "oc-coding-bash",
    match: { textContains: TOOL_PAYLOAD, tool: "bash", hasToolResult: true },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "bash",
        arguments: {
          command: `grep -Fx '${TOOL_PAYLOAD}' notes.txt`,
          description: `Verify notes.txt contains ${TOOL_PAYLOAD}`,
        },
      },
    ],
  },
  {
    id: "oc-coding-done",
    match: { textContains: TOOL_PAYLOAD, tool: "bash", hasToolResult: true },
    reply: [{ type: "text", text: `已写入 notes.txt 并通过 shell 验证：${TOOL_PAYLOAD}` }],
  },

  // session/recall: two-turn conversation on the same OpenCode session
  {
    id: "oc-recall-turn1",
    match: { textContains: "我最喜欢的数字是 47", tool: "bash", hasToolResult: false },
    reply: [{ type: "text", text: "好的，我已经记住你最喜欢的数字是 47。" }],
  },
  {
    id: "oc-recall-turn2",
    match: { textContains: "我最喜欢的数字是多少", tool: "bash", hasToolResult: false },
    reply: [{ type: "text", text: "47" }],
  },

  // usage/tokens: two-turn text-only conversation emitting positive prompt/completion tokens
  {
    id: "oc-usage-turn1",
    match: { textContains: "9 乘以 7 等于多少", tool: "bash", hasToolResult: false },
    reply: [{ type: "text", text: "9 乘以 7 等于 9 个 7 相加，最终结果是 63。" }],
  },
  {
    id: "oc-usage-turn2",
    match: { textContains: "把刚才的最终数字再说一遍", tool: "bash", hasToolResult: false },
    reply: [{ type: "text", text: "63" }],
  },

  // skills/status-report: load native OpenCode skill -> write status-report.txt -> final text
  {
    id: "oc-skill-load",
    match: { textContains: STATUS_SKILL, tool: "skill", hasToolResult: false },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "skill",
        arguments: { name: STATUS_SKILL },
      },
    ],
  },
  {
    id: "oc-skill-write",
    match: { textContains: STATUS_SKILL, tool: "apply_patch", hasToolResult: true },
    times: 1,
    reply: [
      {
        type: "tool_call",
        name: "apply_patch",
        arguments: {
          patchText: `*** Begin Patch\n*** Add File: status-report.txt\n+${STATUS_MARKER}\n+all systems nominal\n*** End Patch\n`,
        },
      },
    ],
  },
  {
    id: "oc-skill-done",
    match: { textContains: STATUS_SKILL, tool: "bash", hasToolResult: true },
    reply: [{ type: "text", text: `Loaded ${STATUS_SKILL} and created status-report.txt.` }],
  },

  // Auxiliary OpenCode calls (e.g. session title generation with tools: [])
  {
    id: "oc-aux",
    reply: [{ type: "text", text: "OpenCode emulate session" }],
  },
];

const emulator = await createEmulator({
  service: "ai",
  hostname: "0.0.0.0",
  port: 4014,
  baseUrl: "http://emulator:4014",
  seed: { ai: { rules } },
});

const shutdown = async () => {
  await emulator.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
