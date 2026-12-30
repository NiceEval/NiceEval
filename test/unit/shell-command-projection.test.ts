import { describe, expect, test } from "vitest";
import { parseAmpStream } from "../../packages/niceeval/src/agents/amp-stream.ts";
import { parseAntigravityPrint } from "../../packages/niceeval/src/agents/antigravity-print.ts";
import { parseDeepSeekHarnessRun } from "../../packages/niceeval/src/agents/deepseek-harness-transcript.ts";
import {
  createClaudeSdkEventStream,
  createCodexThreadEventStream,
} from "../../packages/niceeval/src/agents/sdk-streams.ts";
import { commandMatch, evaluateBooleanMatch } from "../../packages/niceeval/src/assertions/match.ts";
import {
  commandProjection,
  notCommandProjection,
  opaqueCommandProjection,
  projectShellCommand,
} from "../../packages/niceeval/src/o11y/command-projection.ts";
import { deriveLogicalToolOccurrences } from "../../packages/niceeval/src/o11y/derive.ts";
import { parseBubTranscript } from "../../packages/niceeval/src/o11y/parsers/bub.ts";
import { parseClaudeCodeTranscript } from "../../packages/niceeval/src/o11y/parsers/claude-code.ts";
import { parseCodexTranscript } from "../../packages/niceeval/src/o11y/parsers/codex.ts";
import { parseHermesTranscript } from "../../packages/niceeval/src/o11y/parsers/hermes.ts";
import { parseOpenClawTranscript } from "../../packages/niceeval/src/o11y/parsers/openclaw.ts";
import { parseOpenCodeTranscript } from "../../packages/niceeval/src/o11y/parsers/opencode.ts";
import type { CommandProjection, StreamEvent } from "../../packages/niceeval/src/o11y/types.ts";

function available(executable: string, args: readonly string[] = []): CommandProjection {
  return commandProjection({ state: "available", executable, args });
}

function startedCommands(events: readonly StreamEvent[]): readonly (CommandProjection | undefined)[] {
  return events.flatMap((event) =>
    event.type === "operation.started" && event.operation.kind === "tool" ? [event.operation.command] : [],
  );
}

