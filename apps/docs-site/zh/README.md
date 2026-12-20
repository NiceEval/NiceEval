# 中文公开文档信息架构

`zh/` 按读者此刻的需求组织，不按 NiceEval 的内部模块组织。判断一页放在哪里时，先问读者是在学习、完成任务、查事实、理解原理，还是修复问题。

## 正文目录与体裁

| 目录 | 页面类型 | 读者要什么 | 本站边界 |
| --- | --- | --- | --- |
| `tutorials/` | Tutorial / How-to | 拿到第一次成功，或完成一个现实任务 | `quickstart.mdx` 负责最短成功路径。其余页面按具体任务组织，步骤、验证方式和失败后的下一步要清楚 |
| `explanation/` | Explanation | 理解概念、边界和运行原理 | 不承担完整操作步骤或字段罗列 |
| `reference/` | Technical Reference | 快速查准确、完整的事实 | API 签名、字段、类型和 CLI flags 以源码为权威来源 |
| `troubleshooting/` | Troubleshooting | 从可见症状定位并修复问题 | 按症状组织，不按内部模块组织 |

正文使用上面四个目录。Tutorial 与 How-to 是两种体裁，共用 `tutorials/` 目录。`index.mdx` 和 `introduction.mdx` 是站点入口，`examples/` 是独立资源入口，都不计入正文目录。

Tutorial 和 How-to 都属于用户完成任务时阅读的教程，因此统一放进 `tutorials/`，并在导航中合并到 `Tutorials` 标签。`quickstart.mdx` 负责第一次成功，其余页面负责已有基础后的具体任务。目录合并不改变两种页面的写作边界，也不把 Reference 或 Explanation 内容混进教程。

## Use Cases & Showcase 的收录标准

`examples/` 承载导航中的 `Use Cases & Showcase` 标签页，包含三类内容：按高频业务场景汇总的能力组合指南（`use-cases.mdx`）、真实公开项目的深度 Showcase 页面（例如 `showcase-niceeval-eval.mdx`、`showcase-obsidian-task-center.mdx`），以及仓库内自带可运行源码的接入示例与完整项目。

- 接入前后能从仓库源码计算时，由生成器产出 diff 页面，不手抄代码。
- 同一个可运行项目只保留一张案例页。Skill、Plugin 等相邻主题共享实验设计时合并，不复制两份近似正文。
- Showcase 仅收录已验证、公开可查证的真实项目，并链接到实际源码或公开成绩单。
- 场景指南（`use-cases.mdx`）面向典型落地场景给出能力组合与教程路由，不复制字段字典或虚构不存在的接口。

## Reference 的生成边界

Technical Reference 不等于整页都由生成器拼出来。页面仍可手写短导语、最小示例和去往 How-to 的链接，但代码形状不能手抄：

- `{/* GENERATED:BEGIN ... */}` 与 `{/* GENERATED:END ... */}` 之间的 API 成员、字段和 CLI flags 由 `pnpm run repo docs reference` 从源码紧邻注释生成。
- 新增需要穷举的接口字段、函数、联合类型或 CLI flag 时，扩展 `packages/repo-tools/src/docs/reference-compiler.ts` 的 region 映射，不在 MDX 里另写一份字段全集。
- 能力矩阵、选择表和行为约束暂时由手写 Reference 承担。它们必须只描述当前实现，并避免重复已经生成的类型签名。
- `reference/` 中没有生成区块的页面不因此成为 API 事实的第二来源。出现代码形状时，优先链接已有生成页。确实缺少生成入口时先补生成器。

运行 `pnpm run repo docs reference` 后，生成器改写 `zh/reference/` 中已登记的 region，并同步英文镜像的生成 owner 指针。`test/unit/docs-site/reference-consistency.test.ts` 会拦截源码与生成区块的漂移。

## 当前页面归类

- `explanation/runner.mdx` 解释执行引擎如何发现、调度、缓存和产出结果，不是一步一任务的操作指南。
- `reference/official-adapters.mdx`、`reference/cli.mdx` 和 `reference/capabilities.mdx` 用于查能力、命令或数据边界，不能留在 How-to。
- `troubleshooting/debugging.mdx` 与 `troubleshooting/debug-sandbox.mdx` 从失败症状出发，目录独立，在导航中归入 `Tutorials` 标签下的“问题排查”。
- `tutorials/sandbox-providers.mdx` 按 How-to 写，因为主任务是选择并配置 Provider。若以后字段表继续增长，再拆出独立 Provider Reference。

新增或移动页面时，同时更新 `apps/docs-site/docs.json` 和旧路径 redirect。校验命令以 [`../AGENTS.md`](../AGENTS.md) 为准。
