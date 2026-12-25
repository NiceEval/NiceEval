# 结果保留 —— 架构

Run Core 拥有归档。Runner、Judge 与 Adapter 不写归档，Inspection 不解析归档文件。
[结果库](data-model.md)始终是当前版本的事实来源；归档只由已收口的 Run 派生，不能反过来修改它。

## 归档形状

每个 Run 一个目录，可以单独复制或删除：

```text
.niceeval/archive/<run-id>/
  run.json
  conversations/<attempt-id>.json.gz
```

`run.json` 是 UTF-8 JSON，键顺序固定，便于查看差异。只浏览成绩时不读取对话。下列形状穷尽全部字段：

```ts
interface ArchivedRun {
  readonly archiveVersion: 1;
  /** 写出归档的 NiceEval 版本。该版本能读取这个 Run 所在的结果库。 */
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
  /** Adapter 声明的名称。没有声明身份时省略。 */
  readonly adapter?: string;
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
  /** 解压后内容的字节数与 sha256。 */
  readonly conversation?: { readonly bytes: number; readonly sha256: string };
  /** 对话已采集，但超过大小上限而没有写入。与 conversation 互斥；两者都省略表示没有采集。 */
  readonly conversationOmitted?: "too-large";
}

interface ArchivedConversation {
  readonly coverage: "complete" | "partial";
  readonly turns: readonly {
    readonly session: string;
    readonly status: "completed" | "failed" | "waiting" | "unknown";
    readonly items: readonly ArchivedConversationItem[];
  }[];
}

type ArchivedConversationItem =
  | { readonly kind: "message"; readonly role: "user" | "assistant"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly outcome: "completed" | "rejected" | "failed" | "cancelled" | "unknown";
      readonly inputSummary: string;
      readonly outputSummary: string;
    }
  | { readonly kind: "other"; readonly type: string; readonly summary: string };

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
  /** 判分执行了 `t.skip(reason)` 时出现，不论 Verdict 由什么决定。原因已经脱敏。 */
  readonly skip?: { readonly reason: string; readonly truncated: boolean };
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

对话按次序保存全部用户与 Agent 消息，正文不裁剪。工具调用保存名称、结果与 `show` 显示的输入输出摘要，不保存完整输出。

### 大小上限

`run.json` 与每份解压后的对话各不超过 256 MiB，写入与读取使用同一上限。后续版本只能提高它。

- 对话超过上限时省略这份对话，写入 `conversationOmitted`，成绩照常归档。命令给出 `archive-conversation-too-large` 警告，列出 Attempt；Run 的归档状态仍为 `ready`。
- `run.json` 超过上限时按[写入失败](#写入失败)处理，不写出残缺的成绩。
- 读取对话时，解压到声明的 `bytes` 即停止。声明值超过上限，或实际长度与声明不同，目录无效。

归档只读取已封存的事实，脱敏规则与 Record 相同，不接触运行时原值。它不含期望值、实际值与失败正文。文件只对当前用户可读写。

## 写入时机

1. Run 收口事务提交后，Host 从已封存事实生成同目录的临时目录。
2. 重新读取并校验 `digest` 与每份对话的 sha256，再以原子改名交付。

临时目录名为 `.<run-id>~<随机>`，它不是合法 Run ID，不会被当作归档。某个 Run 的有效归档就位后，才清除它残留的临时目录；写打开时也按此清除。
此时仍在写同一归档的进程会失败，但能看到目标已经有效。
两个进程同时补写时，后完成的一方发现目标已是有效归档，即视为成功。

`run recover` 与 `run import` 使 Run 进入终态后执行相同步骤。
新的引用 Run 只写自己的目录，不改写 origin Run 的归档。

## 删除

`run delete` 在事务提交后先删除 `run.json`，再删除目录中的其余文件与该 Run 残留的临时目录，因为其中可能有对话。没有 `run.json` 的目录不是归档，不会被载入。

结果库的删除标记始终优先于归档目录，有标记的 Run 不载入。清理被中断或失败时，残留目录由下列任一动作清除：

- 下一次写打开结果库；
- 对同一 Run ID 再次执行 `run delete`；
- `run upgrade` 改名旧库之前。

`run delete` 自己清理失败时以 `run-archive-delete-failed` 报告，其它写命令重试失败时只发出同名警告。
如果用户在清理完成前手工移走结果库，删除标记也随之离开，残留的归档会重新载入。错误消息说明这一后果。

## 写入失败

归档在 Run 收口之后写入，因此写入失败时：

- Run 保持已提交的终态，Verdict、Score 与 binding 不变，结果照常可读、可沿用；
- 命令的退出码不变，仍只由本次结果决定；
- stderr 与 `--json` 给出 `archive-pending` 警告，列出 Run ID 与文件系统错误；
- `run list` 标注 `archive pending`，直到补写成功。

每次写打开结果库时，Host 检查全部终态 Run，为缺少 `run.json` 或其 `digest` 不符的归档重新生成目录，并[清理已删除 Run 的目录](#删除)。
收口后、改名前终止的进程也由这条路径补写。补写再次失败时重复警告，不阻止本次命令。

写打开不检查对话文件，也不比较归档与结果库的内容，避免每条写命令的开销随对话总量增长。
因此用户删除的对话不会被重新写出。对话在载入时才完整校验。

补写需要能读取该结果库的版本。换用不同格式的版本后，未写成的归档不能再补写，所以警告要求在升级前处理。

## 版本规则

`archiveVersion` 是归档唯一的版本号，也是 NiceEval 唯一承诺跨版本读取的持久格式。

- 新增信息只增加可选字段。reader 忽略不认识的字段，但仍把它们计入 `digest`。
- 不删除字段，不改变已有字段的单位、取值含义或缺失含义。新的含义使用新字段名。
- 枚举出现新值时增加 `archiveVersion`。后续版本继续读取全部已发布的版本。
- 不改写旧文件，不逐级迁移。每个归档版本直接转换为当前结果库的行。

每个正式版本写出的样例保存在仓库中，并由后续版本持续读取。样例只追加，不重新生成。

## 读取优先级

| 结果库 | 读取来源 |
| --- | --- |
| 格式相符 | 只读结果库。归档不参与合并、比较或沿用 |
| 格式不符，且不早于 `niceeval.record.4` | 只读命令读归档；写命令拒绝，直到完成升级 |
| 早于 `niceeval.record.4` | 读写都拒绝，提示重跑，不读归档 |
| 不存在 | 只读命令读归档；写命令建立新库并载入归档 |
| 损坏 | 拒绝，不改读归档，避免隐藏损坏 |

同一 Run 同时存在于两处时，格式相符的结果库始终优先。两者内容不同也不报告冲突；归档自身校验通过时不重写。
归档中有而结果库中既没有该 Run、也没有其删除标记时，目录保留原样，只在下一次载入时进入结果库。

## 载入

三种情形使用同一条载入路径：只读命令、`run upgrade`，以及结果库不存在时的写命令。

- 写命令与 `run upgrade` 在建立新库的同一事务中载入全部归档。事务回滚时新库不存在，下次重新载入。
- 结果库存在但格式不符时，先读取它的删除标记，排除已删除的 Run。
- 只读命令载入私有临时库，结束后删除，不在项目中创建文件。

Run 按 `createdRevision`、`startedAt`、`runId` 排序，并取得新的 revision。发布时钟从全部归档 revision 的最大值之后开始。
因此同一结果库写出的 Run 保持原有先后，新 Run 总是更晚，来自多台机器的归档也不会冲突。

载入的 Run 标记来源为 `archive`，归档的原始字节保存为 Run 附件 `niceeval.archived-run`，对话也在其中。
它没有 Invocation Session，也不要求执行时必有的 Attempt 与判分附件；封口摘要按已载入的行计算。重写它的归档时使用这些字节。
Inspection 直接采用归档中的 Verdict、Score 与对话，不重新折叠。读取归档没有保存的 family 得到 `not-archived`，不显示成“没有发生”。

摘要不符、版本不认识或引用的归档不存在时，该目录无效。只缺少对话文件时目录仍有效，对话为 `not-archived`；对话存在而摘要不符时目录无效。
因过大而省略的对话也是 `not-archived`；原执行没有采集的对话是 `not-recorded`。

Run 目录、`run.json`、`conversations` 或对话文件是符号链接、FIFO 等非普通目录或文件时，该目录无效，不跟随也不打开。
名称不是合法 Run ID 的条目不属于归档，载入时忽略。
写命令报告全部无效目录并零写入。只读命令排除无效 Run 及引用它的 Run，并逐项说明。

## `run upgrade`

`run upgrade` 只读取旧库的格式标记与删除标记，不读取其它表，也不修改它的字节。

1. 确认旧库格式不早于 `niceeval.record.4`，也不比当前格式新。
   再确认它没有非空 WAL 或 journal，并取得旧库的 SQLite 独占锁；取不到说明仍有进程打开它，返回 `store-in-use`。
   同时确认目标文件名未被占用，且除已删除的 Run 外至少有一个有效归档。
2. 在临时位置建立新库，载入归档并验证。
3. 删除已删除 Run 的残留归档。任一目录删不掉时停止，不改名。
4. 持锁删除空的 `record.sqlite-wal` 与 `record.sqlite-shm`，把旧库改名为 `record-<旧格式号>.sqlite`。
5. 仍持锁，用硬链接让新库以 `record.sqlite` 就位，再删除它的临时名。
6. 继续持锁 6 秒后释放。

SQLite 按打开时的文件名寻找 WAL。改名前打开旧库的连接若在新库就位后才读写，会把旧库的页写进新库，完整性检查也发现不了。
NiceEval 连接的忙等待上限是 5 秒，所以锁要跨过两次文件名变更，并比这个上限更长。等待中的连接得到 `database is locked`，两份库都不受影响。

- 持锁期间，本进程不能再次打开并关闭旧库文件，包括为了计算摘要。POSIX 文件锁会随任一描述符关闭而失效。
- 等待期间收到中断信号时，命令等到期满才退出。
- 改名前先确认所在文件系统支持硬链接；不支持时返回 `upgrade-link-unsupported`，不改变任何文件。
- 第 5 步发现 `record.sqlite` 已由其它进程建立时返回 `store-in-use`，不覆盖它。旧库保留新名，消息列出两个文件。

剩余风险是连接打开旧库后，超过 6 秒才第一次读写，或升级进程在第 5 步之后被强制终止。NiceEval 打开结果库后立即读取，不会造成前一种。
`--dry` 只在检查时短暂取得锁，不等待。

旧库的内容始终不变。第 4 步与第 5 步之间终止时结果库不存在，下一条写命令从归档建立同样的新库。旧库不会被自动删除。

## 沿用

载入的 Attempt 满足现有质量与时长条件，且执行身份和判分身份都与当前目标相同，就可以沿用。
身份不同时仍可查看和比较，但当前位置需要重跑。计划用归档中的 `identityManifest` 说明哪一项改变。

载入的 Attempt 没有交互记录，不能重判；计划以 `recording-incomplete` 说明。
需要原始源码才能重新证明的显式采用结果不能沿用，按普通缺口处理。
载入的 Run 不能由 `run export` 导出，因为它没有完整证据。
