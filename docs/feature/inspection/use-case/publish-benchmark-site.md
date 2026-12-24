# 导出可移植 Record 并构建公开 Benchmark 站点

## 用户目标

Benchmark 维护者希望在本地迭代运行多组 Experiment，导出脱敏后的单文件可移植 Record，
再在自有网站构建进程或服务端读取汇总分数、单元格与 Attempt 详情。
整条路径只使用 NiceEval 官方 CLI 与 `niceeval/inspection/host`，不手写 SQLite 查询，也不靠外部白名单修补快照。

本用例只涵盖官方导出命令与 Node.js 只读读取面。
网页路由、组件、图表与样式仍由用户站点自行拥有；浏览器不直接打开 SQLite Record。

## 起始状态

- 项目已签入 `evals/` 与 `experiments/`（例如 `harness/*` 与 `install/*`），本地 `.niceeval/record.sqlite` 已存有终态 Run。
- 项目根目录的 `.env` 存有模型与工具密钥，不能进入公开文件或站点产物。
- 站点构建脚本计划读取提交在仓库中的 `.niceeval/published.sqlite`。

## 完整路径

1. 迭代阶段局部重跑，发布前完成一次完整缓存复用运行。 {#run-and-finalize}

   ```sh
   # 迭代修复单题
   niceeval exp harness/codex eval-fix-bug

   # 发布前对整个 Experiment 执行完整运行；未变题目自动沿用已发布 Attempt
   niceeval exp harness/codex
   niceeval exp install/codex
   ```

   局部重跑新建的 Run 只包含 `eval-fix-bug` 这一个计划位置。
   Record 不保存临时命令行 Eval 选择器，因此只看该 Run 时，局部重跑与“移除其它 Eval”无法区分。

   发布前执行不带 Eval 选择器的完整 `niceeval exp`，未改动的题目经 [结果沿用](../../experiments/architecture/cache.md) 直接以 `carried` reference Member 引用历史 Attempt，不重复执行。
   最新一次 Run 的计划因此正好等于当前生效的全部 Eval，已移除的退役 Eval 也会自然退出最新计划。

2. 导出脱敏后的单文件可移植 Record。 {#export-public}

   ```sh
   niceeval run export \
     --experiment harness \
     --experiment install \
     --out .niceeval/published.sqlite \
     --public \
     --overwrite
   ```

   `--public` 会裁剪重型内部附件族、原始断言大块 material 以及 lockfile 或超大文件 diff，
   默认采集 `.env`（可用 `--env-file <file>` 指定）与宿主机用户路径做脱敏并执行 fail-closed 泄漏检查。
   导出器随后重算全部 digest、inventory 与 Run seal，并自动通过只读完整性验证。

   未传 `--overwrite` 时，目标文件已存在会立即以 `record-command-conflict` 失败并保留原文件。
   传入 `--overwrite` 后，导出器在同级临时目录完成写入与验证，再原子替换 `.niceeval/published.sqlite` 并清理陈旧的 `-wal` / `-shm` 伴随文件。
   若导出、脱敏或验证失败，原有 `.niceeval/published.sqlite` 保持不变，临时目录也会自动清理。

3. 在站点构建或服务端通过 `withInspectionReader` 读取导出文件。 {#read-with-sdk}

   ```ts
   import { withInspectionReader } from "niceeval/inspection/host";

   const data = await withInspectionReader(
     {
       cwd: process.cwd(),
       recordPath: ".niceeval/published.sqlite",
       redaction: { envFile: ".env", includeProcessEnv: false },
     },
     async (reader) => {
       const runs = await reader.listRuns({
         states: ["completed", "interrupted", "failed"],
       });
       const snapshots = await Promise.all(
         runs.map((run) => reader.readExperimentSnapshot(run.experimentId)),
       );

       const details = new Map();
       for (const exp of snapshots) {
         for (const cell of exp.cells) {
           if (cell.locator !== null) {
             details.set(cell.locator, await reader.readAttemptDetail(cell.locator));
           }
         }
       }

       return { cutoff: reader.publicationCutoff, snapshots, details };
     },
   );
   ```

   回调内的全部调用共享同一个固定 `PublicationCutoff`，读取结果来自一致快照。
   由于步骤 1 已完成缓存复用完整运行，默认 `readExperimentSnapshot(experimentId)` 直接返回当前完整题集与各单元格的 `originRunId`、`locator`，无需站点侧维护退役题过滤表。

   `readAttemptDetail(locator)` 一次返回展平后的断言（含 `rationale`、`citations`、`observedSummary`）、有界 `trace`、`timing`、默认跳过 lockfile 与构建缓存的有界 `diff`、`diagnostics`、`notes` 与 `agentInstall`。
   跨 Experiment 核对同名题目是否一致时，比较 `exp.evals[evalId].definitionDigest`。
   浏览器端只需消费构建产物，并可从 `niceeval/inspection` 导入跨运行时类型与纯脱敏函数。

4. 在未做完整缓存复用运行时，按需启用受执行上下文边界约束的历史合并。 {#history-boundary}

   ```ts
   const snapshot = await reader.readExperimentSnapshot("harness/codex", {
     includeHistory: true,
     // 默认值为 "execution-context"，可省略
     historyBoundary: "execution-context",
     states: ["completed", "interrupted", "failed"],
   });
   ```

   如果刚完成局部重跑、希望在开发预览中把当前版本的旧题合并进来，可显式传入 `includeHistory: true`。
   合并时 `historyBoundary` 默认为 `"execution-context"`：仅合并与最新 Run 具有相同 `adapter`（`name`、`contract`、`behaviorRevision`）、`model`、`reasoningEffort`、`models` 与 `flags`（如 `candidateVersion`）的历史 Run。

   随 Eval 变化的 `plugins` 不计入执行上下文边界。
   缺少已封存执行上下文的 Run（例如零发布 Attempt，`context` 缺席）绝不跨 Run 合并。
   因此升级 `candidateVersion` 或切换 `model` 后，旧版本成绩不会静默混入新版本的实验分数。
   确需跨版本或跨配置无约束汇总时，才显式传入 `historyBoundary: "none"`。

## 读取语义与边界 {#semantics}

| 维度 | 契约语义 | 发布站点时的推荐做法 |
| --- | --- | --- |
| `includeHistory` | 默认 `false`，`listRuns` 与 `readExperimentSnapshot` 均按每个 Experiment 仅取最新一次 Run。 | 公开站点构建保持默认 `false`；开发期按需显式开启 `true`。 |
| 局部重跑 | `niceeval exp <exp> <eval>` 产生的最新 Run 只含该子集；默认快照只返回该子集。 | 发布前补跑一次完整 `niceeval exp <exp>`，借缓存复用把全量活跃 Eval 收进最新 Run。 |
| 版本与配置边界 | `includeHistory: true` 默认使用 `historyBoundary: "execution-context"`，按执行上下文隔离版本与模型；`"none"` 解除边界。 | 保留默认 `"execution-context"` 防止跨版本混分；`states` 可在选主 Run 前过滤非终态 Run。 |
| 退役 Eval | 删除 Eval 不改写历史 Run；完整运行后的最新 Run 不再包含退役 Eval。 | 依赖默认 `includeHistory: false` 自动排除退役 Eval；启用 `includeHistory: true` 时若配置未变，历史退役 Eval 仍会出现。 |
| `listRuns` 筛选顺序 | 默认先选每个 Experiment 最新一次 Run，再应用 `states`、`labels`、前缀与 ID 筛选；最新 Run 不匹配时旧 Run 不补位。 | 读取公开导出文件（只含已封口 Run）无需历史回退；若读取含 `active` Run 的本地开发库，传入 `includeHistory: true` 再按需去重。 |

## 结果

一条完整的发布流程由“完整缓存复用运行 → `run export --public --overwrite` 原子交付 → `withInspectionReader` 默认快照读取”闭合。
导出文件自洽、脱敏且通过完整性校验，消费端读取的分数、覆盖度与 Attempt 详情与官方 CLI 同源，不会出现局部重跑丢题、跨版本混分或残留密钥泄漏。

| 情形 | 预期结果与下一步 |
| --- | --- |
| `.niceeval/published.sqlite` 已存在且未传 `--overwrite` | 命令以 `record-command-conflict` 失败并保留原文件；追加 `--overwrite` 执行原子替换。 |
| 导出时检测到未脱敏密钥，或显式 `--env-file` 不存在 | 命令 fail-closed 失败，原 `.niceeval/published.sqlite` 保持不变，临时目录自动清理。 |
| `--out` 指向目录或项目正在使用的 `.niceeval/record.sqlite` | 即使带 `--overwrite` 也会被拒绝，避免破坏运行中的项目库。 |
| 最新 Run 是局部重跑且尚未执行完整运行 | 默认 `readExperimentSnapshot` 只含重跑子集；发布前执行 `niceeval exp <exp>` 复用缓存补全，或预览时传 `{ includeHistory: true }`。 |
| 升级 `candidateVersion` 或 `model` 后只跑了部分题 | `{ includeHistory: true }` 在默认 `historyBoundary: "execution-context"` 下不会混入旧版本成绩，只呈现新版本已跑题目。 |
| 本地项目库中某 Experiment 最新 Run 为 `active` | `listRuns({ states: ["completed", "interrupted", "failed"] })` 会跳过该 Experiment；传 `includeHistory: true` 或先等 Run 收口后再导出。 |

## 相关契约

- [Inspection Library · 高层只读读取与公开脱敏](../library.md#high-level-reader) —— `withInspectionReader`、`InspectionExperimentSnapshotOptions` 与脱敏配置。
- [Inspection · 默认快照与历史读取](../README.md#latest-recorded-results) —— 默认最新计划与显式历史读取不变量。
- [Run CLI · 导出可移植 Record](../../run/cli.md#run-export) —— `niceeval run export` 的 `--public`、`--overwrite` 与原子交付规则。
- [Experiments · Reuse planning](../../experiments/architecture/cache.md) —— 缓存复用、身份差异与 `carried` 沿用规则。
- [自定义 Benchmark 网页接入面](../../../design/benchmark-web-consumption.md) —— 外部网页与 NiceEval 公共边界的长期设计考量。
