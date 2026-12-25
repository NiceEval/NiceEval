# 失败后进入收尾 Sandbox

一条使用 E2B 的 Eval 在本地运行失败。
没有内置 Provider 满足 `auto`，默认策略会销毁失败的 Sandbox。项目先一次性声明停驻，并接受 dormant 数据没有服务端到期：

```ts
// niceeval.config.ts
export default defineConfig({
  sandboxRetention: {
    release: "retain",
  },
});
```

之后用户不需要在运行前猜中失败，也不需要带留存 flag：

```bash
niceeval exp local onboarding/tool-first
```

运行开头先显示求值策略与 Provider 能力：

```text
SANDBOX RETENTION  retain failed · release retain · idle 24h
  e2b  suspend, no provider expiry
```

Attempt 完成后，Runner 先写完 Verdict 证据，再执行 Agent teardown、cleanup 与 Sandbox lifecycle teardown。
Provider 随后停驻 Sandbox，摘要只显示数量和管理入口：

```text
1 sandbox suspended for post-teardown inspection — niceeval sandbox list
```

用户先核对 checkpoint：

```bash
niceeval sandbox list
```

```text
rtn_8f3a  e2b  dormant  fresh post-teardown · cleanup complete · @1efw5…  no provider expiry
```

再进入 Sandbox：

```bash
niceeval sandbox enter rtn_8f3a
```

CLI 在 shell 前再次说明它不是 Verdict 瞬间快照：

```text
checkpoint: fresh post-teardown · @1efw5… · cleanup complete
guarantee: filesystem only · active until 2026-08-08T10:00:00Z
```

用户可以检查 workdir 外安装、忽略文件和最终 PATH，也可以手工重跑准备命令。
shell 退出后 Sandbox 重新停驻。不再需要时用 `niceeval sandbox delete rtn_8f3a` 销毁。

Verdict 时的 Agent 行为、归因 diff 与命令证据仍从 Record 读取：

```bash
niceeval view run:<run-id>
niceeval show @<locator> execution
```

View 页面再从 Run/Attempt 导航选择 `@1efw5…` 对应的 Attempt。

如果 cleanup 已删除目标状态，retained environment 不补造它。
Record 是判定证据，停驻 filesystem 只是额外调试面。
