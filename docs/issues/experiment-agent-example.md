# 随包实验教程使用已被 defineExperiment 拒绝的 agent 字段

在下游 TypeScript 项目使用 pnpm dev:link 接入 NiceEval 0.0.0-development（main 2e822d876207305e7a031a7ac59dd99c74b937c7），Linux、Node 26.13.0、TypeScript 7.0.2。

依照随包 docs-site/zh/tutorials/write-experiment.mdx 和 experiment-services.mdx，把已可用的 defineAgent 实例放入 defineExperiment({ agent: reader, model, evals })。pnpm exec tsc -p . 报 TS2353，pnpm exec niceeval check 在实验发现阶段报 “agent is no longer supported. Use adapter to select the tested Agent or Adapter.”。仅改为 adapter: reader，两项检查接受该字段。

期望用户按教程声明被测 Agent 后可完成类型检查与实验发现。当前教程和 reference/define-experiment.mdx 示例会阻止新实验启动。
