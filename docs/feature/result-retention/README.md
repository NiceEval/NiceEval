# 结果保留

用户升级 NiceEval 后，仍能查看和比较升级前的成绩。输入与判分标准没有变化的结果继续计入当前成绩，不再付费。

每个收口的 Run 另存一份归档。内部结果库可以随版本改变格式，归档长期可读。

## 上手

以下为预期输出，项目从格式 4 升级到格式 5。升级后直接读取，旧成绩和对话照常显示：

```text
$ niceeval show
Reading 14 archived runs. .niceeval/record-4.sqlite was written by an earlier version.
...
Next  niceeval run upgrade --dry
```

继续运行实验前执行一次升级：

```text
$ niceeval run upgrade
Created .niceeval/record-5.sqlite
Loaded 14 runs, 280 attempts from .niceeval/archive
```

随后 `niceeval exp --dry` 按身份决定沿用哪些结果，并写明其余位置因哪项变化必须重跑。

## 怎样工作

| 文件 | 用途 | 格式承诺 |
| --- | --- | --- |
| `.niceeval/record-<格式号>.sqlite` | 运行、恢复、完整证据与重判 | 只由相同格式的版本读取 |
| `.niceeval/archive/` | 成绩、对话、比较和跨版本沿用 | 后续所有版本都能读取 |

[Run 归档](../../concepts.md#run-archive)由收口的 Run 自动产生，不需要用户导出。它保存身份、Verdict、Score、逐项断言结果、用量、费用与对话。
命令输出、diff、源码和 Judge 审计只在结果库中。

归档保证可看、可比，不保证可重判。重判需要[交互记录](../replayable-grading/architecture.md#interaction-log)，它只在结果库中。

归档含有对话。`.niceeval/` 提交进版本库时，对话也会一起提交，见[归档与版本库](cli.md#归档与版本库)。

## 范围

归档从 `niceeval.record.4` 开始写出。`niceeval.record.3` 及更早的结果库没有归档，它们的成绩只能用写出它的版本查看。
`run upgrade` 仍可在这样的项目中建立新库，需要这些成绩时重新运行。
归档不替代 `run export`：前者为同一项目的后续版本保留成绩，后者交付可独立打开的完整证据。
归档不参与恢复，不保存未收口的 Run，也不保存 State checkpoint。

## 性质

### 归档往返 {#archive-roundtrip}

观察升级前后的成绩、对话、比较与沿用计划。归档包含的事实全部相同，最近 Run 的选择相同，缺少的证据明确标为没有归档。
动作包括生成任意 Run、引用、重判与删除，执行升级或移走全部结果库，并连续重复多次。

### 归档长期可读 {#archive-compatibility}

观察已发布版本样例的读取结果。每份样例都得到与写出时相同的 Verdict、Score、用量与身份。
动作包括读取全部样例、加入未知字段，以及改动或截断文件。

### 旧库不受影响 {#old-store-untouched}

观察旧库及其伴随文件的字节、名称与修改时间。任何命令都不改变它们。只有旧库时，写命令不建立新库并给出下一步。
动作包括用真实旧版本生成结果库，再执行读命令、写命令与升级，并让旧版本进程在升级期间继续读写。

### 写入量 {#bounded-writes}

观察结果库的写入行数。单次发布写入的元数据与计划位置数无关。动作包括改变计划位置数，并逐个发布 Attempt。

### 归档收敛 {#archive-convergence}

观察归档目录与终态 Run 的对应关系。任意时刻终止进程后，下一次写打开使每个未删除的终态 Run 恰有一个有效归档。
已删除的 Run 不留归档，升级后也不重新出现。
动作包括在收口、改名与删除前后终止进程，以及使归档目录不可写后恢复，再执行升级。

### 结果库优先 {#store-precedence}

观察同一 Run 同时存在于两处时的读取结果。结果库格式相符时，归档的内容不影响任何输出、身份或沿用计划。
动作包括改动、删除归档文件，以及放入结果库没有的 Run。

## 入口

- [CLI](cli.md)：读取归档、`run upgrade`、版本库与错误。
- [Architecture](architecture.md)：归档形状、写入时机、版本规则与载入。
- [结果库](data-model.md)：Run、Attempt、判分与 binding 的唯一模型。
- [用户路径](use-case/README.md)：升级后继续使用旧成绩。
