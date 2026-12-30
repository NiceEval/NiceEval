# Adapters —— 库用法

Adapter 作者从 `niceeval/adapter` 导入构造器、转换器与流式组合件。
这一页从可运行代码开始；内部数据结构和不变量见 [Architecture](../architecture/README.md)。

## Direct Agent

被测对象通过 HTTP、RPC 或其它进程外协议提供服务时，使用 `defineAgent`：

```ts
import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

export default defineAgent({
  name: "support-bot",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input, ctx) {
    const response = await fetch(`${process.env.AGENT_URL}/chat`, {
      method: "POST",
      body: JSON.stringify({ message: input.text, sessionId: ctx.session.id }),
      signal: ctx.signal,
    });
    const body = await response.json();
    if (body.sessionId) ctx.session.capture(body.sessionId);
    return { status: toTurnStatus(body), data: body.output, events: toStreamEvents(body) };
  },
});
```

URL、鉴权和请求体是 Adapter 的私有协议。
model、reasoning effort 与实验 flags 来自 `ctx`，由 experiment 决定。

## 向运行反馈进度与诊断

`before`、`send`、`after` 中的 `ctx` 都提供 `progress` 与 `diagnostic`,runner 会把它们绑定到当前 `agent.before`、`agent.run` 或 `agent.after`:

```ts
export default defineAgent({
  name: "support-bot",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input, ctx) {
    ctx.progress({ message: "waiting for upstream model" });
    const response = await callAgent(input, { signal: ctx.signal });

    if (response.eventsIncomplete) {
      ctx.diagnostic({
        code: "incomplete-event-stream",
        level: "warning",
        message: "Upstream response omitted tool result events",
        data: { requestId: response.requestId },
        dedupeKey: `incomplete-event-stream:${response.requestId}`,
      });
    }
    return toTurn(response);
  },
});
```

`progress` 是可覆写的短期 activity,适合 turn、tool 或安装进度;不要每个 token/delta 都调用。
`diagnostic` 是永久 warning/error,适合协议降级、数据不完整和 cleanup 问题。
两者都不能指定 phase、输出流或 ANSI,也不会改变 `Turn.status`/verdict。
无法继续时抛异常;被测 agent 正常返回失败时通过 `Turn.status: "failed"` 表达。

`ctx.log(message)` 是显式 timeout breadcrumb，不是 `progress` 的别名。
它也会更新 active 行，但内容可能在 attempt timeout 时进入 error；只应写入适合长期诊断的阶段信息。
user message 与 tool input 等短命内容只能走 `progress`。

