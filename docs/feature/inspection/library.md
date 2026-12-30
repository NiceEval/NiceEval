# Inspection Library

在 Node.js 中，用 `niceeval/inspection/host` 的 `withInspectionQuery` 从 Record 读取固定 Inspection operation。
协议的 Schema、请求解码与结果类型由 `niceeval/inspection` 提供，浏览器也可使用该协议入口。

## 单个读取作用域

```ts
import type { InspectionQuery } from "niceeval/inspection";

declare function withInspectionQuery<A>(
  input: { readonly cwd?: string; readonly recordPath?: string; readonly recordBytes?: Uint8Array },
  read: (query: InspectionQuery) => A | Promise<A>,
): Promise<A>;
```

`cwd` 指向项目目录，省略时默认 `process.cwd()`。省略 `recordPath` 与 `recordBytes` 时读取项目 Record。
传入 `recordPath` 时按 CLI `--record` 的规则读取外部 Record；传入 `recordBytes` 时在受管 `0o700` 临时目录中读取便携 Record 字节，作用域结束自动清理。
`recordPath` 与 `recordBytes` 互斥，同时传入会直接拒绝。
查询对象通过 `inspect(operation)` 执行固定 operation，返回对应的成功 document。失败时 Promise 拒绝。

一次调用固定一个 `PublicationCutoff`。Host 在回调返回或失败后释放 reader。
回调必须等待自己发起的查询完成。作用域外调用已取得的 query 会拒绝。
每次调用拥有独立 reader，当前项目目标仍通过 CLI 或 View 读取。

## Attempt 安装事实 {#attempt-install-facts}

`query.inspect({ kind: "attempt.get", locator })` 在结果的 `attempt.agentInstall` 字段返回已封存的 Agent 安装事实。
其身份由 Agent 名、精确版本和安装修订组成。修复成功时，`probeMissReason` 说明为何需要修复。
`repairFailureReason` 适用于就地修复失败后重装成功的情况，即使该原因与 `probeMissReason` 相同也保留。

```ts
type AgentIdentity = { readonly agent: string; readonly version: string; readonly revision: string };
type AgentInstallFact =
  | { readonly outcome: "hit"; readonly identity: AgentIdentity }
  | { readonly outcome: "repaired"; readonly identity: AgentIdentity; readonly probeMissReason: string }
  | {
      readonly outcome: "installed";
      readonly identity: AgentIdentity;
      readonly probeMissReason: string;
      readonly repairFailureReason?: string;
    };
type AgentInstallRead =
  | { readonly state: "available"; readonly value: readonly AgentInstallFact[] }
  | { readonly state: "unavailable"; readonly reason: "not-recorded" | "invalid" };
```

