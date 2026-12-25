# Docker Provider —— 架构

本地 Docker Provider 的实现。公开用法见 [Docker](../../library/providers/docker/README.md)；所有 Provider 共用的契约见 [Architecture](../README.md)。

## 实例与命令

最常用、最便宜:无需任何云 token,本地有 Docker 即可。要点:

- **保活容器** —— 用 `node:24-slim` 起一个 tail 日志文件的长生命周期容器,后续命令用 `docker exec` 进去跑(`AutoRemove` 在 stop 时移除)。
- **执行身份沿用镜像声明** —— 默认以镜像 `USER` 声明的用户跑命令(未声明按 Docker 语义是 root);factory `user` 替换整个 Sandbox 的默认身份,命令传 `{ user: "root" }` 时只这一条换身份(见 [Library · 执行身份](../../library/README.md#执行身份))。npm 全局目录与 `PATH` 注入按实际执行身份的 home 定位,不硬编码 UID。
- **slim 镜像补全** —— `apt-get install ca-certificates git`(slim 不带)。
- **文件上传** —— 用 tar 打包 `putArchive` 进容器,随后 `chown` 到执行身份修正属主(putArchive 以 root 写入)。
- **多路复用流** —— Docker 的 exec 流把 stdout/stderr 复用在一条流上(8 字节头 + payload),需要按帧拆分。
- **超时** —— 命令到点销毁流并报错;上限按[时限归属](../README.md#命令时限与实例寿命)从 attempt deadline 派生。

这条路径不把 Docker API 交给 Agent。
`dockerAccess` 的宿主 socket 与 DinD 写法会被拒绝，见[在 Sandbox 内使用 Docker](../../README.md#docker-inside-sandbox)。

```typescript
const sandbox = await createSandbox({ provider: "docker", runtime: "node24", timeoutMs });
for (const file of workspaceFiles) await sandbox.writeBytes(file.path, file.content);
await sandbox.runCommand("npm", ["install"]);     // cwd 省略 → workdir
```

## Compose case

Docker provider 直接把任务 Compose 当原生运行时输入,不先编译成 NiceEval 的 services 词汇。
NiceEval 只生成必要的 overlay:

- 标记或补出 `workspaceService`;
- 注入 attempt 身份、受管目录与凭据引用;
- 应用资源上限和网络策略;
- 为收尾、孤儿核对与留存写 project label。

启动前先按 BuildKey 执行 `docker compose build`,命中 BuildKit cache 时只做增量核对;随后 `docker compose up --detach --wait`。
Compose 自己处理 `depends_on`、healthcheck、网络 DNS、`extra_hosts`、volume 与逐服务构建。


未知 Compose 字段不因 NiceEval parser 没见过就拒绝。
真正破坏核心不变量的字段由 Docker case 明确列黑名单；错误必须在 physical planning 点名字段与理由,早于携带、构建和资源创建。

黑名单包含以下声明：

- 让 main 容器脱离受管网络、替换受管 workdir,或让任一 service 挂载 Docker socket；
- 为任一 service 声明固定 `container_name`；
- 让非 `external` 的 network、volume、config 或 secret 使用不随 Compose project 变化的全局名称；
- 顶层 `include`,以及任意 `services.*.extends.file`。

命名空间检查以 Compose 合成后的有效模型为准,涵盖同文件 anchor、merge、插值与 service extends。
Provider 用两个不同的哨兵 project 求值同一份 file 与 env；受管资源的有效名称必须在两份模型中分别按 `<project>_<logical-key>` 变化。

完整模型只驻留规划内存,不落盘、不进入日志或错误正文,避免展开后的 credential env 值泄漏。
无法取得有效模型或解码其 JSON 时规划失败,不能跳过检查。

`external: true` 明确表示资源不归本 Case 创建和回收,因此保留其外部名称。
Compose 的第二文件入口不属于当前 CaseKey 的输入闭包；`include` 与任意 `extends.file` 必须拒绝,不能读取后仍用主文件身份携带结果。同文件复用用 anchor、merge 或不带 `file` 的 service extends。

`dns`、`extra_hosts`、自定义 networks 与 sidecar 隔离可以直接构成题目语义,Docker case 不把它们归一化掉。
Agent 只能进入 main 容器;sidecar 文件系统只经题目网络交互或受控的判分采证接口可见——把 sidecar 合并进主 Sandbox 会改变题目,不属于合法降级。

主容器进入 ready 后才交给 Agent;判分完成前整组保持存活。
任一必需服务提前退出时，Attempt 形成 `errored` Verdict，并附服务状态与日志的 Observability，不折叠成 Agent 行为的 `failed` Verdict。
收尾按 case 自己的资源句柄执行 `compose down`;部分启动、中断与超时同样走整组 finalizer。

逐服务日志由 `ServiceController` 取得并按有界 command / diagnostics 进入 Observability；需要保留的大型具类型捕获才进入 Artifacts。Artifact 声明只引用主 Sandbox 时所有 provider 都能运行,引用 sidecar 时启动期要求 `services` 能力并校验服务名存在。

## Before cache snapshot driver

单容器 Docker 以 `RunPrepared` 能力进入[准备图](../before-cache.md#provider-能力)，协议、账本与回收由 core 负责，见 [远端 snapshot Before cache](../remote-snapshot-cache.md)。driver 只提供下列原语：

| 成员 | Docker 的实现 |
|---|---|
| `preserves` | 磁盘 `/`；不含内存与进程 |
| `sourceUsableAfterSnapshot` | `true`：提交后容器恢复运行，可以继续执行下一个动作 |
| Base 身份 | 镜像的 exact image ID。起点是 Dockerfile 时，用本次构建结果的 image ID |
| `baseReference` | 镜像引用；Dockerfile 用 context、文件名、target、build args 与平台的摘要，不含文件内容，所以修改 Dockerfile 后新前缀取代旧前缀 |
| execution domain | Docker images Domain，与构建镜像缓存相同 |
| `createSnapshot` | 暂停容器后 `docker commit`，得到镜像 `niceeval-before-cache:<snapshot_name>` |
| `deleteSnapshot` | 只移除自己的 tag，不使用 force。仍有容器使用时返回 `in-use` |
| `containsSensitive` | 在宿主读取 `docker export` 的字节流与容器配置，镜像不需要安装 Node.js |
| `instanceExists` | 按容器 ID 查询；没有 ID 时查询使用该镜像的容器 |

读取、恢复或删除镜像前先核对它的 label：`io.niceeval.cache.kind` 为 `before-cache-snapshot`，名称与 Domain 和账本一致。其它镜像一律不动。

下列情形不缓存，before 在每个 Attempt 内真实执行：

- 镜像声明了 `VOLUME`，因为 `docker commit` 不包含卷里的内容；
- 容器使用只读 rootfs 或 tmpfs；
- 准备动作新增了可写挂载，或容器里含有已知敏感字节。

### 提交前后的一致性

提交前执行 `sync` 并暂停容器，保存的是那一刻的磁盘内容，与云 Provider 的磁盘 snapshot 一致。进程和内存不在其中。

before 动作里启动的后台服务会因此留下痕迹：恢复后的容器里没有这个进程，但它的锁文件或 PID 文件还在，服务可能拒绝再次启动。处理方法有两种：

- 在同一个 before 动作里正常停止服务，再结束动作；
- 把启动命令写进传给 `before` 的回调函数。回调不缓存，在每个 Attempt 内执行。

### 从旧版本升级 {#docker-before-cache-upgrade}

旧版本保存的准备镜像不迁移，第一次运行会重新准备。旧镜像与当前镜像的 kind 不同，可以用 Docker CLI 单独列出并删除：

```bash
docker image ls --filter label=io.niceeval.cache.kind=sandbox-before-cache
docker image ls niceeval-agent
docker image rm <image-id>...
```

`niceeval-agent` 是旧版本为 Dockerfile 起点保存的 Agent 安装结果，由[派生节点](../remote-snapshot-cache.md#agent-派生节点)取代。

## Provisioning 对账与重试

通用分类与两道防线见 [Architecture · Provisioning 失败与重试](../README.md#provisioning-失败与重试)。Docker 与 Docker Compose 的对账通道与重试面：

- **Docker** —— 容器创建时即带 provision token label(与留存候选的 `niceeval.keep-candidate` 标签同一机制),对账 = 按 label 查询本地容器、force remove(容器已不存在视作对账完成)。create 闭包在容器创建后还有 start、基础工具安装、工作区属主一串 exec,这些步骤失败由 kill-on-failure 直接 force remove。拒绝类主要是拉镜像限流(发生在容器创建之前)。
- **Docker Compose** —— build 与 up 都复用同一套瞬时分类和退避。build 以同一 BuildKey 重建即可收敛。
- up 的 projectName 与 overlay 在整个重试闭包内固定，每次重试前先对同一 project 执行独立于 Attempt signal 的有界 `compose down --volumes --remove-orphans`，清掉半启动服务后再 up。
- 附着主服务后由 Docker provider 探测分类账所需的 git；题目镜像没带时以 root 通过已有的 apt/apk/dnf/yum 补齐，而不是要求每条 Eval 修改 Dockerfile。
- 整个 case 最终仍由主实例及伴随资源的 finalizer 回收；即使前向工作已经 timeout/cancel，finalizer 也拿新的 8s cleanup signal。
- 只有真实回收成功才解除 registry 所有权；失败追加 `sandbox-stop-failed` Observability diagnostic、保留 project labels 供同轮强清重试或原生 CLI 工具事后回收，不改写原 Attempt 的 Verdict。

## Cache inventory projection

`niceeval docker cache inventory` 与 `docker cache gc` 管理构建镜像。before 前缀登记在 snapshot 账本，由 [`niceeval sandbox cache`](../../cli.md#远端-snapshot-before-cache-库存与清理) 查看与清理。

Docker cache repository 以单个只读 operation 在同一 transaction snapshot 中列出 entry 及其 active lease 与 hold。该 operation 不做 startup reconcile、lease prune、provider mutation 或 GC planning。公开 identity 只包含定位镜像所需的 build key、tag 与 image ID；holder、operation lineage 和 GC lock 留在 repository 内部。

作为某个 before 前缀 Base 的构建镜像不进入 GC 候选：删除后重新构建会得到新的 image ID，前缀随之失效。
