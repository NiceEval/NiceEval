# Assertions —— 架构

`niceeval.assertions` 是一个 Attempt-owned、auditable、non-executable 的 `RecordAttachment`。它保存已经结束的检查事实；解释它不需要作者调用图、matcher 或 evaluator 内部实现。

它是 [Record architecture](../../run/architecture/README.md) 定义的官方 durable family 之一。Record protocol 不提供全局 registry：第三方可以向自己的 Host 显式贡献独立 persistence，也可以在 Assertions entry 内提供可解释的 criterion schema，但不能扩写本 family。Verdict、earned score 和 Assertion source-site 视图都从 Core、Assertions 与相关 sealed 事实读侧形成，不能各自变成新的持久 family。

## 格式边界

Assertions 使用稳定 family 名与当前 exact payload，不携带独立 schemaVersion 或 persistence revision。
内建 criterion 按含义命名，不带版本后缀。所有持久格式变化由整个 Record 的格式标记拒绝旧数据。
第三方 criterion 仍使用自己的 name、schemaId 与 exact data；第三方 persistence 保留独立契约。

```text
author calls / evaluator internals / producer control flow
                    ↓
          producer evaluates and seals
                    ↓
          niceeval.assertions
          ├─ entries: criterion, materials, evaluation, decision,
          │           policy, contribution, explanation retention
          └─ sourceSites: entryId → Sources item join
                    ↓
    Verdict / Score / source navigation Inspection
                    ↓
          closed Inspection output
```

`sourceSites` 是 Assertions payload 的字段，不是物理 send Navigation Attachment。它只保存已执行 entry 的 source mapping；源码内容仍属于 origin Run-owned Sources family。精确 join 与显示规则见 [Source sites](source-sites.md)。

matcher diagnostic 是从完整材料派生的解释预览：它展示 8 个代表候选与决定结果的 witness／counterexample，预览为 64 个节点与 64 KiB。决定性 witness 即使位于第 10,001 个候选也必须保留。
预览省略的候选仍在完整材料中，经 `attempt.assertion.detail` 的 full 投影逐页读取；`explanationRetention` 记录预览省略的精确数量。
预览只影响 `explanationRetention`，不改变 criterion、materials、evaluation、decision、policy、contribution、Verdict 或 score。

Assertions payload 与单个 source / evidence 值都不设字节上限。source / evidence 通过 sealed content handle 提交。payload 超过行内阈值时，Record 透明分块保存，并按完整内容计算身份。
entry 数量与 framing 规模不使发布失败，producer 不删除 entry 或语义字段。

## Current 外层 payload

writer 产出的 current payload 是 `AssertionsAttachment`。所有契约拥有的 object 都 exact decode；不在下列形状中的字段一律拒绝。`BoundedJsonValue` 只用于 snapshot 或 criterion 的 raw `data`，这两处允许任意 JSON key。decoder 不按深度、对象键数、数组项数或字符串长度拒绝值。

```ts
type BoundedJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly BoundedJsonValue[]
  | { readonly [key: string]: ../BoundedJsonValue };

type BoundedJsonObject = {
  readonly [key: string]: ../BoundedJsonValue;
};

type AssertionEntryId = string;

type AssertionDisplay = {
  readonly label?: string;
  readonly groupPath: readonly string[];
};

type AssertionsAttachment = {
  readonly entries: readonly AssertionEntry[];
  readonly sourceSites: readonly AssertionSourceSite[];
};

type AssertionEntry = {
  readonly entryId: AssertionEntryId;
  readonly display: AssertionDisplay;
  readonly criterion:
    | { readonly state: "available"; readonly value: BuiltInCriterion | ThirdPartyCriterion }
    | { readonly state: "unavailable"; readonly reason: "not-recorded" };
  readonly materials: {
    readonly source:
      | AssertionMaterial
      | { readonly kind: "unavailable"; readonly reason: "not-recorded" };
    readonly evidence: readonly AssertionMaterial[];
    readonly coverage: AssertionCoverage;
    readonly limitations: readonly AssertionLimitation[];
  };
  readonly evaluation: {
    readonly observed: AssertionFactValue;
    readonly receipt?: AssertionCollectionReceipt;
  };
  readonly decision: AssertionDecision;
  readonly evaluatorFailure?: {
    readonly name: SafeText;
    readonly message: SafeText;
    readonly truncated: boolean;
  };
  readonly policy: AssertionDecisionPolicy;
  readonly control: AssertionControl;
  readonly contribution: ScoreContribution;
  readonly explanationRetention: ExplanationRetention;
};

type AssertionEntryOuter = Omit<AssertionEntry, "criterion"> & {
  readonly criterion:
    | { readonly state: "available"; readonly value: BoundedJsonObject }
    | { readonly state: "unavailable"; readonly reason: "not-recorded" };
};
```