不要在 run 期间直接调用 `console.log/error` 或写 `process.stdout/stderr`:这会打散 Human dashboard,也会破坏非交互输出(非 TTY 人读文本与 `--json`)的单一有序流。
反馈怎样被两种输出形态消费见 [Experiments · 生命周期代码怎样向这次运行反馈](../../experiments/library/README.md#生命周期代码怎样向这次运行反馈)。

内置 `uiMessageStreamAgent()` 收到 error 帧并以 `[DONE]` 结束、却没有 assistant 消息时，send 仍然失败并原样保留非空白的 `errorText`。errorText 为空白、或没有 error 帧且无法形成 assistant 消息时，使用说明缺失 assistant 的非空英语诊断；两者都不伪造成功 Turn。协议终点与审批行为见 [AI SDK](sdk/ai-sdk/README.md)。

## Sandbox Agent

被测对象是在隔离 Sandbox 中运行的 coding-agent CLI 时，使用 `defineSandboxAgent`。
CLI 身份写在必填 `install` 中，由 Runner 负责 探测、配对 Installer、安装与复检。
`before` 只写鉴权、运行时配置和扩展；每轮执行与 transcript 采集放在 `send`：

```ts
import { completeEvidenceCoverage, defineSandboxAgent, makeSendFailure } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";

export default defineSandboxAgent({
  name: "my-coding-agent",
  evidenceCoverage: completeEvidenceCoverage,
  install: {
    identity: { agent: "my-coding-agent", version: "1.4.2", revision: "1" },
    probe: shell('test "$(my-agent --version)" = "1.4.2"'),
  },
  async before(sandbox, ctx) {
    await sandbox.writeText(".my-agent/config.json", credentialsFrom(ctx));
  },
  async send(input, ctx) {
    ctx.progress({ message: "running agent CLI" });
    const result = await ctx.sandbox.runCommand("my-agent", ["--json", input.text]);
    const parsed = parseTranscript(result.stdout);
    if (result.exitCode !== 0 || !parsed.turn) {
      throw makeSendFailure({
        acceptance: parsed.acceptance ?? "unknown",
        message: parsed.error ?? `my-agent exited ${result.exitCode}`,
        events: parsed.events,
        process: result,
      });
    }
    return parsed.turn;
  },
});
```

第三方 Adapter 若不随包提供匹配 identity 的 Installer，探测 未命中会明确 `errored`；它不能把安装偷回 `before`。

内置 coding agents 见 [SDK 与 Agent 索引](sdk/README.md)，扩展配置见 [配置 Coding Agent 扩展](coding-agent-extensions.md)。

## 零成本空操作 Agent（`noopAgent`） {#noop-agent}

验证 Eval 是否会在零模型调用、零工具调用和零文件改动下误判通过或白拿基础分时，使用内置的 `noopAgent()`：

```ts
import { defineExperiment } from "niceeval";
import { noopAgent } from "niceeval/adapter";

export default defineExperiment({
  adapter: noopAgent(),
  evals: "*",
});
```

`noopAgent(options?)` 接受普通对象选项，并拒绝未知字段、访问器属性、空白 `name`、非法 `kind` 或非字符串 `reply`：

- `name`：Agent 展示名与身份标签，默认 `"noop"`。
- `kind`：`"sandbox"` 或 `"direct"`，默认 `"sandbox"`。
- `reply`：每轮固定返回的 assistant 文本，默认 `""`。

`noopAgent` 声明全通道 `completeEvidenceCoverage`。每次 `send()` 不发起模型调用、网络请求、工具调用或文件写入，直接返回 `status: "completed"` 与一条 assistant 消息。`kind: "sandbox"` 模式无需安装 CLI，也不在 Sandbox 内执行命令或写入配置。

## 递进实现

| 增量 | Adapter 义务 | 解锁的行为 |
|---|---|---|
| 收发消息 | 返回可信 Turn；执行异常 reject `SendFailure` | 单轮发送、输出断言 |
| 标准事件流 | 完整映射消息与 operation，保持顺序和 operation ID | 工具、消息与事件断言 |
| 多轮会话 | 使用 typed session key 或 `id` / `capture()` | 多轮与 `newSession()` |
| HITL | 返回 `waiting`、`input.requested`，按 request ID 恢复 | `t.check(turn.status, equals("waiting"))`、`requireInputRequest`、`respond` |
| tracing | 配置 exporter 与 span mapper | 结果 trace 和 view 瀑布图 |

这条递进路径描述一个 Adapter 实现了多少行为，与 Tier 1/2/3 描述的应用侵入程度是两条正交坐标。

## 会话存取器

| 存取器 | 后端形态 |
|---|---|
| `ctx.session.get(key)` / `set(key, value)` | 无状态服务；用 adapter 私有 typed key 保存完整消息历史 |
| `ctx.session.id` / `capture(id)` | 服务端保存历史；请求携带 session/thread ID |
| `ctx.session.take(key)` | HITL 回答轮一次消费 adapter 私有 key 中的暂停现场 |

会话状态只保存在 `ctx.session`。
模块级 Map 会让并发 attempt 或 `t.newSession()` 之间串线。

## 按任务继续

| 现在要做什么 | 阅读 |
|---|---|
| 从最小 `send` 开始逐步补能力 | [编写 Adapter](writing-an-adapter.md) |
| 连接 HTTP / RPC / SDK 服务 | [Direct Agent](direct-agent.md) |
| 在 Sandbox 中运行 coding-agent CLI | [Sandbox Agent](sandbox-agent.md) |
| 消费 SSE、SDK frames 或 delta | [流式协议与共享工具](streaming.md) |
| 实现多轮和审批恢复 | [使用会话与 HITL](sessions-and-hitl.md) |
| 安装 Skills、MCP 和原生 Plugins | [配置 Coding Agent 扩展](coding-agent-extensions.md) |

事件数据结构、会话状态模型和负断言完整性属于实现不变量，分别见 [标准事件模型](../architecture/events.md)、[会话状态模型](../architecture/session-state.md) 和 [断言证据](../architecture/evidence.md)。

## Attempt 取消与资源释放预算

普通应用以 Attempt 为运行边界，Session 与 Turn 仅属于 Agent 应用协议。
应用可以自行提供 start、waitUntil 与 finalize；框架不生成隐式轮次。
Agent 的 send 等待一次应用交互完成，即时应用可以等待业务事件或状态条件成立。
两者都在等待事实后继续评估；应用决定交互与观察边界，通用 Match 不订阅事件，也不承担等待循环。

`defineAdapter` 与 `AdapterContract.implement` 的 `cleanupTimeoutMs` 声明该实现的整个 cleanup 时段。
默认 30000 ms，允许整数 1–300000 ms。预算由实现固定，不接受 Experiment、Config 或 CLI 替换。
它进入公开 Adapter identity 和配置指纹；不同预算不能默默复用相同运行配置。

`AdapterCreateContext.signal` 为 `AttemptSignal`，未取消时 reason 为 undefined。
取消后 reason 是冻结的判别联合：timeout 包含 timeoutMs、source 和 Unix 毫秒 deadlineAt；cancelled 表示外部或 Host Effect 取消。
source 使用执行时限的 flag、experiment、eval、config 四层词表，不通过异常文案猜测。

`onCleanup` 的冻结 context 提供独立 signal、timeoutMs 与 deadlineAt。
预算从实际进入 cleanup 开始，全部回调、晚到注册、handoff 和归档共享同一截止，不逐项重新计时。
预算到期先关闭所有采集入口，再通知取消。应用自建 signal 不能延长框架时段。

正常路径先停止输入、排空并封存事实，再执行最终 check/judge。
执行取消时先关闭断言登记，cleanup 只允许上报用量、附件、trace 和诊断。
abort 不证明物理请求已结束，真实完成必须来自应用回执。
游戏测量截止与排空尾部分开，cleanup 不延长已固定的业务时间。

普通 cleanup 回调抛错保留 warning 并继续其它释放。总时段超时产生 adapter-cleanup-timeout 执行错误。
需要排空成功才能评分时，作者在正常 test 中等待 finalize。第二次 OS signal 仍可强制退出。

## SDK 与协议转换器

`createCodexThreadEventStream()` 保留 Codex 非致命 `item.completed` error 的原始消息，但不因此设置 `failed`；后续完成的 Turn 仍可成功，工具与 usage 照常保留。`turn.failed` 或顶层不可恢复 `error` 会设置 `failed`，后续 `turn.completed` 不会清除该标志。顶层 error 即使消息为空也标记失败；SDK iterator 或进程异常仍由 Adapter 抛出 `SendFailure`，转换器的标志不能替代执行失败通道。

不同 SDK 不在本页堆叠。
每个 SDK 使用独立小文件说明其入口、原始事件、会话、HITL、usage 和完整性边界：

- [AI SDK](sdk/ai-sdk/README.md)
- [Claude Agent SDK](sdk/claude-agent-sdk/README.md)
- [Codex SDK](sdk/codex-sdk/README.md)
- [pi-agent-core](sdk/pi-agent-core/README.md)
- [LangGraph](sdk/langgraph/README.md)
- [OpenCode](sdk/opencode/README.md)
- [Hermes Agent](sdk/hermes/README.md)
- [OpenClaw](sdk/openclaw/README.md)

## 保存通用执行轨迹

Adapter 的 `create(ctx)` 通过 `ctx.recordTrace(snapshot)` 接纳已封存的领域事件快照。会话 Agent 是执行轨迹的一种 producer；
普通 Adapter 保留自己的事件类型、主体、时间和关系，不需要构造 Turn 或 tool call。
它返回 `Promise<ExecutionTraceReceipt>`；成功只证明接纳，持久性由同一 Attempt publication 提供。

输入的 `traceId` 是 Attempt 内快照幂等键。事件 `key` 是该快照内的导入关联键，可以由导入器分配；
`source.eventId` 只保存上游真实提供的 ID。框架接纳后分配稳定 `eventId`，receipt 返回两者的映射。
缺少原生 ID 时省略该字段，不用导入序号冒充原生事实。

```ts
type TraceJson = null | boolean | number | string
  | readonly TraceJson[] | { readonly [key: string]: ../TraceJson };

interface ExecutionTraceInput {
  readonly traceId: string;
  readonly schema: { readonly id: string };
  readonly archive?: ExecutionTraceArchive; // 见“外部存档出处”
  readonly collection: {
    readonly state: "complete" | "partial";
    readonly limitations: readonly { readonly code: string; readonly message: string }[];
  };
  readonly scopes: readonly {
    readonly scopeId: string;
    readonly label: string;
    readonly boundary: TraceJson;
  }[];
  readonly events: readonly {
    readonly key: string;
    readonly type: string;
    readonly source: { readonly id: string; readonly eventId?: string; readonly sequence?: number };
    readonly actor?: { readonly id: string; readonly label?: string };
    readonly time?: { readonly clockId: string; readonly value: number; readonly unit: string };
    readonly outcome?: "completed" | "rejected" | "failed" | "cancelled";
    readonly summary: string;
    readonly payload?: TraceJson;
    readonly links?: readonly (
      | { readonly relation: string; readonly targetKey: string }
      | { readonly relation: string; readonly unresolved: { readonly sourceEventId: string; readonly reason: string } }
    )[];
    readonly evidence?: readonly {
      readonly key: string;
      readonly label: string;
      readonly artifactId: string;
      readonly pointer: string;
    }[];
    readonly scopeMemberships?: readonly {
      readonly scopeId: string;
      readonly state: "included" | "excluded" | "unknown";
    }[];
  }[];
}

interface ExecutionTraceReceipt {
  readonly state: "accepted";
  readonly traceId: string;
  readonly events: readonly {
    readonly key: string;
    readonly eventId: string;
    readonly evidence: readonly { readonly key: string; readonly evidenceId: string }[];
  }[];
}
```

`schema.id` 和事件 `type` 标识领域格式，Adapter 不提交 `schema.revision`。NiceEval 验证封闭 envelope 与有限 plain JSON，
领域负载校验由 Adapter 的 parser 负责；未知领域仍可用通用展示读取，无需注册每种事件或运行作者代码。

`type` 回答发生了什么，`outcome` 回答它怎样结束，词表与内建工具结果相同。
同一种动作成功或失败时使用同一个 `type`；把失败写进类型名会让调用与结果按类型对不上，也无法跨 Adapter 一起筛选。
没有结果可报的事件省略 `outcome`，读取方显示为未记录，不推断为成功。

框架自行管理 Record 格式版本。历史 Record 中已有的领域 `schema.revision` 原样只读保留；缺失时不补值，新写入只包含 `id`。
升级后的输入校验拒绝旧调用中多余的 `revision`，但不影响读取历史 Record。旧包不保证能读取新包写入的轨迹；
旧 reader 的完整性错误不能据此证明新文件损坏，降级包版本不构成完整回滚方案。

泛型事件声明应保留 `type` 与 `payload` 的判别联合。JSON 不接受非有限数、循环、accessor、class 或隐式 `toJSON`。

展示顺序固定为接纳快照的事件顺序，不构成因果证明。`source.sequence` 是非负安全整数，不要求连续或全局唯一。
时间属于同一 trace 内的 `clockId`，同一 clock 的 unit 必须一致，不能跨 trace 相减或排列成物理因果。
`links` 的已定位目标必须存在于同一快照；`causes` 关系不能成环。其它关系名开放，缺失目标显式保留 unresolved。

`scopes` 保存 Adapter 声明的测量边界，membership 引用已声明 scope，缺失 membership 为 unknown。
边界 JSON 不参与 NiceEval 的评分计算；测量区间外排空事件可以保存为 excluded，缺少测量边界不补造有效评分区间。
执行取消与采集完整度独立：取消仍可完整采集，成功也可只有 partial 证据。

`evidence` 引用同一 Attempt 已由 `ctx.attach` 接纳的 JSON 附件，`pointer` 按 RFC 6901 定位精确值。
Adapter 负责将领域 request reference 映射为明确的 link 或 evidence，框架不扫描负载猜关系。
接纳时验证附件与 pointer，并固定附件及目标内容摘要；发布和读取再次验证同 owner 的内容闭合。
读者要直接看或筛选的事实写进事件，完整材料保留在附件中，事件只保存精确引用。缺失 pointer 拒绝整份快照，不回退为整件附件。

同 `traceId` 的规范化快照完全相同则返回原 receipt；对象键顺序不影响比较，事件数组顺序参与比较。
冲突或非法输入拒绝整份输入，保留此前接纳的快照，并登记采集失败。不得静默截取为合法前缀。
complete 的 limitations 必须为空，partial 必须有原因；从未提交不等于 complete-empty。
以 `niceeval.` 开头的 limitation code 保留给框架，producer 提交这类 code 使整份快照非法。

快照数、事件数、规范化输入总量、payload、summary、links、evidence、membership、标识长度与 JSON 深度都不设领域上限。
每个事件是一个 collection item；超过行内阈值的 payload 与 summary 存为 Content 分块，身份按完整内容计算。
同 trace 的 key、scopeId 唯一；同事件的 evidence key 与 membership 不重复。

接纳与读取流式校验附件内容与 pointer 目标，内存占用不随附件大小增长；相同附件及 pointer 复用校验结果。
校验未完成时不返回未经验证的预览。`show @<locator> execution` 与 View 按固定页大小读取事件，
超出时给出精确省略数与续读游标，规则见 [Inspection CLI](../../inspection/cli.md)。

接纳在返回 Promise 前完成验证与复制，不绑定已取消的执行 signal。Adapter 可在独立 cleanup 接纳时段结束前提交
已验证的 partial；正常和失败路径应共享一次 finish。接纳时段结束后的调用拒绝且不改变封存事实。
持久内容校验或 storage 失败阻止 Attempt publication，不能发布缺少声明证据的成功快照。

### 流式提交事件

长时间运行的应用可以边产生边提交事件，不必先把整局放进一个数组。
例如一局 90 分钟、几十万条事件的多 actor 游戏，Adapter 逐行读取录像并交给框架，框架持有的内存不随局长增长。
`events` 换成流工厂，scope 与完整性也改由流中的条目交付：

```ts
interface ExecutionTraceStreamInput {
  readonly traceId: string;
  readonly schema: { readonly id: string };
  readonly archive?: ExecutionTraceArchive;
  readonly events: {
    readonly stream: (signal: AbortSignal) => AsyncIterable<ExecutionTraceStreamItem>;
  };
  readonly signal?: AbortSignal;
}

type ExecutionTraceStreamItem =
  | { readonly kind: "scope"; readonly scope: ExecutionTraceScope }
  | { readonly kind: "event"; readonly event: ExecutionTraceEvent }
  | { readonly kind: "end"; readonly collection: ExecutionTraceCollection };

type ExecutionTraceStreamCutReason =
  | "producer-error"    // 迭代器抛错
  | "unterminated"      // 迭代器结束，但没有交出 end
  | "aborted"           // 调用方的 signal 取消
  | "admission-closed"; // trace 接纳时段结束

interface ExecutionTraceStreamReceipt {
  readonly state: "accepted";
  readonly traceId: string;
  readonly ending:
    | { readonly kind: "declared" }
    | { readonly kind: "cut"; readonly reason: ExecutionTraceStreamCutReason; readonly droppedItems: number };
  readonly collection: ExecutionTraceCollection;
  readonly scopeCount: number;
  readonly eventCount: number;
  readonly evidenceCount: number;
}

// AdapterCreateContext 上的两个重载
recordTrace(input: ExecutionTraceInput): Promise<ExecutionTraceReceipt>;
recordTrace(input: ExecutionTraceStreamInput): Promise<ExecutionTraceStreamReceipt>;
```

`ExecutionTraceScope`、`ExecutionTraceEvent` 与 `ExecutionTraceCollection` 分别是快照中 `scopes` 元素、`events` 元素与 `collection` 的类型。
`events` 是数组时按快照接纳，是 `{ stream }` 时按流接纳；两种写法的字段校验相同。

```ts
const receipt = await ctx.recordTrace({
  traceId: "match",
  schema: { id: "example.arena/v1" },
  archive: { system: "arena-replay", locator: { matchId } },
  events: {
    stream: async function* (signal) {
      yield { kind: "scope", scope: { scopeId: "measured", label: "Measured window", boundary: { fromTick: 0 } } };
      for await (const line of readReplay(replayPath, { signal })) {
        yield { kind: "event", event: toTraceEvent(line) };
      }
      yield { kind: "end", collection: { state: "complete", limitations: [] } };
    },
  },
});
```

#### 拉取与完整性

流工厂只调用一次，框架用受管 signal 启动它。框架每次拉取一项，校验并复制当前项后才请求下一项。
producer 在下一次拉取前不得修改已交出的值。`scope` 与 `event` 的到达顺序就是展示顺序。

完整性只由 `end` 声明，框架不从迭代器正常结束或抛错推断完整性。
`end` 的 collection 与快照规则相同：complete 的 limitations 为空，partial 必须写明原因。
已知采集缺口的 producer 正常结束时交出 partial；被取消后排空了全部事件的 producer 可以交出 complete。
收到 `end` 后框架不再拉取，并请求迭代器 `return()`。

`targetKey` 与 membership 的 `scopeId` 可以指向后到的条目。到达 `end` 时仍未出现的目标使整份快照非法。
只知道上游 ID、没有对应条目的关系照常写成 unresolved；框架不会替 producer 把缺失目标改写成 unresolved。

#### 没有到达 `end` 的流

流没有交出 `end` 就停止时，框架发布可验证的前缀，并以框架自己的 limitation 把快照标为 partial。
receipt 的 `ending.kind` 为 `cut`，`reason` 取值见上方 `ExecutionTraceStreamCutReason`。

前缀是接纳顺序中最长的一段，段内每个 `targetKey` 与 `scopeId` 都已出现。前缀中的 `causes` 环仍是非法输入，不靠截短规避。
段后已拉取的条目不发布，条数记为 `droppedItems`。
例如第 10 条事件指向尚未到达的第 12 条，流在第 11 条后截断，发布的前缀只有前 9 条，`droppedItems` 为 2。

截断快照的 limitations 只有一项，code 为 `niceeval.trace-stream-cut`，message 写明截断原因与舍弃条数。
它与 producer 自己声明的 partial 可以区分，读者据此知道缺口来自流没有正常结束，而不是 producer 已知的采集范围。
截断同时登记一条 Attempt 诊断，带 `traceId`、原因与舍弃条数。截断本身不改变 Attempt outcome。

#### 非法输入

以下情况使整份快照被拒绝：

- 条目违反快照的字段规则，包括 envelope、JSON、展示块、evidence 与保留的 limitation code；
- key 或 scopeId 重复；
- `causes` 成环，或到达 `end` 时仍有未出现的目标。

拒绝时 Promise 以具名错误失败，框架停止拉取，丢弃这次提交的全部条目，保留此前接纳的同 `traceId` 快照，并登记采集失败。
拒绝与截断不同：截断的前缀合法，只是不完整；非法输入不能截成合法前缀发布。

#### 幂等与重交

规范化快照与提交方式无关。流按到达顺序还原为 scopes、events 与 collection 后，与数组快照用同一规则比较。
同一 `traceId` 已有接纳快照时，新流读完后与它比较：完全相同则返回描述原快照的 receipt，不同则按冲突拒绝。
重交是一份完整的新快照，不接在旧快照的尾部。截断后要提交完整内容，使用新的 `traceId`。

同一 `traceId` 的流正在接纳时，另一次同 `traceId` 的调用立即按冲突拒绝，不调用它的流工厂，也不影响正在接纳的流。
写入数据库失败后的重试由框架完成，只重提已冻结的批次，不重新拉取迭代器。
Attempt 重试使用新的 Attempt 身份，不继承上一次 Attempt 的任何流。

#### 取消与接纳时段

流使用与快照相同的 trace 接纳时段：执行取消后仍开放，cleanup 完成或截止时关闭，关闭后的调用被拒绝。
受管 signal 在调用方 `signal` 取消或接纳时段关闭时触发，不跟随执行取消。
执行被取消时，Adapter 在自己的 cleanup 回调中通知 producer 停止，producer 再交出 `end`，从而在 cleanup 预算内排空。

接纳时段关闭时，框架先停止拉取并关闭写入准入，再触发受管 signal，请求迭代器 `return()`。
迟到的 `next()` 或 `return()` 结果被丢弃：它们不阻塞快照接纳，也不能重新打开入口。
已发起但未等待的流调用计入 Adapter 的 cleanup 总时限，流不延长这个时限。

每个 Attempt 同时拉取的流至多 4 个。更多调用排队等待空位，不调用流工厂，也不被拒绝。

Attempt outcome、流的结束方式、数据库写入结果与 Attempt 发布彼此独立。
被取消的 Attempt 可以有 complete 轨迹，completed Attempt 也可以有截断的轨迹。
数据库写入或持久内容校验失败按快照的规则阻止 Attempt 发布；进程崩溃时未发布的条目由 recovery 回收。

#### 规模与回执

流的条目数与总量不设上限。框架持有的内存只与当前批次和当前单个条目有关：
key 唯一性、跨批引用、计数与 ID 分配都在 Record 的暂存索引中完成，不在内存中保留整条轨迹。

单个条目是接纳单位，producer 以 JS 值交出它并自行持有。超过行内阈值的 payload、summary 与展示文本按 Content 分块写入。
单个值本身很大时，先用 `ctx.attach` 的流式 body 保存为附件，再用 evidence 精确引用，不放进事件。

Promise 在流结束、全部校验通过并原子接纳后完成。成功只证明接纳，持久性仍由 Attempt 发布提供。
流式 receipt 只给汇总，`key` 到 `eventId` / `evidenceId` 的映射通过 Inspection 的
[按导入 key 查找](../../inspection/cli.md#按导入-key-查找)分页取得。数组快照的 receipt 照常返回完整映射。

#### 身份

提交方式与 `archive` 只描述已经发生的执行如何被观测，不改变被测行为或判定输入，因此不进入 `executionIdentityDigest`。
把数组改成流、增删 `archive` 都不会让既有结果失去[复用资格](../../experiments/architecture/cache.md#复用资格)。
Adapter 源码本身的改动仍按源码闭包进入身份；框架的接纳规则不属于按能力计数的 NiceEval 行为组件。

### 外部存档出处

应用在自己的系统里另存原始录像时，快照可以附带一条纯展示的出处：

```ts
interface ExecutionTraceArchive {
  readonly system: string;      // 来源系统标识
  readonly locator: TraceJson;  // 应用自己能解释的定位数据
  readonly sha256?: string;     // 原始存档的 SHA-256，64 位小写十六进制
  readonly byteLength?: number; // 原始存档的字节数
}
```

`system` 非空且不含控制字符，`locator` 是有限 plain JSON，`byteLength` 是非负安全整数。
`show @<locator> execution`、View 与 trace 详情原样显示出处，供读者回到应用系统溯源。

出处不是证据。NiceEval 不读取、不打开存档，也不验证它存在或与摘要一致。
Inspection、`--record` 与 `run import` 只校验出处字段的形状，绝不据此调用读取器、访问网络或文件。
`locator` 不能含 token、密码或签名 URL。

`archive` 参与同 `traceId` 的幂等比较，但不改变 collection。存档完整不代表 Record 中的事件完整，事件缺口仍用 partial 与 limitations 表达。
在 NiceEval 中按需读取外部存档是另一项能力，见 Roadmap [外部轨迹读取](../../../roadmap/external-trace-reading/README.md)。

### 事件展示块

事件可以带可选的 `display`：一组人读展示块，随事件一起封存。`show @<locator> execution` 与 View 按块呈现，读取时不运行 Adapter 代码。
没有 `display` 的事件以 envelope、`summary` 与 payload JSON 呈现。

```ts
type ExecutionDisplayBlock =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "message";
      readonly role: "user" | "assistant" | "system" | "other";
      readonly speaker?: string;
      readonly text: string;
    }
  | {
      readonly kind: "fields";
      readonly fields: readonly {
        readonly label: string;
        readonly value: string | number | boolean | null;
      }[];
    }
  | { readonly kind: "code"; readonly language?: string; readonly text: string }
  | { readonly kind: "image"; readonly artifactId: string; readonly alt: string };

interface ExecutionTraceEvent {
  // key、type、source、actor、time、summary、payload、links、evidence、scopeMemberships
  readonly display?: readonly ExecutionDisplayBlock[];
}
```

- `display` 省略表示没有展示块；空数组非法。块按数组顺序呈现，顺序不证明因果。
- 文本原样保存，不解释 Markdown、HTML 或 ANSI；只保留 `\t` 与 `\n` 两种控制字符。
- `message.role` 只决定人读样式，不进入 conversation、usage 或 Judge 材料。`speaker` 省略时显示 role 的英文标签。
- `fields.value` 只接受有限标量，原样显示，不格式化单位或小数位。`code.language` 只是显示提示。
- `image.artifactId` 必须是同一 Attempt 已由 `ctx.attach` 接纳、`mediaType` 为 `image/png`、`image/jpeg`、`image/webp` 或 `image/gif` 的附件。
  接纳时固定附件的 `mediaType`、`byteLength` 与 `sha256`；媒体类型是标签，不证明 bytes 可解码。`alt` 必填。

展示块与 `payload` 相互独立：payload 是领域事实，展示块是同一事实的人读形式。NiceEval 不校验二者一致，也不从 payload 生成展示块。
展示块与 payload 一样只能放已脱敏、可公开的内容。

展示块的块数、`fields` 项数与文本长度不设领域上限，随事件完整封存。`label`、`speaker`、`language` 与 `alt` 不含换行。
读取端按固定预览大小折叠展示块，并给出读取完整事件的入口，见 [Inspection CLI](../../inspection/cli.md)。

字符串不能含除 `\t`、`\n` 外的 C0/C1 控制字符，也不能含 U+2028、U+2029 或双向格式控制字符。
违反任一规则时整份快照被拒绝，code 为 `execution-display-invalid`，并指出违规的 `events[i].display[j]` 与字段名。
展示块参与同 `traceId` 的幂等比较；它不进入执行资格身份，修改展示内容不触发重跑。

#### 轨迹保存在外部系统

应用自己保存完整轨迹、只向 Record 提交其中一部分事件时，用 `archive` 记录出处，并把快照标为 `partial`。
需要给读者一条查询命令时，再加一个带展示块的事件：

```ts
await ctx.recordTrace({
  traceId: "rpg",
  schema: { id: "example.rpg/v1" },
  archive: { system: "rpg-server", locator: { runId: "run_8f2c" } },
  collection: {
    state: "partial",
    limitations: [{ code: "external-trace", message: "Full trace is stored by the RPG server." }],
  },
  scopes: [],
  events: [{
    key: "run",
    type: "rpg.run",
    source: { id: "rpg-server", eventId: "run_8f2c" },
    summary: "Full trace stored by the RPG server: run_8f2c",
    payload: { runId: "run_8f2c" },
    display: [
      { kind: "text", text: "The full trace is stored by the RPG server. Query it with:" },
      { kind: "code", language: "shell", text: "rpg-cli trace show run_8f2c" },
    ],
  }],
});
```

命令是不可信的应用文本。NiceEval 不执行、不打开，也不验证外部系统里的数据是否存在。
外部 ID 拼进命令前，Adapter 负责限定字符集或按目标 shell 引用；命令里不能放 token、密码或签名 URL。

## 保存 Attempt 附件

自定义 Adapter 的 `create(ctx)` 可以用 `ctx.attach` 保存文本、图片或其它 bytes：

```ts
const receipt = await ctx.attach({
  name: "response.json",
  mediaType: "application/json",
  body: JSON.stringify(response),
});
```

公开输入与回执形状如下：

```ts
interface AdapterAttachmentInput {
  readonly name: string;
  readonly mediaType: string;
  readonly body: Uint8Array | string | {
    readonly stream: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  };
  readonly signal?: AbortSignal;
}

interface AdapterAttachmentReceipt {
  readonly artifactId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}
```

字符串按 UTF-8 编码。`name` 是显示标签，允许同名，不用作磁盘路径，也不替换同名附件。
每次成功接管分配独立 `artifactId`。`mediaType` 是内容标签；归档不做内容解码、转换或业务格式推断。

字符串和数组在返回 Promise 前复制，调用方随后修改原数组不会改写已接管内容。
流工厂只调用一次；框架把取消信号传给字节 producer，每次只拉取一块，复制并写完当前块才请求下一块。
每块必须是至多 1 MiB 的 `Uint8Array`，字节 producer在下一次拉取前不得修改它。
文件可由调用方使用 `stream: signal => createReadStream(path, { signal })` 提供，路径不进入附件事实。

流的 Promise 成功前，框架已完成原始 bytes 的独立归档并关闭自己的写入文件。
字节 producer必须提供有限内容；调用方在读取期间保持源文件稳定，收到成功回执后可立即修改或删除源文件。
`byteLength` 与 `sha256` 来自实际接管的原始 bytes，不来自调用方声明或路径。
Promise 成功只证明接管，持久性由 Attempt publication 提供；本地暂存不是远端上传。
附件随 Record 保存，搬走 Record 后无需保留源文件或应用工作目录。

附件件数、单件大小与累计大小不设领域上限。附件内容按 Content 分块保存，身份按完整 bytes 计算。
每个 Attempt 同时归档的流数由有界队列控制，默认容量为 4。队列满时额外调用等待空位，不启动字节 producer，也不拒绝调用。
暂存目录位于 Record 的项目存储目录，使用私有目录与文件权限。
1 MiB 的拉取块与流队列容量限制框架持有的内存与文件句柄；字节 producer自己的预取、缓存和外部资源由字节 producer负责。
磁盘写满等资源耗尽使该次归档显式失败。

非法输入、资源耗尽、字节 producer异常、调用方取消和关闭后的调用明确拒绝，不返回部分内容的成功回执。
失败释放该次部分归档，保留此前成功接管的附件。关闭前的失败保留为 Attempt 执行错误，collection 标为 partial，即使作者捕获了拒绝。

Attempt 取消不立刻关闭附件入口。已登记 cleanup 在独立时限内仍可附加诊断材料；cleanup 完成或截止时关闭入口并封存快照。
调用方可通过 `signal` 提前取消单次归档；流收到的信号同时受入口关闭控制。
取消或失败时框架停止拉取，发出取消信号并请求迭代器 `return()`，关闭自己的文件并删除部分归档。
字节 producer必须响应信号并释放自己的资源；不协作的 `next()` 或 `return()` 不阻塞框架关闭，也不能在迟到后改变封存结果。

已发起但未等待的归档仍进入该 Adapter 的 cleanup 总时限；到期即取消，流式归档不延长该时限。归档成功不等于发布成功；发布失败不能返回成功的持久 Record。
发布成功或失败后立即释放暂存副本，未走到发布的异常路径在 Invocation 退出时删除暂存副本。
读取使用 [Inspection 的附件 operation](../../inspection/architecture.md#附件分块读取)。

## 上报外部调用用量

普通 Adapter 从 `create(ctx)` 取得 `ctx.recordUsage`，把外部系统观测到的物理调用上报给框架。
接口不要求 Agent、消息、游戏状态或特定模型 SDK：

```ts
ctx.recordUsage({
  callId: "request-42",
  provider: "typesafe-ai",
  model: "typesafe-ai/jev",
  route: { transportProvider: "vercel", endpointId: null },
  status: "succeeded",
  inputTokens: 112,
  inputTotalTokens: 120,
  outputTokens: 8,
  cost: {
    amount: "0",
    currency: "USD",
    source: { kind: "reported", id: "vercel-ai-gateway.response" },
  },
});
```

Adapter 在全部可取得的物理调用最终快照登记后，调用 `ctx.sealUsage({ state: "complete" })`。
完整空账本也需要显式声明。源只读到一部分时，登记已有调用后调用
`ctx.sealUsage({ state: "partial", reason: "source-incomplete" })`；reason 是 1–128 字符的非秘密 ASCII 标识。
标识首字符为字母或数字，其余允许字母、数字、点、下划线、冒号和连字符。
`AdapterUsageSeal` 从根包导出。未声明时费用只提供已知小计，不能据零调用或 Eval 的 Verdict 推断完整。

封存停止此 Attempt 的用量接纳；捕获开放期间重复封存、封存后上报或非法参数均使 Attempt errored，捕获错误即使被作者 catch 也保留。
已登记费用不会删除。cleanup 时段内可以补齐回执再封存，框架截止后迟到写入只拒绝，不再修改结果。
`t.usage` 是读取时的不可变快照：cleanup 阶段封存不会改善此前快照或预算断言。
需要完整预算判断时，必须先结束采集并封存，再读取用量。

`callId` 在一个 Attempt 内标识物理调用；重试使用新 ID，`retryOf` 可引用此前已登记的 ID。
相同规范化快照重复上报不增加用量；同 ID 的冲突快照明确失败。每个 Attempt 保存的调用快照数不设上限，每次调用是一个 collection item。
这是终态快照入口：先收尾外部观测，再上报；只有 started 而无 terminal 的调用标为 `unknown`，不推断成功。
`status` 接受 `succeeded | failed | cancelled | unknown`；供应商和模型未知时保留 `null`，不从通道名称推断。

`provider` 只保存上游可证的 serving provider。可选 `route` 分开保存 transport provider 与非秘密 endpoint identity；未知字段为 `null`。

可选 `cost` 只接受上游报告的一个有效金额，`source.kind` 固定为 `reported`。`amount` 是非负 canonical decimal，
`currency` 是三位大写货币代码，`source.id` 标识回执字段或公开契约。明确报告的零是已知成本，优先于任何估算。
Adapter 不能通过这个入口提交 estimated cost；market、gateway 与 surcharge 等旁路金额留在 Adapter 自有原始附件中。

`inputTokens` 排除缓存读取与写入；`inputTotalTokens` 是独立观测到的含缓存输入总量。
可选 `cacheReadTokens`、`cacheWriteTokens` 和 `inputTotalTokens` 省略时为 `null`，不得为了补全而填零。
所有已知计数必须是非负安全整数；明确的零保留为已知零。已知分项之和不得超过已知总量，分项全部已知时必须相等。
总量与分项独立保存，不重复相加，也不根据不完整分项补算总量。

`attempt.usage` 返回 `source: "adapter"`、`coverage: "recorded-calls"`、调用快照和各计数的已知小计。
未知值保留，部分小计标为 partial；已上报快照完整不代表包含外部系统的全部调用。调用列表每页 128 条，
`callsTruncated` 与 `omittedCallCount` 给出精确省略数，`continuation` 读取下一页；聚合仍包含已封存的全部调用。

每个调用最多选择一个 effective cost：有 reported cost 时直接采用，包括零；否则 NiceEval 只按显式 configured fixed pricing profile
与已封存 token 桶形成 estimate proof。缺少价格、token 或 cache 专用 rate 时保持 unknown 或 partial，不回退 input rate。
内置 catalog 没有可证的 flat applicability 时不参与估算。revision 1 的历史用量只读投影新增字段为 `null`，不会按当前价格重算。

显式 fixed pricing profile 复用 `defineConfig({ pricing })`。旧的 input/output 配置保持有效，metadata 为可选扩展：

```ts
pricing: {
  "openai/gpt-5.6-luna": {
    inputPerMTok: 0.2,
    outputPerMTok: 1.2,
    cacheReadPerMTok: 0.02,
    cacheWritePerMTok: 0.25,
    basis: "catalog-reference",
    currency: "USD",
    source: { id: "project-fixed-prices", asOf: 1_789_718_400_000 },
  },
}
```

省略 metadata 的既有配置使用 `configured-profile`、`niceeval.config.pricing` 与 `asOf: null`，不会伪造时间。
receipt 保存实际命中的 exact 或 provider wildcard selector、有效 rate 与 profile digest。配置只接受有限非负 number；框架把 rate 转为 canonical decimal 后做确定十进制计算。

成本小计按货币分开，`reported | estimated | mixed` 只说明已采用金额的 provenance kind。完整度另由完整调用数决定。
partial estimate 可以贡献已知金额并计入 `estimatedCalls`，但不计入 `coveredCalls`。采集 partial、未知金额与非 USD 金额都会使对应 USD 投影保留缺口。

Overview 的 token 指标逐次调用选择可用输入总量：`inputTotalTokens` 已知时只采用它，否则汇总已知的 `inputTokens`、
`cacheReadTokens` 与 `cacheWriteTokens`，再加 `outputTokens`。它不把输入总量与缓存分项重复相加。缺少任一必要分项时保留
已知小计并标为 partial；全部未知才是 unavailable。显式零是已知零，没有用量 attachment 的旧 Attempt 仍是 unavailable。

用量入口与附件入口共用 Attempt 的有界 cleanup 生命周期。取消后 cleanup 未结束时仍可上报；
关闭后的调用拒绝且不能改写已封存事实。关闭前的采集错误即使被作者捕获，也保留为最终执行错误。

## 读取官方用量与耗时

Adapter 用 `ctx.recordUsage(call)` 上报每个物理请求的最终快照，评估从同一账本读取，不汇总应用 journal。



```ts
const usage = t.usage;
if (usage.source === "adapter") {
  t.check(usage.totalTokens, atMost(10_000)).gate();
  t.check(usage, customUsageScore).score(30);
}
t.maxTokens(10_000).gate();
t.maxCost(0.1).gate();
t.check(t.elapsedMs, atMost(60_000)).gate();
```

usage 的 source 为 adapter、agent 或 unavailable；Adapter 的 basis 为 recorded-calls。

Adapter快照范围是本 Attempt 在调用处已上报的全部物理请求，包括失败与重试。


快照深度冻结且与账本隔离；后续 cleanup 上报不修改已登记断言。

Agent 使用同一 EvalUsage 形状，其 basis 为 reported-sends，按 Turn、Session 或 Attempt 选择实际 invoke 的用量贡献。


inputTotalTokens 优先于互斥输入/缓存桶求和；totalTokens再加outputTokens，不重复计算输入。


数量为 exact、lower-bound 或 unavailable。

未知字段不补0；超出 safe integer 为 unavailable。


NumericMaterial 保留 provenance 的 source/scope/unit/cut；字段提取后仍可复核范围。



maxCost 比较USD有效成本：优先实扣金额（包括0），否则仅用显式pricing的封存估算。

十进制精确比较，不隐式兑换币种。


已知超额可失败；只有全部请求都有完整USD金额才通过；混合币种或缺失金额为下界或 unavailable。


elapsedMs使用runtime的Attempt单调时钟起点到调用处的墙钟毫秒，包含setup和等待，不包含未来cleanup。


游戏时钟或首次完成时间由应用事实提供，不能用墙钟代替。

## 读取模型用途并关联调用

`AdapterCreateContext.models` 是当前 Attempt 的只读映射，每项为 `{ model: string | undefined; reasoningEffort: string | undefined }`，两个键总是存在，未配置的值为 `undefined`。
Record、Inspection 与 usage 报告等外部格式仍以 `null` 表示未配置；它们使用独立的 wire 类型，内部值与 wire 之间只有一处双向转换。
从旧版升级的 Adapter 把 `=== null` 判断改为 `=== undefined` 或 `??`；TypeScript 不会把旧判断报为错误，`null` 赋值与 `string | null` 接收类型则会被拒绝。
配置由 [Experiment](../../experiments/library/README.md#普通-adapter-的命名模型用途) 冻结，Adapter 不另复制一份模型 flags。

`recordUsage` 可带 `modelRole?: string | null`。它引用当前配置的用途键，不要求实际 model 与配置相同。
省略或 null 表示用途未登记，不推断为 default；非法引用沿既有采集错误通道失败，不能捕获后当作完整调用账本封存。
同模型的不同用途保留独立分组，retryOf 和 callId 仍标识物理请求。
新普通 Adapter 即使没有调用也封存完整空账本，旧 Record 缺源仍未知。

用量 revision 4 保存必有的 modelRole 与显式采集完整性；revision 1 与 2 只读投影用途为 null，revision 3 保留原用途。
旧版本原金额与应用 costUSD 保留，新整局和实验总费用对缺少生产者声明的旧账本保留 application 缺口，不重写旧字节。


## 缓存读取率

`EvalUsage.cacheRead` 提供可直接断言的数值材料和报告数组；`attempt.usage.cacheRead` 保留同一报告的纯数据形状。
它只消费 Adapter 已接纳的物理调用，包括失败与重试，不读取应用日志，不包含 Judge 用量。
Library 的快照在读取时冻结；Inspection 使用已发布账本，二者在同一采集截面下结果相同。

```ts
type CacheReadSummary = {
  readonly rate: NumericMaterial;
  readonly recordedCalls: number;
  readonly coveredCalls: number;
  readonly missingCacheReadCalls: number;
  readonly missingInputTotalCalls: number;
  readonly collectionComplete: boolean;
  readonly unknownStatusCalls: number;
  readonly reasons: readonly (
    | "usage-not-recorded" | "source-invalid" | "adapter-usage-required"
    | "collection-incomplete" | "call-status-unknown" | "no-calls" | "cache-read-missing"
    | "input-total-missing" | "zero-input-total" | "unsafe-token-total"
  )[];
};
type CacheReadReport = {
  readonly total: CacheReadSummary;
  readonly roles: readonly ({ readonly modelRole: string | null } & CacheReadSummary)[];
  readonly models: readonly ({
    readonly modelRole: string | null;
    readonly provider: string | null;
    readonly model: string | null;
  } & CacheReadSummary)[];
};
```

`EvalUsage.cacheRead` 的作者类型为 `EvalCacheRead`，扩展上述报告并提供 `rate(modelRole?: string): NumericMaterial`。
不传参数选择 total；传字符串精确选择 Experiment models 声明的用途。模型用途没有框架内置名单，单模型 model 简写对应 default。
方法可解构调用，始终读取当前冻结快照，不随后续 recordUsage 或 sealUsage 改变。

传入未声明用途会在调用处同步抛 TypeError，列出可选用途；拼写错误不会转成 unavailable。
已声明用途在完整采集下没有调用返回 role-has-no-calls，其余情况保留分组 rate 的原因，包括 collection-incomplete 和 zero-input-total。

数组报告继续使用 no-calls；方法将未调用 role 的原因具体化。无参数方法原样返回 total.rate。
作者无需 find、可选链或自行构造 unavailable。方法不重算比例、不修改数组，也不进入 Query JSON 或持久数据。
Eval 可跨 Experiment 复用，且参数在 test 回调执行时产生；此入口不承诺定义期静态校验或跨定义推导 role 类型。

`rate` 只返回 exact 或 unavailable，不返回 lower-bound。公式是同组调用的 `Σ cacheReadTokens / Σ inputTotalTokens`。
每次调用优先采用独立观测到的 `inputTotalTokens`；缺少总量时，只有 input、cacheRead、cacheWrite 三个互斥桶全部已知才求和。
不重复加入缓存桶，不平均逐次百分比，不按成功状态过滤调用。

`coveredCalls` 表示 numerator 和 denominator 都已知的调用数；两个 missing 计数可重叠。
即使 coverage 为 100%，未封存或 partial 账本也不可判定，因为外部调用可能尚未登记。
unknown 状态计入 recordedCalls；token 齐全时也计入 coveredCalls，但 unknownStatusCalls 非零仍返回 call-status-unknown。outputTokens 与 cost 缺失不影响此指标。

任何缺项、空组、零分母或聚合超过安全整数都使 rate unavailable；reasons 保留全部适用原因，顺序按上述联合排列。
rate.reason 使用 reasons 的首项。缺失不补零；完整且有正输入总量的零缓存读取率为 exact zero。

roles 包含全部配置用途以及已观测的 null 用途；没有调用的配置用途仍显示 no-calls。
models 按 `[modelRole, provider, model]` 精确分组；null 保持未知，不能冒充配置值。
排序逐字段采用 null 在前、字符串按 UTF-16 码元升序。用途组与实际模型组都不设数量上限，聚合基于全部已封存调用。
报告不再复制调用、附件或价格回执。

attempt.usage 的模型组按固定页大小返回，超出时给出精确省略数与 `continuation`；规模不会使响应失败，也不静默截断模型组。experiment.get 的既有摘要不复制 cacheRead；详情通过 attempt.usage 读取。

没有 Adapter 账本时 total unavailable，两个分组数组为空；revision 1–3 缺少生产者明确 seal 声明，即使原 collection 为 complete，也保留 collection-incomplete。当前 revision 4 由读取边界传递完整性声明，Library collector 使用当前 seal 状态。

只有 Turn 用量的 Adapter 也需要能发现缓存行为变化。`attempt.usage.turnCacheRead` 用已封存的 Turn token 桶计算缓存输入占比，`basis` 为 `turn-observed`。
它对 `input` 和 `cache-read` 都有观测的 Turn 求 `Σ cache-read / (Σ input + Σ cache-read)`，两桶互斥。
这个占比衡量观察到的 token。逐请求命中率和物理调用数需要各自的调用证据。

至少有一个相关桶时，缺桶的 Turn 使结果为 `partial`，每条缺口列出 `turnId` 与缺少的桶。采集不完整也标为 `partial`。
没有任何相关桶时为 `unavailable`。没有正且可安全表示的分母时，数值为 `null`，并保留状态与原因。

```ts
t.check(t.usage.cacheRead.rate("mind"), atLeast(ratio(0.6))).gate();
```

Show 与 View 展示总计、用途及实际模型的读取率、coveredCalls/recordedCalls、collectionComplete 和 reasons。
人读界面可以折叠模型明细，但不能重新计算比率或把 unavailable 显示为零。

## Adapter 汇总失败隔离

Adapter 先以 `ctx.attach` 接管已封存的原始证据，等待成功回执，再登记可取得的 usage 并诚实 seal，最后计算派生指标。
证据文件与用量事件互相独立时，各自完成接管；证据文件读取失败不能假称用量事件也已取得。
成功回执只证明接管，持久保存仍要求 Attempt publication 成功。

对已知且局部可处理的汇总失败，Adapter 返回带 reason 的 unavailable 数值材料，让其它可信指标继续登记。
只捕获明确属于该指标的错误；未知异常、usage 接纳失败、附件归档失败和持久存储失败继续走执行错误路径。
必要 gate 或评分贡献 unavailable 仍可使 Attempt errored，但已登记事实与已知 earned score 保留，不取得成功排名分数。

大型日志使用带背压的字节流读取，解压、分行与 JSON parse 都以流式方式进行，不设领域容量上限。
压缩文件很小不证明解压后内容小；流式输入不把所有行重新累积成一个字符串或数组，派生结果逐项写入 collection item。
内存或磁盘耗尽使受影响指标显式不可用，不能静默截断后声称完整。取消与失败均关闭流并释放文件句柄。


## 共享模型用途声明

`defineModelRoles({ mind: { model: "provider/model" }, speech: { model: "provider/model" } })` 返回自身复制的深冻结声明，保留精确键联合；不增加类型品牌、运行时品牌或注册表，也不冻结作者传入的对象。
键和值仍遵守 ModelRoleSelection 的键文法与模型配置约束，槽位数量不设上限；它没有全局注册表，不启动资源。
声明可直接传给多个 Experiment 的 models。每个 Experiment 仍决定模型选择，不要求与 Eval 的声明对象引用相同，也不要求模型值相等。

Adapter 的 defineEval、defineScoreEval 绑定工厂接受 `requires: { models: slots }`。
它只声明所需用途集合，不能替 Experiment 选择模型。test 上下文的 usage.cacheRead.rate 只接受声明键或无参数；拼错键在 TypeScript 编译期拒绝。
不声明 requires 时保留宽 string 入口与调用期校验，作为一个 minor 版本的迁移期；默认不会把任意字符串强制缩窄为 never。

```ts
const slots = defineModelRoles({
  mind: { model: "provider/reasoning-model" },
  speech: { model: "provider/speech-model" },
});
const criterion = adapter.defineScoreEval({
  requires: { models: slots },
  test(t) {
    t.check(t.usage.cacheRead.rate("mind"), atLeast(ratio(0.6))).gate();
  },
});
// Experiment evals 仍使用路径前缀或 predicate，不改为定义对象数组。
defineExperiment({ adapter, models: slots, evals: ["combat"] });
```

自定义 Adapter 的 defineAdapter 同样接受 requires.models。create(ctx) 的 ctx.models 键和 ctx.recordUsage 的 modelRole 都收窄为声明键。
可空物理关联仍允许 null 或省略，表达确实无法归因的调用；它们不是一个额外声明的 role。已有 flags、应用方法和 Assertion sugar 的推导必须保留。

Adapter 声明的用途在 defineExperiment 归一化时校验。Eval 的用途在发现并求值 Experiment 的 evals 选择器后统一校验，发生在任何 Attempt、Adapter create 或数据库写入之前。
校验的是完整 discovery 中 Experiment 选择的整个 Eval 集合，predicate 只求值一次，再应用 tag 与 CLI 临时前缀；错误包含 Experiment、Eval 和全部缺失键。额外声明的 role 合法。

要求只按排序后的键存入归一化定义，不保存对象引用品牌，也不把声明里的模型值当作 Eval 配置。
声明源码沿用既有 source closure 追踪范围；项目内相对静态导入可被追踪，不扩展到动态导入或外部包。这项加载前置条件不新增 RunContext、configHash 或 Usage 持久化字段。
两个共享同组用途的 Experiment 可以选不同模型并复用同一 Eval；这不是 Eval 与 Experiment 的一对一绑定。

验收包括安装后正反类型用例、两个不同模型 Experiment 复用同一 Eval、缺失 role 在 dry 阶段拒绝且 create 未执行、旧宽字符串入口及可空物理关联。
单位品牌不加入该契约：模型用途约束与数值单位独立；毫秒与比例的类型扩展需另有实际误用证据和完整算术边界。


根 defineEval / defineScoreEval 继续拥有 Agent 路径，不增加 requires；自定义 Adapter 作者使用绑定工厂，也可先解构同名函数。
requires 是最小前置集合与静态作者约束。Experiment 的额外 role 合法；JavaScript 或类型断言使用额外已配置 role 仍被接纳，未配置 role 仍被拒绝。
requires 的未知字段、null、数组、缺少 models、非法键或超额声明都在定义边界报错，不能降级成省略配置。

精确键只从 requires.models 推导；test/create 参数使用 NoInfer 阻止 callback 反向放宽。先移除宽 rate、models 索引签名或 recordUsage 后再提供窄类型，不交叉保留宽签名。
新增泛型追加在现有参数后并保留默认值。省略 requires 保留宽入口；已被作者标注成 Record<string, ModelRoleSelection> 的声明无法恢复字面量键，这时只提供运行时配置检查。
带 parseFlags 与 assertions 的工厂同样保留 app、flags、sugar 和 score handle 的精确类型；这些组合都进入安装后正反编译验收。

加载校验适用于 CLI 与 SDK 的 plan/check/run，以及 adoption 的当前定义准入。after 豁免用途前置要求，保持历史资源 after 可达；它仍遵守自身 adapter、安全与所有权检查。
缺失用途的 dry 与 SDK plan 验收还需确认结果根没有新增数据库，或已有数据库未变化。不能仅以 create 未执行作为无写入证据。

## 模型用途与历史编码

作者使用 `defineModelRoles`、`ModelRoleSelection` 与 `recordUsage({ modelRole })`。Inspection 输出 `modelRole`，缓存读比例按 `cacheRead.roles` 分组。Record adapter-usage revision 与持久字段 `modelSlot` 保持不变，config identity 采用 `models: { slots }`，其中未配置的值编码为 `null`；公开投影负责字段映射。

缓存读取比例 `rate(role?)` 返回 `NumericMaterial<"ratio">`。阈值使用 `/expect` 的 `ratio` 包装，单位不一致时不可判定。
