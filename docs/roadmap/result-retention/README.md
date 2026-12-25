# 结果保留

用户升级 NiceEval 后，仍能查看和比较升级前已经付费的结果。输入没有变化的结果继续计入当前成绩。

每个收口的 Run 另存一份稳定的归档。内部结果库可以随版本改变格式，归档的格式长期可读。

## 上手

以下为预期输出。升级后直接读取：

```text
$ niceeval show
Reading 14 archived runs. .niceeval/record.sqlite was written by niceeval 0.23.1.
...
Next  niceeval run upgrade --dry
```

旧成绩、对话与用量照常显示，也能用 `compare` 与归档中的其它 Run 比较。继续运行实验前执行一次升级：

```text
$ niceeval run upgrade
Kept the old store as .niceeval/record-3.sqlite
Loaded 14 runs, 280 attempts from .niceeval/archive
```

随后 `niceeval exp --dry` 按身份决定沿用哪些结果，并写明其余位置因哪项变化必须重跑。

## 怎样工作

项目中有两种结果文件：

| 文件 | 用途 | 格式承诺 |
| --- | --- | --- |
| `.niceeval/record.sqlite` | 运行、恢复、完整证据与重判 | 只由相同格式的版本读取 |
| `.niceeval/archive/` | 查看、比较和跨版本沿用 | 后续所有版本都能读取 |

归档由收口的 Run 自动产生，不需要用户导出。它保存成绩、断言、身份、用量与对话。
命令输出、轨迹、完整 diff 和 Judge 审计留在结果库，归档只记录它们的位置、大小与摘要。

归档保证可看、可比，不保证可重判。重判需要[交互记录](../replayable-grading/architecture.md#execution-source)，它只在结果库中。

## 与 T-40 的关系

升级不作废已付费结果的[用户故事 RUN-8](../../user-story.md)优先于[品味 T-40](../../taste.md#t-40)。T-40 的规则收窄为下列内容：

> **不兼容的内部格式直接换，结果归档长期可读。**
> 结果库、身份与 CLI 输出不写逐级迁移，也不为旧格式保留 decoder。格式对不上就拒绝打开，不猜测旧数据的含义。
> 已付费的结果另有一份归档。归档只追加字段，不改变已有字段的含义；它是唯一带版本号并保证跨版本读取的格式。
> 能否沿用只看身份是否相同。归档可读不代表结果仍然适用。

T-40 的好坏样例相应调整：

- 好的样子：换掉结果库的表结构，同时保持归档字段不变；归档增加可选字段，旧归档照常读取。
- 坏的样子：为结果库编写格式三到格式四的迁移；改变归档中 `score` 的含义却沿用原字段名；归档可读就把身份不同的旧结果算进当前成绩。

## 范围

归档不替代 `run export`：前者为同一项目的后续版本保留结果，后者交付可独立打开的完整证据或公开结果。
归档不参与恢复，不保存未收口的 Run，也不保存 State checkpoint。

没有归档的旧结果库只能由写出它的版本读取。核心包不为它们增加 reader。

## 入口

- [CLI](cli.md)：读取归档、`run upgrade` 与错误。
- [Architecture](architecture.md)：归档内容、写入时机、版本规则与安全。
- [结果库](data-model.md)：Run、Attempt、判分与 binding 的唯一模型。
- [用户路径](use-case/README.md)：升级后继续使用旧结果。