reader 先以 outer shape exact decode：除了 `criterion` 暂时只要求为 JSON object 外，其余 document 与 entry 字段已经完整验证。这样 reader 能先确定 entry 边界，再局部解释 criterion，而不会把未知 criterion 当成整个 payload 损坏。

`entryId` 精确匹配 `ae_[a-z0-9]{20}`，只在这份 Attachment 内唯一。`entries` 保持原始声明与展示顺序。条目数、label 长度和 group 深度不设上限。label 和 groupPath 各项都不能含控制字符。人读界面折叠过长的 label，machine 输出保留全文。

## Criterion envelope 与内建 criterion

criterion 的 outer envelope 只有两种 exact object。third-party 形态就是精确的 `{ name, schemaId, data }`；它没有额外 discriminator 或自由字段。builtin 形态保留 `id` 和 raw JSON `data`，以便未知的未来 builtin 仍可在单条 entry 内显示 unsupported。

builtin `id`、third-party `name` 与 `schemaId` 都是最多 128 bytes 的 ASCII identifier，不允许控制字符或空值。长度与字符集属于标识符文法：这些值进入 locator 与 CLI，不是数据规模上限。builtin `id` 的 `/vN` 后缀是 criterion schema version，不是 filesystem path；这些值是 schema 选择 identity，不是作者传入的可执行 evaluator 名。

```ts
type BuiltInCriterionEnvelope = {
  readonly kind: "builtin";
  readonly id: string;
  readonly data: BoundedJsonValue;
};

type ThirdPartyCriterion = {
  readonly name: string;
  readonly schemaId: string;
  readonly data: BoundedJsonValue;
};

type CriterionEnvelope = BuiltInCriterionEnvelope | ThirdPartyCriterion;

type BuiltInCriterion =
  | {
      readonly kind: "builtin";
      readonly id: "value-match";
      readonly data: {
        readonly subject: "explicit-value";
        readonly matcher:
          | { readonly state: "declared"; readonly name: string }
          | { readonly state: "unavailable" };
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "scope-status";
      readonly data: {
        readonly scope: "turn" | "session" | "attempt";
        readonly assertion: "succeeded" | "no-failed-actions";
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "occurrence";
      readonly data: {
        readonly scope: "turn" | "session" | "attempt";
        readonly occurrence: "tool" | "skill" | "event";
        readonly assertion: "present" | "absent" | "count";
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "judge-measurement";
      readonly data: {
        readonly recipe: "closed-qa" | "factuality" | "summarizes";
        readonly scale: "unit-interval";
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "sandbox-result";
      readonly data: BoundedJsonObject;
    }
  | {
      readonly kind: "builtin";
      readonly id: "sandbox-change-scope";
      readonly data: { readonly paths: readonly string[] };
    }
  | {
      readonly kind: "builtin";
      readonly id: "sandbox-unchanged-within";
      readonly data: { readonly paths: readonly string[] };
    }
  | {
      readonly kind: "builtin";
      readonly id: "sandbox-in-diff";
      readonly data: {
        readonly pattern: string;
        readonly flags: string;
        readonly content: "added" | "removed" | "both";
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "sandbox-diff-paths";
      readonly data: {
        readonly operation: "not-in-diff" | "in-diff";
        readonly pattern: string;
        readonly flags: string;
      };
    }
  | {
      readonly kind: "builtin";
      readonly id: "direct-score";
      readonly data: { readonly source: "author" };
    };
```

