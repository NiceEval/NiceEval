# `--budget`:一批长跑实验,给烧钱装安全网

## 解决什么问题

夜间跑一批 `attempts: 5` 的长任务实验,单条 attempt 就要几十分钟、几美元;agent 一旦在某类题上反复兜圈,一晚上能烧掉一个月的预算。
实验文件里的 `budget` 字段是签入的**实验预算上限**;某次运行想临时收紧或放宽——比如换了更贵的模型先试探性跑一轮——用 `--budget` 替换它,不改签入配置。

## 全流程

1. 实验签入常规预算(`budget: 15`,见 [README · `defineExperiment` 的形状](../README.md#defineexperiment-的形状));本次回归想把每个选中配置的上限临时提到 25 美元——budget 按 experimentId 域各自计,`regression` 展开成几个配置就是几份 25,不是一次调用的全局总限制:

   ```sh
   niceeval exp regression --budget 25 --junit ./niceeval-regression.xml
   ```

2. 运行器按**已完成 Attempt 与重判的 `estimatedCostUSD`** 判断：这个估算由 model、上报的 token 用量与 Config/runtime price table 计算；Provider / Adapter 上报的 observed `usage.costUSD` 不驱动 budget。同一 budget 域(experimentId)的累计估算到顶就停止派发新 attempt;已经在飞的照常跑完,不中途打断。
   到顶之前不做任何预测性节流,并发完全由并发参数决定(契约见 [Runner · 调度](../../../runner.md#调度))。
3. 到顶时 NiceEval 固定 Observability 的 diagnostic 说明 `budget_exhausted`。已完成 Attempt 各自发布；Run close 把剩余 expected Planned attempts 冻结为 `budget-exhausted`。
   `--json` 发送当前进程的反馈与最终 `InvocationReceipt`，不另立 budget 的结果文档。

4. 未派发 Planned attempt 不写 Member，而是以 `budget-exhausted` 解释 absence。整次 Invocation 可以是 `completion: "completed"`，但预算耗尽仍使退出码为 `1`——即使零 `failed` / `errored` 也不伪装全绿。
5. 想补完分母时提高预算再次运行同一条命令：reuse planning 把合格的终态 Attempt 判为 reuse，本次只把 gaps 交给 planner（见 [Reuse planning](../architecture/cache.md#coordinatorplanner-与-writer)）：

   ```sh
   niceeval exp regression --budget 40 --junit ./niceeval-regression.xml
   ```

## 边界

- budget 是防止无限烧钱的安全网,不是精确计费上限:已花 + 在飞未结算的总花费可能短暂超出上限;要压吞吐用 [`--max-concurrency`](concurrency-max-global.md)。
- 预算累计使用 model、agent 报回的 token 用量与匹配的 price 估算。每个预算域首次遇到已发起 agent turn 但缺少成本估算的 Attempt 时，运行器发出 `budget-unenforceable` 警告。该域继续累计有估算的成本。
- [重判](../../replayable-grading/architecture.md#调度)的 Judge 费用计入同一预算域，并先于 Agent 派发累计。`--dry` 列出重判的 Judge 调用数上限。
- 配置优先级是 CLI flag → experiment → config(见 [Library · 与 config 的关系](../library/README.md#与-config-的关系));判断仍按每个实验自己的 budget 域分别计。

## 相关阅读

- [Runner · 调度](../../../runner.md#调度) —— 到顶停止派发、在飞跑完与并发的单源。
- [Run · Architecture](../../run/architecture/README.md#run-收口与-absence) —— expected、published 与 absence reason 的边界。
