# Judge

Judge 是使用受管模型能力的 `ScoreMatch`。`defineJudge` 判断是否满足标准，得到 `0` 或 `1`；`defineGrade` 按连续刻度、锚点或清单评分。
两者与四个现成裁判都走公开 `defineScoreMatch`，自定义高级 Match 使用同一组模型原语。

| 要做的事 | 写法 |
|---|---|
| 就地写标准，判断是否满足 | `t.judge("rubric")`、`t.judge(value, "rubric")` |
| 就地写标准，按程度评分 | `t.grade("rubric")`、`t.grade(value, { rubric, anchors })` |
| 使用现成裁判或复用的定义 | `t.check(value, match)` |

`t`、Session 与 Turn 都有 `judge` 和 `grade`。不写材料时读取接收者范围内的对话，见[默认材料](#default-material)。
它们与 `t.check` 使用同一条准备、登记、执行与封口路径。

现成裁判包含事实一致性、上下文忠实度、指令遵循与两答案比较。
自由评分、分类映射与分解后聚合共享模型调用能力，分数含义由各算法明确声明。

```ts
import { defineConfig } from "niceeval";
import { defineGrade } from "niceeval/expect";
import { OpenAIProvider } from "niceeval/judge";

export default defineConfig({
  judgeProvider: OpenAIProvider({ model: "judge-model" }),
});

const followsIntent = defineGrade({
  rubric: "根据 intent 评价 post 是否保留明确要求，没有编造未给出的时间。",
  anchors: [
    { measurement: 0, description: "偏离意图或编造关键信息" },
    { measurement: 0.5, description: "保留主要意图，但遗漏部分明确要求" },
    { measurement: 1, description: "保留全部明确要求且没有编造" },
  ],
});
```

项目通过 `OpenAIProvider`、`VercelProvider`、`OpenRouterProvider` 或 `TypesafeProvider` 显式选择服务。
四个工厂都从 `niceeval/judge` 导出；Vercel 工厂表示 Vercel AI Gateway。
Eval 与 Experiment 可以只替换模型字符串，也可以整体替换 Provider，不按 hostname、模型前缀或进程变量猜服务。

TypeSafe System One 使用自己的 `/systemone` 协议。它支持 `score`、`classify` 和 `batchClassify`，但不支持 `extract`。
因此依赖 `extract` 的 `faithfulness()` 在 TypeSafe 上得到 `unavailable`，不会退化为另一种评分算法。

材料在登记 Assertion 时生成有界 canonical JSON 快照。Judge 产出有限 `[0,1]` measurement，并保留模型步骤及公开理由，
不自行决定 Verdict 或 score。通过制与计分制都用 `.gate(minimum)` 建立显式质量门；
计分制还可用 `.score(points)` 按 measurement 贡献分数，并在 gate 失败时保留 contribution。

| 目的 | 入口 |
|---|---|
| API、现成裁判、Provider、材料与失败 | [Library](library.md) |
| 统一执行、预算、协议映射与完整审计 | [Architecture](architecture.md) |
| 接上 Provider 并验证真实判分 | [配置并验证 Judge](use-case/verify-judge.md) |
| 用 Experiment 比较模型或 Provider | [裁判 A/B](use-case/experiment-ab.md) |
| Assertion、两种 Eval 与结果 | [Assertions](../assertions/README.md) |
| 配置变化怎样影响缓存 | [Experiments · Cache](../experiments/architecture/cache.md) |

需要评审自己进入 Sandbox 查看文件、运行命令再评分时，使用 [Agent Judge](library.md#agent-judge--在-sandbox-里自己取证再评分)。

## 性质

### 准入 {#material-admission}

观察公开错误、Assertion 与请求。非法材料不读取 accessor 或创建 Assertion，仅配置 Judge 不发请求。动作包括变换材料、配置、模型覆盖与普通断言。

### 默认材料 {#default-material}

观察请求材料的来源范围。`t` 读取主 Session，Session 与 Turn 只读自身。
把 `t` 本身作为材料时读取整个 Attempt 的全部 Session；`evidence` 在 `t` 上同样从全部 Session 选取。
登记之后发生的对话不进入材料。动作包括跨会话发送、从不同接收者登记和解构方法。

### 失败与取消 {#failures-and-cancellation}

观察公开详情、传输终态及发送事实。中断最终终结请求且保留固定材料和尝试事实，传输或协议失败产生可诊断错误。动作包括注入非成功响应、缺分数、断连、超时与取消。

### 评分审计 {#score-audit}

观察请求材料、打分和审核证据。评分总能与调用材料和所用模型对账，搬迁后仍能精确读取封存的视觉材料。动作包括使用不同 Judge 和截图，运行后搬迁 Record。

### 预检与重试 {#precheck-and-retry}

观察实际发送、Attempt 和反馈。预检失败的相关 Attempt 各自结算，其他工作仍可调度，重试等待时间遵守有效边界。动作包括变换凭据、响应状态、Retry-After 与取消时点。

### 费用来源 {#usage-price-source}

观察已发布调用的费用、价证和缺口。供应商报告费用优先，配置价其次，内置目录再次。动作包括变换请求模型名、配置费率和供应商报告金额。