`sandbox-change-scope` 是 `t.sandbox.changedOnlyWithin(paths)` 的 criterion，`paths` 是归一化后的允许范围，至少一项。
它使用独立的 criterion identity，不是 `sandbox-result` 的新 operation。
`sandbox-result` 的 operation 集合已封口；往里加值会让旧 reader 把这条 entry 读成 `invalid`。
每个 criterion 保持自己的 exact data；旧 Record 在存储格式准入时拒绝。

`sandbox-unchanged-within` 是 `t.sandbox.unchangedWithin(paths)` 的 criterion，`paths` 是至少一项的归一化保护范围。
它不向 `sandbox-change-scope` 追加 `mode` 字段；当前 reader 分别 exact decode 这两个语义不同的 criterion。两种 criterion 的无变化、越界、unavailable 与持久读回分别验收。

`sandbox-in-diff` 是 `t.sandbox.inDiff(pattern, options?)` 的 criterion，`pattern` 与 `flags` 是正则的 source 与 flags，写法与 `not-in-diff` operation 的同名字段一致。
它同样使用独立 identity；命中、未命中、elision 导致的 unavailable 与持久读回分别验收。

`sandbox-diff-paths` 是 `notInDiff` / `inDiff` 传 `content: "none"` 时的 criterion，只拿 pattern 与 agent 变化路径比较。
它不向已封口的 `sandbox-result` 或 `sandbox-in-diff` 追加 `content` 取值。两种 operation 的命中、未命中、内容 elision 下仍可确定、采集失败时 unavailable 与持久读回分别验收。

这些 data 是可离线解释的闭合类别，不保存 `Match` object、predicate、regex、Judge client、collector 或作者 API 对象。第三方闭包不可序列化时，writer 使用诚实的 declared/unavailable 状态，不伪造 AST。criterion 以外的 materials、evaluation、decision、policy、contribution 与 explanation retention 提供本次检查的唯一审计事实。

第二层按 identity 处理 criterion：已知 builtin 的 `id` 用相应 exact schema decode；third-party 的 `{ name, schemaId }` 选择已安装的精确 schema，再 decode `data`。未知 builtin `id` 或未安装的第三方 schema 使这条 entry 为 `unsupported`；envelope、known builtin data 或 third-party data 不合法时，这条 entry 为 `invalid`。二者都不重新执行 evaluator。

```ts
type AssertionEntryRead =
  | { readonly state: "available"; readonly entry: AssertionEntry }
  | {
      readonly state: "unsupported";
      readonly entry: AssertionEntryOuter;
      readonly reason: "builtin-unknown" | "third-party-schema-unavailable";
    }
  | {
      readonly state: "invalid";
      readonly entry: AssertionEntryOuter;
      readonly reason: "criterion-envelope-invalid" | "criterion-data-invalid";
    };
```

若 document framing、entry 字段边界、entryId 唯一性、JSON 限额或 own content closure 无法验证，整个 Assertions family 是 `invalid`。只有已经通过 outer decode 的单条 criterion 问题才使用上面的 entry-local state；一个第三方 criterion 不会拖垮同一 Attempt 的其它 Assertions，也不会改写 Verdict。

## 材料、coverage、limitations 与 diff evidence

current material 只来自本 Assertions Attachment 的 sealed content closure。只有 owner Session 的 typed builder 能 mint handle；family payload 不保存另一个 Attachment 的 content handle、attachment name、磁盘 path 或可变“最新状态”。

每个 content handle 在整个 payload 中恰出现一次，符合 Record 的双向 closure 校验。同一材料被多个 entry 需要时，producer 为每处 mint 独立 handle；它不能共享一个 handle。

