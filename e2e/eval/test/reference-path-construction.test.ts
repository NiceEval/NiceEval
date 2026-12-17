import { jsonMentionsAnyPath } from "niceeval/expect";
import { expect, test } from "vitest";

// @feature docs/feature/assertions/README.md
test.concurrent.each(["secrets/**", "secret?.key"])("路径禁区拒绝不受支持的 glob：%s", (path) => {
  expect(() => jsonMentionsAnyPath([path])).toThrow(TypeError);
  expect(() => jsonMentionsAnyPath([path])).toThrow(/glob.*directory/iu);
  expect(() => jsonMentionsAnyPath([".env", "secrets"])).not.toThrow();
});
