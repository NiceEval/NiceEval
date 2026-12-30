# 使用 `t`、Session 与 Turn

Eval 通过 `t` 驱动主会话，通过 `t.newSession()` 创建独立会话；每次 send 返回不可变 Turn。

```ts
const mainTurn = await t.send("查布鲁克林天气");

const other = t.newSession();
const otherTurn = await other.send("查旧金山天气");
```

## 驱动 API

`t` 与 session 都支持 `send`、`sendFile`、`requireInputRequest`、`respond` 和 `respondAll`。
只有 `t` 能创建新 session。

| API | 用法 |
|---|---|
| `await t.send(input, options?)` | 发送字符串或结构化消息，等待稳定后返回 Turn；传入 `{ user, maxReplies? }` 时在 `waiting` 期间自动由模拟用户代答；失败 Turn 见[失败 Turn](#失败-turn) |
| `await t.sendFile(path, text?, options?)` | 把项目内本地文件读成 `InputFile`（`filename` / `mimeType` / `dataBase64`）随本轮 `input.files` 发送，MIME 按扩展名推断 |
| `t.requireInputRequest(filter?)` | 要求最近一轮恰好有一个匹配的待输入请求，并返回它。`filter` 的字段全集是 `{ id?: string \| RegExp; prompt?: string \| RegExp; display?: string \| RegExp; action?: string \| RegExp; input?: JsonMatch; optionIds?: string[] }`：`prompt` 匹配请求向用户展示的提问文本，`action` 匹配请求的动作名（审批类请求即被审批的工具名，见 [Adapter · 返回待输入请求](../../adapters/library/sessions-and-hitl.md)），`id` / `display` 匹配请求的稳定 id 与展示摘要；`input` 使用与 `calledTool` 相同的递归 JSON 匹配语义（对象部分匹配、数组逐项匹配、任意层可用 `RegExp` / 动态谓词）；`optionIds` 要求请求恰好提供这组选项（集合完全一致，顺序无关） |
| `await t.respond(answers, options?)` | 回答指定请求，并作为同一 session 的下一轮发送。`answers` 是一条回答（字符串或 `{ request, optionId \| text }`），或由 `{ request, ... }` 组成的数组 |
| `await t.respondAll(optionId, options?)` | 用一个 option 回答当前 session 的全部待处理请求 |
| `t.newSession()` | 创建独立 session；它的事件仍进入 `t.*` 的 attempt 聚合 |
| `t.user(definitionOrInstructions)` | 让一个扮演用户的 agent 读被测 agent 的提问并回答（支持 `reply` / `continue`），见 [模拟用户](simulated-user.md) |
| `t.sensitiveValues(...values)` | 登记本 Attempt 要在落盘证据中替换为 `<redacted>` 的凭据原文，见下文[登记敏感值](#登记敏感值) |

session 上的同名 API 只读写该 session，不影响主 session 的 resume 状态。
Turn 不继续驱动会话；下一轮仍从 `t` 或对应 session 调用。

## 失败 Turn

驱动方法返回的 Turn 是 `status: "failed"` 时，默认登记 `turn.succeeded()` 并立即停止 `test(t)`，后面的代码不执行。
`t` 与 session 上的 `send`、`sendFile`、`respond`、`respondAll`，以及模拟用户的 `reply`、`continue` 都遵守这条规则。

要继续检查失败 Turn 时，在最后一个 `options` 参数里写 `allowFailed: true`：

```ts
await t.send(input, { allowFailed: true });
await t.sendFile(path, text, { allowFailed: true });
await t.respond({ request, optionId: "approve" }, { allowFailed: true });
await t.respond(requests.map((request) => ({ request, optionId: "approve" })), { allowFailed: true });
await t.respondAll("approve", { allowFailed: true });
await user.reply(turn, { allowFailed: true });
await user.continue(turn, { maxReplies: 4, allowFailed: true });
```

- 放行后不登记断言，方法照常返回失败 Turn，由作者自己检查。
- 一次调用只检查它最后得到的 Turn，至多登记一条断言。`send({ user })` 与 `continue` 的中间续答不单独登记。
- 断言的源码位置是作者 `await` 这次驱动的位置。
- 使用 `sendFile`、`respond` 或 `respondAll` 的 Eval 在身份里带有 `failedDrive` 行为计数，改变这条规则时提高它；未使用者的身份不变。
- `respond` 的多条回答放进一个数组，第二个参数只接受 `options`。把第二条回答写成第二个参数会抛出 `TypeError`，不发送任何回答。

## 登记敏感值

Eval 有时要把真实凭据交给被测 agent，例如模拟用户在被问到时给出网关地址与 API key，或 `t.send` 的题面里带一段连接配置。`t.sensitiveValues(...values)` 在当前 Attempt 里登记这些值：

```ts
t.sensitiveValues(connection.apiKey, connection.baseUrl);
const user = t.user(`被问到连接时给出：${JSON.stringify(connection)}`);
```

- 发送给被测 agent、Judge 模型与模拟用户模型的内容不变，仍是原文。
- 变化只发生在落盘边界：Turn 的输入与消息、模拟用户与 Agent Judge 的会话审计、Judge 材料与请求审计、命令证据与诊断，以及断言的标题、判据参数、被检查的值与匹配器产物里，精确出现的已登记值替换成 `<redacted>`，然后才截断与封存。
- 登记在调用之后对本 Attempt 的全部后续落盘生效，不追溯已封存的证据；应在第一次把值交出去之前登记。断言在判分结束时才封存，因此先写 label、后登记的值同样被替换。与命令级 `sensitiveValues` 取并集。
- 匹配始终使用内存里的原值，替换不改变判定。`includes()`、`calledTool()` 等匹配器的参数封存时按同一规则替换，包括引号或正则转义后的写法，以及预览截断后剩下的开头。
- 只靠敏感值区分的两条 label 替换后文字相同，跨运行比较时无法可靠配对；给它们写不含敏感值的 label。
- 值只活在当前 Attempt 内存里，不进入指纹、缓存身份或任何持久记录。空字符串与长度少于 8 的值拒绝登记，避免误伤普通文本。
- 和命令级规则一样，这不是 secret scanner：只替换登记过的精确文本，编码或拆分后的形态需要分别登记。

## 向运行反馈长步骤

`test(t)` 中由 eval 自己执行的长步骤可以通过 `t.progress` 更新当前 attempt 的短期状态;需要在运行结束后保留的问题用 `t.diagnostic`:

```ts
async test(t) {
  t.progress({ message: "uploading fixtures", current: 1, total: 3 });
  await t.sandbox.uploadDirectory("fixtures/project");

  const check = await inspectFixture();
  if (check.degraded) {
    t.diagnostic({
      code: "fixture-check-degraded",
      level: "warning",
      message: "Fixture preflight used the fallback checker",
      data: { checker: check.name },
    });
  }

  await t.send("完成任务");
}
```

这两个方法只报告反馈,不用于断言:`progress` 可被 Human active 行替换且不会逐条进入 Agent/CI 输出;`diagnostic` 是永久事件,但即使 level 为 `error` 也不会自动改变 verdict。
测试判定仍由断言决定,基础设施无法继续时则抛异常。
scope 固定为 `eval.run`,eval 不能借此把自己显示成 sandbox 或 agent 阶段。
完整反馈契约见 [Experiments · 生命周期代码怎样向这次运行反馈](../../experiments/library/README.md#生命周期代码怎样向这次运行反馈)。

## 登记收尾

`test(t)` 在正文里取得 Sandbox 之外的资源（宿主临时目录、外部服务里的临时数据、后台进程）时，取得成功后立即用 `t.onCleanup(fn)` 登记释放，不用 `try/finally` 包住整段正文：

```ts
async test(t) {
  const root = await mkdtemp(join(tmpdir(), "task-"));
  t.onCleanup(() => rm(root, { recursive: true, force: true }));

  await t.send(JSON.stringify({ root, request: "补上链接" }));
  t.check(await readFile(join(root, "README.md"), "utf8"), includes("[打开图书]"));
}
```

写进 Sandbox 的文件随实例回收，不需要登记。

- 收尾与 [`context.onCleanup()`](../../sandbox/library/layers.md) 共用一个 Attempt 收尾栈，按登记顺序逆序执行：`test(t)` 的登记先于 before 的登记执行。
- 执行时机在 `test(t)` 结束、本 Attempt 的全部判定（含延迟执行的 Judge 与 Agent Judge）完成之后，Sandbox 回收之前。`test(t)` 抛错或被取消也照常执行。
- 失败挂起（`pauseOnFailure`）保留现场时，收尾推迟到挂起结束后再执行，现场里的临时资源仍在。
- `fn` 收到与 `context.onCleanup()` 相同的冻结 context（独立 `signal`、`timeoutMs`、`deadlineAt`）。
- 收尾失败只追加诊断，不改已产出的判定，也不阻断其余收尾；要让收尾结果影响判定，在 `test(t)` 里断言。
- 只能在 `test(t)` 运行期间登记；`test(t)` 结束后再调用会抛错，报错指出登记已关闭。

## 读取结果

| 对象 | 常用字段 |
|---|---|
| `t` | 主 session 的 `reply`、`sessionId`、`events`、`turns` |
| session | `reply`、`sessionId`、该 session 的 `events`、`turns` |
| turn | `input`、`reply`、`data`、`status`、`events`、`inputRequests`、`usage` |

`t.turns` 与 `session.turns` 按执行顺序返回已完成 Turn 的只读冻结快照，方便多轮评测读取每轮 `input` 与 `reply`。
`t.judge` 与 `t.grade` 默认也读取主 session；在显式传入材料的调用上设置 `includeTurns: true` 时，自动附带当前 session 的结构化会话投影作为 Judge 上下文。`t` 上的断言与用量覆盖本 Attempt 的全部 session。
`turn.status` 为 `completed`、`failed` 或 `waiting`；`turn.usage` 是否存在取决于 Adapter 能否提供。

`turn.inputRequests` 是该 Turn 事件流里全部 `input.requested` 的 request，按事件顺序排列，只读且深冻结。
它和 `turn.events` 是同一份事实的投影，不新增落盘内容；Turn 没有提出请求时是空数组。
需要“有几个请求就答几个，没有就照常续轮”时读它；要求恰好一个请求时仍用 `requireInputRequest`。

## 读取链路事实：t.trace

`t.trace` 承载本次 Attempt 执行链路的只读事实。
链路断言延续单参 Contextual Match 契约：状态已在 Attempt 内捕获时，直接通过 `t.check(match)` 登记，不需要作者手动提取变量。
`faithfulness()`、`contextRecall(truth)` 与 `llmCalls(match)` 自动从链路事实中提取材料。
`t.trace` 同时也提供对齐 `t.calledTool` 的作用域断言：

```typescript
t.check(contextRecall(row.groundTruthDocs)).label("检索召回完整度");
t.check(faithfulness()).label("无幻觉忠实度");
t.trace.count("llm", equals(1)).label("单次模型调用");
t.trace.duration("retriever", atMost(300)).label("检索耗时达标");
```

外部业务函数直接返回的值，才使用双参 `t.check(res.answer, includes("成功"))` 显式传入。

怎样对这些结果评分，见 [Assertions](../../assertions/library/README.md)；内部作用域绑定见 [Assertions Architecture](../../assertions/architecture/scopes.md)。