```ts
type AssertionMaterial =
  | {
      readonly kind: "unavailable";
      readonly reason: "not-recorded";
    }
  | {
      readonly kind: "content";
      readonly content: RecordBytesContentHandle;
      readonly encoding: "json" | "utf-8" | "binary";
      readonly byteLength: number;
      readonly preview: string | null;
    };

type AssertionCoverage =
  | { readonly state: "complete" }
  | {
      readonly state: "partial";
      readonly reason: "sampled" | "truncated" | "redacted" | "provider-limited" | "capacity-limited";
    }
  | {
      readonly state: "unavailable";
      readonly reason: "not-collected" | "source-unavailable" | "producer-failed";
    }
  | {
      readonly state: "not-applicable";
      readonly reason: "optional-material" | "unsupported-subject";
    };

type AssertionLimitation =
  | { readonly kind: "redacted"; readonly fieldCount: number }
  | { readonly kind: "sampled"; readonly captured: number; readonly knownTotal?: number }
  | { readonly kind: "truncated"; readonly omittedBytes: number }
  | { readonly kind: "provider-limited" }
  | {
      readonly kind: "capacity-limited";
      readonly capturedItems: number;
      readonly knownTotalItems: number;
      readonly omittedBytes: number | null;
    };
```

`byteLength`、`fieldCount`、`captured`、`knownTotal`、`capturedItems`、`knownTotalItems` 与已知 `omittedBytes` 都是 finite non-negative integers。
capacity-limited 的 omittedBytes 为 null 表示省略字节未观测；preview 最多 8 KiB。coverage 是 entry-owned producer 事实，不是 Record envelope 的字段。

`complete` 不允许 limitations；`partial` 至少有一个相符 limitation；`unavailable` 与 `not-applicable` 不伪装成空 evidence。preview 与 content bytes 都先经过 secret/redaction policy。logical payload 不能携带函数、native bytes、physical metadata 或当前 worktree。

Sandbox diff Assertion 仍可保存实际检查过的路径、摘要和 evidence，但不能借用 FileChanges 的 content handle。完整 file revision
只属于 FileChanges family；该 family 保存按 send 区间排列的端点轨迹，不保存 `net` 或 hunk。需要同时展示文件变化轨迹
与 Assertion 的 consumer 由 Inspection 组合两个已验证的官方 family，而不是建立跨 owner ref。collector 的 partial
前缀不能被 Assertion 或 Delivery 补成完整事实。

scope Assertion 将 call-time vector cut 归一为 snapshot；它不保留一个可在 reader 时打开的 Session、Turn、Conversation 或其它 Attachment ref。

高基数 collection 不把 candidates、完整 tool occurrences、diff changes、occurrence ID list 或 Judge trace 搬进 payload。它对全量或决定性前缀求值，并保存 O(1) receipt：`examined`、`matched`、`mismatched`、`unavailable`、`knownTotal`、`complete`、`exhaustive` 与 `decisive`。

- absence 只有 complete + exhaustive + matched=0 + unavailable=0 才 matched；找到 witness 可提前 mismatch。
- exact 只有 exhaustive exact count 且 unavailable=0 才 matched；n+1 可提前 exceeded，too few 在不完整输入下 unavailable。
- at-least 达到 n 可提前 matched；未达到 n 只有 exhaustive 且 unavailable=0 才 mismatch。

evaluation/source coverage（语义）、persisted explanation retention（有界）与 display window（有界）是三个独立维度。裁剪 display 或 explanation 不得改变 evaluation、decision、gate、Verdict 或 score。

## Evaluation、decision、policy 与 score contribution

每个 entry 的 evaluation 一次封口。`observed` 无损区分 boolean outcome、measurement、direct score 与 Judge 的结构化 measurement；它不复制 diagnostic。

evaluator 抛出的失败以 `evaluatorFailure` 封存。name 与 message 首行按 Attempt 已登记的敏感值脱敏，各用 256 UTF-8 字节的诊断文本预算。任一字段裁剪时 `truncated` 为 `true`。
该字段属于现有 Assertion JSON。历史 `evaluator-failed` 条目缺字段时，读侧将原因标为 `not-recorded`。

Judge 实际返回的 rationale、evidence、detail、citations 才能以 available 事实进入有界 explanation/material，未返回分别是 unavailable/not-recorded。输入材料只属于 materials，不能冒充 Judge returned evidence。Agent-as-Judge trace 暂不持久化。

