# Repository Guidelines

`niceeval` 是 TypeScript evals 库。在用户提供的当前 checkout 和分支工作；仓库可能同时有用户或其它 agent 的未提交改动。
使用用户当前提问的语言回复与讨论；用户切换语言时跟随最新一条提问的语言。
## 动态发现

不要从本文件学习整个项目。先按任务进入对应目录，读取该目录最近的 `README.md`、`AGENTS.md` 或索引，再沿链接只加载相关正文：

- 产品、架构或内部设计：[`docs/README.md`](docs/README.md)
- 实现、调试或评审依赖 Effect API / 语义的代码：先读 [`.agents/skills/effect-ts/SKILL.md`](.agents/skills/effect-ts/SKILL.md)，并按它的入口完整读取当前 workspace 安装的 `effect/AGENTS.md`；跨 v3 / v4 迁移再同时读取 [`.agents/skills/effect-v3-to-v4/SKILL.md`](.agents/skills/effect-v3-to-v4/SKILL.md)
- 新建、查询或修改 Feature / Use Case：先读 [`.agents/skills/feature/SKILL.md`](.agents/skills/feature/SKILL.md)，再用 `concord --skill document` 进入当前可运行命令
- 设计、修改或采用 Roadmap：先读 [`.agents/skills/roadmap/SKILL.md`](.agents/skills/roadmap/SKILL.md)，再用 `concord --skill document` 进入当前可运行命令
- 查询、编写、修正或评审测试：先读 [`.agents/skills/testing/SKILL.md`](.agents/skills/testing/SKILL.md)，再按测试架构选择公开入口与运行工具
- 公开、脱敏且需 maintainer 跟进的 Observation：先读 [`.agents/skills/issue/SKILL.md`](.agents/skills/issue/SKILL.md)，再按 [Issue 工程契约](docs/engineering/issues/README.md) 准备或处理 GitHub Issue
- 本地 Issue 的关系、关闭与外部来源导入：运行 `concord --skill feedback`
- 开发问题、根因、裁决与 know-how：先读 [`.agents/skills/memory/SKILL.md`](.agents/skills/memory/SKILL.md)，再用 `concord --skill memory` 进入正式命令
- PR、文档、示例、下游安装与仓库初始化：分别从 [Pull Request](.agents/skills/pull-request/SKILL.md)、[Docs Terminology](.agents/skills/docs-terminology/SKILL.md)、[Docs Work](.agents/skills/docs-work/SKILL.md)、[Docs Reference](.agents/skills/docs-reference/SKILL.md)、[Docs Diff Code](.agents/skills/docs-diff-code/SKILL.md)、[Docs Development](.agents/skills/docs-development/SKILL.md)、[Examples Sync](.agents/skills/examples-sync/SKILL.md)、[Downstream Link](.agents/skills/downstream-link/SKILL.md) 与 [Repository Setup](.agents/skills/repository-setup/SKILL.md) 继续；下游链接入口为 `pnpm dev:link`，完整参数只看对应 pnpm 入口的 `--help`
- 文档用词审查：先读 `.agents/skills/docs-terminology/SKILL.md`，用 `concord concepts` 与 `concord writing` 维护裁决并运行 `pnpm lint`；不手工搜索并维护另一份命中清单
- 设计到源码的定位：[`docs/source-map.md`](docs/source-map.md)
- 历史踩坑与设计裁决：用 `concord memory search <query>` 检索，按 ID 用 `concord memory show <id>` 回读。用 `nmem m add --space-id default -l concord-niceeval --stdin` 写入脱敏后的经验。仓内 `memory/` 仅保留历史引用。
- 公开文档站：[`apps/docs-site/AGENTS.md`](apps/docs-site/AGENTS.md)
- 可运行示例：[`examples/README.md`](examples/README.md)
- 产品站：[`apps/site/README.md`](apps/site/README.md)
- 具体功能：从 `docs/README.md` 进入对应 `docs/feature/<name>/README.md`

目录入口负责说明本作用域的目标、组织方式、写作规则和验证命令。信息已有唯一入口时，不在本文件复制；目录结构变化时更新入口索引，让后续工作按路径动态发现。

发生 `pull`、`merge`、`rebase`、HEAD 或规则文件变化后，在下一项受影响动作前重读相关入口。受管命令缺失时报告具体缺口，不用手抄模板、修改生成物或伪造收据绕过。

## Bug 修复与测试路径

- 测试只有 E2E（Bombadil、execa 驱动真实进程与浏览器）与集成（Vitest + fast-check 经公开 Library API）两层，以性质为主体；规则、Bug 修复流程与运行场合以 [测试体系](docs/engineering/testing/README.md) 为准。
- Bug 修复先找到它违反的性质并取得缩减后的反例，把反例存为回归，再修生产根因；不收窄性质或动作生成器来让测试通过。
- 本地只跑改动对应的 Vitest 文件与相关 Bombadil spec 的短时 `test`；需要 Docker、Linux 内核语义或密钥的 project 交给 CI。迁移期间旧场景 Repo 测试只在 CI 运行，本地不跑。

## 全仓约束

