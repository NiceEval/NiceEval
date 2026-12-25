# 没人等待的 async 函数里 .require() 不满足会让 exp 进程退出

## 观察

Eval 在没有人等待的 `async` 函数里使用 `.require()`，检查不满足时，整个 `niceeval exp` 进程以 `UnhandledPromiseRejection` 退出。报错只有 `reason "#<Object>"`，不指出 Eval 或源码行。

版本：源码提交 `78d977754`，Node.js v26.15.1，macOS。不涉及 Sandbox 或模型。

## 复现

```ts
import { setTimeout } from "node:timers/promises";
import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  async test(t) {
    [1].forEach(async () => {
      await t.check(1, equals(2)).require();
    });
    await setTimeout(50);
  },
});
```

用任意 Experiment 运行这个 Eval：`niceeval exp <experiment> --json`。

## 期望

作者能在运行前或报错里看到是哪一行没有等待。

## 影响

进程中途退出，没有输出 receipt。

## 已知边界

`forEach` 回调返回的 Promise 由作者代码创建，契约写明由作者负责等待，见 `docs/feature/assertions/README.md#missing-await`。直接漏写 `await` 的 `.require()` 与 `t.group()` 已只影响所在的 Attempt，不属于本条。

## 来源

修复漏写 `await` 的 `.require()` 时，用构建后的 CLI 实测得到。
