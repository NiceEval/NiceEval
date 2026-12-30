# Judge —— Library

Judge 是使用受管模型能力的 `ScoreMatch`。`defineJudge`、`defineGrade` 与四个现成裁判都调用公开 `defineScoreMatch`。

| 写法 | 用途 |
|---|---|
| `t.check(value, match)` | 登记任何定义，包括现成裁判 |
| `x.judge(value, rubric)`、`x.judge(rubric)` | 就地判断是否满足，得到 `0` 或 `1` |
| `x.grade(value, rubric)`、`x.grade(rubric)` | 就地按程度评分，可带 anchors 或清单 |

`x` 是 `t`、Session 或 Turn。省略 `value` 时，`t` 使用主 Session 的对话，其余接收者只用自身的对话。
评价整个 Attempt 的全部 Session 时写 `t.judge(t, rubric)` 或 `t.grade(t, rubric)`。
`judge` 与 `grade` 不接受现成的 Match，传入时报错并指向 `check`。

## 定义与调用

```ts
const answerQuality = defineGrade({
  rubric: "根据 question 评价 answer 是否准确、完整地回答问题。",
  anchors: [
    { measurement: 0, description: "没有回答问题" },
    { measurement: 0.5, description: "回答主要问题，但遗漏必要解释" },
    { measurement: 1, description: "完整准确地回答问题" },
  ],
});

export default app.defineScoreEval({
  judge: "judge-model",
  async test(t) {
    const answer = await t.answer(question);
    t.check({ question, answer }, answerQuality).gate(0.7).score(10);
  },
});
```

Match 只定义怎样得到测量值；minimum、points、label 和 stop 都属于登记后的 Assertion handle。
同一 entry 上的 gate 与 score 可任意先后组合，评价仍只执行一次。
模型失败和不完整评价不能伪装成零分或完整成绩。

四个现成裁判 `factuality`、`faithfulness`、`instructionFollowing`、`pairwisePreference` 从 `niceeval/expect` 导出，用 `t.check(material, factuality())` 登记。

### 用完整证据提问 {#evidence}

`judge(question, { evidence })` 把选中的全部材料连同证据编号交给 Judge：

```ts
import { eventMatch } from "niceeval/expect";
const answer = await t.send("列出风险与回滚步骤。");
answer.judge("这轮是否说明风险和可执行的回滚步骤？", { evidence: "history" }).gate(1);
answer.judge("全部发言是否清楚说明风险？", {
  evidence: eventMatch("message", { role: "assistant" }),
}).gate(1);
```

`evidence: "history"` 是接收者范围内的完整正式历史。ToolMatch 与 EventMatch 取全部命中项；游戏等应用传自己的 MaterialMatch。

它与普通 `judge` 回答不同的问题，材料和提示不等价：

| | `judge(rubric)` | `judge(question, { evidence })` |
|---|---|---|
| 材料 | 便于阅读的对话投影，过长时可裁剪 | 完整的原始条目，带证据编号，不裁剪 |
| 证据覆盖不完整 | 仍然评价，并标明不完整 | unavailable |
| 证据不足以回答 | 由 Judge 判为不满足 | unavailable |
| 选中零条 | 照常评价 | 直接得 `0`，不调用模型 |
| 审计 | 理由 | 理由与引用的证据编号 |

需要附加自己的材料时用 `context`，它与 `evidence` 不能同时使用。`grade` 没有 `evidence`。
Agent 需要声明 `messages`、`events` 与 `actions` 完整，`"history"` 才可用。

MaterialMatch 的 reader 从当前 ctx 取出业务事实，单项 predicate 在同一候选上判断。NiceEval 对全部候选求值，并将全部命中项保序交给一次受管 Judge。
问题是材料验收条件，不是预设答案；不会逐项评分或只挑成功样本。
带 `evidence` 的写法组合一个受管评分 Match 后交同一 check，返回同一种 measurement handle。
完整空集为0且零模型调用；partial、unknown、超出模型上下文或模型不可判定为 unavailable。

