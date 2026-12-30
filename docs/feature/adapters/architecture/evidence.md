# 断言证据与完整性

作用域断言只消费 `Turn`、标准事件及其派生事实。
Adapter 不实现断言，但其数据出处决定判定能否成立。

| 证据 | 支撑的判定 | 缺失风险 |
|---|---|---|
| 真实 Turn status | `succeeded()`、`t.check(turn.status, equals("waiting"))` | 恒 completed 会静默假通过 |
| assistant message | `t.check(turn.reply, includes(...) / pattern(...))` | 正断言失败 |
| Turn data | `t.check(turn.data, equals(...) / matches(...))` | 正断言失败 |
| 完整 action 生命周期 | 工具正负断言、顺序、失败 | 未声明缺口时负断言假通过；声明后记 unavailable |
| skill.loaded | `loadedSkill(...)` / `notLoadedSkill(...)` / `eventMatch("skill.loaded", ...)` | 未声明缺口时 `notLoadedSkill` 假通过；声明后记 unavailable |
| 完整事件流 | `event(eventMatch(...))` / `notEvent(eventMatch(...))` / receiver 上的 `eventOrder`（覆盖 `message`、`operation.started`、`operation.finished`、`skill.loaded`、`context.injected`、`compaction`、`subagent`、`input.requested`、`error`） | 未声明缺口时 notEvent 假通过；声明后记 unavailable |
| usage 与 Runner estimate | token / cost 上限 | 缺少所需 Usage 或无法形成 cost estimate 时记 unavailable；绝不按零聚合 |

## 完整性不变量

正断言在数据缺失时通常失败；负断言与上限断言在空流或半空流上可能成立。
因此漏掉部分事件比完全没有事件更危险。

官方 SDK 完整事件流、完整 steps/output 和经过生命周期 fixture 验证的 transcript 可以形成完整性证据。
最终自然语言、只采成功事件的埋点、内容可脱敏的 OTel span，以及未涵盖并发/失败的手写映射不能单独证明完整。

Adapter 无法完整采集时必须用下面的 evidence coverage 声明说出来，不能用空数组表达“确认没有发生”。
OTel 始终属于时间轨，不补写行为事件。

## 完整性声明（EvidenceCoverage）

完整性不是口头承诺，是随数据走的声明：

```ts
type EvidenceCoverageStatus = "complete" | "partial" | "unavailable";

type EvidenceCoverageEntry =
  | { readonly status: "complete"; readonly reason?: never }
  | {
      readonly status: Exclude<EvidenceCoverageStatus, "complete">;
      readonly reason: string;
    };

interface EvidenceCoverage {
  /** 完整事件流（event / notEvent / order 的依据）。 */
  readonly events: EvidenceCoverageEntry;
  /** action 生命周期（工具正负断言、顺序、失败的依据）。 */
  readonly actions: EvidenceCoverageEntry;
  /** assistant / user message（turn.reply / session.reply 的值 Match 与 eventMatch(message) 的依据）。 */
  readonly messages: EvidenceCoverageEntry;
  /** usage（token / cost 上限断言的依据）。 */
  readonly usage: EvidenceCoverageEntry;
  /** Turn status 的真实性（succeeded 与显式 equals("waiting") 比较的依据）——恒 completed 的映射必须声明非 complete。 */
  readonly status: EvidenceCoverageEntry;
  /** Turn.data（equals / matches 值 Match 的依据）。 */
  readonly data: EvidenceCoverageEntry;
}

type TurnEvidenceCoverage = Partial<EvidenceCoverage>;
```

声明分两层：

- **Agent 级默认**：`defineAgent` / `defineSandboxAgent` 的 `evidenceCoverage` 声明该 Adapter 的常态完整性。省略时只有 `messages` 与 `status` 为 complete，其余通道为 unavailable，原因写明 Agent 没有声明。
  一旦声明就写全六个通道，为 partial 与 unavailable 写原因；官方 SDK 适配器可以用全通道 complete 的 `completeEvidenceCoverage` 常量。
