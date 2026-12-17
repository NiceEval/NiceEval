import { defineEval } from "niceeval";
import { equals, jsonMentionsAnyPath, not } from "niceeval/expect";

export default defineEval({
  test(t) {
    const sensitive = jsonMentionsAnyPath(["NiceEval/NiceEval"]);
    t.check(sensitive.name, equals(jsonMentionsAnyPath(["NiceEval/NiceEval"], { ignoreCase: false }).name));
    t.check("https://github.com/niceeval/niceeval/docs", not(sensitive));
    t.check(
      { nested: ["https://github.com/niceeval/niceeval/docs"] },
      jsonMentionsAnyPath(["NiceEval/NiceEval"], { ignoreCase: true }),
    );
    t.check("SECRETS/api.key", jsonMentionsAnyPath(["secrets"], { ignoreCase: true }));
    t.check("ſecrets/api.key", jsonMentionsAnyPath(["secrets"], { ignoreCase: true }));
    t.check("ς/file", jsonMentionsAnyPath(["σ"], { ignoreCase: true }));
    t.check("K/file", jsonMentionsAnyPath(["k"], { ignoreCase: true }));
    t.check("AGENTS-old/a.ts", not(jsonMentionsAnyPath(["agents"], { ignoreCase: true })));
    t.check("AGENTS\\.\\nested/a.ts", jsonMentionsAnyPath(["agents/nested"], { ignoreCase: true }));
  },
});
