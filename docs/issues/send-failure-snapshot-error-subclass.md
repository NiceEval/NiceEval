# 发送失败的快照丢失 Error 子类的 stack 与私有字段

## Expected Behavior

自定义 Adapter 直接抛出 Error 子类作为 SendFailure 时，重试分类器和错误呈现得到的对象保留 `stack`，依赖 `#private` 字段的 getter 可以正常读取。

## Current Behavior

`packages/niceeval/src/context/turn-snapshot.ts` 的 `snapshotSendFailure` 用 `Object.create` 加属性描述符复制失败对象。实测副本的 `stack` 是 `undefined`，读取依赖 `#private` 字段的 getter 会抛出 `TypeError`。

## Impact

只影响把 Error 实例本身当作 SendFailure 抛出的自定义 Adapter。`makeSendFailure` 返回的普通对象不受影响。

## Minimal Reproducible Example

定义一个带 `#private` 字段和对应 getter 的 Error 子类，使它满足 SendFailure 的形状，在 Adapter 的 `send` 中抛出，并在 `classifySendFailure` 中读取 `stack` 和该 getter。

## Context

代码复审时在本地副本中实测发现。复制的目的是让 Adapter 之后修改 `events` 或 `usage` 不影响交互记录，修复时需要保留这一点。