describe("projectShellCommand", () => {
  test("returns opaque unsupported-protocol for non-string, empty, whitespace, or empty executable", () => {
    for (const value of [undefined, null, 0, 123, true, {}, [], "", "   ", "\t\n  ", "''", '""', "'' arg"]) {
      expect(projectShellCommand(value), `input=${JSON.stringify(value)}`).toEqual(
        opaqueCommandProjection("unsupported-protocol"),
      );
    }
  });

  test("parses simple commands, quoting, backslash escapes, and word concatenation", () => {
    expect(projectShellCommand("ls -la")).toEqual(available("ls", ["-la"]));
    expect(projectShellCommand("  git   status\t--short  ")).toEqual(available("git", ["status", "--short"]));
    expect(projectShellCommand("echo 'hello world'")).toEqual(available("echo", ["hello world"]));
    expect(projectShellCommand("echo 'it'\\''s fine'")).toEqual(available("echo", ["it's fine"]));
    expect(projectShellCommand("printf '%s' '' \"\"")).toEqual(available("printf", ["%s", "", ""]));
    expect(projectShellCommand('echo "say \\"hi\\" \\\\ bye"')).toEqual(available("echo", ['say "hi" \\ bye']));
    expect(projectShellCommand('printf "a\\nb"')).toEqual(available("printf", ["a\\nb"]));
    expect(projectShellCommand('echo "\\$HOME" "\\`date\\`"')).toEqual(available("echo", ["$HOME", "`date`"]));
    expect(projectShellCommand("ls my\\ file.txt")).toEqual(available("ls", ["my file.txt"]));
    expect(projectShellCommand("echo foo\\;bar \\$HOME \\* \\? \\[ \\~/dir foo\\\\")).toEqual(
      available("echo", ["foo;bar", "$HOME", "*", "?", "[", "~/dir", "foo\\"]),
    );
    expect(projectShellCommand('git commit -m"hello world"')).toEqual(available("git", ["commit", "-mhello world"]));
    expect(projectShellCommand("echo 'foo'\"bar\"baz")).toEqual(available("echo", ["foobarbaz"]));
    expect(projectShellCommand("echo 'line1\nline2' \"line3\nline4\"")).toEqual(
      available("echo", ["line1\nline2", "line3\nline4"]),
    );
    expect(projectShellCommand("logseq query '[:find ?e :where [?e :block/title ?t]]'")).toEqual(
      available("logseq", ["query", "[:find ?e :where [?e :block/title ?t]]"]),
    );
    expect(projectShellCommand('echo "pipe | && ; > < * ? [0] ~"')).toEqual(
      available("echo", ["pipe | && ; > < * ? [0] ~"]),
    );
    expect(projectShellCommand("echo '$HOME `pwd` *.ts | && ; \\'")).toEqual(
      available("echo", ["$HOME `pwd` *.ts | && ; \\"]),
    );
    expect(projectShellCommand("git show HEAD~1")).toEqual(available("git", ["show", "HEAD~1"]));
    expect(projectShellCommand("echo foo#bar")).toEqual(available("echo", ["foo#bar"]));
    expect(projectShellCommand("dd if=/dev/zero of=/dev/null")).toEqual(
      available("dd", ["if=/dev/zero", "of=/dev/null"]),
    );
    expect(projectShellCommand("curl -X POST \\\n  https://example.com")).toEqual(
      available("curl", ["-X", "POST", "https://example.com"]),
    );
  });

  test("delegates parsed argv through commandProjection logical-command/v1 normalizer", () => {
    expect(projectShellCommand("pnpm exec vitest run")).toEqual({
      kind: "command",
      original: { state: "available", executable: "pnpm", args: ["exec", "vitest", "run"] },
      logical: {
        state: "available",
        executable: "vitest",
        args: ["run"],
        normalizer: "logical-command/v1",
        normalization: "pnpm-exec",
      },
    });
    expect(projectShellCommand("pnpm --silent exec logseq show 'Atlas'")).toEqual({
      kind: "command",
      original: { state: "available", executable: "pnpm", args: ["--silent", "exec", "logseq", "show", "Atlas"] },
      logical: {
        state: "available",
        executable: "logseq",
        args: ["show", "Atlas"],
        normalizer: "logical-command/v1",
        normalization: "pnpm-exec",
      },
    });
    expect(projectShellCommand("npx vitest run")).toEqual({
      kind: "command",
      original: { state: "available", executable: "npx", args: ["vitest", "run"] },
      logical: {
        state: "available",
        executable: "vitest",
        args: ["run"],
        normalizer: "logical-command/v1",
        normalization: "npx",
      },
    });
    expect(projectShellCommand("pnpm test")).toEqual({
      kind: "command",
      original: { state: "available", executable: "pnpm", args: ["test"] },
      logical: {
        state: "opaque",
        normalizer: "logical-command/v1",
        reason: "unsupported-wrapper-form",
      },
    });
    expect(projectShellCommand("pnpm -r test")).toEqual({
      kind: "command",
      original: { state: "available", executable: "pnpm", args: ["-r", "test"] },
      logical: {
        state: "opaque",
        normalizer: "logical-command/v1",
        reason: "multiple-executions",
      },
    });
    expect(projectShellCommand("npx -y vitest")).toEqual({
      kind: "command",
      original: { state: "available", executable: "npx", args: ["-y", "vitest"] },
      logical: {
        state: "opaque",
        normalizer: "logical-command/v1",
        reason: "unsupported-wrapper-form",
      },
    });
  });

  test("unwraps a single exact shell wrapper prefix and parses the inner command", () => {
    expect(projectShellCommand("/bin/bash -lc 'ls -la'")).toEqual(available("ls", ["-la"]));
    expect(projectShellCommand("bash -lc 'pnpm exec vitest run'")).toEqual(
      available("pnpm", ["exec", "vitest", "run"]),
    );
    expect(projectShellCommand("bash -c 'npx vitest run'")).toEqual(available("npx", ["vitest", "run"]));
    expect(projectShellCommand("/bin/bash -c 'git status'")).toEqual(available("git", ["status"]));
    expect(projectShellCommand("/bin/sh -c 'git status --short'")).toEqual(available("git", ["status", "--short"]));
    expect(projectShellCommand('sh -c "echo \'hello world\'"')).toEqual(available("echo", ["hello world"]));
    expect(projectShellCommand("/bin/bash -lc 'logseq show '\\''My Page'\\'''")).toEqual(
      available("logseq", ["show", "My Page"]),
    );
    expect(projectShellCommand("/bin/bash -lc pwd")).toEqual(available("pwd", []));

    // Inner compound or dynamic shell syntax must still be rejected after unwrapping.
    expect(projectShellCommand("/bin/bash -lc 'cd /tmp && ls'")).toEqual(opaqueCommandProjection("compound-shell"));
    expect(projectShellCommand("/bin/bash -lc 'ls | grep foo'")).toEqual(opaqueCommandProjection("compound-shell"));
    expect(projectShellCommand('/bin/bash -lc "ls\npwd"')).toEqual(opaqueCommandProjection("compound-shell"));
    expect(projectShellCommand("/bin/bash -lc 'echo $HOME'")).toEqual(opaqueCommandProjection("dynamic-shell"));
    expect(projectShellCommand('/bin/bash -lc "echo $HOME"')).toEqual(opaqueCommandProjection("dynamic-shell"));
    expect(projectShellCommand('/bin/bash -lc "echo \\$HOME"')).toEqual(opaqueCommandProjection("dynamic-shell"));
    expect(projectShellCommand("/bin/bash -lc 'ls *.ts'")).toEqual(opaqueCommandProjection("dynamic-shell"));

    // Empty inner payload returns unsupported-protocol.
    expect(projectShellCommand("/bin/bash -lc ''")).toEqual(opaqueCommandProjection("unsupported-protocol"));
    expect(projectShellCommand("/bin/bash -lc '   '")).toEqual(opaqueCommandProjection("unsupported-protocol"));

    // Non-exact or nested wrappers are fail-closed as compound-shell.
    for (const command of [
      "/bin/bash -lc 'ls -la' extra",
      "/bin/bash -lc ls -la",
      "/bin/bash -lc 'ls' && pwd",
      "/bin/bash -lc \"sh -c 'ls'\"",
      "bash -e -c 'ls'",
      "bash -o pipefail -c 'ls'",
      "zsh -c 'ls'",
      "bash -lc",
      "'/bin/bash' -lc 'ls'",
    ]) {
      expect(projectShellCommand(command), `wrapper=${command}`).toEqual(opaqueCommandProjection("compound-shell"));
    }

    // Non-`-c` script invocations remain normal available commands.
    expect(projectShellCommand("bash script.sh")).toEqual(available("bash", ["script.sh"]));
    expect(projectShellCommand("bash script.sh -c foo")).toEqual(available("bash", ["script.sh", "-c", "foo"]));
    expect(projectShellCommand("bash --version")).toEqual(available("bash", ["--version"]));
  });

  test("strictly rejects compound shell syntax and leading env assignments", () => {
    for (const command of [
      "ls | grep foo",
      "ls || echo fail",
      "cd /tmp && npm test",
      "sleep 1 &",
      "ls; pwd",
      "ls;",
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "cat < in.txt",
      "npm test 2>&1",
      "cat <<EOF",
      "cat <<< hi",
      "ls\npwd",
      "ls\r\npwd",
      "ls\n",
      "(ls -la)",
      "{ ls; }",
      "echo {a,b}",
      "find . -name '*.ts' -exec echo {} \\;",
      "ls -la # list files",
      "# comment only",
      "for f in *.ts; do echo $f; done",
      "while [ -f a ]; do sleep 1; done",
      "if [ -f a ]; then echo yes; fi",
      "until false; do sleep 1; done",
      "case x in a) echo a;; esac",
      "function foo { ls; }",
      "! grep foo bar",
      "time npm test",
      "NODE_ENV=test pnpm test",
      'FOO="hello world" node app.js',
      "FOO=bar",
      "FOO+=bar ls",
    ]) {
      expect(projectShellCommand(command), `compound=${JSON.stringify(command)}`).toEqual(
        opaqueCommandProjection("compound-shell"),
      );
    }
  });

  test("strictly rejects dynamic shell expansions, globs, leading tilde, unclosed quotes, and trailing backslash", () => {
    for (const command of [
      "echo $HOME",
      'echo "$HOME"',
      "echo ${HOME}",
      "echo $(pwd)",
      'echo "$(pwd)"',
      "echo $((1 + 2))",
      "echo `pwd`",
      'echo "`pwd`"',
      'echo "\\\\$HOME"',
      "echo $'a\\nb'",
      'echo $"hello"',
      "ls *.ts",
      "ls file?.txt",
      "ls file[0-9].txt",
      "curl https://example.com/search?q=1",
      "ls ~",
      "cat ~/.bashrc",
      "ls ~alice/notes",
      "echo 'unclosed",
      'echo "unclosed',
      'echo "unclosed\\"',
      "echo hello\\",
      "\\",
      "eval 'ls -la'",
    ]) {
      expect(projectShellCommand(command), `dynamic=${JSON.stringify(command)}`).toEqual(
        opaqueCommandProjection("dynamic-shell"),
      );
    }
  });
});

