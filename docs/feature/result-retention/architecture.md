# 结果保留 —— 架构

Run Core 拥有归档。Runner、Judge 与 Adapter 不写归档，Inspection 不解析归档文件。
[结果库](data-model.md)始终是当前版本的事实来源；归档只由已收口的 Run 派生，不能反过来修改它。

## 归档形状

每个 Run 一个 UTF-8 JSON 文件 `.niceeval/archive/<run-id>.json`，键顺序固定。文件可以单独复制或删除。
下列形状穷尽全部字段：

```ts
interface ArchivedRun {
  readonly archiveVersion: 1;
  readonly niceevalVersion: string;
  readonly runId: string;
  readonly invocationId: string;
  readonly experimentId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly state: "completed" | "interrupted" | "failed";
  readonly createdRevision: number;
  readonly closeRevision: number;
  readonly conditions: ArchivedConditions;
  readonly evals: readonly ArchivedEval[];
  readonly slots: readonly ArchivedSlot[];
  readonly attempts: readonly ArchivedAttempt[]; // 仅本 Run 执行的 Attempt
  readonly gradings: readonly ArchivedGrading[]; // 仅本 Run 发布的判分
  /** 其余全部字段的规范 JSON 的 sha256。 */
  readonly digest: string;
}

interface ArchivedConditions {
  readonly displayName?: string;
  readonly labels: Readonly<Record<string, JsonValue>>;
  readonly adapter: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly flags: Readonly<Record<string, JsonValue>>;
}

interface ArchivedEval {
  readonly evalId: string;
  readonly evaluationKind: "pass" | "score";
  /** 与 niceeval.identity-manifests 的对应条目相同。 */
  readonly identityManifest: JsonValue;
}

interface ArchivedSlot {
  readonly slotId: string;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly executionIdentityDigest: string;
  readonly gradingIdentityDigest: string;
  readonly result:
    | {
        readonly action: "executed" | "regraded" | "carried" | "accepted";
        readonly originRunId: string;
        readonly attemptId: string;
        readonly gradingId: string;
        readonly revision: number;
      }
    | { readonly absenceReason: string };
}

interface ArchivedAttempt {
  readonly attemptId: string;
  readonly locator: string;
  readonly slotId: string;
  readonly outcome: "completed" | "errored" | "cancelled" | "interrupted";
  /** 时长不能证明时为 null，该 Attempt 不能沿用。 */
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costs: readonly ArchivedCost[];
  readonly costComplete: boolean;
}

interface ArchivedCost {
  readonly currency: string;
  readonly amount: number;
  readonly basis: "reported" | "estimated";
}

interface ArchivedGrading {
  readonly gradingId: string;
  readonly originRunId: string;
  readonly attemptId: string;
  readonly cause: "executed" | "replayed" | "judge-only";
  readonly baseGradingId?: string;
  readonly verdict: "passed" | "failed" | "scored" | "errored" | "skipped";
  readonly score?: number;
  readonly rawScore?: number;
  readonly zeroedByGate?: boolean;
  readonly judgeCosts: readonly ArchivedCost[];
  readonly judgeCostComplete: boolean;
  readonly assertions: readonly ArchivedAssertion[];
}

interface ArchivedAssertion {
  readonly entryId: string;
  readonly label: string;
  readonly result: "passed" | "failed" | "measured" | "unavailable" | "errored";
  readonly measurement?: number;
  readonly points?: number;
  readonly gate: boolean;
}
```

Verdict 与 Score 是写出该 Run 的版本折叠后的结论。读取时直接采用，不用新规则重新折叠。
引用自其它 Run 的 Attempt 与判分只保存 ID，内容在 origin Run 的归档中。

归档只读取已封存并脱敏的事实，不接触运行时原值。它不含期望值、实际值、失败正文和对话。文件只对当前用户可读写。

## 写入时机

1. Run 收口事务提交后，Host 从已封存事实生成同目录临时文件。
2. 重新读取并校验 `digest`，再以原子改名交付。

`run recover` 与 `run import` 使 Run 进入终态后执行相同步骤。`run delete` 在事务提交后删除对应文件。
新的引用 Run 只写自己的文件，不改写 origin Run 的归档。

归档失败不改变 Run、Verdict 或退出码，命令报告 `archive-pending` 警告。
每次写打开结果库时，Host 为缺少归档的终态 Run 补写文件，并删除已有删除标记的 Run 的文件。崩溃也由这条路径收敛。

## 版本规则

`archiveVersion` 是归档唯一的版本号，也是 NiceEval 唯一承诺跨版本读取的持久格式。

- 新增信息只增加可选字段。reader 忽略不认识的字段，但仍把它们计入 `digest`。
- 不删除字段，不改变已有字段的单位、取值含义或缺失含义。新的含义使用新字段名。
- 枚举出现新值时增加 `archiveVersion`。后续版本继续读取全部已发布的版本。
- 不改写旧文件，不逐级迁移。每个归档版本直接转换为当前结果库的行。

每个正式版本写出的样例保存在仓库中，并由后续版本持续读取。样例只追加，不重新生成。

## 载入

只在 `record.sqlite` 不存在时载入归档。结果库存在时只读结果库，因此同一 Run 不会出现两次。

- 写命令在建立新库的同一事务中载入全部归档。事务回滚时新库不存在，下次重新载入。
- 只读命令载入私有临时库，结束后删除，不在项目中创建文件。

载入保留原有 revision，发布时钟从其中最大值继续。因此最近 Run 的选择与旧库一致，多次升级后仍然有序。
载入的 Run 标记来源为 `archive`，结论保存为判分的 `niceeval.archived-result` 附件。Inspection 用它代替 Verdict 折叠。
读取其它 family 得到 `not-archived`，不显示成“没有发生”。

摘要不符、版本不认识、revision 重复或引用的归档不存在时，该文件无效。
写命令报告全部无效文件并零写入。只读命令排除无效 Run 及引用它的 Run，并逐项说明。

## 沿用

载入的 Attempt 满足现有质量与时长条件，且执行身份和判分身份都与当前目标相同，就可以沿用。
身份不同时仍可查看和比较，但当前位置需要重跑。计划用归档中的 `identityManifest` 说明哪一项改变。

载入的 Attempt 没有交互记录，不能重判；计划以 `recording-incomplete` 说明。
需要原始源码才能重新证明的显式采用结果不能沿用，按普通缺口处理。
载入的 Run 不能由 `run export` 导出，因为它没有完整证据。
