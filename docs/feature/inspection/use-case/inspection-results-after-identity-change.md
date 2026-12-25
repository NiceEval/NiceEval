# 配置变了以后，仍然看得到上一次的成绩

## 用户目标

评估作者升级了 Agent 版本或被测版本，再看总览时全部位置都成了缺口。
他想在决定是否重跑之前，先看到上一次的成绩和这次到底变了什么。

## 起始状态

项目有一批已发布的结果。之后某个进入身份的输入变了，当前目标的每个位置都不再匹配旧结果。
本篇是预期用法，输出均为预期结果。

## 完整路径

1. 看总览。 {#overview}

   ```sh
   niceeval show
   ```

   ```text
   Current results
     Up to date   0/24
     Need a run   24

   Need a run
     harness/canary   6 · agentInstalls
     harness/stable  18 · agentInstalls

   Next: niceeval exp harness/stable --dry
         niceeval exp harness/canary --dry
   ```

   预期结果：当前结果显示需要重跑的数量与原因，默认隐藏旧成绩。
   每个需要重跑的 Experiment 只占一行，写出数量和变化项，不逐个列出位置。

2. 看某个 Experiment 的变化与旧结果。 {#gaps}

   ```sh
   niceeval show exp:harness/canary
   niceeval show --reference
   ```

   ```text
   Need a run · harness/canary
     Needs rerun: agentInstalls changed (codex 0.144.1 → codex 0.171.0) · all 6

     Eval tool-guard

   Historical reference results
   Earlier results for these
     Previous attempts  24 of 24
     Verdicts           21 scored; 3 errored; 0 skipped
     Score              612/768
     harness/canary · tool-guard · 0 · Previous result @1SXQTBZCQCNV7 (scored, 21/21)
   ```

   预期结果：变的是哪一项、从什么变成什么，全部位置原因相同时只写一次。
   第二条命令才显示历史成绩。每个有参照的位置给出 `Previous result`，可复制 locator 下钻。

3. 看重跑的规模。 {#dry}

   ```sh
   niceeval exp harness/canary --dry
   ```

   预期结果：逐个位置列出将要执行还是沿用，以及完整的变化列表。这条命令不创建任何资源，也不花钱。

4. 决定范围。 {#decide}

   预期结果：变化确实影响执行时，按需要重跑；变化不影响已有证据且属于可采用的情形时，用 `niceeval exp accept`。
   两条路都由用户决定，NiceEval 不替用户把旧结果算成当前结果。

## 结果

用户在重跑之前已经知道上一次的成绩、这次变的是哪一项，以及重跑的规模（[T-13](../../../taste.md#t-13)、[T-31](../../../taste.md#t-31)）。
验收失败的情形：总览只显示 `0 passed`，让人以为项目从未成功运行；只印 `identity-mismatch` 之类的内部代码，要查文档或另跑命令才知道是哪一项变了；总览把每个位置都展开，关键信息被淹没（[T-41](../../../taste.md#t-41)）。

| 情形 | 用户看到的结果与下一步 |
|---|---|
| 只有一部分位置有旧结果 | 参照区写 `Previous attempts 8 of 24`，其余位置从未运行 |
| 旧结果缺少身份清单 | 说明行写 `Unexplained` 与原因；`--dry` 列出仍能确定的变化 |
| 只想看参照结果 | `niceeval show --reference` |

## 相关契约

- [Inspection CLI](../cli.md#全缺口与参照结果示例)：参照区的内容。
- [Experiments · Cache](../../experiments/architecture/cache.md)：哪些输入进入身份，哪些情形可以采用。