- niceeval 是 beta。API、CLI 与契约按理想形态设计，不以兼容旧习惯为默认约束。
- `docs/` 是已定稿的目标契约，不是当前代码说明书。代码尚未实现目标时，修代码或记录实现任务，不把文档降格成当前实现。
- 保持 core 中立。具体边界以 [`docs/architecture.md`](docs/architecture.md) 为准。
- CLI 与 Node runtime 的人读文案由各自 contribution、feedback renderer 或错误 owner 直接拥有，只提供英语文本；不要建立 message-key catalog、通用翻译函数、`Config.locale`、系统 locale 探测，或为读 locale 而预加载配置。列表、缩进、面板和截断继续复用 CLI 呈现能力，数量文案不按单复数分支。浏览器 `view` 保留中英 catalog 与语言切换，不要删、不要和 CLI 文案混用。
- 公共 API、可观察行为或文档变更时，沿对应目录入口完成同步与验证；测试命令以 `package.json` 和局部入口文档为准。
- NiceEval 的发布运行时由 `pnpm run build:package` 固定构建。修改会影响打包入口或 `niceeval view` 时，在用 CLI 或 workspace/link 下游验收前先运行该命令；已经开着的 `niceeval view` 进程需要重启。pnpm 的 `Already up to date` 只表示依赖安装状态，不表示当前 `dist/**` 已与源码同步。
- 文档的用词、句长、链接与关系由 Concord 检查（`docs/writing.md`、`docs/concepts.md`、`concord check`）。Concord 缺的能力向 Concord 提 Issue。JS/TS 代码正确性由 Oxlint 的固定规则集检查。文档站的构建与链接校验由 `pnpm lint:docs-site` 与 CI 的 docs-site job 执行，测试守护位于 `test/unit/docs-site/`。pre-push 按本次推送的变更范围增量运行格式、Oxlint、文档校验与对应快速测试（设置 `NICEEVAL_PRE_PUSH_FULL=1` 可强制全量）。
- 设计只落 `docs/`，不另写执行计划。定稿的契约本身就是实现输入：要做什么写进 `docs/` 正文，为什么这么定写进正文的理由句或 `reference/`，翻案与弯路写进 nmem。单独维护一份任务分解会把契约复述一遍，并且落后于 `docs/` 的下一次迭代；多 agent 并行按 `docs/` 的目录边界切工作，不按计划文件里的节点切。

## 下游验证

按 [Downstream Link skill](.agents/skills/downstream-link/SKILL.md) 选择真实下游，确认实际路径、局部规则和消费的 NiceEval 来源；不要假定当前 checkout 的相邻目录存在。多仓库父目录没有统一安装、测试或格式化入口。
使用最小、能证明契约的实验切片，保留既有结果；读取运行结果只走下游安装版本公开的 Show、结构化输出或 View 入口。具体项目职责、安装候选和跨仓库验收规则由该 skill 拥有。

跨设备下游由消费者发起拉取，并显式选择 `main` 或一个 Herdr worktree；不得因为命令从 main checkout 启动就默认消费 main，也不得把 worktree 名解释成分支名后另行 checkout。候选使用当前 checkout 的 `pnpm -C packages/niceeval pack --out <absolute-tgz>` 生成，交接收据必须绑定实际 checkout 路径、branch、HEAD 与 tarball SHA-256。临时传输不构成 npm 发布。

## Issue 与 Memory

公开、脱敏且仍需 maintainer 跟进的 Observation 按 [Issue skill](.agents/skills/issue/SKILL.md) 检查 open 与 closed Issue，再决定复用或准备 draft；新 Observation 不进入 Feedback。调查形成的 Problem、Decision 与 know-how 由 [Memory skill](.agents/skills/memory/SKILL.md) 拥有。
Issue 协作状态与 Memory 工程状态保持独立，关系、分诊和关闭证据以 [Issue 与 Memory](docs/engineering/issues/README.md) 为准。
收尾时检查尚需持久化的 Observation；已当场解决且无长期价值的操作摩擦不建立长期 owner。未获远端授权的待跟进项交付 draft。

## Git 与协作安全

- 在当前 checkout 协作，不自行创建或切换分支，也不创建额外 worktree。
- PR 标题与正文使用用户当前提问的语言；用户切换语言时跟随最新一条提问。commit message 仍使用英语。PR 标题描述用户可见的最终能力或行为，不拿 registry、protocol、storage model 等内部机制代替 feature 名。
- PR 的内容以 [PR template](.github/PULL_REQUEST_TEMPLATE.md) 为准，操作按 [Pull Request skill](.agents/skills/pull-request/SKILL.md) 的受管编辑器执行。已有 PR 优先复用；不手写或导入草稿 Markdown。
- 每个 agent 只修改自己任务范围内的文件；遇到并行改动时继续协作，不通过切分支、换 worktree 或回退他人改动来隔离工作。
- 未知改动属于用户或其它 agent。不要覆盖、顺手格式化或提交它们；提交前检查 `git status`、未暂存 diff 与暂存 diff。
- 不使用 `git reset --hard`、`git clean`、`git checkout -- <path>`、`git restore` 丢弃工作，除非用户明确要求。
- 完成任务后提交自己的工作，commit message 要说明行为与原因；用 `git commit <paths>` 或等价的显式路径限定本次提交，避免把用户或其它 agent 的并发改动带入 commit。

- push、发布、生产操作、外部消息、远端 Issue mutation，以及付费模型调用、全量 benchmark、整批作废或全量重跑，必须有用户对相应动作的明确授权。授权范围外先完成可审阅的本地准备。
- 公开 Issue 不包含秘密、私有资料或漏洞细节；安全问题走 GitHub Private Vulnerability Reporting。

## Release 安全

NiceEval 产品发布只走 `.github/workflows/release.yml`：创建并推送 `vX.Y.Z` tag，由 CI 写版本、校验、发布 npm 并创建 GitHub Release。
`@niceeval/testkit` 是当前 checkout 的 private workspace harness，不发布 npm、不打 release tag，也不建立独立 tarball 信任链。
不要在本地运行 `npm publish`，也不要为了发布预先修改当前 checkout 中的 `package.json` 版本。
