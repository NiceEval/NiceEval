# 结果保留 —— 架构

Run Core 拥有归档。Runner、Judge 与 Adapter 不直接写归档，Inspection 不解析归档文件。
[结果库](data-model.md)始终是当前版本的事实来源；归档只由已经收口的 Run 派生，不能反过来修改它。

## 目录

```text
.niceeval/archive/
  <run-id>/
    run.json
    conversations/<attempt-id>.json.gz
```

每个 Run 一个目录，可以单独复制或删除。不同 Run 之间不去重，因此删除一个 Run 不需要引用计数。
引用自其它 Run 的 Attempt 不复制，`run.json` 保存它的 origin Run、Attempt 与判分 ID。

归档不是运行期协调文件。锁、Session、恢复与发布状态仍只存在于结果库。

## 归档内容

`run.json` 是 UTF-8 JSON，键顺序固定，便于在 Git 中查看差异。

| 部分 | 内容 |
| --- | --- |
| 文件头 | `archiveVersion`、写出它的 NiceEval 版本、`sealDigest` |
| Run | ID、Experiment、开始与结束时间、终态、展示信息、Adapter、模型、reasoning effort、flags |
| Planned attempts | Eval ID、序号、执行身份、判分身份、binding 或 absence reason |
| 身份说明 | 每个 Eval 的 identity manifest，用于解释升级后哪项输入改变 |
| Attempt | ID、locator、outcome、执行时长、用量、费用及其完整度 |
| 判分 | ID、来源、Verdict、Score、`rawScore`、是否因 gate 归零 |
| 断言 | label、分组、判据摘要、结果、测得值、分值、gate、失败原因与源码位置 |
| 工作区变化 | 路径、变更类型与增删行数 |
| 未归档的证据 | family、字节数、sha256 与所在结果库格式 |

Verdict 与 Score 是写出该 Run 的版本折叠后的结论。读取归档时直接采用，不用新规则重新折叠。

对话单独压缩保存，内容与 `niceeval.agent-turns` 相同。`run.json` 以相对路径、字节数和解压后内容的 sha256 引用它。
只浏览成绩时不读取对话。

## 体积

归档不包含命令输出、执行轨迹、源码正文、完整 diff、Judge 请求与响应、交互记录和图片。
断言的期望值与实际值各保存不超过 4 KiB，超出部分保留开头并写明原始字节数。对话不裁剪。

因此 `run.json` 随 Attempt 与断言数量增长，不随 Agent 输出总量增长。未归档的大块证据仍可在旧结果库中找到：
读取面显示证据名、大小、旧文件名与写出它的 NiceEval 版本，不把它显示成“没有发生”。

## 敏感内容

归档只读取已经封存并脱敏的事实，不接触运行时原值。写入前再以当次已登记的敏感值和凭据检查全部输出。
命中时用脱敏标记替换，并在文件中记录被替换的字段。

归档含有对话，访问范围应与结果库相同。文件只对当前用户可读写。
它不是公开产物；公开结果仍使用 [`run export --public`](../../feature/run/cli.md#run-export)。

## 写入时机

1. Run 收口事务提交后，Host 从已封存事实生成目录的临时副本。
2. 重新读取并校验全部摘要，再以同文件系统的原子改名交付。
3. 全部 Run 归档完成后，Invocation 才报告完整成功。

`run recover` 与 `run import` 收口或汇入 Run 后执行相同步骤。`run delete` 在事务提交后删除对应目录。
新的 reference Run 只写自己的目录，不改写 origin Run 的归档。

归档失败不改变 Run、Verdict 或退出码。命令显示 `archive-pending`、受影响的 Run 与原因。
下一次写打开时，Host 补写缺少或摘要不符的归档。收口与归档之间崩溃时也由这条路径补写。

`run upgrade` 不能补写旧结果库的归档，因为新版本不读取旧格式。此时提示用原版本打开一次项目。

## 版本规则

`archiveVersion` 从 1 开始，是归档唯一的版本号。

- 新增信息只增加可选字段。reader 忽略不认识的字段。
- 不删除字段，不改变已有字段的单位、取值含义或缺失含义。新的含义使用新字段名。
- 不认识的枚举值原样显示，不参与比较或沿用。
- 只有无法用新增字段表达时才增加 `archiveVersion`。后续版本必须继续读取全部已发布的版本。
- 读取不改写旧文件，也不逐级迁移。每个版本直接转换为当前的结果库模型。

每个正式版本写出的样例保存在仓库中，并由后续版本持续读取。样例只追加，不重新生成。

## 读取与沿用

归档只有一条读取路径：校验文件，再载入当前格式的结果库表。
只读命令载入私有临时库，结束后删除；`run upgrade` 载入新的项目结果库。Inspection、比较与沿用因此使用相同查询。

摘要不符、引用缺失或字段非法时，只拒绝受影响的 Run，并报告文件和原因。其它 Run 继续可读。

归档载入的 Attempt 满足现有质量与时长条件，且执行身份和判分身份都与当前目标相同，就可以沿用。
身份计算规则改变时摘要不同，结果仍可看、可比，但当前位置需要重跑。差异使用归档中的 identity manifest 说明。

执行身份相同而判分身份不同时，归档没有交互记录，不能重判。计划以 `recording-incomplete` 说明原因。

## 旧结果库

`run upgrade` 只移动旧文件，不读取表内容，也不修改字节。以下条件任一成立时零写入拒绝：

- 旧库带有非空 WAL 或 journal；
- 目标文件名已经存在；
- 归档目录不存在，或没有任何可用的 Run。

移动、创建新库与载入归档按次序执行。新库在临时位置完整建立并验证后，才移动旧库并交付新库。
中断后重新执行会从同一检查点继续。旧库不会被自动删除。