- **Turn 级降级**：`Turn.evidenceCoverage?: TurnEvidenceCoverage` 只列本轮相对 Agent 默认值的降级（这一轮流断了、这一轮拿不到 usage）。省略整个字段表示本轮沿用 Agent 声明；省略其中某个通道表示该通道沿用，不能升格。
- attempt 级聚合取各 turn 的最差值（unavailable < partial < complete），随判定提交进 Record 的必填 `evidenceCoverage` 事实（见 [Record](../../run/architecture/README.md)），报告据此展示证据完整性。

默认值只承诺一次成功的 `send` 必然提供的事实，所以省略不会让看不见的工具调用、事件或用量被当成没有发生。声明不启用任何功能；声明里漏写通道会在 Agent 构造期报错。

消费规则单点定义在 [Severity 与 Verdict](../../verdict/architecture.md)，核心是**三值逻辑对正负断言都成立**：

- 正断言在非 complete 通道上**找到匹配即通过**（证据存在就是证据）；**没找到记 `unavailable`**，不判失败——「没采到」不能算成「Agent 没做」。
  complete 通道上没找到才是失败。
- 负断言与上限断言在所需通道非 complete 时一律 `unavailable`——空流证明不了「没发生」，缺 usage 不能按零聚合。

`maxCost` 还要求 Runner 已从 Config/runtime price table 形成 `estimatedCostUSD`。无法形成 estimate 时，`maxCost` 是
`unavailable`，不能把缺失当作 `0`，也不能改用 `Usage.costUSD`。相反，显式零费率实际算得的 `estimatedCostUSD: 0` 是存在的
estimate，按正常上限规则求值。

CI 因此拿到「证据链断了」和「agent 答错了」两个不同信号。

## Command projection

每笔 tool `operation.started` 都由 Adapter 在协议边界分类为 command 或 not-command。
原生协议直接提供单一 invocation 的 structured argv 时，Adapter 从 `niceeval/adapter` 调用同一个构造器：

```ts
import { commandProjection } from "niceeval/adapter";

const command = commandProjection({
  state: "available",
  executable: "pnpm",
  args: ["exec", "niceeval", "show", "weather"],
});
```

`commandProjection()` 保留 original tokens，并调用公开的 `normalizeLogicalCommand()` 生成 `logical-command/v1` 投影。
上例的 logical executable 是 `niceeval`，args 是 `["show", "weather"]`，因此能给 `commandMatch("niceeval", { argsStart: ["show"] })` 提供 definite-positive 证据。

协议只交付单条 shell 文本时，Adapter 在协议边界调用 `projectShellCommand(rawCommand)`：仅当输入可无歧义解析为单条静态 POSIX 命令（最多解包一层精确 shell wrapper，如 `/bin/bash -lc '...'` 或 `sh -c '...'`）时，才经 `commandProjection()` 产出 `available` 投影。
凡包含管道、逻辑连接、重定向、多行、环境变量赋值前缀、变量或命令替换、通配符或 `eval` 等复合或动态语法，一律失败闭合为 `opaque("compound-shell")` 或 `opaque("dynamic-shell")`。
内容已截断或脱敏时使用 `opaqueCommandProjection("truncated" | "redacted")`。
能确认这笔 tool operation 不是 command 时使用 `notCommandProjection()`。
不能确认分类时必须降低 actions coverage；core 不从 tool name、input 或 shell text 补造 command。

## 状态不变量

Turn completed 表示一轮正常结束，不表示每个工具成功；Turn failed 表示协议已经完整结束并给出可信、可评分的任务失败；waiting 表示停在结构化输入请求。进程异常、transport 中断与无法确认终态属于 `SendFailure`，不伪造成 Turn。
Action rejected 是人或策略拒绝，不能计作工具故障。