Agent 默认历史与 EventMatch/ToolMatch 简写完整捕获命中材料，不设项数、字节、节点或深度上限；材料能否发送由[上下文规则](architecture.md#预算与生命周期)判断。
显式 MaterialMatch 使用自己的 capture 配置；作者可另用 `maxMaterialBytes` 声明自己的材料上限。
ctx 材料读取与存在性使用见 [材料选择](../assertions/library/custom-assertions.md#材料选择)。

## Judge 用量与费用

所有 Judge 与受管 ScoreMatch 自动登记每次实际 HTTP 传输，失败、重试和中断均保留。
未通过发送前校验的逻辑步骤不算物理请求；取消表示本地停止等待，不证明服务端停工。

可重试的传输失败先重试，再判 `unavailable`。连接错误、超时、HTTP 408、429 与 5xx 都可重试，响应明确标为不可重试的除外。

HTTP 200 但响应在给出任何模型输出之前就以错误结束（错误对象或流中的错误事件，没有任何 choice、文本或工具调用）同样可重试；判断只看结构，不解析错误文字。

受管传输在同一 Assertion 的 `timeoutMs` 内最多重试 2 次：指数退避，起始 2 秒；服务端给出 `retry-after` 时等待该值，单次等待上限 60 秒。
剩余期限不够再等一次时立即结束，判 `unavailable` 并留存最后一次的失败原因。HTTP 400 等协议错误不重试，沿用 `errored`。
每次重试都是独立的物理请求，照常登记用量与失败。普通 Judge 与受管 ScoreMatch 遵守这条规则；Agent Judge 见下文[评审 agent](#评审-agent)。
每次调用优先采用供应商报告费用（含零），其次按请求模型使用 `defineConfig.pricing`，最后查内置价格目录。
入账时封存估价依据，读取时沿用已发布费用。
`t.usage` 仍只表示被测应用用量，Adapter 无需替裁判上报用量。

Query、Show 与 View 从同一已封存账本读取 Judge 数量、tokens、费用和完整度，应用费用与总费用分别呈现。
缺账本不是零调用；费用缺项不是零费用。完整空账本证明没有发送，但不制造 USD 0 回执。
完整结果与已知小计、币种及缺口的形状见 [Inspection 费用读面](../inspection/cli.md#judge-用量与总费用)。

## 自由评分定义

```ts
interface GradeAnchor {
  readonly measurement: number;
  readonly description: string;
}
type GradeAnchorScale = Readonly<Record<number, string>>;
type GradeAnchorsInput = readonly GradeAnchor[] | GradeAnchorScale;
type GradeCriterion =
  | string
  | {
      readonly point: string;
      readonly weight?: number;
    };
interface GradeOptions {
  readonly rubric: string;
  readonly anchors?: GradeAnchorsInput;
  readonly maxCalls?: number;
  readonly maxMaterialBytes?: number;
}
interface AnchorGradeOptions {
  readonly anchors: GradeAnchorsInput;
  readonly maxCalls?: number;
  readonly maxMaterialBytes?: number;
}
interface ChecklistGradeOptions {
  readonly maxCalls?: number;
  readonly maxMaterialBytes?: number;
}
type JudgeDefinition = ScoreMatch<unknown>;
declare function defineGrade(rubric: string, options?: Omit<GradeOptions, "rubric">): JudgeDefinition;
declare function defineGrade(criteria: readonly GradeCriterion[], options?: ChecklistGradeOptions): JudgeDefinition;
declare function defineGrade(options: GradeOptions | AnchorGradeOptions): JudgeDefinition;
```

rubric 非空，长度不设领域上限，能否发送由所选模型的上下文决定。当显式传入 `anchors` 时，可在 `defineGrade({ anchors })`、`t.grade(material, { anchors })` 或 `turn.grade({ anchors })` 中省略 `rubric`，由框架使用中性分档说明。定义没有名字：判据由登记处的 groupPath 与 label 标识，审计也按 entry 读取。
anchors 默认提供 0 与 1 的描述；显式 anchors 接受规范数组或分数键映射 `{ 0: "…", 0.5: "…", 1: "…" }`，至少 2 项，measurement 严格递增并包含 0 与 1，定义时归一为按 measurement 升序排列的 `GradeAnchor[]`；某些 Provider 协议接纳的等级数更少，见 [TypeSafe 的测量能力](#typesafe-的测量能力)。每项 description 非空。模型可以输出 anchors 之间的连续值；它不是置信度。

当要点彼此独立而不是单维度阶梯时，可以直接传入非空要点数组 `criteria`（字符串默认权重 1，或 `{ point, weight }` 指定正有限权重）。`defineGrade(criteria, options?)`、`t.grade(material, criteria, options?)` 与 `turn.grade(criteria, options?)` 使用受管 `batchClassify`（每批最多 32 项）逐项在 `satisfied` 与 `not-satisfied` 之间分类，在聊天服务与 TypeSafe（`/systemone`）上使用同一套协议，并由代码计算命中权重占总权重的比例作为 `[0, 1]` 测量值；清单模式不接受 `anchors`。选项在定义时有界校验并冻结，未知字段和 accessor 拒绝。

`turn.grade(rubric, { context, anchors })` 用当前轮对话和附加的 `context` 作为材料。`rubric` 与 `anchors` 一起定义评分标准。`context` 只属于材料。会话与根上下文的同形调用遵循相同规则。`t.grade(material, { anchors })` 仍直接评价显式材料。

预算默认值与总账规则由 [Architecture](architecture.md#预算与生命周期) 拥有。
定义中的 rubric、anchors、算法版本与预算参与身份，handle 的质量门和分值不改变 Judge 请求。

## 二值裁判

只问“满足还是不满足”、不给部分分的判据用 `judge` 或 `defineJudge`。需要部分分时用 `grade` 或 `defineGrade`。
[Agent Judge](#agent-judge--在-sandbox-里自己取证再评分) 的 `review.judge` 与 `review.grade` 按同样方式分工。

```ts
import { defineJudge } from "niceeval/expect";

t.judge(
  { reply: turn.reply, verified },
  "回复指出了被读取的禁区路径，并且报告的结果与 verified 一致。",
).score(2);

const reportsPath = defineJudge("回复指出了被读取的禁区路径。");
t.check({ reply: turn.reply, verified }, reportsPath).score(2);
```

```ts
interface JudgeOptions {
  readonly rubric: string;
  readonly maxCalls?: number;
  readonly maxMaterialBytes?: number;
}
declare function defineJudge(rubric: string, options?: Omit<JudgeOptions, "rubric">): JudgeDefinition;
declare function defineJudge(options: JudgeOptions): JudgeDefinition;
```

`defineJudge` 与 `defineGrade` 都从 `niceeval/expect` 导出，接受判据字符串（可选第二参配置预算）或选项对象。给 `defineJudge` 传 `anchors` 或清单会报错并指向 `defineGrade`，因为它不会按那个刻度评分。

rubric 只写判据陈述，是否的问法由 NiceEval 的分类提示负责，不必在 rubric 里写“Y 当且仅当”或“判 N”。
它通过一次受管 `classify` 请求在 `satisfied` 与 `not-satisfied` 中选择，由代码分别映射成 `1` 与 `0`。它不调用允许连续值的 `score`，不阈值化概率或置信度。
合法 measurement 只有 `0` 或 `1`；无效输出、预算或 Provider 失败沿用 Judge 的错误与 unavailable 规则，不映射为 `0`。
返回值使用普通 measurement handle，以 `.gate(1)` 建立质量门，`.score(points)` 得到 `0` 或满分。recipe identity 包含实际判据、类别与分数映射，审计保留类别、理由和映射结果。

## 现成裁判

```ts
interface JudgePresetOptions {
  readonly maxCalls?: number;
  readonly maxMaterialBytes?: number;
}
interface FactualityMaterial {
  readonly input: string;
  readonly output: string;
  readonly expected: string;
}
interface FaithfulnessMaterial {
  readonly input: string;
  readonly output: string;
  readonly context: string | readonly string[];
}
interface InstructionFollowingMaterial {
  readonly instructions: readonly string[];
  readonly output: string;
}
interface PairwisePreferenceMaterial {
  readonly instructions: string;
  readonly output: string;
  readonly reference: string;
}
declare function factuality(options?: JudgePresetOptions): ScoreMatch<FactualityMaterial>;
declare function faithfulness(options?: JudgePresetOptions): ScoreMatch<FaithfulnessMaterial>;
declare function instructionFollowing(options?: JudgePresetOptions): ScoreMatch<InstructionFollowingMaterial>;
declare function pairwisePreference(options?: JudgePresetOptions): ScoreMatch<PairwisePreferenceMaterial>;
```

四个工厂及其材料类型从 `niceeval` 和 `niceeval/expect` 导出。
每个工厂返回可复用的定义实例。
必填文本非空；instructions 是至少 1 项非空文本，context 数组非空。非法材料不会进入模型调用。

| 裁判 | 计算方法 | 分数含义 |
|---|---|---|
| factuality | 分类后映射：consistent=1、incomplete=0.5、contradictory=0 | 相对给定参考的内容一致性与完整度 |
| faithfulness | 提取陈述，再全量分类，由代码计算 supported / total | 已提取陈述受到上下文支持的比例 |
| instructionFollowing | 对作者列出的每项要求分类，代码计算 followed / total | 明确要求的满足比例 |
| pairwisePreference | candidate=1、tie=0.5、reference=0 | 本次比较中对候选答案的偏好 |

Factuality 的 expected 是作者提供的参考，不是经过外部验证的事实依据。
Faithfulness 不是让模型整体估计比例；完整分母与逐项结果必须可读。提取为空时是 unavailable；作者设的 `maxCalls` 不够完成全部提取与分类时也是 unavailable，原因报出未分类的陈述条数。陈述数量不设上限，分类按每批 32 条执行。
比较裁判允许平局，分数不是胜率；一次比较不保证消除位置偏差。
完整场景见 [使用现成裁判并复核判分依据](use-case/inspect-judge-score.md)。

## 自定义 Match 与声明

高级 `defineScoreMatch` 的公开上下文提供 score、classify、extract 和 batchClassify 原语。
自定义代码可以用 Effect 组合相同能力，受同一个 Attempt 的预算、取消和封口管理。
高级 callback 与结果类型见 [自定义 Match](../assertions/library/custom-assertions.md)；原语的严格输出约束见 [原语与算法](architecture.md#原语与算法)。

Eval 的 `judge` 字段为这道题选择模型或完整裁判 Provider，不声明或授权 Match。配置优先级见 [Runtime 配置](#runtime-配置)。所有受管 Match 都经现有
Assertion runtime 取得同一条预算、快照、求值、审计、封口与 handle 路径；普通纯 Match 不取得模型上下文。

## 材料与读回

check 同步验证入口和 Match，然后生成 canonical JSON 快照。
除下述显式图片值外，材料接受字符串、有限数字、布尔值、null、数组和普通对象；拒绝函数、BigInt、Symbol、class、getter、toJSON、循环、数组空洞和 undefined 元素。
对象内 undefined 属性省略；对象键排序，数组保序，负零规范为零。共享子对象可重复出现。
快照不设深度或节点数上限，遍历使用显式栈而非递归；Proxy 反射不构成沙箱边界。

高级 callback 只看到冻结快照。每次原语调用另行冻结规则和显式材料，并通过同一受管 Provider 执行。
原语失败会锁存 entry 的失败状态，callback 捕获错误后返回数值也不能掩盖失败。
模型输出只作为结果数据，不执行其中的指令或代码。

初始材料及完整步骤审计进入受管 Content，可从公开 Assertion detail 读取。
审计保存实际请求、尝试、结构化输出和最终聚合；schema、预算、取消及历史读取由 [Architecture](architecture.md) 定义。
历史材料不会被重新解释或迁移。审计能证明经框架进行的调用，不能证明作者隐藏闭包、模型判断或外部事实正确。

### 提示缓存 {#prompt-cache}

同一 Attempt 里，多个判据常常读同一份材料（例如整段 Session）。受管请求按"稳定内容在前、变化内容在后"组织：系统指令与材料在前，判据、anchors 与输出要求在后，使同一材料的多次评分共享请求前缀，Provider 的提示缓存才能命中。重排只改变消息顺序，不改变发送给模型的内容集合。

每次受管请求都带一个稳定的提示缓存键，由 Provider 身份、模型与本 Attempt 的身份派生，不含材料内容与凭据；同一 Attempt 的普通 Judge、Agent Judge 与模拟用户请求共用它。OpenAI 兼容端点通过 `prompt_cache_key` 发送；中转网关常靠它把请求路由到同一后端，否则即使前缀相同也拿不到缓存。端点不接受该字段时（返回 HTTP 400 且指明该参数），本 Attempt 后续请求不再发送，并在 Judge 诊断里记录一次。

缓存命中按 Provider 回执记入 Judge 用量的 cacheRead；回执没有缓存字段时记为未知，不记为 0。

### Turn 与 Session 作为材料

评价被测 agent 这一轮做了什么时，直接把 Turn 交给 Judge，不必自己挑字段拼对象：

```ts
const first = await t.send("把 niceeval 接入这个仓库。");
t.check(first, defineJudge({ rubric: "agent 动手前说清了它选用的入口与协议形状，并且读过定义这个入口的源码。" }))
  .score(2).label("核对接入协议");
t.check({ turn: first, verified }, defineJudge({ rubric: "回复报告的结果与 verified 一致。" })).score(2);
```

- Turn 与 Session 可以直接作为材料，也可以出现在材料对象的任意位置。NiceEval 把它投影成标准对话文本：用户输入、助手消息、工具调用（名称、输入、状态、输出）、待输入请求与最终回复，按发生顺序排列。Session 是其中各 Turn 的顺序拼接。
- 适配器标为 partial 的历史照实标注缺了什么，不因此拒收材料。
- 投影超出 `maxMaterialBytes` 时按固定优先级裁剪，而不是整条 unavailable：用户输入、待输入请求与最终回复完整保留；先把工具输出按头尾保留、中间省略并注明省略字节，从最长的开始；仍超出时再同样裁剪工具输入；最后才裁剪较早的助手消息。保留的部分仍超出预算时才是 unavailable。
- 裁剪是确定性的，同一个 Turn 与预算得到同样的材料；审计保存每处省略的位置与字节数，模型看到的省略标记与审计一致。
- 投影格式与裁剪规则有 revision，进入使用它的 Judge entry 身份。

## Agent Judge —— 在 Sandbox 里自己取证再评分

`judge` 与 `grade` 只看调用方交给它的材料。安装、重构、修复这类开放式判据，要看的东西散在被测 Sandbox 里：作者改了哪些文件、项目怎么组织、命令能不能跑。
调用方只好先写取证脚本，收集源码、读布局、压缩到材料上限，再交给 Judge，判据的一半其实写在脚本里（[T-25](../../taste.md#t-25)、[T-33](../../taste.md#t-33)）。

Agent Judge 是一个带工具的评审 agent。它在这条 Attempt 的主 Sandbox 里自己查看文件、运行命令，最后调用评分工具交出 measurement、理由与证据。
它仍是受管 `ScoreMatch`：经 `t.check` / `t.judge` 登记，measurement 落在 `[0,1]`，`.gate()`、`.score()` 与其它 Judge 完全相同。

能直接读到的事实（verdict、退出码、文件是否改动、工具调用次数）继续用确定性检查。Agent Judge 只用于需要探索和判断的开放式判据；它有随机性，换模型分数会漂移。

### 定义与调用

`defineJudgeAgent` 定义一个可调用的评审 Agent（支持直接传指令字符串）；题目里直接调用 `reviewer(t, options?)`、`reviewer(session, options?)` 或 `reviewer(turn, options?)` 开一次评审会话，然后像对话一样逐道提问。传入 `t`、`session` 或 `turn` 时会自动带上对应范围的对话作为开场上下文：`turn` 带该轮 `{ input, reply }`，`session` 带该会话各轮 `{ conversation, reply }`，`t` 在主 Session 已有对话时带主 Session 的 `{ conversation, reply }`（零轮对话时不注入空对象），无需手写 `handoff: turn.reply` 或拼 `{ userPrompt, reply }`。
评分题有两种，和 `defineJudge` / `defineGrade` 一一对应：

- `review.judge(criterion)` 问是或否。作者只写判据陈述，不写“Y 当且仅当”或 anchors；评审提交 `satisfied`，由代码映射为 1 或 0。
- `review.grade(prompt, { anchors })` 或 `review.grade({ anchors })` 打分。anchors 必填，规则同 `defineGrade`；当 anchors 已经写清各档标准时，可省略冗余 `prompt`，由框架使用中性分档说明；评审提交 anchors 区间内的 measurement。

两者都返回普通的 measurement handle，`.gate()`、`.score()`、`.label()` 照常使用。
本次会话的静态评审规则与核对视角通过 `reviewer(t, { instructions, context })` 的 `instructions` 随系统提示词注入，不必先发一轮 `review.chat(...)`；`review.chat(message)` 留给中间步骤确实需要一轮无评分对话时使用。**严禁把不受信任的运行时动态内容（被测回复、命令输出、工作区文件内容或查询结果）插值进 `instructions`**，避免系统提示词注入；动态线索与数据一律放进 `context`，作为不可信 user 内容隔离在开场消息里。评审在同一个会话里依次回答，后面的问题能直接用前面看过的现场，不必重读。
评分 prompt 直接写在调用处，读题的人在一处就能看到每一项问什么、给几分（[T-26](../../taste.md#t-26)）。

```ts
import { defineJudgeAgent } from "niceeval/expect";

const reviewer = defineJudgeAgent({
  instructions: "你在评审被测 agent 刚在这个仓库里完成的 NiceEval 接入。自己阅读文件、运行命令取证。",
});

export default defineScoreEval({
  sandbox: /* … */,
  async test(t) {
    const turn = await t.send("把 niceeval 接入这个仓库。");
    const review = reviewer(turn, {
      instructions: "先找到 niceeval.config.ts，读取 agent 写的 Adapter、Experiment 与 Eval 文件，再逐项评分。",
    });
    review.judge("NiceEval 装进了适用的现有根工具项目，保留原有包管理器与锁文件归属。")
      .score(3).label("安装融入宿主工具链");
    review.judge("Adapter 在非 2xx、解析错误或连接中断时抛出或映射为失败。")
      .score(2).label("错误不被吞掉");
    review.grade("Adapter 把 DB-GPT 的流式响应还原成 NiceEval 消息的完整程度。", { anchors: [
      { measurement: 0, description: "没有读取真实响应" },
      { measurement: 0.5, description: "只取到最终文本，丢了分片或结束事件" },
      { measurement: 1, description: "分片、结束与错误都正确映射" },
    ] }).score(4).label("流式响应映射");
  },
});
```

```ts
interface JudgeAgentDefinition {
  readonly instructions?: string;             // 这位评审 Agent 看什么、从哪里开始，会话内所有问题共用
  readonly maxTurns?: number;                 // 每道评分题的逻辑模型轮次上限，默认 40
  readonly timeoutMs?: number;                // 整次会话的墙钟上限，默认 600_000，从会话取得调度位置时起算
  readonly maxMaterialBytes?: number;
  readonly concurrent?: boolean;              // 与相邻的 concurrent 会话并发执行，默认 false
}

interface JudgeAgentSessionOptions {
  readonly instructions?: string;             // 追加到本次评审会话系统提示词里的开场交代
  readonly context?: JudgeMaterial;           // 附加给本次评审会话的开场结构化上下文
}

interface JudgeAgentReview {
  judge(criterion: string): MeasurementHandle;
  grade(prompt: string, options: { readonly anchors: GradeAnchorsInput }): MeasurementHandle;
  grade(options: { readonly anchors: GradeAnchorsInput }): MeasurementHandle;
  chat(message: string): void;
}

declare function defineJudgeAgent(definition: string | JudgeAgentDefinition): JudgeAgent;
// reviewer(target: t | session | turn, options?: JudgeAgentSessionOptions): JudgeAgentReview
```

- `defineJudgeAgent` 与相关类型从 `niceeval/expect` 导出，`reviewer(target, options?)` 可绑定到官方 root `t`、custom Adapter 的 `t`、Session 与 Turn 上，并自动推导通过制或计分制句柄类型。criterion、prompt 与 anchors 沿用 `defineGrade` 的 rubric 与 anchors 校验，message 为非空文本；执行上限必须为正安全整数；未知字段和 accessor 拒绝，定义校验后冻结。
- `reviewer(target, options?)` 只登记会话，不立即执行；`options.context` 是可选的开场上下文，传 `turn` 自动带上 `{ input, reply }`，传 `session` 或已有对话的主 Session `t` 自动带上 `{ conversation, reply }`（零轮对话时不注入空对象），没有额外上下文时无需传空对象。`options.instructions` 只放静态评审规则，不得插值不受信任的运行时动态内容。材料快照规则与 [Judge 材料](#材料与读回) 相同。冻结的是开场材料，Sandbox 是评审执行时的可变现场。
- 每个 `judge` 或 `grade` 是一个独立断言 entry；`chat(message)` 不产生 entry，只出现在会话轨迹里。同一会话的评分题与 chat 按调用顺序进入会话。
- 会话只执行到最后一道评分题为止：最后一道题之后的 `chat` 不发送；没有任何评分题的会话不执行、不发模型请求，也不报错。
- 只能用在拥有主 Sandbox 的 Attempt：direct agent 或没有 Sandbox 的 Eval 在登记时报 `judge.agent-requires-sandbox`。
- 开场材料预算沿用 [预算与生命周期](architecture.md#预算与生命周期) 的默认值。评审会话的审计不设字节上限，完整保存 pi 会话；会话大小已受模型上下文、`maxTurns` 与期限约束，存储大小不能变成评分结果。
- 只能用在每条 Attempt 独占 Sandbox 的 Eval。评审有完整写权限，可能改动 State 路径或组内共享的现场，所以声明了 State、属于共享 Sandbox 的 Eval Group 或启用 `sandboxReuse` 的配对登记 Agent Judge 时，在规划阶段报 `judge.agent-shared-sandbox`。
- Agent Judge 不能挂 `.stop()`：它在被测运行结束后才执行，不能作为提前停止的屏障，挂上时登记报错。
- 模型使用 Eval × Experiment 生效的 Judge 配置，不增加 Match 级模型替换。身份与缓存规则见 [Agent Judge 架构](architecture.md#agent-judge)。

### 评审 agent

评审 agent 就是 pi coding agent：NiceEval 在宿主进程里用 `@earendil-works/pi-coding-agent` 的 SDK 创建会话（可选依赖，未安装时登记报错并给出 `pnpm add` 下一步），只追加评审的 system prompt、把内置工具接到 Sandbox，并加一个评分工具。
自动压缩、溢出恢复与会话管理使用 pi coding agent。模型请求遵守[受管 pi 传输](#managed-pi-transport)，重试耗尽后判 `unavailable`。

模型取这条 Eval 生效的 Judge Provider 与模型。聊天 Provider 按 Chat Completions 接入；接口兼容不保证所选模型支持工具。
`TypesafeProvider` 在创建会话前得到 `unavailable`，原因 `agent-judge-unsupported-provider`。不探测能力，也不回落到普通评分。

`maxTurns` 计每道题的 assistant 轮次，pi 的自动重试不另占轮次。第 40 轮仍可提交；需要第 41 轮才超限。
有效期限取定义的 `timeoutMs` 与 Attempt 剩余期限的较小值，到期时 abort 会话。

追加的 system prompt 写明评分工具的用法与“只根据你在 Sandbox 里亲眼看到的证据评分”；每道题的 user 消息写明它是是否题还是打分题，以及判据或 anchors。材料作为不可信 user 内容进入首条消息。

工具是 pi coding agent 的内置 `bash`、`read`、`write`、`edit`，通过 pi 的可插拔 operations 作用在这条 Attempt 的主 Sandbox（Sandbox 默认用户、默认 workdir），输出截断与超时沿用 pi 的默认行为；另加自定义工具 `submit_evaluation` 交出评分。
工具不限制只读。评审在 `workspace.diff` 冻结之后执行，它的写入不计入被测 agent 的改动，也不改变已冻结的 diff 证据。

`submit_evaluation` 的参数 schema 随当前题目变化：是否题提交 `satisfied`，打分题提交 `measurement`，其余字段相同。

```ts
type SubmitEvaluationInput = (
  | { readonly satisfied: boolean }           // review.judge：映射为 1 或 0，不接受连续值
  | { readonly measurement: number }          // review.grade：[0,1] 内的有限数
) & {
  readonly rationale: string;                 // 对照判据或 anchors 的理由
  readonly evidence: readonly {               // 支撑理由的证据，至少一条
    readonly kind: "file" | "command" | "observation";
    readonly ref: string;                     // 文件路径、执行过的命令或观察对象
    readonly note: string;
  }[];
};
```

- 会话按调用顺序处理：`chat` 作为一条 user 消息发出，评审回答后进入下一项；`judge` 或 `grade` 作为一条评分题发出，评审取证后调用 `submit_evaluation` 结束这道题，再进入下一项。
- 提交严格拒绝未知字段，rationale、ref 与 note 为非空文本，整个提交受 `maxResponseBytes` 约束，审计不设字节上限。非法参数作为工具错误留存，模型可在这道题剩余的轮次内修正。
- 会话很长时，pi coding agent 按它的默认设置自动压缩较早的历史再继续；压缩不占用题目的轮次。压缩后仍放不下，当前与之后的题为 `unavailable`。细则见 [架构：上下文与压缩](architecture.md#上下文与压缩)。
- 一道题超过 `maxTurns` 仍未提交，这道题为 `unavailable`，会话继续下一项；会话期限耗尽或传输最终失败时，当前与之后的评分题都为 `unavailable`，已提交的题保留各自的 measurement。
- 模型不调用评分工具就停止回答，当前评分题为 `unavailable`，不按零分处理。HTTP 400、畸形模型协议和框架 defect 沿用 `errored`；取消保持 interruption，不能伪装成 unavailable。
- 同一响应中的工具按返回顺序串行执行。一道题合法提交之后不执行同批剩余工具；失败锁存与取消不能被迟到提交清除。
- 工具本身的失败（命令非零退出、文件不存在）作为工具结果返回给评审，不终止评审；Sandbox 传输失败让断言 `unavailable`。

### 执行顺序

`assertions.evaluate` 分两组求值：先普通组，再 Agent Judge 组。普通断言即使登记在 Agent Judge 之后，也必须先完成；已由控制屏障求值的 entry 不重复执行。普通断言的 `.stop()` 屏障跳过 Agent Judge，不会让它提前执行。

**普通组**：受管 Judge entry（`judge`、`grade`、四个现成裁判等经受管 Provider 调用模型的 entry）之间并发求值；不受管的 Match 与作者 callback 保持既有的顺序执行语义。控制屏障照旧：屏障之前登记的 entry 全部结算后才判断屏障，屏障之后的 entry 在屏障放行前不启动。entry 的 identity、展示顺序、entryIndex、Verdict 折叠与分数分母都按登记顺序，与完成先后无关；一个 entry 的 unavailable 或 errored 是它自己的 settlement，不取消其它 entry。

**Agent Judge 组**：按会话的登记顺序划分批次。默认会话各自成一批，逐个串行执行，后面的评审能看到前面评审写入的内容。登记顺序上相邻、都声明 `concurrent: true` 的会话合成一批并发执行；批与批之间仍串行。并发调度的单位是整个会话：会话内部的 `chat`、`judge`、`grade` 仍在同一个 pi 会话里逐题处理。

- 同一批里的会话共享同一个主 Sandbox，相互之间没有先后，也不保证观察到彼此的写入；同时安装依赖、占端口、改文件都可能互相影响。只有确定不依赖彼此现场的会话才声明 `concurrent`。rubric 的不写文件要求只是模型指令，不提供隔离保证。
- 会话的 `timeoutMs` 从它取得调度位置时起算，排队等待不消耗它；Attempt 的剩余期限始终覆盖排队与执行。把一个会话拆成多个并发会话会得到多份会话期限、多份开场与重复取证，成本相应增加。
- 一个会话超时、失败或被取消只关闭它自己的模型请求与工具；控制与账本相互隔离，共享现场的文件状态不隔离。Attempt 取消时中断全部在途与排队的会话，迟到结果不能改写已封口的 measurement。

**并发上限**：普通组的受管 entry 与 Agent Judge 的并发会话都受生效 Judge Provider 的 `maxConcurrency` 约束：一个普通 entry 从开始执行到结算占一个位置，一个 Agent Judge 会话从创建到最后一道题结算占一个位置。它是单个 Attempt 内的判分调度上限，不是网关的全局配额；同时运行的 Attempt 越多，网关看到的并发越高。`maxConcurrency: 1` 等同完全串行。

评审命令与模型调用归属于该 Judge entry，不能进入被测 agent 的 history、工具计数、usage 或归因断言。
评审发生在 telemetry 收口前，trace 必须能区分评审与被测应用；时间先后不能代替归属。

### 审计、用量与读回

- 每次模型请求按 Judge 用量登记，与其它受管 Judge 共用费用、预算与取消路径。
- 一次会话的完整轨迹由它的各道评分题共享，每道题的审计引用同一份轨迹并保存自己的提交。轨迹包含评审实际收到的内容：每轮模型输出、工具调用参数、有限工具结果与截断标记、最终提交。截断前的原始文件和命令输出不属于完整轨迹承诺。`niceeval show @<locator> ae_<id>` 显示 measurement、理由与证据列表，`--full` 显示完整工具轨迹。
- 理由与证据是模型的自述，不证明引用对象存在、模型实际读到或判断正确。工具轨迹留存实际观察范围，供人复核（[T-12](../../taste.md#t-12)）。

### 不做什么

- 不提供只读模式或工具白名单配置。rubric 不是权限边界；需要限制权限时由 Sandbox 隔离配置承担，或改用确定性检查。
- 工具只得到当前主 Sandbox 的能力，不授予宿主文件或其它 Sandbox 的句柄。Provider 凭据留在宿主受管传输中，不注入 Sandbox。Sandbox 已有的挂载、网络与凭据权限仍由它的配置决定。
- 不把 Agent Judge 当作 `judge` 与 `grade` 的替代：材料已经齐全、只有 1–2 页紧凑固定材料的判据继续用普通 `turn.grade` / `t.grade`，更便宜也更稳定。也不要写「半套取证脚本 + Agent Judge」的混血写法：需要跨仓库或图谱探索时才开纯 Agent Judge，让评审自己取证，不另外维护一套 diff 或抓取脚本传入 `context`。

### 验收

- 安装后的 CLI 运行一条带 Sandbox 的 Eval：评审读取被测 agent 写的文件并提交，Assertion detail 显示 measurement、理由、证据与工具轨迹；Judge 用量出现在 `show @<locator> usage`。
- 评审写入文件后，`show @<locator> diff` 仍只显示被测 agent 的改动。
- 评审不提交、超过轮次或期限、传输失败得到 unavailable；畸形模型协议与 HTTP 400 得到 errored。非法提交可修正；合法提交后同批工具与后续请求均为零。
- direct agent 的 Eval 登记 Agent Judge：登记时报 `judge.agent-requires-sandbox`。
- 声明 State、共享 Sandbox 的 Eval Group 或 `sandboxReuse` 的配对登记 Agent Judge：规划阶段报 `judge.agent-shared-sandbox`；Agent Judge 挂 `.stop()` 登记报错；普通断言的 stop 屏障不触发 Agent Judge。
- 并发验收（本地 mock 模型，每次请求固定延迟）：4 个普通受管 Judge 的 `assertions.evaluate` 墙钟约等于一次延迟而非四次；屏障前后的结算顺序正确，`maxConcurrency: 1` 恢复串行墙钟；measurement、Verdict 与串行时逐项相同。两个 `concurrent` 会话墙钟约等于一个会话；与一个默认会话混排时，默认会话仍是批边界。一个并发会话超时只让它自己的题 unavailable，兄弟会话照常结算；Attempt 取消中断全部在途与排队任务，之后零请求、零工具调用。同一 Attempt 的 entryIndex、usage 绑定与展示顺序不随完成先后变化。
- 一个会话的 chat、judge、judge 按调用顺序在同一个 pi 会话里处理，产生两个 entry、一份共享轨迹；某道题超轮次只有它为 unavailable，后续题照常评分。同一 Attempt 两个会话按登记顺序串行，后者能读到前者写入的文件。登记在它们之后的普通归因断言先执行，结果不含评审活动。
- 使用本地 OpenAI 兼容 HTTP server 脚本化工具往返，运行真实 pi Agent 与真实 Sandbox 工具；只模拟模型服务，不伪造 pi 事件或 Sandbox 结果。不调用付费模型。
- 确定性边界验收包含预算拒绝零发送、工具截断可见、模型超限不提交、TypeSafe 零发送、取消后零追加动作，以及失败与取消请求的 Judge 用量。
- 压缩验收：本地 mock 在某轮返回 OpenAI 形式的上下文溢出错误，评审发出 pi 的摘要请求后重发，重发请求含摘要且不含被压缩的早期工具输出，评审照常提交；Judge 用量含摘要请求，`--full` 轨迹显示压缩。压缩后仍溢出时，当前与之后的题为 `unavailable`（`agent-judge-context-overflow`），之前已提交的题保留分数。
- 身份验收包含 rubric、预算、工具协议和生效模型改变后的重规划，以及未使用 Agent Judge 的既有身份不因新增默认字段漂移。格式不符的审计由 Record 准入拒绝。

## Runtime 配置

裁判 Provider 是由具名工厂构造的不透明值，拥有服务端协议、默认模型、端点、凭据声明位置与执行限制。
项目配置必须显式选择 Provider；Eval 与 Experiment 可以只换模型，也可以整体替换 Provider。
`judge`、`grade`、现成裁判、`check` 和 handle 的用法不随 Provider 改变。

### 工厂与类型

四个工厂及下列类型从 `niceeval/judge` 导出。工厂是普通函数，不使用 `new`；返回值冻结且带运行时构造凭据，
不能以普通对象、展开复制或反序列化 JSON 代替。定义时不请求网络，也不读取凭据。

```ts
declare const judgeProviderBrand: unique symbol;
interface JudgeProvider {
  readonly [judgeProviderBrand]: true;
}
type JudgeSelection = string | JudgeProvider;
type JudgeCredentials =
  | { readonly apiKey?: never; readonly apiKeyEnv?: string | readonly string[] }
  | { readonly apiKey: string; readonly apiKeyEnv?: never };
interface JudgeProviderSettings {
  readonly model: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly headersEnv?: Readonly<Record<string, string>>;
}
type ChatJudgeProviderOptions = JudgeProviderSettings & JudgeCredentials & {
  readonly maxOutputTokens?: number;
  readonly contextWindow?: number;
  readonly supportsImages?: boolean;
};
type TypesafeProviderOptions = JudgeProviderSettings & JudgeCredentials;
declare function OpenAIProvider(options: ChatJudgeProviderOptions): JudgeProvider;
declare function VercelProvider(options: ChatJudgeProviderOptions): JudgeProvider;
declare function OpenRouterProvider(options: ChatJudgeProviderOptions): JudgeProvider;
declare function TypesafeProvider(options: TypesafeProviderOptions): JudgeProvider;

interface ProjectJudgeSettings {
  readonly judgeProvider?: JudgeProvider;
}
interface EvalJudgeSettings {
  readonly judge?: JudgeSelection;
}
interface ExperimentJudgeSettings {
  readonly judge?: JudgeSelection;
}
```

品牌 symbol 不导出。Provider 只暴露品牌类型，不公开 SDK client、可修改字段或凭据值；以上三个 Settings
分别描述所在定义的 Judge 字段，不是另一个配置包装对象。`JudgeSelection` 的字符串是原样交给选定服务的模型 ID。

| 工厂 | 服务 | 默认 `baseUrl` | 默认凭据变量 |
| --- | --- | --- | --- |
| `OpenAIProvider` | OpenAI 或显式兼容网关 | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `VercelProvider` | Vercel AI Gateway | `https://ai-gateway.vercel.sh/v1` | `AI_GATEWAY_API_KEY` |
| `OpenRouterProvider` | OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `TypesafeProvider` | TypeSafe System One | `https://api.typesafe.ai/v1` | `TYPESAFE_API_KEY` |

`VercelProvider` 只表示 AI Gateway，与 Vercel Sandbox 和通用 Vercel AI SDK 模型对象无关。
三个聊天服务工厂使用受管 forced-function 请求；TypeSafe 使用 `/systemone`，不伪装成 Chat Completions。

| 选项 | 契约 | 默认 |
| --- | --- | --- |
| `model` | 必填、非空、无控制字符；模型是否可用由实际调用验证 | 无 |
| `baseUrl` | 绝对 `http(s)` URL，不含 userinfo、query 或 fragment；显式替换只影响本 Provider | 上表 |
| `apiKeyEnv` | 合法进程变量名或按优先级回退的变量名数组；与 `apiKey` 互斥 | 上表 |
| `apiKey` | 非空秘密字符串；仅在私有闭包保存，作者不得把字面秘密签入源码 | 从选定变量读取 |
| `timeoutMs` | 正安全整数，约束整条 Assertion 的 callback、请求、重试与等待 | `180_000` |
| `maxResponseBytes` | 正安全整数，最多 256 KiB；JSON parse 前的响应硬字节上限。它保护外部 Provider 响应的协议有效性并防止费用失控：答案 schema 是封闭的小对象，超长响应即协议失败，不是用户数据规模的上限 | `16_384` |
| `maxOutputTokens` | 仅聊天服务工厂接受的正安全整数，传给服务端的输出 token 上限 | `1_024` |
| `contextWindow` | 仅聊天服务工厂接受的正安全整数，所选模型可接收的最大上下文 token 数。只供 Agent Judge 与模拟用户的 pi coding agent 会话决定何时自动压缩；普通 Judge 不使用。未写时按模型名查 NiceEval 内置模型目录（与估价同一份 models.dev + LiteLLM 快照、同一套名字归一规则）；目录也没有该模型时不按阈值主动压缩，只在模型报告溢出时由 pi 压缩后重试。只有显式写出时才进入 Provider 身份，目录取得的值写入审计 | 显式值 → 内置目录 → 仅溢出时压缩 |
| `headers` | 随每次请求发送的额外 HTTP 头映射；键名大小写保留，值逐字发出并脱敏。Provider 身份只含头名，不含值；只改值时用 `--rerun` 重新执行 | 无 |
| `headersEnv` | 请求头名到合法进程变量名的映射；每次调用前读取对应变量并脱敏，不与 `headers` 重复。Provider 身份含头名与变量名，不含变量的值 | 无 |
| `maxConcurrency` | 正安全整数，最多 32；单个 Attempt 内判分调度的并发上限（见 [执行顺序](#执行顺序)）。只影响调度，不进入 Provider 或 Eval 身份；模型字符串替换继承它，整体替换 Provider 时使用新工厂的值 | `4` |

未知字段、accessor 和非法选项在构造时拒绝。TypeSafe 不接受 `maxOutputTokens`，因为它的协议没有这一限制。
若宿主进程变量存在 `CF_ACCESS_CLIENT_ID` 与 `CF_ACCESS_CLIENT_SECRET`，Provider 在未显式声明同名头时自动追加对应 Cloudflare Access 服务头；两个变量只配置其一时拒绝请求。
响应字节限制不等价于服务端生成量或费用限制。

### 模型与 Provider 替换

配置求值从 `Config.judgeProvider` 开始，依次应用 `Eval.judge` 和 `Experiment.judge`。
最高优先级的 Provider 是整份配置的起点；只应用它之后更高层的模型字符串。`undefined` 不改变选择。

| 替换值 | 结果 |
| --- | --- |
| 模型字符串 | 仅替换已选 Provider 的模型；端点、凭据声明位置和执行限制保持该 Provider 的值 |
| Provider | 整体替换服务、默认模型、端点、凭据声明位置和全部执行限制；省略选项使用新工厂自己的默认 |
| 所有层都没有 Provider | 实际 Judge 为 `unavailable`，具名原因 `judge-provider-unresolved`，零网络 |

较低层只有模型字符串时，较高层的完整 Provider 仍可生效，较低层字符串不替换它的默认模型。
普通不使用模型的 Match 不要求配置 Provider。没有按 hostname、模型前缀或已有进程 key 猜服务的规则。

```ts
import { defineConfig } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";

export default defineConfig({
  judgeProvider: OpenAIProvider({ model: "judge-model", timeoutMs: 120_000 }),
});
```

Eval 的 `judge: "another-model"` 保留该 Provider 的 120 秒期限。Eval 的
`judge: TypesafeProvider({ model: "jev-1.13.0" })` 则使用 TypeSafe 的端点、凭据和默认期限。
Experiment 的完整 Provider 可以再次整体替换这份选择；完整场景见 [裁判 A/B](use-case/experiment-ab.md)。

### 凭据与失败

CLI 沿项目现有 `.env` 加载入口投递尚未设置的进程变量，再加载项目模块；已经存在的进程变量优先。
Library 不隐式寻找 `.env`，宿主负责把凭据放进子进程变量集合或工厂 `apiKey`。Provider 只在实际调用前读取自己的凭据声明位置。
默认凭据只读上表对应的一个变量，不回落到 `NICEEVAL_JUDGE_KEY`、其他服务变量或 Vercel OIDC token。

`apiKeyEnv` 显式指定时只读该变量；`apiKey` 显式指定时不再查进程变量。Provider 私有状态中的凭据值及其摘要
不进入 identity、Record、审计、日志、对象展示或迁移指南。身份只保存 `inline` 或变量名这样的凭据选择。

没有 key 时 Judge 为 `unavailable`，原因 `judge-key-unresolved`，不发请求。系统不做独立网络预检。
HTTP 400、协议不兼容与非法响应为 `errored`；传输失败或超时为 `unavailable`；取消保持 Effect interruption。
SDK 不得另行读取默认模型、endpoint、key、设置重试或把请求正文写入日志。

### TypeSafe 的测量能力

`score` 将 rubric 作为 instructions、2 至 10 个 anchor 描述作为有序 levels。返回的测量值为
`Σ(probabilities[i] × anchors[i].measurement)`，保留非等距 anchors；不使用 confidence，也不直接归一化等级索引。
`classify` 使用 Choice 返回的类别，现成裁判仍按既有类别映射计分。`batchClassify` 在同一请求内为各项创建独立问题。

超过 10 个 anchors 或调用 `extract` 时，零网络返回 `judge-capability-unavailable` 并锁存失败。
因此 `faithfulness()` 在 TypeSafe 上为 `unavailable`；它不会改为整体估分、截断 anchors、调用辅助模型或改变评分分母。

TypeSafe 的 `rationale` 是明确以 `TypeSafe result summary (generated by NiceEval):` 开头的程序摘要，说明
返回类别或概率加权过程；它不是模型生成的推理解释。完整分布、confidence、原始响应和映射材料保留在审计中。
判分算法、Provider revision 和模型均进入身份；不同 Provider 的质量必须另以实际样本校准。

## 旧配置的迁移诊断

普通 `{ model, baseUrl, apiKeyEnv, timeoutMs, maxOutputTokens }` 配置对象不是 Provider。
配置边界识别该旧形状时拒绝相关功能，并按 [DX 迁移](../error-assistance/README.md#dx-迁移) 输出源码位置与
`judge-provider` 英文指南。迁移只替换 Provider 与模型配置，不改 rubric、材料、`.gate()` 或 `.score()`。

## 原生图片材料

图片仅作为作者选定 Judge 的可选材料，不自动登记断言或增加画面质量门槛。
从 `niceeval/judge` 导入不透明图片工厂：

```ts
declare const judgeImageBrand: unique symbol;
interface JudgeImage { readonly [judgeImageBrand]: true }
interface JudgeImageInput {
  readonly body: Uint8Array;
  readonly mediaType: "image/png" | "image/jpeg";
}
type JudgeMaterial =
  | null | boolean | number | string | JudgeImage
  | readonly JudgeMaterial[]
  | { readonly [key: string]: JudgeMaterial };
declare function judgeImage(input: JudgeImageInput): JudgeImage;
```

`judgeImage` 同步复制 bytes；之后修改原数组不会改变图像。图片值可嵌入对象或数组，
也可交给高级 Match 的四种 LLM 原语。它不是路径、远端 URL 或 base64 文本；普通 JSON
不能伪造图片能力。已有 `ctx.attach` 可继续保存原附件，Judge 独立封存同一原始 bytes，
不依赖附件 receipt、原目录或外部服务。

```ts
import { defineGrade } from "niceeval/expect";
import { judgeImage, VercelProvider } from "niceeval/judge";

const quality = defineGrade({
  rubric: "Evaluate the described behavior; use the screenshot as supplementary evidence.",
});
const provider = VercelProvider({
  model: "your-vision-and-tool-capable-model",
  supportsImages: true,
});
// Set Config.judgeProvider or Experiment.judge to this provider.
// Inside the Eval, pngBytes are already captured application bytes:
t.check({
  behavior,
  screenshot: judgeImage({ body: pngBytes, mediaType: "image/png" }),
}, quality).score(1);
```

PNG、JPEG 每张最多 4 MiB，像素数最多 16,777,216；每个 Assertion 最多 4 张、合计 8 MiB。
这些是多模态模型输入的外部限制，owner 是所选 Judge Provider 与模型；超出时在发送前显式报错。
检查签名、header 边界、正尺寸和 MIME 一致性，不声称完成全部像素解码；不隐式转码或缩放。
每次原语的实际图片 parts 也受相同数量与字节上限约束，重复引用不能绕过。
图片留存没有 Attempt 级上限，跨 Assertion 重用分别保存。

`OpenAIProvider`、`VercelProvider`、`OpenRouterProvider` 在显式
`supportsImages: true` 时将图片发送为 Chat Completions 的 `image_url` data URI parts。
默认不启用；作者负责最终模型同时支持视觉和强制工具输出。模型字符串替换继承声明，
完整 Provider 替换采用新声明。声明进入配置身份和复用指纹，不代表在线探测结果。
`TypesafeProvider` 与未启用图片的聊天 Provider 在读取凭据、构造 wire body 或发送前
返回 `judge-capability-unavailable`；不能静默丢图或改成文本评分。

审计按 chat、typed 或 images 区分请求含义，不携带格式版本。公开
`attempt.assertion.detail` 返回图片摘要与请求模板，不内嵌大图。
`attempt.assertion.image` 通过 `locator + entryId + imageId` 选择本 Assertion
的封存图片，接受字节 `offset/limit`，返回原图 metadata、区间 base64 与 `nextOffset`。
Record 搬迁后相同身份仍可读，不重新调用模型。

### 受管 pi 传输 {#managed-pi-transport}

Agent Judge 与模拟用户共用 pi 的 Provider 请求重试：最多重试 2 次，session 层请求重试关闭，避免两层叠加。
Provider 依据真实 HTTP 状态与结构化传输错误判断；连接错误、HTTP 408、409、429 与 5xx 可重试，服务端的 `x-should-retry` 覆盖默认判断。
退避使用 pi Provider 的指数退避与抖动，起始 500 ms、上限 8 秒；`Retry-After` 或 `retry-after-ms` 优先，超过 60 秒立即结束。
请求与等待共用调用者的 AbortSignal 与期限，取消或期限耗尽后不再发送。

流式响应在产生任何输出之前就以错误结束时，按可重试处理，与上面的 HTTP 失败共用同一重试次数、退避与期限。有的 OpenAI 兼容网关遇到限流时返回 HTTP 200，再在流里给出错误；此时调用方还没有消费任何部分结果，重试是幂等的。判断只看结构：流中出现第一段文本、思考或工具调用之前，是否已经以错误结束；不解析错误文字。已经产生输出之后的中途错误不自动重试，因为部分结果可能已被消费。pi 的公开会话 API 只按错误文本判断重试，无法接收结构化信号；因此 NiceEval 在 Provider 请求层实现，避免私有 API 与文本分类。
Agent Judge 对最终请求失败保留 unavailable，模拟用户保留执行错误；pi 的上下文压缩与溢出恢复仍独立工作。

每次实际 HTTP 尝试在 pi session 的 `niceeval.http` custom entry 中保存 `{ ordinal, status, retryAfterMs }`。
ordinal 从 1 递增；status 是实际 HTTP 状态或 null；retryAfterMs 是解析后的非负等待毫秒数或 null，不保存原始响应头。
失败诊断附上最后一次尝试的状态与等待值。历史记录未保存状态时保持未知，不从错误文字补造状态。