```ts
type AssertionFactValue =
  | { readonly kind: "unavailable"; readonly reason: "not-recorded" | "not-declared" | "source-unavailable" }
  | { readonly kind: "value"; readonly value: null | boolean | number | string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "list"; readonly items: readonly AssertionFactValue[] }
  | { readonly kind: "fields"; readonly fields: readonly { readonly label: string; readonly value: AssertionFactValue }[] };

type GateDisposition =
  | "not-gate"
  | "satisfied"
  | "failed"
  | "unavailable"
  | "not-applicable";

type NoScoreContribution = { readonly state: "not-scored" };

type EarnedScoreContribution = {
  readonly state: "earned";
  readonly points: number;
  readonly earned: number;
};

type UnavailableScoreContribution = {
  readonly state: "unavailable";
  readonly points: number;
  readonly reason: "source-unavailable" | "evaluation-errored" | "not-applicable";
};

type ScoreContribution = NoScoreContribution | EarnedScoreContribution | UnavailableScoreContribution;

type AssertionDecision = {
  readonly result: "matched" | "mismatched" | "unavailable" | "errored" | "not-applicable";
  readonly reason: string | null;
  readonly gate: GateDisposition;
};

type AssertionDecisionPolicy = {
  readonly requirement:
    | { readonly state: "available"; readonly value: "required" | "optional" }
    | { readonly state: "unavailable"; readonly reason: "not-recorded" };
  readonly condition:
    | { readonly state: "available"; readonly value: { readonly kind: "boolean"; readonly expected: true } | { readonly kind: "at-least"; readonly threshold: number } | { readonly kind: "record-only" } }
    | { readonly state: "unavailable"; readonly reason: "not-recorded" };
};

type AssertionControl =
  | { readonly state: "available"; readonly value: "none" | "pending" | "continued" | "stopped" }
  | { readonly state: "unavailable"; readonly reason: "not-recorded" };

type ExplanationRetention =
  | { readonly state: "retained"; readonly value: AssertionFactValue }
  | { readonly state: "unavailable"; readonly reason: "not-recorded" };
```

`points` 与 `earned` 都是 finite non-negative numbers；`earned` 不大于 `points`。Score Eval 按已封口 entries 和其 rubric 在读侧累加 `rawScore`，并在所有显式 gate 满足时取 `score = rawScore`。Score Eval 终态为 `scored`、`errored` 或 `skipped`，不产出 `passed` 或 `failed`；显式 gate 不满足时整题 `score` 归 `0`（`zeroedByGate: true`），同时保留各 entry 贡献与 `rawScore`。

执行错误或必要 score source 不可用时，已知 contribution 必须保留为可审计下界；读侧标明 partial 或 unavailable，绝不补 `0`。详见 [Score Eval](../library/score-points.md) 与 [Verdict architecture](../../verdict/architecture.md)。

current writer 明确形成 requirement。Pass Boolean 默认 required，既有 optional 例外仍写 optional；`.recordOnly()` 的 entry 写 record-only optional；作者函数在配置完成前停止时，未配置用途的 entry 也这样写。显式 gate、score（包括零 points）或 stop dependency 都写 required。

stop 不能被 optional 豁免；它的 unavailable／errored 会让 Attempt errored。

每个 entry 的 `control` 记录这条检查对后续步骤的实际影响：没有 `.require()`，或 `t.require()` 从未启动时为 `none`；有 `.require()` 且 condition 满足为 `continued`，condition 不满足、当前 continuation 因此停止为 `stopped`。
它是运行时发生的事实，writer 在 `.require()` 结算或 `test(t)` 结束时写入，reader 不从 policy、decision 或 source site 反推。
漏写 `await` 时后续步骤照常执行，因此无论 condition 是否满足都为 `continued`。

作者等待过、但到 `test(t)` 结束时仍未返回的 `.require()` 为 `pending`，例如它在 `Promise.race` 中输给定时器，或 Attempt 在等待中被中断。
作者等待过、但它以停止以外的错误返回并被捕获时，也为 `pending`。
`test(t)` 结束后先结算漏写 `await` 的调用，再确定全部 `control`；此后返回的结果不再改变它。
`pending` 表示这条检查的耗时已经影响后续步骤，因此与 `continued`、`stopped` 一样，不能只重新求值这条 Judge 而不重放 `test(t)`。

