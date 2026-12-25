# debug：生命周期 command plan

带 Docker image 起点和四类 owner 包裹的配对按链接拓扑逐块显示。每个节点保留独立圆角框；debug 只展示静态 identity、eligibility 与 capability，不查询瞬时缓存库存：

以下为预期人读排版，动态值已规范化。JSON 示例保留机器字段与枚举值。

```text
╭─ COMMAND PLAN ───────────────────── PARTIAL · 8 runtime-only steps · 2 redacted ─╮
│ Order is guaranteed within each Eval group.                                        │
╰──────────────────────────────────────────────────────────────────────╯

╭─ Create Sandbox ──────────────────────────────────────────── RUNTIME ONLY ─╮
│ position: Eval group group · before Sandbox use                      │
│ owner: provider:docker                                               │
│ template: docker:image                                               │
│ template owner: experiment:suite/one                                 │
│ configured locator: exact · image=node@sha256:cd849...               │
│ reason: provider create is a runtime operation                       │
╰──────────────────────────────────────────────────────────────────────╯

╭─ Prepare Sandbox ───────────────────────────────────────────── EXACT ─╮
│ owner: experiment:suite/one                                          │
│ phase: before                                                        │
│ occurrence: once per Sandbox · fixed inputs and Eval group           │
│ declaration order: experiment:suite/one · 1                          │
│ dependencies: none                                                   │
│ execution order: #1 within this Sandbox                              │
│ guarantee: ordered within this lifecycle                             │
│ change frequency: 10 · rare · explicit                               │
│ scheduling reason: lowest change frequency among ready actions       │
│ prefix: sha256:50d2...                                               │
│ cache support: saved after an attempt                                │
│ cache lookup: not checked                                            │
│ cache eligibility: preparation can be reused                         │
│ command: shell ./import-runtimes.sh                                  │
╰──────────────────────────────────────────────────────────────────────╯

╭─ Prepare Sandbox ───────────────────────────────────────────── EXACT ─╮
│ owner: experiment:suite/one                                          │
│ action family: @acme/niceeval-tools/install                          │
│ action id: install-tool                                              │
│ action fingerprint: sha256:849c... · automatic                       │
│ supplemental fingerprint: none                                       │
│ steps: 2                                                             │
│ step #0: tool install 1.4.0                                      │
│ step #1: write text .tool-version · sha256:35b4... · 5 bytes             │
│ redaction: content projected as digest and size                      │
│ cache support: saved after an attempt                                │
│ cache lookup: not checked                                            │
╰──────────────────────────────────────────────────────────────────────╯

╭─ Prepare Sandbox ───────────────────────────────────────────── EXACT ─╮
│ owner: eval:group/first                                              │
│ phase: before                                                        │
│ occurrence: attempt · required by fixture input                      │
│ declaration order: eval:group/first · 1                              │
│ dependencies: none                                                   │
│ execution order: #1 within Attempt #1                                │
│ guarantee: other Eval groups may run concurrently                    │
│ change frequency: 40 · explicit                                      │
│ scheduling reason: lowest change frequency among ready actions       │
│ prefix: sha256:aa41...                                               │
│ cache support: saved after an attempt                                │
│ cache lookup: not checked                                            │
│ cache eligibility: preparation can be reused                         │
│ command: shell printf fixture-ready                                  │
╰──────────────────────────────────────────────────────────────────────╯

╭─ Prepare Sandbox ───────────────────────────────────────────── RUNTIME ONLY ─╮
│ owner: adapter:codex                                                  │
│ phase: before                                                         │
│ occurrence: attempt · Agent default                                   │
│ declaration order: adapter:codex · 2                                  │
│ dependencies: eval:group/first#fixture · explicit                     │
│ execution order: #2 within Attempt #1                                 │
│ guarantee: ordered within this lifecycle                              │
│ change frequency: 1000 · frequent · explicit                          │
│ scheduling reason: dependencies first, then change frequency          │
│ reason: callback body cannot be inspected or captured                 │
│ cache blocked: earlier callback effects cannot be inspected           │
│ cleanup: registered while running; last registered runs first         │
╰───────────────────────────────────────────────────────────────────────╯
```

