# Run CLI

Run 生命周期命令为：

```sh
niceeval run list [--state <state>]... [--experiment <id-prefix>] [--limit <n>] [--invocation <invocation-id>] [--record <file>] [--json]
niceeval show run:<run-id> [--record <file>] [--json]
niceeval run delete <run-id> [--yes] [--json]
niceeval run recover <run-id> [--yes] [--json]
niceeval run recover --orphaned [--yes] [--json]
niceeval run upgrade [--dry] [--json]
niceeval run import <record-file> [--json]
niceeval run export [--run <run-id>...] [--experiment <id-prefix>...] --out <file> [--overwrite] [--public] [--env-file <file>] [--json]
niceeval exp status [--experiment <prefix>] [--all] [--json]
niceeval exp status <invocation-id> [--json]
```

`run upgrade` 的行为与错误见[结果保留](../result-retention/cli.md#niceeval-run-upgrade)。

`import`、`recover` 与 `delete` 按要求完成、但归档需要处理时，警告写入 stderr，退出码不变。它们的 `--json` document 另带可选的 `warnings`：

```ts
interface RunWarning {
  readonly code: "archive-pending" | "archive-conversation-too-large" | "archive-cleanup-pending" | "archive-invalid" | "store-newer";
  readonly message: string;
  readonly runId?: string;
  readonly data?: Readonly<Record<string, JsonValue>>;
}
```

凡显式传入 Run ID 都要求 exact identity，不接受前缀、`latest` 或隐式当前 Run。`recover --orphaned` 是显式的集合恢复入口，按下文冻结完整 ID 集合，不把 selector 当作 Run ID。

`run list` 在一个 PublicationCutoff 下列出已经提交 create transaction 且未删除的 Run。每项显示 state、Experiment、
开始/结束时间、`published / expected` coverage 与 invocationId。`active` 的空 Planned attempt 显示 pending；终态空 Planned attempt 显示
闭合 absence reason。

列表按开始时间从新到旧排列，开始时间相同时按 Run ID 升序。过滤只缩小列表，不改变任何 Run：

| 选项 | 规则 |
|---|---|
| `--state <state>` | 可重复，取值为 `active`、`recovering`、`completed`、`interrupted`、`failed`；多个取值之间是“或” |
| `--experiment <id-prefix>` | 按 Experiment ID 的路径前缀匹配 |
| `--invocation <invocation-id>` | exact Invocation ID |
| `--limit <n>` | 正整数；只保留排序后最前面的 n 项。省略时不截断 |

不同选项之间是“且”。`--limit` 截断时，Human 输出末尾写出被省略的数量。

`run list --json` 的 `run.list` document 相应增加三处，其余字段不变：

```ts
interface RunSummary {
  // ……既有字段
  /** 只在 state 为 active 或 recovering 时出现。 */
  readonly owner?: {
    readonly state: "alive" | "gone" | "unknown";
    /** state 为 unknown 时的具名原因。 */
    readonly reason?: "other-host" | "identity-not-recorded" | "portable-record" | "probe-failed";
    readonly observedAt: string;
  };
  /** 只在读取项目自己的结果库且 Run 已终态时出现。 */
  readonly archive?: "ready" | "pending";
}

interface RunListDocument {
  // ……既有字段
  /** 同一 cutoff 下满足过滤条件、因 --limit 未列出的数量；没有截断时为 0。 */
  readonly omitted: number;
}
```

`decodeRunDocument` 接受带这三处的 document；缺少 `omitted` 或出现表外取值时拒绝。内部 `runHost.list` 接受对应的过滤字段，结果带同样的三处；字段名见 [Run Library](library.md)。

每个 `active` Run 另带一项 owner 观察，人读短语如下：

| 取值 | 含义 |
|---|---|
| `owner running` | 同机、同启动与隔离域内，进程启动身份与封存身份相同 |
| `owner stopped` | 按 recovery 判据证明封存的 owner 已终止；可请求 recover，执行时仍须重验 |
| `owner unknown` | 无法证明；例如 owner 在另一台机器上 |

三种观察分别映射 [recovery 判据](architecture/lifecycle.md#崩溃与-recovery) 的 `active`、`terminated` 与 `unproven`。heartbeat 只作诊断，不参与证明。
观察附带取证时间，不属于 PublicationCutoff 上的历史事实，也不授予恢复权限。只读 portable Record 不对当前机器取证，显示 `owner unknown`。
存在 owner 已终止的 Run 时，Human 输出末尾给出 `Next: niceeval run recover --orphaned`。

Human 中 `owner unknown` 的原因写成普通短语：`owner on another host`、`process identity not recorded`、
`reading a portable Record` 或 `process check failed`。JSON 的 state 仍为 `alive`、`gone`、`unknown`，reason 代码不变。

`show run:<run-id>` 消费唯一 canonical Run Inspection operation `run.get`，不拼接多份近义 operation，也不使用 Run Host 自己的投影。结果包含 Run identity、state、
expected/published/missing、Planned attempt bindings、Attempt locators、absence、Verdict、score、Evidence、usage 与 limitations。

`run delete` 接受终态 Run 与[损坏而无法收口的 Run](#损坏的-run)。其它 `active` 或 `recovering` 的 Run 提示先 recover；存在 incoming reference 时零删除，并列出依赖
Run 与 Attempt locator。命令没有 `--force`、cascade 或按 selector 批量删除。

删除从结果库擦除该 Run 的内容，并删除它的归档目录。腾出的空间供后续写入使用，结果库文件不一定变小。
成功的 `--json` 输出为 `{ operation: "run.delete", runId: string, state: "deleted" }`。
归档目录不能移除时返回 `run-archive-delete-failed` 且零删除，处理方法见[删除 Run 的归档](../result-retention/cli.md#删除-run-的归档)。

若关联租约集合仍为 active/recovering，返回 `run-lease-recovery-required`、零删除、非零退出；先按 [State 恢复](../state/cli.md#中断后恢复) 处理整个集合。
目标是其 Invocation 最后一个未删除的 Run、而 Session 仍未终结时，返回 `run-session-recovery-required`、零删除、非零退出；owner 已终止时先 `run recover <run-id>` 终结 Session，见 [删除与 retention](architecture/lifecycle.md#删除与-retention)。

`run recover` 只在 NiceEval 能证明旧 owner 已终止时 fence writer generation 并把 Run 收口为 `interrupted`。
它先进入可检查、可重试的 `recovering`，再以匹配 generation 收口；证据不足时拒绝，且不删除任何已发布 Attempt。

### 损坏的 Run {#损坏的-run}

Run 缺少收口所需的附件时，`run recover` 以 `run-damaged` 拒绝并零写入，退出码为 1。`--orphaned` 把它记为 `failed`，继续处理其它 Run。

```text
error: run-damaged
01JZ8Q4M cannot be closed because attachments it needs are missing:
  @1K1P0VJAPVJ12: niceeval.sources
Other Runs are unaffected and new experiments can start. Until this Run is deleted:
  the project Record cannot be opened with --record;
  Runs that use its results cannot be exported;
  Runs whose results it uses cannot be deleted.
Delete it with: niceeval run delete 01JZ8Q4M
```

缺失的附件属于 Run 自身时，该行以 `Run` 代替 Attempt locator。
`run recover <run-id> --json` 把这次拒绝作为 document 写到 stdout，由 `decodeRunDocument` 严格解码，退出码仍为 1：

```ts
interface RunDamagedDocument {
  readonly operation: "run.recover";
  readonly outcome: "failed";
  readonly error: {
    readonly code: "run-damaged";
    readonly runId: string;
    /** 附件属于 Run 自身时没有 attemptLocator。 */
    readonly missing: readonly { readonly attemptLocator?: string; readonly family: string }[];
  };
}
```

`run delete` 仅在这次核对仍然失败，且旧 owner 已证明终止时接受它；不能证明时返回 `run-owner-termination-unproven`。确认提示写明该 Run 损坏，以及将一并删除的已发布 Attempt 数。
可以正常恢复的 Run 仍要先 recover。被其它 Run 引用时照常返回依赖并零删除；NiceEval 从不自动删除损坏的 Run。

exact `run recover` 也接受留有 open aggregate 或活动 Session 的终态 Run，只修复残留，保留原终态与已发布事实；没有残留时拒绝。
成功的 `--json` 输出为 `{ operation: "run.recover", runId: string, state: "completed" | "interrupted" | "failed" }`，state 是实际终态。

`run recover --orphaned` 对每个 `owner gone` 的 `active` Run 执行同一个 recover，不接受其它选择条件。
上一次恢复中途被打断而停在 `recovering`、且恢复进程已经终止的 Run 同样纳入，由同一个 recover 从它停下的地方继续。
它先列出将要收口的 Run 并请求一次确认；`--yes` 跳过确认。owner 仍在运行或状态未知的 Run 原样跳过并写出原因。

Human 收尾将相同 outcome 与原因聚合，例如 `skipped ×4 (owner still running)`；失败原因使用英文短语，
不打印 `unknown:probe-failed` 或 `run-recover-failed`。逐项 Run ID、outcome 与原始原因由 `--json` 交付。

候选集来自当前项目的一次固定 cutoff，确认前冻结 exact Run ID 集合；确认后不加入新 Run。每项 mutation 在事务边界重新验证 state、精确 process identity 与 writer generation，不能复用列表的旧观察授权写入。

`--orphaned` 与位置 Run ID 互斥。`--json` 不请求交互确认，缺少 `--yes` 时零写入并非零退出。本入口只收口 Run，不释放 State 租约、不执行 Experiment after，也不销毁 Sandbox。

每个 Run 独立收口：某一个失败不撤销已经收口的 Run。全部可证明的 Run 都收口时退出码为 0，任一 recover 失败时非零。
没有可收口的 Run 时输出 `No orphaned runs` 并以 0 退出；候选全部被跳过时同样以 0 退出。`--json` 输出：

```ts
interface RunRecoverOrphanedDocument {
  readonly operation: "run.recover-orphaned";
  readonly items: readonly {
    readonly runId: string;
    readonly outcome: "recovered" | "skipped" | "failed";
    /** skipped 时是 owner 观察的取值与原因；failed 时是 RunRecoverError 的 code。 */
    readonly reason?: string;
  }[];
}
```

`exp status` 默认只列 active Invocation；`--all` 加入已收口的 durable Session。`exp status <invocation-id>` 以 exact invocation ID
显示这次 Invocation 的 terminal projection、created Run IDs、completion 与 publication cutoff；它不会重新构建 live 面板，也不提供后台接管。

对 active Invocation，`exp status <invocation-id>` 还列出每个已派发、尚未发布的 Planned attempt，让另一个终端里的人或 agent 不必解读运行日志：

- Experiment ID、Eval ID 与从 1 开始的 Attempt 序号；
- 当前阶段及进入该阶段的时间。阶段取自 Runner 的 lifecycle，与 live 面板和 `show @<locator> timing` 使用同一组名称；
- Sandbox provider 名与 provider 原生的实例标识（例如 Instabox 的实例名、Docker 的容器名）。实例尚未创建或 Eval 不使用 Sandbox 时写明没有；
- 最近一条 Attempt detail 及其时间，与非 TTY Human 输出的 detail 行是同一份文本。

实例标识用于排查者以 provider 的原生 CLI 直连现场，NiceEval 不代理这次连接。这些行是 owner 进程随活动写入的非权威观察值，
与 heartbeat 同级：owner 被暂停时可以停止前进，读取方只按原样显示写入时间，不据此判断 Attempt 死活。
已发布的 Attempt 不再出现在这里，改由 `show @<locator>` 读取；排队中尚未派发的 Planned attempt 只按 Experiment 计数。

派发前准备尚未结算的节点另列一组：依赖它的 Experiment 与 Eval、当前 action 的 `i/n` 与 ID、阶段（与 `exp --json` 的 `prepare` 事件同一组名称）、进入该阶段的时间，以及 staging 实例的 Provider 原生标识。这样 `queued` 长时间不变时，可以区分正在准备与真正等待调度。
`--json` 输出同一组字段。凭据、env var 值与 Sandbox 内的文件内容不进入这些行。
活跃 Invocation 的每个 Experiment 条目在 `--json` 中总是带 `attempts` 与 `activeAttempts` 数组，没有条目时为空数组；已收口的 Invocation 不带这两个键。

`run import` 将外部已交付、已验证的单文件 Record 中的已发布 Run、Attempt 闭包、family 事实与 Content chunk 汇入当前项目数据库。
它只导入完整封口的已发布 Run，不能导入的 Run 逐项列为跳过：

| `reason` | 含义 |
| --- | --- |
| `archived` | 源库中的这个 Run 由归档载入，没有完整证据 |
| `active` | Run 尚未收口，包括 `recovering`。收口后重新导入即可补上 |
| `references-skipped` | 它的 binding 引用了被跳过的 Run，`because` 列出直接引用的那些 Run |

只有这三种情形可以跳过。目标项目已存在相同 Run ID 且散列一致时，该 Run 记入 `alreadyPresent`。
源库损坏、待导入的 Run ID 内容冲突或已在目标项目中删除时，完整拒绝且零写入。

源库有非空的 `-wal` 或 `-journal` 时，以 `import-source-in-use` 拒绝，退出码为 1：

```text
error: import-source-in-use
/data/shard-2/.niceeval/record-4.sqlite has writes that are not merged into the file yet.
Wait for its runs to finish, then import again.
If a run there was killed, first run in that project: niceeval run recover --orphaned
```

导入成功后更新项目发布时钟，新汇入的 Run 立即对 Inspection 与后续沿用可见。

```text
Imported 2 Runs; already present 1; skipped 2.
  01JZ8Q4M  archived
  01JZ8Q9T  references-skipped (01JZ8Q4M)
The skipped Runs were not copied. Keep the source Record.
```

`--json` 返回以下文档。`skipped` 不为空时，源库仍保存着没有导入的 Run：

```ts
interface RunImportDocument {
  readonly operation: "run.import";
  readonly outcome: "imported" | "already-present" | "nothing-imported";
  readonly counts: { readonly imported: number; readonly alreadyPresent: number; readonly skipped: number };
  readonly imported: readonly string[];
  readonly alreadyPresent: readonly string[];
  readonly skipped: readonly (
    | { readonly runId: string; readonly reason: "archived" | "active" }
    | { readonly runId: string; readonly reason: "references-skipped"; readonly because: readonly string[] }
  )[];
}
```

至少导入了一个 Run，或有 Run 已存在时，退出码为 0，跳过不算失败。
两者都没有时，`outcome` 为 `nothing-imported`，人读输出写明 `No Runs were imported.`，退出码为 1。

## 导出可移植 Record {#run-export}

`run export` 将选定 Run 及其传递依赖的 Attempt、family 事实与 Content chunk 导出为自洽的单文件 portable Record。
选定范围支持可重复的 `--run <run-id>` 与 `--experiment <id-prefix>`，至少提供一项，两者可同时传入。
`--experiment <id-prefix>` 按 Experiment ID 路径前缀匹配已封口 Run，为每个匹配的 Experiment 导出覆盖其最新已发布单元格所需的 Run 集合与最新 Run 本身。

导出文件剔除未选中的历史 Run、未引用的临时状态与项目内部会话。
不带 `--public` 的导出保留[交互记录](../replayable-grading/architecture.md#interaction-log)，导入后才能重判。
交互记录含 `test(t)` 每次调用的参数与完整结果，例如命令输出和文件内容，因此这种导出文件不适合公开分享。

加上 `--public` 时，进一步裁剪重型内部附件族（包括[交互记录](../replayable-grading/architecture.md#interaction-log)）、原始断言大块 material 与锁文件或超大文件 diff。
同时对保留载荷与源码正文做密钥与宿主机路径脱敏（默认采集 `.env`，可用 `--env-file <file>` 指定）并执行 fail-closed 泄漏检查；显式传入的 `--env-file` 不存在或为目录时直接拒绝。
对 `niceeval.identity-manifests`，导出器执行净化保留：仅留下 `evalId`、脱敏后的 `niceeval`、`config: {}` 以及剔除 `experiments/` 前缀后的 `source` 与 `data` SHA-256 哈希，剥离运行配置、路径与凭据。
这使公开导出的 Record 在不泄漏密钥或宿主机路径的前提下，完整保留 `definitionDigest` 与 `planDigest` 供跨实验可比性校验。
导出器重算全部 closure digest 与 Run seal digest；产出仍是合法的 canonical portable Record，可由 `show`、`view` 与 [Inspection SDK](../inspection/library.md#high-level-reader) 无差别打开。

`--out <file>` 默认保护已有文件：目标路径已存在时立即返回 `record-command-conflict` 且零覆盖，交付时以原子无覆盖方式落盘。
传入 `--overwrite` 后，导出器在同文件系统同级临时目录完成写入与只读完整性验证，再原子替换 `--out` 并清除陈旧的 `-wal` 与 `-shm` 伴随文件。
导出、脱敏或验证任一环节失败时，已有目标文件保持不变；无论成功、失败或中断，临时目录都会自动清理。
导出会自动创建缺失的父目录，但始终拒绝目录目标与项目 `.niceeval/` 中任何[结果库文件名](../result-retention/architecture.md#结果库文件)（即使传入 `--overwrite`）。

`--overwrite` 仅适用于 `run export`，在其它 `run` 子命令上会报错。
输出文件自动完成只读完整性验证，可直接用于离线审计交付、跨机汇合或公开站点构建；完整发布流程见 [导出可移植 Record 并构建公开 Benchmark 站点](../inspection/use-case/publish-benchmark-site.md)。
`--json` 返回 `{ operation: "run.export", outcome: "exported", runIds, experimentIds }`，由 `decodeRunDocument` 严格解码。

## 可移植 Record 与格式准入

canonical Record 固定为项目内 `.niceeval/record-4.sqlite`。受控退出会自动 close writer、checkpoint、truncate WAL，并以内建
只读验证通过后才成功。portable gate 仅由正在收尾的 Invocation 发起，且任何 active work 都会完整拒绝；该文件本身即可直接复制或归档。
跨机器分片汇合使用 `run import`，离线审计交付选定子集使用 `run export`；不需要手工清理或迁移。

`show`、`compare`、`run list` 与 `view` 可以直接读取当前格式的 portable Record，无需先运行评估。
项目只有旧格式的结果库时，只读命令改读归档，写命令提示 [`run upgrade`](../result-retention/cli.md#niceeval-run-upgrade)；原件不被改写。
`--record <file>` 接受任意文件名，只核对文件内的格式标记；不符时拒绝，不改读归档。
`show --record <file>` 的外部输入必须是已交付、无并发修改的单文件 Record。未知格式、非空 WAL、损坏文件或无法证明的 owner 状态明确拒绝。
项目 operational 读取保留当前格式的实时事实；输入选择、原件保护与失败边界统一见 [格式准入](architecture/README.md#格式准入)。
