# Inspection Library

在 Node.js 中，用 `niceeval/inspection/host` 的 `withInspectionQuery` 从 Record 读取固定 Inspection operation。
协议的 Schema、请求解码与结果类型由 `niceeval/inspection` 提供，浏览器也可使用该协议入口。

## 单个读取作用域

```ts
import type { InspectionQuery } from "niceeval/inspection";

declare function withInspectionQuery<A>(
  input: { readonly cwd: string; readonly recordPath?: string },
  read: (query: InspectionQuery) => A | Promise<A>,
): Promise<A>;
```

`cwd` 指向项目目录。省略 `recordPath` 时读取项目 Record，指定时按 CLI `--record` 的规则读取外部 Record。
查询对象通过 `inspect(operation)` 执行固定 operation，返回对应的成功 document。失败时 Promise 拒绝。

一次调用固定一个 `PublicationCutoff`。Host 在回调返回或失败后释放 reader。
回调必须等待自己发起的查询完成。作用域外调用已取得的 query 会拒绝。
每次调用拥有独立 reader，当前项目目标仍通过 CLI 或 View 读取。

## Attempt 安装事实 {#attempt-install-facts}

`query.inspect({ kind: "attempt.get", locator })` 在结果的 `attempt.agentInstall` 字段返回已封存的 Agent 安装事实。
其身份由 Agent 名、精确版本和安装修订组成。修复成功时，`probeMissReason` 说明为何需要修复。
`repairFailureReason` 适用于就地修复失败后重装成功的情况，即使该原因与 `probeMissReason` 相同也保留。

```ts
type AgentIdentity = { readonly agent: string; readonly version: string; readonly revision: string };
type AgentInstallFact =
  | { readonly outcome: "hit"; readonly identity: AgentIdentity }
  | { readonly outcome: "repaired"; readonly identity: AgentIdentity; readonly probeMissReason: string }
  | {
      readonly outcome: "installed";
      readonly identity: AgentIdentity;
      readonly probeMissReason: string;
      readonly repairFailureReason?: string;
    };
type AgentInstallRead =
  | { readonly state: "available"; readonly value: readonly AgentInstallFact[] }
  | { readonly state: "unavailable"; readonly reason: "not-recorded" | "invalid" };
```

`not-recorded` 表示 Record 缺少该 attachment。无法解码已保存的 attachment 时返回 `invalid`。
封存规则见 [Attempt 安装事实](../adapters/architecture/agent-install.md#attempt-install-facts)。

## 续读

Library 与 `show --json` 使用相同的 operation 和 continuation。
在 source、cutoff 和请求一致时，可把 CLI 返回的 token 交给 Library，也可将 Library 的 token 交给 CLI。
将每页 token 原样放入下一次 `inspect` 请求。遇到 `restart-required` 时，从第一页重新开始。

工具命令预览超限时，`argv.evidenceId` 指向已封存的逻辑 argv。较长的 tool-call 详情也在 `command.content` 返回该证据身份与长度。
用 `attempt.trace.detail` 的 `execution-evidence` selector 读取这个身份。下一页的 `offset` 使用上一页的 `nextOffset`。
将各页 `base64` 解码并按顺序拼接后，再按 UTF-8 JSON 解码 executable、args 与归一方式。

```ts
import { withInspectionQuery } from "niceeval/inspection/host";

const runIds = await withInspectionQuery({ cwd: process.cwd() }, async (query) => {
  const ids: string[] = [];
  let continuation: string | undefined;
  do {
    const page = await query.inspect({
      kind: "run.list",
      ...(continuation === undefined ? {} : { continuation }),
    });
    ids.push(...page.runs.map(({ runId }) => runId));
    continuation = page.continuation;
  } while (continuation !== undefined);
  return ids;
});
```

## 高层只读读取与公开脱敏 {#high-level-reader}

外部站点与 CI 脚本无需依赖内部存储格式，可通过 `niceeval/inspection/host` 的 `withInspectionReader` 直接按固定 `PublicationCutoff` 读取已闭合的 Run 摘要、Experiment 合并快照、Eval 展示元数据与 Attempt 详情。

```ts
import { withInspectionReader, collectEnvRedactionSecrets } from "niceeval/inspection/host";

const runs = await withInspectionReader(
  {
    cwd: process.cwd(),
    recordPath: "data/benchmark.sqlite",
    redaction: { secrets: collectEnvRedactionSecrets({ envFile: ".env" }) },
  },
  async (reader) => {
    const list = await reader.listRuns({ experimentPrefix: "skill-ab" });
    const snapshot = await reader.readExperimentSnapshot("skill-ab/codex-astra-with-skill");
    return { list, snapshot };
  },
);
```

`InspectionReader` 拥有以下只读方法，底层的固定 operation 仍可通过 `reader.query` 调用：

- `listRuns(filter?)`：按 `experimentPrefix`、`experimentIds`、`runIds`、`labels` 或 `states` 筛选 Run，返回包含模型、`flags`、`labels`、覆盖度、Verdict 计数、分数（含 `rawEarned` 与 `zeroedByGateCount`）、费用、Token 用量与总耗时的 `InspectionRunHeader[]`。
- `readExperimentSnapshot(experimentId)`：返回该 Experiment 按最新已发布单元格合并后的 `InspectionExperimentSnapshot`，包含每个 Eval 的展示元数据（`description` 与 `tags`，来自 Run 附着的 `niceeval.eval-presentation`；历史缺失时为空）以及各格 `originRunId` 与 `@locator`。
- `readRunSnapshot(runId)`：返回单次 Run 的 `InspectionRunSnapshot`，同样附带该 Run 封存的 Eval 展示元数据与全部单元格。
- `readAttemptDetail(locator, options?)`：一次汇总 `attempt.get`、`attempt.assertions`（展平 `rationale`、`citations` 与 `observedSummary`）、有界 `trace`、`timing`、默认跳过 lockfile 与构建缓存目录的有界 `diff`、`diagnostics` 与 `notes`。

配置 `redaction` 后，读取器在结果越过 SDK 边界前自动脱敏凭据模式、宿主机用户路径与显式密钥，并执行 fail-closed 泄漏检查；检测到任何未脱敏密钥时抛出 `PublicRedactionError`（`code: "unredacted-secret-detected"`）。
跨运行时协议入口 `niceeval/inspection` 同时导出纯脱敏函数 `redactPublicText`、`redactPublicValue`、`assertNoUnredactedSecrets`、`PublicRedactionError` 以及全部读取器返回类型，不依赖 Node.js。