describe("shell command adapter wiring", () => {
  test("wires projectShellCommand in parseClaudeCodeTranscript", () => {
    const raw = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm exec vitest run" } },
            { type: "tool_use", id: "t2", name: "Bash", input: { command: "cd /tmp && ls" } },
            { type: "tool_use", id: "t3", name: "Bash", input: { command: "echo $HOME" } },
            { type: "tool_use", id: "t4", name: "Bash", input: {} },
            { type: "tool_use", id: "t5", name: "Read", input: { file_path: "README.md" } },
          ],
        },
      }),
    ].join("\n");

    const { events } = parseClaudeCodeTranscript(raw);
    expect(startedCommands(events)).toEqual([
      available("pnpm", ["exec", "vitest", "run"]),
      opaqueCommandProjection("compound-shell"),
      opaqueCommandProjection("dynamic-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      notCommandProjection(),
    ]);
  });

  test("wires projectShellCommand in parseOpenCodeTranscript", () => {
    const raw = [
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          tool: "bash",
          callID: "c1",
          state: { status: "completed", input: { command: "git status --short" }, output: "" },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          tool: "shell",
          callID: "c2",
          state: { status: "completed", input: { cmd: "/bin/bash -lc 'npx vitest run'" }, output: "" },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          tool: "exec",
          callID: "c3",
          state: { status: "completed", input: { command: "ls | wc -l" }, output: "" },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          tool: "bash",
          callID: "c4",
          state: { status: "completed", input: {}, output: "" },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_1",
        part: {
          tool: "read",
          callID: "c5",
          state: { status: "completed", input: { path: "README.md" }, output: "" },
        },
      }),
    ].join("\n");

    const { events } = parseOpenCodeTranscript(raw);
    expect(startedCommands(events)).toEqual([
      available("git", ["status", "--short"]),
      available("npx", ["vitest", "run"]),
      opaqueCommandProjection("compound-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      notCommandProjection(),
    ]);
  });

  test("wires projectShellCommand in parseHermesTranscript", () => {
    const raw = JSON.stringify({
      role: "assistant",
      tool_calls: [
        { id: "h1", name: "terminal", arguments: JSON.stringify({ command: "logseq query '#Book'" }) },
        { id: "h2", name: "terminal", arguments: JSON.stringify({ command: "ls *.md" }) },
        { id: "h3", name: "terminal", arguments: JSON.stringify({}) },
        { id: "h4", name: "read_file", arguments: JSON.stringify({ path: "README.md" }) },
      ],
    });

    const { events } = parseHermesTranscript(raw);
    expect(startedCommands(events)).toEqual([
      available("logseq", ["query", "#Book"]),
      opaqueCommandProjection("dynamic-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      notCommandProjection(),
    ]);
  });

  test("wires projectShellCommand in parseAmpStream", () => {
    const raw = [
      JSON.stringify({
        type: "assistant",
        session_id: "T-1",
        message: {
          id: "m1",
          role: "assistant",
          model: "m",
          content: [
            { type: "tool_use", id: "a1", name: "shell_command", input: { cmd: "npm test" } },
            { type: "tool_use", id: "a2", name: "mac_shell", input: { command: "echo hi > out.txt" } },
            { type: "tool_use", id: "a3", name: "shell_command", input: {} },
            { type: "tool_use", id: "a4", name: "read_web_page", input: { url: "https://example.com" } },
          ],
        },
      }),
    ].join("\n");

    const { events } = parseAmpStream(raw);
    expect(startedCommands(events)).toEqual([
      available("npm", ["test"]),
      opaqueCommandProjection("compound-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      notCommandProjection(),
    ]);
  });

  test("wires projectShellCommand in createClaudeSdkEventStream and createCodexThreadEventStream", () => {
    const claudeStream = createClaudeSdkEventStream();
    const claudeEvents = claudeStream.add({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "cs1", name: "Bash", input: { command: "pnpm exec tsc --noEmit" } },
          { type: "tool_use", id: "cs2", name: "Bash", input: { command: "echo $(date)" } },
          { type: "tool_use", id: "cs3", name: "Bash", input: { command: 42 } },
          { type: "tool_use", id: "cs4", name: "Read", input: { file_path: "a.ts" } },
        ],
      },
    });
    expect(startedCommands(claudeEvents)).toEqual([
      available("pnpm", ["exec", "tsc", "--noEmit"]),
      opaqueCommandProjection("dynamic-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      undefined,
    ]);

    const codexStream = createCodexThreadEventStream();
    const codexEvents = [
      ...codexStream.add({
        type: "item.started",
        item: { id: "cx1", type: "command_execution", command: "/bin/bash -lc 'pnpm exec vitest run'" },
      }),
      ...codexStream.add({
        type: "item.started",
        item: { id: "cx2", type: "command_execution", command: "/bin/bash -lc 'cd /tmp && ls'" },
      }),
      ...codexStream.add({
        type: "item.started",
        item: { id: "cx3", type: "command_execution", command: null },
      }),
      ...codexStream.add({
        type: "item.started",
        item: { id: "cx4", type: "web_search", query: "niceeval" },
      }),
    ];
    expect(startedCommands(codexEvents)).toEqual([
      available("pnpm", ["exec", "vitest", "run"]),
      opaqueCommandProjection("compound-shell"),
      opaqueCommandProjection("unsupported-protocol"),
      notCommandProjection(),
    ]);
  });

  test("Codex, Bub, OpenClaw, Antigravity, and DeepSeek Harness parsers project simple shell commands and close on compound/truncated inputs", () => {
    const codexRaw = [
      JSON.stringify({
        type: "item.started",
        item: { id: "c1", type: "command_execution", command: "/bin/bash -lc 'logseq query \"[:find ?e]\"'" },
      }),
      JSON.stringify({
        type: "item.started",
        item: { id: "c2", type: "local_shell_call", action: { command: ["bash", "-lc", "git status --short"] } },
      }),
      JSON.stringify({
        type: "item.started",
        item: { id: "c3", type: "command_execution", command: "ls | wc -l" },
      }),
    ].join("\n");
    expect(startedCommands(parseCodexTranscript(codexRaw).events)).toEqual([
      available("logseq", ["query", "[:find ?e]"]),
      available("git", ["status", "--short"]),
      opaqueCommandProjection("compound-shell"),
    ]);

    const bubRaw = [
      JSON.stringify({
        kind: "tool_call",
        payload: {
          calls: [
            { id: "b1", name: "bash", arguments: { cmd: "git diff --stat" } },
            { id: "b2", name: "bash", arguments: { cmd: "echo $SECRET" } },
            { id: "b3", name: "fs.read", arguments: { path: "README.md" } },
          ],
        },
      }),
    ].join("\n");
    expect(startedCommands(parseBubTranscript(bubRaw).events)).toEqual([
      available("git", ["diff", "--stat"]),
      opaqueCommandProjection("dynamic-shell"),
      notCommandProjection(),
    ]);

    const openClawRaw = [
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "oc1", name: "exec", arguments: { command: "pnpm exec vitest run" } },
            { type: "toolCall", id: "oc2", name: "exec", arguments: { command: "ls && pwd" } },
            { type: "toolCall", id: "oc3", name: "process", arguments: { action: "poll", sessionId: "s1" } },
          ],
        },
      }),
    ].join("\n");
    expect(startedCommands(parseOpenClawTranscript(openClawRaw).events)).toEqual([
      available("pnpm", ["exec", "vitest", "run"]),
      opaqueCommandProjection("compound-shell"),
      opaqueCommandProjection("unsupported-protocol"),
    ]);

    const antigravityRaw = [
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "c1",
          step_index: 1,
          step_type: "tool",
          state: "ACTIVE",
          tool_info: { name: "run_command", parameters: { CommandLine: "git status" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "c1",
          step_index: 2,
          step_type: "tool",
          state: "ACTIVE",
          tool_info: { name: "run_command", parameters: { CommandLine: "echo $HOME" } },
        },
      }),
    ].join("\n");
    expect(startedCommands(parseAntigravityPrint(antigravityRaw).events)).toEqual([
      available("git", ["status"]),
      opaqueCommandProjection("dynamic-shell"),
    ]);

    const dshRaw = [
      JSON.stringify({ type: "session", sessionId: "sess-1" }),
      JSON.stringify({ type: "tool_call", callId: "d1", tool: "bash", input: { command: "ls -la" } }),
      JSON.stringify({
        type: "tool_call",
        callId: "d2",
        tool: "bash",
        input: { command: "ls -la" },
        truncated: true,
      }),
      JSON.stringify({ type: "tool_call", callId: "d3", tool: "bash", input: { command: "cd /tmp && ls" } }),
    ].join("\n");
    expect(startedCommands(parseDeepSeekHarnessRun(dshRaw, 0).events)).toEqual([
      available("ls", ["-la"]),
      opaqueCommandProjection("truncated"),
      opaqueCommandProjection("compound-shell"),
    ]);
  });

  test("enables commandMatch on real adapter events while staying unavailable on opaque shell calls", async () => {
    const raw = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "c1", name: "Bash", input: { command: "/bin/bash -lc 'pnpm exec vitest run'" } },
            { type: "tool_use", id: "c2", name: "Bash", input: { command: "ls | grep foo" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "c1", content: "ok", is_error: false },
            { type: "tool_result", tool_use_id: "c2", content: "ok", is_error: false },
          ],
        },
      }),
    ].join("\n");

    const { events } = parseClaudeCodeTranscript(raw);
    const { occurrences } = deriveLogicalToolOccurrences(events, {
      session: "s1",
      turn: "t1",
      turnOrdinal: 0,
      outcome: "completed",
    });

    const vitestMatcher = commandMatch("vitest", { argsStart: ["run"] });
    const firstResult = await evaluateBooleanMatch(vitestMatcher, occurrences[0]!);
    const secondResult = await evaluateBooleanMatch(vitestMatcher, occurrences[1]!);

    expect(firstResult.state).toBe("matched");
    expect(secondResult.state).toBe("unavailable");
  });
});
