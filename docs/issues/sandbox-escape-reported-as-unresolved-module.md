# Passing t.sandbox to a helper is reported as an unresolved module

## Observation

An Eval that passes `t.sandbox` to a helper function is planned as `Cannot plan: an imported module could not be resolved` in `niceeval exp --dry` (0.24.2). Every import in the file resolves. The JSON plan reports `dynamic-module-unresolved` at the line and column of `test(t)`, not at the call that caused it.

The Attempt still runs, but its result is never reused, so each run pays for it again.

## Reproduction

```ts
export default defineEval({
  async test(t) {
    await t.send("hi");
    await helper(t.sandbox);
  },
});
```

Run `niceeval exp <experiment> --dry`.

## Expected behavior

- The message names the real cause: `t.sandbox` is passed out of `test`, so NiceEval cannot tell which files are uploaded.
- The location points to the expression that passes `t.sandbox`.
- "Cannot plan" is not used for an Attempt that will run. It should say that it runs every time.
- Passing `t` to the same helper is planned as reusable today, although the helper can reach the same Sandbox. The two forms should be treated the same way.

## Impact

The author looks for a broken import that does not exist, and pays for the Eval on every run.
