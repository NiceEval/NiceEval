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
  /** Adapter 声明的身份。没有声明身份时省略。 */
  readonly adapter?: {
    readonly name: string;
    readonly contract: string;
    /** 省略表示作者没有声明行为版本。 */
    readonly behaviorRevision?: string;
  };
  /** 各应用模型角色选定的模型，default 与 model、reasoningEffort 相同。没有记录角色时省略。 */
  readonly models?: Readonly<Record<string, { readonly model?: string; readonly reasoningEffort?: string }>>;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly flags: Readonly<Record<string, JsonValue>>;
  /** 是否声明实验级 Hook。省略时不能证明纯改名，已采用的改名结果需要重跑。 */
  readonly experimentHooks?: {
    readonly setup: "absent" | "opaque";
    readonly teardown: "absent" | "opaque";
  };
}

interface ArchivedEval {
  readonly evalId: string;
  /** 取自 identityManifest 或已有结果。两处都没有时省略，表示未知。 */
  readonly evaluationKind?: "pass" | "score";
  /** 与 niceeval.identity-manifests 的对应条目相同。 */
  readonly identityManifest: JsonValue;
}

interface ArchivedSlot {
  readonly slotId: string;
  readonly evalId: string;
  readonly attemptOrdinal: number;
  readonly executionIdentityDigest: string;
  readonly gradingIdentityDigest: string;
  /** 该位置没有计划执行 Agent，也没有启动过。省略表示计划过或启动过，没有结果时遮蔽更早的执行。 */
  readonly runsAgent?: false;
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
  /** 六位 Crockford Base32，只在所属 Attempt 内唯一。 */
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
`points` 是断言声明的满分。有 `rawScore` 而没有 `score` 表示得分不完整，该 Attempt 不能沿用。

对话按次序保存全部用户与 Agent 消息，正文不裁剪。工具调用保存名称、结果与 `show` 显示的输入输出摘要，不保存完整输出。

### 大小上限

`run.json` 与每份解压后的对话各不超过 256 MiB，写入与读取使用同一上限。后续版本只能提高它。

- 对话超过上限时省略这份对话，写入 `conversationOmitted`，成绩照常归档。命令给出 `archive-conversation-too-large` 警告，列出 Attempt；Run 的归档状态仍为 `ready`。
- `run.json` 超过上限时按[写入失败](#写入失败)处理，不写出残缺的成绩。
- 读取对话时，解压到声明的 `bytes` 即停止。声明值超过上限，或实际长度与声明不同，目录无效。

归档只读取已封存的事实，脱敏规则与 Record 相同，不接触运行时原值。它不含期望值、实际值与失败正文。文件只对当前用户可读写。

## 写入时机

1. Run 收口事务提交后，Host 从已封存事实生成同目录的临时目录。
2. 重新读取并校验 `digest` 与每份对话的 sha256。
3. 在结果库的一次写事务中确认该 Run 仍存在，并在提交前以原子改名交付。Run 已删除时丢弃临时目录。

临时目录名为 `.<run-id>~<随机>`，它不是合法 Run ID，不会被当作归档。某个 Run 的有效归档就位后，才清除它残留的临时目录；写打开时也按此清除。
此时仍在写同一归档的进程会失去临时目录。它发现目标已是有效归档，即视为成功，不论在哪一步失败。

`run recover` 与 `run import` 使 Run 进入终态后执行相同步骤。
新的引用 Run 只写自己的目录，不改写 origin Run 的归档。

### 未收口的来源 {#unfinished-origin}

已发布的 Attempt 立即可以沿用，因此终态 Run 可能引用尚未收口的来源 Run。缺少来源的归档时，引用它的归档不能载入。
每次收口与每次写打开都检查这样的来源 Run，不等到升级时才发现：

- 能证明 owner 已终止时，按 [Run recovery](../run/architecture/lifecycle.md#崩溃与-recovery) 的同一规则收口为 `interrupted`，再写出它的归档。恢复后的 Run 若又引用其它未收口的 Run，继续处理；
- owner 仍在运行、无法证明已终止、可能在本机的克隆原机上运行，或 Run 已损坏时，不改变它，并立即给出 `archive-pending` 警告。警告写明来源 Run、引用它的 Run、原因与 `run recover <run-id>`；损坏的 Run 只能删除，改为给出 `run delete`。之后的写命令再次检查。

没有被终态 Run 引用的未收口 Run 不自动恢复。

## 删除

`run delete` 让归档先失效，再提交删除：

1. 删除事务通过全部检查后，把归档目录改名为临时目录名。改名失败时回滚并返回 `run-archive-delete-failed`，Run 与归档都不变；
2. 提交事务。提交失败时把目录改回原名；
3. 删除临时目录，以及该 Run 其它残留的临时目录，因为其中可能有对话。失败时发出 `archive-cleanup-pending` 警告，由下一次写打开重试。

第 1 步与第 2 步之间终止时，Run 仍在结果库中，下一次写打开会重新写出它的归档。提交后已没有可载入的归档，因此已删除的 Run 不会在升级或重建结果库后重新出现。

交付与删除使用同一把写锁。先交付时，删除事务看到归档并使它失效；先删除时，交付方确认 Run 已不存在，不再改名。
因此两个进程在任意步骤终止，都不会留下已删除 Run 的可载入归档。

## 写入失败

归档在 Run 收口之后写入，因此写入失败时：

- Run 保持已提交的终态，Verdict、Score 与 binding 不变，结果照常可读、可沿用；
- 命令的退出码不变，仍只由本次结果决定；
- stderr 与 `--json` 给出 `archive-pending` 警告，列出 Run ID 与文件系统错误；
- `run list` 标注 `archive pending`，直到补写成功。

每次写打开结果库时，Host 检查全部终态 Run，为缺少 `run.json` 或其 `digest` 不符的归档重新生成目录，并[清理已删除 Run 的目录](#删除)。
收口后、改名前终止的进程也由这条路径补写。补写再次失败时重复警告，不阻止本次命令。

交付归档需要写锁。一次补写中，全部归档共用 30 秒的等待；用完后其余归档不再等待，各自给出 `archive-pending`。
等待超过 2 秒时，stderr 说明正在等待其它进程，`--json` 的 stdout 不受影响。命令自己的写入期限从补写结束后开始计算。

写打开不检查对话文件，也不比较归档与结果库的内容，避免每条写命令的开销随对话总量增长。
因此用户删除的对话不会被重新写出。对话在载入时才完整校验。

补写只能由使用该结果库格式的版本完成，所以警告要求在升级前处理。

## 版本规则

`archiveVersion` 是归档唯一的版本号，也是 NiceEval 唯一承诺跨版本读取的持久格式。

- 新增信息只增加可选字段。reader 忽略不认识的字段，但仍把它们计入 `digest`。
- 不删除字段，不改变已有字段的单位、取值含义或缺失含义。新的含义使用新字段名。
- 枚举出现新值时增加 `archiveVersion`。后续版本继续读取全部已发布的版本。
- 不改写旧文件，不逐级迁移。每个归档版本直接转换为当前结果库的行。

每个正式版本写出的样例保存在仓库中，并由后续版本持续读取。样例只追加，不重新生成。

## 结果库文件

每个结果库格式使用一个文件，格式 `niceeval.record.4` 的文件是 `.niceeval/record-4.sqlite`。文件名由源码中唯一的常量产生。
`record.sqlite` 与编号更小的文件是旧库，编号更大的文件是较新的库。其它文件名不参与判断。

文件名只用于找到结果库。打开后仍核对文件内的格式标记，不符即拒绝。

旧库从不打开、加锁、改名或删除，新旧格式也不共用文件名。SQLite 按打开时的文件名寻找 WAL，改名后仍连着旧库的进程会把旧页写进占用原名的新库。
实测中，已连接但未读取的进程和等待锁的进程都造成了这种损坏，而 `integrity_check` 仍报告正常。
改名期间持有独占锁也不可靠：同一进程只要读取并关闭一次旧库文件，POSIX 锁就会失效。

## 读取优先级

| 本格式的库 | 其它库 | 只读命令 | 写命令 |
| --- | --- | --- | --- |
| 存在 | 没有，或只有旧库 | 读结果库 | 正常执行 |
| 存在 | 有较新的库 | 读结果库，并警告项目已由更新的版本使用 | 以 `store-newer` 拒绝 |
| 不存在 | 只有旧库 | 读归档并说明来源 | 拒绝，提示 `run upgrade` |
| 不存在 | 有较新的库 | 读归档并说明来源 | 以 `store-newer` 拒绝 |
| 不存在 | 没有 | 读归档并说明来源 | 建立新库并载入归档 |
| 标记不符或损坏 | 任意 | 拒绝，不改读归档，避免隐藏损坏 | 拒绝 |

有旧库时写命令不自动升级，避免用户在不知情时重跑全部结果并付费。

读结果库时，归档不参与合并、比较或沿用。同一 Run 同时存在于两处时结果库优先，内容不同也不报告冲突；归档自身校验通过时不重写。
归档中有而结果库中既没有该 Run、也没有其删除标记时，目录保留原样，只在建立新库时载入。

## 载入

三种情形使用同一条载入路径：只读命令、`run upgrade`，以及结果库不存在时的写命令。

- 写命令与 `run upgrade` 在建立新库的同一事务中载入全部归档。事务回滚时新库不存在，下次重新载入。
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
写命令报告全部无效目录并零写入。引用的归档不存在时，提示先用写出该库的版本执行 `run recover --orphaned`，不建议移走归档。只读命令排除无效 Run 及引用它的 Run，并逐项说明。

## `run upgrade`

`run upgrade` 为本格式建立结果库，不打开旧库，也不改变旧库的任何文件。

1. 确认本格式的库不存在，也没有较新的库。
2. 查看编号最大的旧库旁是否有非空的 `-wal` 或 `-journal`。有则返回 `store-in-use`，因为可能有未完成的运行或未写成的归档。
3. 在同一目录的临时文件中建立新库，载入全部归档并验证。没有归档时载入 0 个 Run。
4. 让新库以正式文件名原子就位，再删除临时名。正式文件名已存在时不覆盖；无法就位时失败，不留下新库。

写命令在没有任何库时使用相同的第 3 步与第 4 步。就位时发现另一个进程已经建好，就使用那一份。
第 4 步之前终止时没有新库，重新执行即可。残留的临时文件由下一次建库清除。

第 2 步只看文件，不能发现全部仍在运行的旧进程。升级后，那些进程继续写旧库，之后收口的 Run 不会进入新库。因此升级前要先结束运行。

## 沿用

载入的 Attempt 满足现有质量与时长条件，且执行身份和判分身份都与当前目标相同，就可以沿用。
身份不同时仍可查看和比较，但当前位置需要重跑。计划用归档中的 `identityManifest` 说明哪一项改变。

载入的 Attempt 没有交互记录，不能重判；计划以 `recording-incomplete` 说明。
需要原始源码才能重新证明的显式采用结果不能沿用，按普通缺口处理。
载入的 Run 不能由 `run export` 导出，因为它没有完整证据。
