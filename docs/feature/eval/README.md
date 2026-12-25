# Eval —— 编写 eval

写一个 eval 应该像写一个测试:一个文件、一个 `test(t)` 函数,断言写在你观察结果的地方。
共享同一套逻辑的测试集可以从同一文件默认导出数组或 keyed record；数组按位置生成 id（插删或重排会改 id），record 按稳定业务 key 生成 id。

Adapter 连接被评估系统，Agent 是会话接入的一种。用 `defineAdapter({ name, create(ctx) })` 提供自己的应用接口，
再用 `adapter.defineEval()` 编写测试；返回的 `post()`、`reply()` 或其它方法直接出现在强类型 `t` 上，
与 `t.check()` 共用一个上下文。Match 接收方法的原生返回值，不要求先转成消息。
完整写法见 [自定义应用](library/README.md#自定义应用)。下文根入口 `defineEval()` 的交互与 Sandbox 能力属于 Agent 特例。

## `defineEval` 的形状

```typescript
import { defineEval, type JsonValue } from "niceeval";

export default defineEval({
  description?: string;   // 人读的描述,出现在报告里;不参与任何判定
  tags?: string[];        // 供 --tag 与 ExperimentInput.evals 谓词过滤

  judge?: JudgeSelection;
  // 为这道题指定模型字符串或整个 Judge Provider
  timeoutMs?: number;     // 这道题跑得完要多久
  //  ↑ 这两个排在 niceeval.config.ts 之前:题目写了 35 分钟,项目 config 写 20 分钟,仍按 35 分钟跑
  //    timeout 要按次压过时用 --timeout 或 experiment 字段；Judge 模型字段按层求值

  sandbox?: SandboxLayer;   // 这道题的起点或准备:具体 Provider factory 的产物,或 sandboxLayer() 的命令链
  //  与 Experiment 的同名字段配对:每个实际配对恰好一方带 template
  //  省略 → 等价于空的 command-only layer,不提供隐式 template

  diff?: { include?: string[]; ignore?: string[] };
  //  只改变「哪些路径算进 agent 归因」,不改变沙箱里实际有什么;仅沙箱型有意义

  metadata?: Record<string, JsonValue>; // 发现期供 Experiment 的 evals 谓词选择；不进入 durable Record

  async test(t) { /* 按顺序写普通上传、交互、命令、读取与断言 */ },
});
```

`timeoutMs` 是这条 eval 自己对运行条件的声明。项目级配置是 `timeoutMs` 没写时的默认出处，压不掉 eval 写下的值。
`timeoutMs` 可由 experiment 或 `--timeout` 设置替换。

`judge` 是这条 Eval 的 Judge 选择，不是评分定义的允许列表。
模型字符串只替换已选 Provider 的模型；完整 Provider 替换服务、端点、凭据声明位置和执行限制。
配置求值从 `Config.judgeProvider` 开始，再应用 `Eval.judge` 和 `Experiment.judge`。

Eval 创建时冻结自己写下的配置。`defineJudge`、现成裁判与自定义受管 `ScoreMatch` 都能经 `t.check()` 登记，
不需要先在 Eval 上登记实例。

Pass 与 Score Eval 都可在同一 handle 调用 `.gate(minimum)`；Score Eval 还可调用 `.score(points)`。
两者任意先后都只求值一次。见 [Judge](../judge/library.md)。
完整求值链见 [Experiments · 配置求值链](../experiments/architecture/README.md#配置求值)。

`sandbox` 放一个 `SandboxLayer`，两种形态（类型与 factory 契约单源在 [Sandbox Layer](../sandbox/library/layers.md)）：

- **template-bearing**：由 `dockerComposeSandbox` / `dockerSandbox` / `e2bSandbox` 等具体 Provider factory 构造，携带完整起点并同时选定 Provider。
- **command-only**：`sandboxLayer()` 的 `.before()` 命令链，只在已经启动的主 Sandbox 中执行题目准备。

每个实际选中的 `Eval × Experiment` 配对恰好一方 template-bearing：两方都带报 `sandbox.template-conflict`，两方都不带报 `sandbox.template-missing`，link 阶段全矩阵聚合、零 Provider I/O、零资源创建。
template factory、平台或 Agent capability requirement 不可用时，physical planning 聚合报错，零 build、零 Sandbox 创建（错误表见[三方准备时序](../sandbox/architecture/lifecycle.md#错误语义)）。

测试集从输入数组生成多条 eval（一个文件默认导出数组或 record）时整组条目共享同一 `sandbox` 声明。
template identity、CaseKey 与 command identity 计入 Attempt fingerprint（完整清单见[三方准备时序](../sandbox/architecture/lifecycle.md#身份与复用池)）。
Direct Agent 没有运行中的 Sandbox，为它声明 `sandbox` 报 `sandbox.unexpected-for-direct-agent`。

`diff` 调整变更归因的排除清单:`ignore` 在默认清单上追加排除,`include` 优先级最高,把匹配路径从默认清单与 `ignore` 中显式加回(要评分 `node_modules` 里被 agent patch 的文件就 include 它)。
两个数组的 glob 语义、默认清单与合成顺序单源在 [Sandbox · 变更归因](../sandbox/architecture/README.md#变更归因send-区间与分类账),那里把每一行写入落到哪本账上逐行标了出来。

`metadata` 只在发现期作为 Experiment 的 `evals` 谓词可读的结构化选择数据。它决定哪些 eval 被选中，
不进入 durable Record，Inspection 也不能读取它。能从 eval id、tags 或 description 推导出的值不重复写；
没有选择用途就省略，不能把它当任意杂物抽屉。

题目的机械准备只有两处:`sandbox` layer 的 `.before()` action 与 `test(t)` 普通代码。
Eval before 由 planning 按输入编译为 physical-instance 或 attempt occurrence；它在 Agent 进场前满足，用来准备题目素材，写入算 eval 归因，不进 agent diff。
命令取得沙箱外临时资源后用 `context.onCleanup()` 就地登记 cleanup(写法见[用例 · Fixture 与反馈](use-case/fixtures-lifecycle.md))。

收尾按 owner occurrence 的登记栈全局逆序：Agent runtime teardown 之后，Agent、Eval、Group、Experiment 的 after 逆序执行，Provider finalizer 最后回收(时序单源见[三方准备时序](../sandbox/architecture/lifecycle.md#cleanup))。
四类 owner 的 action 在各自 occurrence 内按依赖与 changeFrequency 排队，template owner 不参与排序。物理 before 完成后建立 verified reset baseline；每条 Attempt reset 后再满足 attempt before，随后进入 Agent runtime setup(`agent.setup`)。

文件传输不设 EvalInput field。
第一次 `send` 前需要 Agent 看见的文件直接通过 `t.sandbox.upload*()` 上传；测试文件在对应 `send` 返回后上传，再用普通命令和断言判分。

本地路径或 URL 进入普通上传 API 时，Runner 自动写入 transfer manifest。
文件身份、动态泄漏检查与携带规则见[本地测试文件](use-case/criteria-files.md)。

未声明 ID 时，`evals/weather/brooklyn.eval.ts` 得到 `weather/brooklyn`。需要在整理目录后沿用结果时，在入口模块固定这个 ID。声明、批量导出与重名规则见[定义入口的 ID](library/README.md#定义入口的-id)。

## 文件夹入口:一道题一个目录

两种入口的默认 ID 相同。最终 ID 冲突时，发现器在启动期列出两个入口。

```text
evals/foo.eval.ts       → eval id "foo"
evals/foo/eval.ts       → eval id "foo"
```

`eval.ts` 只是文件夹入口约定,仍默认导出 `defineEval` / `defineScoreEval` 结果,不引入第二套评分或 Experiment 模型。
目录里可以平铺 Dockerfile、Compose、题面数据、起始文件与测试文件,也可以分子目录;没有入口的目录(如 `_lib/`)是普通共享代码,不会被发现成 eval。

含 `eval.ts` 的目录是一道题的 case 目录,它的整棵子树都是这道题的资产。发现器在 case 目录处停止下钻,
子树里的 `eval.ts`、`.eval.ts` 与 `.eval.tsx` 都不会被发现成 eval。完整的起始仓库因此可以原样放在
`evals/foo/repo/` 下,即使它自带 `evals/**/*.eval.ts`,也不会被宿主导入,作者不需要为 fixture 改名。

这条边界只由入口文件决定,不保留 `repo`、`fixture` 等目录名,也不提供另一套 include / exclude 配置。
同一目录下的 `.eval.ts` 不是 case 目录:`evals/weather/brooklyn.eval.ts` 旁边的子目录照常被扫描。
需要多道题共用资产时,把题拆成兄弟 case 目录或兄弟 `.eval.ts`,共享代码放在无入口目录中。

共址不等于同一身份域或同一可见时点,三类文件各有归属:

| 文件 | 何时可见 | 身份 |
|---|---|---|
| Dockerfile、Compose、build context、相对 bind mount | provider 构建 image、启动 Compose 时使用;Agent 只看到最终主 Sandbox 视图 | BuildKey / CaseKey |
| 题面数据(经 `loadYaml` / `loadText` 读入) | 宿主发现期读取 | eval 数据指纹 |
| 普通本地上传 source | 调用发生时上传；相对 `send` 的位置决定 Agent 是否可见 | 首次执行写入 transfer manifest，后续用于携带 |

普通起始文件在 send 前上传，Agent 本来就应看见；测试文件在对应 send 返回后上传。
目录共址只解决组织问题，不把 environment 构建与运行期文件传输合并成一个哈希。

solution、生成器与参考答案不得进入任何 build context 或最终镜像。
它们若从未被 Eval 读取，就不需要为了 Runner 再声明一次；template 一侧的隔离规则见 [Sandbox 实例与伴随资源 · 动态泄漏检查](../sandbox/architecture/case.md#动态泄漏检查本地上传与-agent-可见-closure)。

## defineScoreEval：Score Eval

`defineScoreEval` 定义以累计 `score` 排名的题型。它与 `defineEval` 字段形状相同，差别只在 `test(t)`：
ScoreTestContext 提供 handle `.score(points)` 与直接 `t.score(points)`。这两个入口只属于 Score Eval；Boolean `.gate()` 与 measurement `.gate(minimum)` 则同时适用于 Pass 和 Score。

```typescript
import { defineScoreEval } from "niceeval";
import { commandSucceeded } from "niceeval/expect";

export default defineScoreEval({
  description: "安装并启动 DB-GPT",
  async test(t) {
    await t.send("把 DB-GPT 装起来并通过健康检查。");

    t.check(
      await t.sandbox.runCommand("pnpm", ["test"]),
      commandSucceeded(),
    ).score(2).label("测试通过");

    t.sandbox.fileChanged("db-gpt/.env")
      .score(1)
      .label("配置运行环境");
    t.score(1).label("代码精简");
  },
});
```

每条 Assertion 在 `niceeval.assertions` family 的 persistence revision `3` envelope 中封口 `evaluation`、evidence 与 diagnostic。
`.score(points)` 还将 `points` 与 earned contribution 封口到同一 entry：Boolean matched 贡献
`points`、mismatched 贡献 `0`；measurement `m` 贡献 `m * points`。`t.score(points)` 直接登记
direct-score Assertion entry，返回的 handle 只能配置 key 与 label。

Score 是同一份 sealed Assertions 的 `points`、earned contribution 与 rubric 在读侧形成的结果。
所有 contribution 可算时它是 complete；execution error 或 required score source unavailable 时，已取得的
contribution 仍保留，结果为 partial 或 unavailable，而不是伪造 `0`。没有 contribution 的正常 Attempt
得到 `earned: 0`。

Verdict 同样在读侧折叠 Core `outcome`、sealed Assertions 与显式 skip。Score Eval 采用纯计分制，终态为 `scored`、`errored` 或 `skipped`，不产出 `passed` 或 `failed`。低分或未配置 gate 的 Boolean mismatch 保留所得分数；显式 gate 不满足时最终 `score` 归 `0`（仍为 `scored`），并保留 `rawScore` 与触发归零的 gate 诊断。execution error 为 `errored`，显式 skip 为 `skipped`。
measurement handle 可用 `.orStop(minimum)` 建立 stop-only condition，或在 `.gate(minimum)` 后无参复用；`t.skip(reason)` 的 Attempt 不参加排名。Score 不声明 max、
百分比或隐式每项 `+1`。

题型是定义期事实，进入 `EvalDescriptor.evaluationKind`（`"pass" | "score"`）供 Inspection
选择主读数，而不是 durable family。`points` 只在 Score Eval 内表示 Assertion 分值。单个 Experiment 的实际选择必须同型；
不同 Experiment 可以各自选择 Pass 或 Score Eval，Inspection 仍按每条 Attempt 自己的 `evaluationKind` 解释历史 Record。

完整 score 语义见 [Assertions · Score Eval](../assertions/library/score-points.md)，完整场景见
[Score Eval 用例](use-case/rubric-points.md)。

## defineDataset：数据驱动的测试集

`defineDataset` 与 `defineScoreDataset` 统一批量用例的声明。
数据源支持数组或异步加载函数；每一行作为参数传入 `test(t, row)`。
省略 `key` 时按四位数字索引生成唯一 id；提供 `key` 时使用行内的稳定业务标识。

```typescript
import { defineDataset } from "niceeval";
import { loadJson } from "niceeval/loaders";
import { equals, faithfulness } from "niceeval/expect";
import { askRag } from "../src/rag";

export default defineDataset({
  description: "企业知识库问答",
  tags: ["rag", "faq"],
  data: () => loadJson("evals/data/faq.json"),
  key: (row) => row.id,
  async test(t, row) {
    const res = await askRag(row.question);
    t.check(res.answer, faithfulness(res.contexts)).label("忠实度");
    t.check(res.answer, equals(row.expected)).label("精确匹配");
  },
});
```

这避免了手写 `rows.map(...)` 展开的样板代码，并支持惰性加载与 CLI 采样参数。
计分题型使用 `defineScoreDataset`，在 `test(t, row)` 中直接调用 `t.score(points)`。

## 相关阅读

- [跨项目复用 Eval](library/sharing.md) —— 安装依赖后挂载外部 Eval 根，使用消费项目的 Experiment 运行。
- [发现 CLI](cli.md) —— list、安装身份 preflight 与外部根错误。
- [Library](library/README.md) —— API 全景、测试集从输入数组生成多条 eval契约与命名组织约定。
- [用例目录](use-case/README.md) —— 单轮、多轮、HITL、过程断言、judge、测试集、沙箱、 Fixture,一篇一个场景。
- [Eval Context](library/context.md) —— `t`、`session`、`turn` 怎样驱动会话和读取结果。
- [Architecture](architecture.md) —— 为什么作用域断言按接收者(`t` / `session` / `turn`)分层,对齐 eve 的设计依据。
- [Assertions](../assertions/README.md) —— 值断言、作用域断言、Judge、计分与判定规则。
- [Agents 与 Adapters](../adapters/README.md) —— agent 三类 transport 与 agent 适配。
- [Experiments](../experiments/README.md) —— eval 由谁跑、跑几次、对着哪个 agent。
- [Sandbox Layer](../sandbox/library/layers.md) —— `sandbox` 字段的类型、factory 与配对规则。

## 性质

### 发现与选择 {#discovery-selection}

观察发现清单、计划和用法错误。总是产生稳定身份和选择交集，重复身份、选择器零命中或非法谓词结果须明确拒绝。动作包括重排发现顺序，增删定义，组合选择前缀和谓词。

### 数据集展开 {#dataset-fanout}

观察声明错误与发现清单。数据源须为数组或加载函数，测试须为函数。每行按业务键或索引产生一个 Eval，并保留声明的题型、描述与标签。动作包括改变数据行、键策略、数据源和声明参数。

### 会话隔离 {#session-isolation}

观察各 Session 的 Turn、HITL 请求和 Attempt 证据。续接总是隔离，事实仍归所属 Attempt，无法唯一对位的审批不发送响应。动作包括交错主子会话与审批。

### 发送受理 {#send-acceptance}

观察发送次数、Turn 与公开错误。仅在可证实未受理且错误可重试时再次发送，失败 Turn 保留为领域终态。动作包括在受理前后制造故障并取消。

### 失败 Turn {#failed-turn}

观察 Verdict、断言列表与断言源码位置。任何驱动方法得到失败 Turn 时，总是只登记一条指向作者调用处的断言并停止，除非该次调用显式放行。动作包括切换驱动方法、主子会话与放行选项。

### Application 生命周期 {#application-lifecycle}

观察Application 资源、Assertion 与终态。部分创建失败或取消后最终释放已取得资源，迟到 Assertion 不改写结果。动作包括切换实现并在创建各阶段失败或取消。

### 进度脱敏 {#progress-redaction}

观察进度与封存证据。始终隐藏敏感值并保留安全诊断。动作包括生成带凭据的 Sandbox 命令、输出和活动。

### 模拟用户应答 {#simulated-user-replies}

观察模拟用户的回复、重试次数与公开错误。只回应等待用户的 Turn，答案不符合请求的 schema 时带纠正重试，超出上限或 provider 不受支持时以明确错误结束。动作包括生成各类等待请求，以及重复、缺失、未知、非法选项和混用字段的答案。

### 模拟用户失败归因 {#simulated-user-failures}

观察错误码、执行诊断与公开读面。失败按 provider、凭据、依赖、会话、工具与传输等层准确归因，凭据与 Authorization 头不出现在任何公开读面。动作包括在各层注入故障，并在请求中携带凭据。

### 模拟用户费用来源 {#simulated-user-pricing}

观察模拟用户的审计和费用汇总。每次生成沿用已封存的优先来源，未知费用保留缺口。动作包括变换模型、配置定价和供应商报告金额。

### 模拟用户会话释放 {#simulated-user-cleanup}

观察会话的订阅数、释放次数与空闲状态。正常结束、中止或释放回调抛错时，会话都恰好释放一次且不留订阅。动作包括在各阶段中止，并让 abort、unsubscribe 与 dispose 各自抛错。

### 模拟用户定义 {#simulated-user-definition}

观察定义返回值与抛错。合法配置返回冻结副本且不随输入变更，拒绝访问器、空白或超限指令、非法超时、未知键与继承属性。动作包括生成合法、边界、访问器、未知键与原型继承输入。