`stopped` 不改变 Verdict 或归零规则：只停不 gate 的检查未满足时，Pass Eval 不因 stop 变为 `failed`，Score Eval 也不因 stop 归零。Score 的 gate condition 不改变单条 entry 自身的 contribution，因而允许同一 entry 同时保存未满足的 gate disposition 与连续 contribution（进入 `rawScore`），再在 Attempt 读侧将最终 `score` 归 `0`。

旧 sealed Assertions 只按已经保存的 `policy.requirement`、`policy.condition`、decision 与 contribution 折叠。reader 不按新的作者面默认值重猜旧事实，不重写旧 Record，不改写格式标记。

## 内嵌 source sites 与 Sources join

source site 持久内容只能在 Assertions payload 或既有 Sources family 中出现。Assertions 保存 join 所需的最小 typed reference；Sources 保存 origin Run 的源文件 manifest 与 own content。两者之外没有 source-navigation family。

```ts
type AssertionSourceRole =
  | "declaration"
  | "threshold"
  | "score"
  | "gate"
  | "optional"
  | "stop";

type AssertionSourcePosition = {
  readonly line: number;
  readonly column: number;
};

type AssertionSourceSite = {
  readonly entryId: AssertionEntryId;
  readonly sourceOrder: number;
  readonly role: AssertionSourceRole;
  readonly source: RecordAttachmentReference<typeof Sources, {
    readonly sourceItemId: SourceItemId;
    readonly sha256: Sha256Digest;
  }>;
  readonly start: AssertionSourcePosition;
  readonly end: AssertionSourcePosition;
};
```

每个 row 的 `entryId` 必须属于同一 payload 的 entry；`sourceOrder` 在整个 Attempt 的 source sites 内唯一。rows 先按 `entryId`、再按 `sourceOrder` canonical 排序。

`source.value` 中的 `sourceItemId` 与 `sha256` 必须共同匹配该 Attempt exact origin Run 的 Sources manifest。typed reference 是 semantic relation，不是 path、数组下标、content key 或跨 owner I/O capability。`role` 只标记确实执行过的 declaration 或 modifier；没有执行到的源码不产生 row。

source mapping 不能重新计算 criterion、points、gate、unavailable 或 Verdict。一个 entry 有多个 row 时，位置可以全部显示，但 Assertion summary 与 score contribution 仍按 `entryId` 只计算一次。没有 matching row、Sources 不是 `available`，或 join／坐标不成立时，source-navigation DomainView 仅把对应位置标为 `unmapped`。

## 读取与读侧形成

已贡献 family 的 Host 只可能形成 `available`、`not-recorded` 或 `invalid`。`available` 才会提供 immutable value 与 scoped content reader；其余状态不会被消费端补成空 entries、零分或 passed。未贡献 definition 返回 `family-definition-required`，旧格式或不相容 durable bytes 在 reader session 形成前返回 `unsupported-format`。完整 Host 契约见 [Record architecture](../../run/architecture/README.md#attachment-closure-惰性读取与-cache)。

Verdict 使用 Core outcome、sealed Assertions 与 skip 做确定性 fold；Score 从 Assertions contribution 与 rubric 形成。source navigation 则由固定的 [`attempt.sources`](../../inspection/architecture.md#共享的固定-query-definition) operation 形成闭合结果。
这些读侧值不打开 Record path、不猜当前 worktree、不重跑 evaluator，也不回写 durable bytes。

## 相关阅读

- [Assertions](../README.md) —— 作者面与范围。
- [Evidence](evidence.md) —— material 的采集边界。
- [Source sites](source-sites.md) —— Assertions 内嵌 mapping 与 Sources join。
- [Score Eval](../library/score-points.md) —— score state、points 与 rubric。
- [Verdict architecture](../../verdict/architecture.md) —— 四态折叠。
- [Record architecture](../../run/architecture/README.md) —— owner、closure、官方 family composition 与 source-local read。
- [Inspection Architecture](../../inspection/architecture.md) —— 固定 operation 与闭合结果。
