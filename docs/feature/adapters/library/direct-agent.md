# Direct Agent

runner 直接调用函数、SDK 或服务端点时，使用 `defineAgent`。
目标可以在当前进程，也可以是远程服务； Direct 描述调用拓扑，不描述部署位置。
Adapter 知道应用协议，NiceEval 不定义通用 URL、鉴权或消息格式。

```ts
import { completeEvidenceCoverage, defineAgent, makeSendFailure } from "niceeval/adapter";

export default defineAgent({
  name: "support-bot",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input, ctx) {
    const response = await fetch(`${process.env.SUPPORT_BOT_URL}/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...ctx.telemetry?.headers,
      },
      body: JSON.stringify({
        message: input.text,
        sessionId: ctx.session.id,
        responses: input.responses,
      }),
      signal: ctx.signal,
    });

    const body = await response.json();
    if (!response.ok || !body.terminal) {
      throw makeSendFailure({
        acceptance: body.acceptance ?? "unknown",
        message: `support bot ended without a trustworthy terminal state (HTTP ${response.status})`,
        events: toStreamEvents(body),
        cause: new Error(`support bot ended with HTTP ${response.status}`),
      });
    }
    ctx.session.capture(body.sessionId);

    return {
      status: body.status,
      data: body.output,
      events: toStreamEvents(body),
      usage: body.usage,
    };
  },
});
```

## 配置边界

- URL、鉴权和应用私有参数由 Adapter 从 env 或闭包读取。
- model、reasoning effort 和实验 flags 从 `ctx` 读取。
- `ctx.signal` 必须传到网络请求或 SDK 调用。
- 应用支持 W3C propagation 时，把 `ctx.telemetry.headers` 合并进请求头；这只关联 trace，不改变事件转换。

## 会话

服务端保存历史时，将 `ctx.session.id` 发给应用，并把响应中的稳定 ID 传给 `capture()`。
无状态服务需要重发完整历史时，用 adapter 私有的 typed session key 保存消息数组。
两种模式不应同时各自维护一份会话真相。

## Per-Attempt 业务上下文（`create`）

自研 Agent 往往既有聊天会话（`t.send()`），又有配套业务接口（建书架、查订单、开练习会话、读用量）。
在 `defineAgent` 中声明 `create(ctx)` 后，运行器会在每个 Attempt 独立调用一次 `create(ctx)`，并将返回的普通对象同时提供给：

- `send(input, ctx)` 的 `ctx.app`（以及 `after(ctx)` 的 `ctx.app`）；
- 由 `agent.defineEval` / `agent.defineScoreEval` 定义的 Eval 的 `t`。

在 `create(ctx)` 内通过 `ctx.onCleanup()` 登记资源释放；清理按 LIFO 在 Attempt 结束时执行，不依赖模块全局变量，支持并发执行多个 Attempt。
`create(ctx)` 必须返回普通对象，且属性名不得与 `TestContext` 已有成员冲突；仅可枚举字符串键会合并到 `t`，私有状态可通过 `WeakMap` 或 Symbol 保留给 `send()`。
未声明 `create` 的普通 Eval 仍可在该 Agent 上运行；由 `agent.defineEval` / `agent.defineScoreEval` 绑定的 Eval 则只在对应 Agent 上执行。

## 结构化转换

应用返回某个已支持 SDK 的结果或原生事件时，使用对应 [`sdk/`](sdk/README.md) 转换器。
转换器只处理协议字段，fetch endpoint、请求体和应用审批接口仍在本文件中。

应用协议是私有形状时，`toStreamEvents` 可以是项目自己的纯函数。
它应以 fixture 测试消息顺序、并发工具配对、失败、拒绝、异常结束和 usage。

每笔 tool `operation.started` 都要带 `command` 分类。应用协议给出结构化 argv 时用 `commandProjection()`；只给 shell 源码或内容被截断、脱敏时用 `opaqueCommandProjection(reason)`；确认不是命令时用 `notCommandProjection()`：

```ts
import { commandProjection, notCommandProjection } from "niceeval/adapter";

function toolStarted(call: AppToolCall) {
  return {
    type: "operation.started" as const,
    operationId: call.id,
    operation: {
      kind: "tool" as const,
      name: call.name,
      input: call.input,
      command:
        call.argv === undefined
          ? notCommandProjection()
          : commandProjection({ state: "available", executable: call.argv[0], args: call.argv.slice(1) }),
    },
  };
}
```

分类随 Turn 持久化，`commandMatch` 据此判断，Report 的工具调用行据此显示命令 argv 与调用方式，见[命令投影的持久化](../architecture/events.md#命令投影的持久化)。
无法分类时，Adapter 应报告 actions coverage 为 partial。`commandMatch` 对该调用给出 unavailable，core 不从工具名或 input 推断分类。

## 进程内调用

进程内函数也可以包在 `defineAgent` 中，但它测到的是函数边界，而非用户真实经过的 HTTP、鉴权、序列化和部署链路。
只有被测循环本身就是目标边界时才使用这种方式；否则优先走生产协议。

## 文件输入

`TurnInput.files` 是可选附件。
Direct Adapter 可以编码到应用请求体；应用不支持多模态时允许忽略文件并继续处理文本，但不能返回伪造的文件理解事件。
