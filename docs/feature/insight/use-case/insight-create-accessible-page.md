# 制作可访问页面

维护者需要打开本机 Insight，先看可比较的 Experiment 全貌，再安全进入具体 Run：

```sh
niceeval view
```

命令在 session、SPA assets 与只读 transport 都准备好后才打开浏览器。Worker 固定一个 `PublicationCutoff`；Header
右上角先显示 `Experiments` selector，再显示 `Language`。切换 selector 会更新 Results 与 URL，同时保留当前语言。

## 观察启动与关闭

```text
$ niceeval view --no-open --port 43173
niceeval view — open in a browser:
http://127.0.0.1:43173/#<one-time-credential>
```

URL 中的 session material 只留在本机。浏览器关闭或收到中断后，View 关闭 listener、失效 session 并释放读取资源。
首次打开时，浏览器用 fragment 中的一次性凭据换取该 View 实例的 HttpOnly session，并从地址栏移除凭据。
同一浏览器可以同时打开不同端口的 View；每个实例的会话独立，打开另一个实例后，已有 Attempt 详情仍可硬刷新。
脚本可使用 `--json` 读取 `ready` 的 URL，等待 HTTP 可用，并在受控停止后读取 `closed`。
事件不带 `protocol`、`format` 或 `schemaVersion`；启动失败没有 ready，通过退出码和 stderr 反馈。

Results 显示 Summary cards、指标、Experiment 比较、成本 × 通过率或分数散点图，以及 Experiment → 可选 Eval 路径组 → Eval →
Attempt table。散点图以成本为横轴，以已关闭的通过率或分数为纵轴。Run identity 作为 Attempt provenance 保留，并可打开 exact
Run debugger。页面组件不另写 SQL，不重算成员、分母、成本或指标。

## 看清当前项目还缺什么

默认 Results 回答“当前项目还缺哪些结果”，与默认 `niceeval show` 读取同一个 `project.get` result：

- Summary cards 先显示 `Up to date N/M`、`Need a run K` 与 `Failed or errored F`，再显示最新结果的判定、通过率或分数；有缺口时通过率带 `partial` 标记。
- `Needs attention` 按 Experiment 列出失败、错误与需要运行的位置及原因；页面含多个 Experiment 时，每组标题另写各自的计数。
- 散点图之后是层级 table，每行显示判定或分数与 Attempt 链接。切换到 `Historical results` 后，同一页显示各 Experiment 最近一次 Run 的记录，可以打开对应的 Attempt debugger。切回后当前指标保持不变。
- 有失败的 Experiment 显示可复制的 `niceeval exp <experimentId> --rerun`，有位置需要运行时显示 `--dry`。
- 已删除的 Experiment 只在 `Historical results` 中列出最近一次 Run 的链接，不计入当前分母。

当前目标求值失败时，Results 显示错误与固定历史入口，不把历史 Overview 冒充成当前结果。
`run:` 预选和 Run、Attempt debugger 仍读取固定历史事实，不受当前目标影响。

`active` Run 已发布 Attempt 立即可见，空 Planned attempt 显示 pending。发现更新时页面只提示；用户确认后才在新的
`PublicationCutoff` 准备结果并原子切换。准备期间仍可切换 Experiment；切换后会废弃为旧选择准备的候选，旧页面继续可读。
最终提交时短暂暂停 selector、详情操作与导航；提交完成后，暂缓的 Back 或 Forward 继续前往原目标，并读取新发布的结果。
准备失败可重新确认刷新；若连接中断导致提交结果无法确认，页面提供重新加载入口，再恢复审阅。
中英语言切换不影响 cutoff、identity、URL 或结果。

主仓 Preview 使用仓库合成 Run facts，只做第一方 UI dogfood，不取得本机 session 或真实项目数据。
