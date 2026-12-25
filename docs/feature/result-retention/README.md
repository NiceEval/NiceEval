# 结果保留

用户升级 NiceEval 后，仍能查看和比较升级前的成绩。输入与判分标准没有变化的结果继续计入当前成绩，不再付费。

每个收口的 Run 另存一份很小的归档。内部结果库可以随版本改变格式，归档长期可读。

## 上手

以下为预期输出。升级后第一次运行，结果库格式不符时命令会停下并给出下一步：

```text
$ niceeval show
.niceeval/record.sqlite was written by an incompatible NiceEval version. It was not changed.
14 archived runs can be loaded after you move it aside:
  mv -n .niceeval/record.sqlite .niceeval/record-4.sqlite
```

移走旧库后，任何命令都会从归档得到旧成绩：

```text
$ niceeval exp support --dry
Loaded 14 runs from .niceeval/archive
support  20 planned attempts
  reuse    18
  run       2   niceeval:evaluation.algorithm changed
```

## 怎样工作

| 文件 | 用途 | 格式承诺 |
| --- | --- | --- |
| `.niceeval/record.sqlite` | 运行、恢复、完整证据与重判 | 只由相同格式的版本读取 |
| `.niceeval/archive/<run-id>.json` | 成绩、比较和跨版本沿用 | 后续所有版本都能读取 |

[Run 归档](../../concepts.md#run-archive)由收口的 Run 自动产生，不需要用户导出。它保存身份、Verdict、Score、逐项断言结果、用量与费用。
对话、命令输出、diff、源码和 Judge 审计只在结果库中。需要这些证据时，用写出旧库的版本打开旧库。

归档保证可看、可比，不保证可重判。重判需要[交互记录](../replayable-grading/architecture.md#interaction-log)，它只在结果库中。

## 范围

归档只包含支持归档的版本写出的 Run。没有归档的旧库直接拒绝，核心包不读取也不迁移它；需要这些成绩时重新运行。
归档不替代 `run export`：前者为同一项目的后续版本保留成绩，后者交付可独立打开的完整证据。
归档不参与恢复，不保存未收口的 Run，也不保存 State checkpoint。

## 性质

### 归档往返 {#archive-roundtrip}

观察移走结果库前后的成绩、比较与沿用计划。归档包含的事实全部相同，最近 Run 的选择相同，缺少的证据明确标为没有归档。
动作包括生成任意 Run、引用、重判与删除，移走结果库，并连续重复多次。

### 归档长期可读 {#archive-compatibility}

观察已发布版本样例的读取结果。每份样例都得到与写出时相同的 Verdict、Score、用量与身份。
动作包括读取全部样例、加入未知字段，以及改动或截断文件。

### 旧库不受影响 {#old-store-untouched}

观察旧库的字节与项目目录。格式不符时命令零写入并给出下一步。动作包括用真实旧版本生成结果库，再执行读命令与写命令。

### 写入量 {#bounded-writes}

观察结果库的写入行数。单次发布写入的元数据与计划位置数无关。动作包括改变计划位置数，并逐个发布 Attempt。

### 归档收敛 {#archive-convergence}

观察归档目录与终态 Run 的对应关系。任意时刻终止进程后，下一次写打开使每个未删除的终态 Run 恰有一个有效归档。
动作包括在收口、改名与删除前后终止进程。

## 入口

- [CLI](cli.md)：格式不符、载入归档与错误。
- [Architecture](architecture.md)：归档形状、写入时机、版本规则与载入。
- [结果库](data-model.md)：Run、Attempt、判分与 binding 的唯一模型。
- [用户路径](use-case/README.md)：升级后继续使用旧成绩。