`not-recorded` 表示 Record 缺少该 attachment。无法解码已保存的 attachment 时返回 `invalid`。
封存规则见 [Attempt 安装事实](../adapters/architecture/agent-install.md#attempt-install-facts)。

## 选择记录

`query.inspect` 的 `run.list`、`overview.get`、`experiment.get` 和 `experiments.assertions` 默认按每个 Experiment 最新一次 Run 读取。
显式传入 `includeHistory: true` 时，列表返回全部 Run，汇总按位置合并所选历史计划。
`overview.get` 的非空 `runIds` 始终只选择指定的 Run。精确 Run 与 Attempt 仍可直接读取。

`project.get` 默认只返回当前声明对应的可用成绩与缺口。传入 `includeHistory: true` 后附带旧位置和缺口的历史参照，当前指标保持不变。

## 续读

Library 与 `show --json` 使用相同的 operation 和 continuation。
在 source、cutoff 和请求一致时，可把 CLI 返回的 token 交给 Library，也可将 Library 的 token 交给 CLI。
将每页 token 原样放入下一次 `inspect` 请求。遇到 `restart-required` 时，从第一页重新开始。

工具命令预览超限时，`argv.evidenceId` 指向已封存的逻辑 argv。较长的 tool-call 详情也在 `command.content` 返回该证据身份与长度。
用 `attempt.trace.detail` 的 `execution-evidence` selector 读取这个身份。下一页的 `offset` 使用上一页的 `nextOffset`。
将各页 `base64` 解码并按顺序拼接后，再按 UTF-8 JSON 解码 executable、args 与归一方式。

```ts
import { withInspectionQuery } from "niceeval/inspection/host";

const runIds = await withInspectionQuery({ cwd: process.cwd() }, async (query) => {
  const ids: string[] = [];
  let continuation: string | undefined;
  do {
    const page = await query.inspect({
      kind: "run.list",
      ...(continuation === undefined ? {} : { continuation }),
    });
    ids.push(...page.runs.map(({ runId }) => runId));
    continuation = page.continuation;
  } while (continuation !== undefined);
  return ids;
});
```

## 高层只读读取与公开脱敏 {#high-level-reader}

外部站点与 CI 脚本通过 `niceeval/inspection/host` 的 `withInspectionReader` 在同一 `PublicationCutoff` 读取 Run 摘要、Experiment 快照、Eval 展示信息与 Attempt 详情。
端到端发布与消费流程见 [导出可移植 Record 并构建公开 Benchmark 站点](use-case/publish-benchmark-site.md)；导出脱敏可移植文件见 [Run CLI · 导出可移植 Record](../run/cli.md#run-export)。

```ts
import { withInspectionReader, collectEnvRedactionSecrets } from "niceeval/inspection/host";

const runs = await withInspectionReader(
  {
    cwd: process.cwd(),
    recordPath: ".niceeval/published.sqlite",
    redaction: { secrets: collectEnvRedactionSecrets({ envFile: ".env" }) },
  },
  async (reader) => {
    const list = await reader.listRuns({ experimentPrefix: "skill-ab" });
    const snapshot = await reader.readExperimentSnapshot("skill-ab/codex-astra-with-skill");
    const history = await reader.readExperimentSnapshot("skill-ab/codex-astra-with-skill", {
      includeHistory: true,
      historyBoundary: "execution-context",
    });
    return { list, snapshot, history };
  },
);
```

### 默认读取范围与历史边界

同一个 Experiment 重跑后，`listRuns()` 默认只列出最新一次 Run。
按 `startedAt` 选择，时间相同再按 `runId` 排序确定唯一结果。
先选择最新 Run，再应用状态、标签和 ID 等筛选；最新 Run 不匹配时，旧 Run 不能补位。
例如最新 Run 处于 `active` 时，`listRuns({ states: ["completed", "interrupted", "failed"] })` 会跳过该 Experiment。
需要列出匹配的全部历史 Run 时，显式传入 `listRuns({ includeHistory: true })`。

`readExperimentSnapshot(experimentId, options?)` 默认（`includeHistory: false`）只使用该 Experiment 最新一次 Run 的计划、展示信息和已发布结果。
删题、拆题、减少尝试次数或局部重跑部分题目后，旧位置不进入默认快照，缺失位置也不从旧 Run 补分。
本次沿用的 Attempt 仍保留 `originRunId` 和 `locator`；导出文件为还原这些引用附带的 Run 不会因此再次上榜。
因此发布前执行一次完整缓存复用运行，即可让默认快照包含全部活跃 Eval 并自然排除退役 Eval。

需要跨 Run 按位置汇总历史时，通过 `InspectionExperimentSnapshotOptions` 显式配置：

```ts
interface InspectionExperimentSnapshotOptions {
  readonly includeHistory?: boolean;
  readonly historyBoundary?: "execution-context" | "none";
  readonly states?: readonly string[];
}
```

- `includeHistory`：默认为 `false`；设为 `true` 时按 `evalId + attemptOrdinal` 从新到旧合并符合条件的历史 Run。
- `historyBoundary`：仅在 `includeHistory: true` 时生效，默认为 `"execution-context"`。只合并与基准 Run 具有相同 `adapter`（`name`、`contract`、`behaviorRevision`）、`model`、`reasoningEffort`、`models` 与 `flags`（如 `candidateVersion`）的历史 Run，排除随 Eval 变化的 `plugins`。
  缺少已封存执行上下文的 Run（例如零发布 Attempt，`context` 缺席）不跨 Run 合并。
  这样可避免局部重跑或版本升级后将旧版本成绩混入新版本分数；确需无约束合并时显式传入 `"none"`。
- `states`：可选，在选出基准 Run 与历史候选前先按 Run 状态过滤（例如 `["completed", "interrupted", "failed"]`）。

启用 `includeHistory: true` 且执行上下文未变化时，兼容历史 Run 中已退役的 Eval 仍会出现在合并结果中。
Record 只能证明已记录的计划；读取可移植文件不加载项目代码，无法发现导出后尚未运行的源码改动。
核对本地项目的最新声明与可沿用结果使用 [当前项目结果](cli.md)，由 `project.get` 判断。

### 读取方法

- `listRuns(filter?)`：按 `experimentPrefix`、`experimentIds`、`runIds`、`labels` 或 `states` 筛选 Run，返回 `InspectionRunHeader[]`。
  每项包含模型、`flags`、`labels`、覆盖度、Verdict 计数、分数（含 `rawEarned` 与 `zeroedByGateCount`）、费用、Token 用量、总耗时、`planDigest` 与聚合 `timingBreakdown`。
- `readExperimentSnapshot(experimentId, options?)`：返回 `InspectionExperimentSnapshot`，包含 `planDigest`、聚合 `timingBreakdown`，各 Eval 的 `title`、`domain`、`description`、`tags`、`definitionDigest`，以及各单元格的 `originRunId`、`@locator`、`firstUserPrompt`、`timingBreakdown`、`assertionSummary` 与 `diffFileCount`。
- `readRunSnapshot(runId)`：按明确指定的 ID 读取一次 Run（包括历史 Run），返回该次封存的 Eval 展示信息（含 `title`、`domain`）、`planDigest`、聚合 `timingBreakdown` 与全部单元格明细（含首轮用户题面 `firstUserPrompt`）。
- `readAttemptDetail(locator, options?)`：汇总 `attempt.get`、`attempt.assertions`（展平 `rationale`、`citations` 与 `observedSummary`）、有界 `trace`、`timing`（含 `sequence` 与 `timingBreakdown`）、有界 `diff`、`diagnostics`、`notes` 与 `agentInstall`。
  `tool-result` 项保留 `toolOccurrenceId` 以与 `tool-call` 配对；选项支持 `maxToolPreviewChars` 控制工具预览上限，以及 `expandTruncatedTrace: true` 自动按 `attempt.trace.detail` 展开截断的轨迹项。
- `query.inspect(operation)`：在配置 `redaction` 时同样经由公开脱敏与 fail-closed 密钥校验，不绕过读取器的脱敏策略。

`withInspectionReader` 同样接受可选 `cwd` 与 `recordBytes?: Uint8Array`（与 `recordPath` 互斥），可在不手写临时文件的情况下读取内存中的便携 Record。

快照中的 `evals[evalId].definitionDigest` 供跨 Experiment 核对同名题目。它摘要封存的 Eval 源码、依赖、受管数据和评分算法，排除 `experiments/` 下的实验声明及模型配置。缺少可读的身份清单时返回 `null`。
`planDigest` 按排序后的单元格计划、各题 `definitionDigest` 与 `scoreMax` 计算 SHA-256，任一题缺少 `definitionDigest` 时返回 `null`。这个摘要不能替代执行前的复用判定。

### 编程导出与便携交换包 {#programmatic-export-and-bundle}

`niceeval/inspection/host` 同时导出 Node 编程导出与项目发现函数，供外部报告站、接收服务与 CI 脚本使用，无需派生 CLI 子进程：

- `exportRecord(options)`：按 `runIds` 或 `experimentPrefixes` 导出单文件便携 Record（支持 `public`、`envFile`、`overwrite`），返回 `{ runIds, experimentIds }`。
- `exportRecordBytes(options)`：经 `0o700` 临时目录导出并返回 `{ bytes, runIds, experimentIds }`，完成后自动清理临时目录。
- `exportInspectionBundle(options)`：读取匹配 Run 及其已发布 Attempt 详情，组装独立于 SQLite 格式的 `InspectionBundleV1` 快照。
- `exportPublicBundle(options)`：剥离内部 `@locator`、诊断、安装事实与非公开轨迹项，统一脱敏并执行 `assertPublicTextSafe` fail-closed 校验后输出 `PublicInspectionBundleV1`。
- `discoverProjectEvals(options?)`：按 `evalId` 排序静态发现项目的 Eval 元数据（支持 `prefix` 与 `tag` 过滤），不执行 `test()` 也不启动 Sandbox。

### 跨运行时分析、时间拆解、交换包与脱敏 {#browser-neutral-utilities}

配置 `redaction` 后，读取器在结果越过 SDK 边界前自动脱敏凭据模式、宿主机用户路径与显式密钥，并执行 fail-closed 泄漏检查；检测到任何未脱敏密钥时抛出 `PublicRedactionError`（`code: "unredacted-secret-detected"`）。
`redactPublicText` 与 `redactPublicValue` 覆盖 PEM 私钥、`Bearer` / `Basic` 认证头、`Cookie` / `Set-Cookie`、URI userinfo、常见 API Token 与 JWT、大小写无关的凭据键值与参数，以及 Unix 和 Windows 用户目录路径，并支持通过 `placeholder` 统一替换占位符。
`assertPublicTextSafe` 在显式密钥校验之外，额外对残留凭据模式、宿主机路径与自定义禁用模式执行 fail-closed 检查，命中时抛出 `PublicLeakError`。

跨运行时入口 `niceeval/inspection` 不依赖 Node.js，除协议 Schema、脱敏函数与全部读取器返回类型外，还导出以下纯函数与 Schema：

- **耗时拆解与工具配对**：`summarizeAttemptTimingBreakdown`、`aggregateTimingBreakdowns`、`parseShellToolCall` 与 `pairToolCalls`。
- **公开投影与时间线清洗**：`projectPublicAttempt`、`projectPublicTiming`、`publicAttemptKey`、`PUBLIC_BUNDLE_SCHEMA_VERSION`（`"niceeval.public-bundle/v1"`）及 `PublicTraceEvent`。
  `projectPublicAttempt` 默认投影公开消息、配对工具调用，以及脱敏后的 `skill-load` 与 `compaction` 轨迹事件（`events`，无事件时省略）；`context-injection` 与 `notes`、`diff` 均按需通过 `includeContextInjections`、`includeNotes`、`includeDiff` 显式开启。
- **可比性与稳定性分析**：`hasCompleteRunResults`、`areRunsComparable`、`selectCurrentComparableRuns`、`inferRunTrack`、`selectFreshCells` 与 `summarizeRunStability`。
- **SQLite 无关的便携交换包**：`INSPECTION_BUNDLE_SCHEMA_VERSION`（`"niceeval.inspection-bundle/v1"`）、`InspectionBundleV1Schema`、`encodeInspectionBundle`、`decodeInspectionBundle`、`InspectionBundleDecodeError` 与纯内存只读读取器 `createBundleInspectionReader`。
