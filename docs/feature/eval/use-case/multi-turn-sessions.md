# 多轮与并行会话：每轮各自断，跨轮显式评

多轮任务里“这一轮做对了吗”和“整段对话是否一致”是不同问题。
作用域 Fact 的接收者决定证据范围：Turn 只看这一轮，session 只看那条会话，根 `t` 看整个 Attempt 的聚合证据。

## 全流程

1. 将每一轮保存为局部变量，并立即对该 Turn 登记断言：

   ```typescript
   import {
     includes,
     instructionFollowing,
     eventMatch,
     toolMatch,
   } from "niceeval/expect";

   const request = "帮我拟一封跟进邮件。";
   const draft = await t.send(request);
   draft.succeeded().label("草稿发送成功");
   t.check(draft.reply, includes("此致")).label("邮件落款");

   draft.check(
     {
       instructions: ["使用专业语气", "保留邮件落款"],
       output: draft.reply,
     },
     instructionFollowing(),
   ).gate(0.8).label("草稿语气");
   ```

2. Judge 材料由作者选择。逐轮判断可以各登记一次；需要评价多轮关系时，在 `t` 上提问，它默认读取主 Session；`evidence` 从整个 Attempt 选取，`t.judge(t, rubric)` 读取全部 Session：

   ```typescript
   const first = await t.send("列出风险。");
   const second = await t.send("再给出回滚方案。");

   t.judge("全部发言是否说明了风险及相应回滚方案？", {
     evidence: eventMatch("message", { role: "assistant" }),
   }).gate(1);
   ```

3. 需要互不干扰的会话时使用 `t.newSession()`。session 仍可登记作用域 Assertion：

   ```typescript
   const other = t.newSession();
   await other.send("查旧金山天气");
   other.calledTool(toolMatch("get_weather")).label("分支查询");
   ```

## 边界

- Judge 材料在 Assertion 登记时快照。后续修改源对象不会改变已登记请求。
- 多轮材料使用命名对象表达各段内容的角色，不用 `JSON.stringify` 拼接成无结构文本。
- `t.newSession()` 的事件仍会汇入根级 `t.*` 聚合 Assertion，但不改变 `t.reply` 与 `t.events`。
- 就地写的标准用 `judge` 或 `grade`，现成裁判与复用的定义用 `check(material, match)`。

## 相关阅读

- [Judge](../../judge/library.md) —— 材料、直接入口与配置。
- [Assertions · 作用域](../../assertions/library/scoped-assertions.md) —— 接收者范围。
- [Context](../library/context.md) —— session 与 Turn 字段全集。