静态计划不执行 callback，因此不伪造 cleanup 节点、handle 或数量。经 `context.onCleanup()` 或 `t.onCleanup()` 登记的收尾不另设事件族：执行时以 progress 报告正在运行的收尾，失败写入 `teardown-failed` 诊断；两者都关联登记方（before 的 owner 与 declaration key，或 Eval 的 `test(t)`）。

standalone after 的静态节点显示 `condition: this lifecycle has started`、`registration: when this lifecycle starts` 与 `cache: not saved`。动态 cleanup 后登记，因此先按 LIFO 执行；standalone after 随后按逆登记顺序执行，Provider finalizer 最后运行。

内置与第三方 `SandboxAction` 都在同一种 Action 框内展开规范化 steps。可规范化 steps 标为 `EXACT`；bytes、本地内容和大文本只投影 digest/size，字段脱敏与 exact 正交。只有 callback 与 `defineSandboxCommand()` 标为 `RUNTIME ONLY`，family 不能提供自定义 formatter 隐藏真实 steps。

Human 框与 JSON `commandPlan` 投影同一棵结构化树和同一组字段；框中的标签只是 JSON 字段的人读投影：

同一 attempt occurrence 可以同时包含 Experiment、Group 与 Agent action。例如三者的数值分别为 100、20 与 1000，且都已 ready，框依次显示 Group fixture、Experiment candidate 与 Agent `.env`。owner 不形成排序墙。

| Human | JSON | 含义 |
|---|---|---|
| `declaration order` | `declarationOrder: { owner, ordinal }` | 用户在该 owner 中写下 action 的顺序 |
| `dependencies` | `dependencies: [{ action, source }]` | 显式 action 或 typed capability 形成的入边 |
| `execution order` | `executionOrder: { occurrencePath, topologicalOrdinal, guarantee }` | occurrence 内的拓扑位置，不伪造全局序号 |
| `change frequency` | `changeFrequency: { value, source, label? }` | 求值后的数值与 explicit/defaulted 声明状态；只有精确命中常量值才附标签 |
| `scheduling reason` | `schedulingReason` | 节点为何从 ready set 中被选中 |

同一个 `fixture` 节点的 JSON 不是拼好的文本行，而是可查询的对象：

```json
{
  "owner": { "kind": "eval", "id": "group/first" },
  "phase": "before",
  "occurrence": {
    "kind": "attempt",
    "derivation": "required-by-fixture-input"
  },
  "declarationOrder": {
    "owner": { "kind": "eval", "id": "group/first" },
    "ordinal": 1
  },
  "dependencies": [],
  "executionOrder": {
    "occurrencePath": ["lane:eval-group:group", "plannedAttempt:group/first:attempt:0"],
    "topologicalOrdinal": 1,
    "guarantee": "unordered-across-lanes"
  },
  "changeFrequency": { "value": 40, "source": "explicit" },
  "schedulingReason": "ready-lowest-change-frequency",
  "cache": {
    "prefix": "sha256:aa41...",
    "capability": "attempt-captured",
    "lookup": "not-probed",
    "eligibility": "eligible"
  },
  "action": { "kind": "shell", "command": "printf fixture-ready" }
}
```

以上三项不是从 command 文本猜出的展示值。exact 只表示安全规范化后的 action；secret、credential、stdin、危险 locator 与 callback 仍然 Redacted 或 Opaque。

运行时反馈才会把 before occurrence 报告为 `hit → restore`、`miss → replay` 或 `unsupported → execute`。省略的 Agent/test 与 after 节点只缩短案例，不改变完整计划的拓扑。完整语义见
[CLI · `--dry=steps`](../README.md#dry-steps)。
