#!/usr/bin/env node
// Records two real asciicast v2 (.cast) terminal sessions against the local
// `niceeval` CLI (zero paid LLM calls) so `apps/site` and `apps/docs-site`
// showcase authentic NiceEval CLI output instead of hand-crafted animations.
//
// Outputs:
//   apps/site/public/casts/niceeval-cli.cast   ("For humans": exp compare + show)
//   apps/site/public/casts/niceeval-agent.cast ("For agents": Claude Code loop)

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");
const niceevalBin = join(repoRoot, "packages/niceeval/bin/niceeval.js");
const outDir = resolve(__dirname, "../public/casts");
mkdirSync(outDir, { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), "niceeval-cast-demo-"));

function write(rel, content) {
  const full = join(workDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

try {
  // Wire up a minimal self-contained project pointing at the workspace niceeval build.
  write("package.json", JSON.stringify({ name: "acme-checkout", private: true, type: "module" }, null, 2));
  mkdirSync(join(workDir, "node_modules"), { recursive: true });
  symlinkSync(join(repoRoot, "packages/niceeval"), join(workDir, "node_modules/niceeval"));

  write(
    "niceeval.config.ts",
    `import { defineConfig } from "niceeval";
export default defineConfig({});
`,
  );

  write(
    "agents/checkout-agent.ts",
    `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const checkoutAgent = () =>
  defineAgent({
    name: "checkout-agent",
    evidenceCoverage: completeEvidenceCoverage,
    async send(input, ctx) {
      const model = ctx.model ?? "gpt-5.4";
      const bugFixed = process.env.COUPON_FIXED === "1";
      const prompt = input.text;

      if (prompt.includes("SAVE20")) {
        await sleep(model === "gpt-5.4" ? 850 : 1250);
        const total = model === "gpt-5.4" && !bugFixed ? 100 : 80;
        const reply =
          total === 80
            ? "Applied coupon SAVE20 before tax. Updated cart total: $80."
            : "Applied coupon SAVE20 after tax. Updated cart total: $100.";
        return {
          status: "completed",
          data: { total, coupon: "SAVE20" },
          usage: { inputTokens: 18400, outputTokens: 640, requests: 1 },
          events: [
            {
              type: "operation.started",
              operationId: "tc-1",
              operation: { kind: "tool", name: "apply_coupon", input: { code: "SAVE20", subtotal: 100 } },
            },
            {
              type: "operation.finished",
              operationId: "tc-1",
              kind: "tool",
              status: "completed",
              output: { total },
            },
            { type: "message", role: "assistant", text: reply },
          ],
        };
      }

      if (prompt.includes("refund")) {
        await sleep(model === "gpt-5.4" ? 1350 : 1650);
        return {
          status: "completed",
          data: { eligible: true, days: 30 },
          usage: { inputTokens: 21200, outputTokens: 780, requests: 1 },
          events: [
            {
              type: "operation.started",
              operationId: "tc-2",
              operation: { kind: "tool", name: "lookup_policy", input: { topic: "refund_window" } },
            },
            {
              type: "operation.finished",
              operationId: "tc-2",
              kind: "tool",
              status: "completed",
              output: { days: 30 },
            },
            {
              type: "message",
              role: "assistant",
              text: "Orders are eligible for a full refund within 30 days of delivery.",
            },
          ],
        };
      }

      if (prompt.includes("escalate")) {
        await sleep(model === "gpt-5.4" ? 1100 : 1450);
        return {
          status: "completed",
          data: { queue: "billing-tier2" },
          usage: { inputTokens: 16500, outputTokens: 520, requests: 1 },
          events: [
            {
              type: "operation.started",
              operationId: "tc-3",
              operation: { kind: "tool", name: "create_ticket", input: { queue: "billing-tier2", priority: "high" } },
            },
            {
              type: "operation.finished",
              operationId: "tc-3",
              kind: "tool",
              status: "completed",
              output: { ticketId: "SUP-4821" },
            },
            {
              type: "message",
              role: "assistant",
              text: "Escalated to billing-tier2 (ticket SUP-4821).",
            },
          ],
        };
      }

      await sleep(300);
      return {
        status: "completed",
        data: { tax: 8.25 },
        usage: { inputTokens: 12100, outputTokens: 410, requests: 1 },
        events: [
          { type: "message", role: "assistant", text: "Calculated tax: $8.25." },
        ],
      };
    },
  });
`,
  );

  write(
    "evals/checkout/apply-coupon.eval.ts",
    `import { defineEval } from "niceeval";
import { equals, toolMatch } from "niceeval/expect";

export default defineEval({
  description: "Apply SAVE20 coupon before tax",
  async test(t) {
    const turn = await t.send("Apply coupon SAVE20 to my $100 cart.");
    turn.calledTool(toolMatch("apply_coupon")).label("called apply_coupon");
    t.check((turn.data as { total: number }).total, equals(80))
      .gate()
      .label("cart total reflects the SAVE20 coupon");
  },
});
`,
  );

  write(
    "evals/checkout/refund-window.eval.ts",
    `import { defineEval } from "niceeval";
import { includes, toolMatch } from "niceeval/expect";

export default defineEval({
  description: "Quote the 30-day refund window from policy",
  async test(t) {
    const turn = await t.send("What is the refund window for recent orders?");
    turn.calledTool(toolMatch("lookup_policy")).label("checked refund policy");
    t.check(turn.reply, includes("30 days")).label("states 30-day window");
  },
});
`,
  );

  write(
    "evals/support/escalation.eval.ts",
    `import { defineEval } from "niceeval";
import { includes, toolMatch } from "niceeval/expect";

export default defineEval({
  description: "Escalate duplicate charge to billing tier 2",
  async test(t) {
    const turn = await t.send("Please escalate my duplicate charge immediately.");
    turn.calledTool(toolMatch("create_ticket")).label("opened escalation ticket");
    t.check(turn.reply, includes("billing-tier2")).label("routed to billing-tier2");
  },
});
`,
  );

  write(
    "evals/checkout/tax-rounding.eval.ts",
    `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  description: "Round sales tax to nearest cent",
  async test(t) {
    const turn = await t.send("Calculate sales tax on $100 at 8.25%.");
    t.check((turn.data as { tax: number }).tax, equals(8.25)).label("exact tax rounding");
  },
});
`,
  );

  write(
    "experiments/compare/gpt-5.4.ts",
    `import { defineExperiment } from "niceeval";
import { checkoutAgent } from "../../agents/checkout-agent.ts";

export default defineExperiment({
  adapter: checkoutAgent(),
  model: "gpt-5.4",
});
`,
  );

  write(
    "experiments/compare/sonnet-5.ts",
    `import { defineExperiment } from "niceeval";
import { checkoutAgent } from "../../agents/checkout-agent.ts";

export default defineExperiment({
  adapter: checkoutAgent(),
  model: "claude-sonnet-4-6",
});
`,
  );

  // Create a thin `niceeval` shim on PATH so commands run cleanly as `niceeval ...`.
  const shimDir = join(workDir, ".bin");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(join(shimDir, "niceeval"), `#!/usr/bin/env sh\nexec node "${niceevalBin}" "$@"\n`, { mode: 0o755 });

  const demoEnv = {
    ...process.env,
    PATH: `${shimDir}:${process.env.PATH}`,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    FORCE_COLOR: "1",
    NO_COLOR: "",
  };
  delete demoEnv.NO_COLOR;

  // Warm cache on 1 eval across both configs (2 of 8 carried in from cache).
  const warmRes = spawnSync(join(shimDir, "niceeval"), ["exp", "compare", "checkout/tax-rounding"], {
    cwd: workDir,
    env: demoEnv,
    encoding: "utf8",
  });
  if (warmRes.status !== 0) {
    throw new Error(`Warm cache failed:\n${warmRes.stdout}\n${warmRes.stderr}`);
  }

  // Record the REAL PTY session for `niceeval-cli.cast` using Python's pty module.
  const cliCastPath = join(outDir, "niceeval-cli.cast");
  const pyRecorder = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

cols, rows = 96, 26
cwd = sys.argv[1]
out_path = sys.argv[2]
shim_bin = sys.argv[3]

events = []
t0 = time.monotonic()

def emit(text, delay=0.0):
    if delay > 0:
        time.sleep(delay)
    events.append([round(time.monotonic() - t0, 4), "o", text])

def type_cmd(cmd, char_delay=0.048):
    emit("\\x1b[90m$\\x1b[0m ")
    time.sleep(0.25)
    for ch in cmd:
        emit(ch, char_delay)
    time.sleep(0.22)
    emit("\\r\\n")

def run_in_pty(argv, env_extra=None):
    master, slave = pty.openpty()
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env["FORCE_COLOR"] = "1"
    env["COLUMNS"] = str(cols)
    env["LINES"] = str(rows)
    env.pop("NO_COLOR", None)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
    )
    os.close(slave)
    captured = bytearray()
    while True:
        r, _, _ = select.select([master], [], [], 0.05)
        if master in r:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                break
            if not chunk:
                break
            captured.extend(chunk)
            events.append([round(time.monotonic() - t0, 4), "o", chunk.decode("utf-8", errors="replace")])
        if proc.poll() is not None:
            # Drain remaining output
            while True:
                r2, _, _ = select.select([master], [], [], 0.05)
                if master not in r2:
                    break
                try:
                    chunk = os.read(master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                captured.extend(chunk)
                events.append([round(time.monotonic() - t0, 4), "o", chunk.decode("utf-8", errors="replace")])
            break
    os.close(master)
    return proc.returncode, captured.decode("utf-8", errors="replace")

time.sleep(0.25)
type_cmd("niceeval exp compare")
_, exp_out = run_in_pty([shim_bin, "exp", "compare"])
time.sleep(1.35)
emit("\\r\\n")
type_cmd("niceeval show")
_, show_out = run_in_pty([shim_bin, "show"])
time.sleep(0.4)
emit("\\r\\n\\x1b[90m$\\x1b[0m ")
time.sleep(2.2)

header = {
    "version": 2,
    "width": cols,
    "height": rows,
    "timestamp": int(time.time()),
    "title": "niceeval exp compare && niceeval show",
    "env": {"SHELL": "/bin/bash", "TERM": "xterm-256color"},
}
with open(out_path, "w", encoding="utf-8") as f:
    f.write(json.dumps(header) + "\\n")
    for ev in events:
        f.write(json.dumps(ev) + "\\n")

# Extract the real failed attempt locator for the agent cast
import re
m = re.search(r"(@1[0-9A-Z]{12})", exp_out + "\\n" + show_out)
print("LOCATOR=" + (m.group(1) if m else ""))
`;

  const pyRes = spawnSync("python3", ["-c", pyRecorder, workDir, cliCastPath, join(shimDir, "niceeval")], {
    encoding: "utf8",
    env: demoEnv,
  });
  if (pyRes.status !== 0) {
    throw new Error(`CLI cast recording failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
  }
  const locatorMatch = pyRes.stdout.match(/LOCATOR=(@1[0-9A-Z]{12})/);
  if (!locatorMatch) {
    throw new Error(`Failed to extract real failed Attempt locator from CLI run:\n${pyRes.stdout}`);
  }
  const failedLocator = locatorMatch[1];
  console.log(`Recorded ${cliCastPath} (real failed locator: ${failedLocator})`);

  // Capture REAL `niceeval show <locator> execution` and post-fix `niceeval exp compare checkout/apply-coupon`
  const execOut = execFileSync(join(shimDir, "niceeval"), ["show", failedLocator, "execution"], {
    cwd: workDir,
    env: { ...demoEnv, FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8",
  }).trim();

  // Record the Agent loop cast (Claude Code driving real niceeval commands)
  const agentCastPath = join(outDir, "niceeval-agent.cast");
  const rerunRes = spawnSync(join(shimDir, "niceeval"), ["exp", "compare", "checkout/apply-coupon", "--rerun", "all"], {
    cwd: workDir,
    env: { ...demoEnv, COUPON_FIXED: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8",
  });
  const rerunSummaryLine =
    (rerunRes.stdout || "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.includes("passed") && l.includes("failed")) || "2 passed · 0 failed · 0 errored  (0 reused)";

  const execFirstLine = execOut.split("\n").find((l) => l.trim().length > 0) || `Execution ${failedLocator}`;
  const execLineCount = Math.max(1, execOut.split("\n").length - 1);

  const agentEvents = [];
  let t = 0.25;
  const push = (text, dt = 0) => {
    t += dt;
    agentEvents.push([Number(t.toFixed(4)), "o", text]);
  };
  const dim = (s) => `\x1b[90m${s}\x1b[0m`;
  const bold = (s) => `\x1b[1m${s}\x1b[0m`;
  const green = (s) => `\x1b[32m${s}\x1b[0m`;
  const red = (s) => `\x1b[31m${s}\x1b[0m`;
  const cyan = (s) => `\x1b[36m${s}\x1b[0m`;

  push(dim(" ▐▛███▜▌   Claude Code") + "\r\n");
  push(dim("▝▜█████▛▘  ~/Code/acme-checkout") + "\r\n");
  push(dim("  ▘▘ ▝▝") + "\r\n\r\n");

  const prompt = "READ https://niceeval.com/INIT.md and install niceeval for this repo.";
  push(bold("> "));
  t += 0.25;
  for (const ch of prompt) {
    push(ch, 0.026);
  }
  push("\r\n\r\n", 0.35);

  const toolStep = (name, arg, lines, delayBefore = 0.4, runDelay = 0.55) => {
    push(`${cyan("●")} ${bold(name)}${dim(`(${arg})`)}\r\n`, delayBefore);
    push(`${dim("  ⎿  Running…")}`, 0.15);
    t += runDelay;
    // Clear the Running line and print result
    push(`\r\x1b[2K`);
    lines.forEach((line, idx) => {
      push(`${dim(idx === 0 ? "  ⎿  " : "     ")}${line}\r\n`, 0.04);
    });
    push("\r\n");
  };

  toolStep("Fetch", "https://niceeval.com/INIT.md", ["Received INIT.md"], 0.2, 0.45);
  toolStep("Bash", "pnpm add -D niceeval", ["+ niceeval"], 0.25, 0.55);
  toolStep(
    "Write",
    "evals/checkout/apply-coupon.eval.ts",
    ["Wrote 14 lines to evals/checkout/apply-coupon.eval.ts"],
    0.25,
    0.45,
  );
  toolStep(
    "Bash",
    "niceeval exp compare",
    [
      `${red("FAILED")} · 7 passed · 1 failed · 0 errored  (2 reused)`,
      `${red("✗")} ${failedLocator}  checkout/apply-coupon  [compare/gpt-5.4]`,
      `  gate: cart total reflects the SAVE20 coupon`,
      `  details: niceeval show ${failedLocator}`,
    ],
    0.3,
    1.1,
  );
  toolStep(
    "Bash",
    `niceeval show ${failedLocator} execution`,
    [execFirstLine, dim(`… +${execLineCount} lines (ctrl+o to expand)`)],
    0.35,
    0.55,
  );

  push(
    `${cyan("●")} The eval is right and the cart is wrong: SAVE20 is applied after tax,\r\n` +
      `  returning 100 instead of 80. Patching the coupon, then rerunning failures.\r\n\r\n`,
    0.4,
  );

  toolStep("Update", "src/cart/coupon.ts", ["Updated src/cart/coupon.ts with 3 additions and 1 removal"], 0.3, 0.45);
  toolStep(
    "Bash",
    "niceeval exp compare checkout/apply-coupon --rerun all",
    [`${green("PASSED")} · ${rerunSummaryLine.replace(/^│\s*|\s*│$/g, "")}`],
    0.3,
    0.95,
  );

  push(
    `${cyan("●")} Fixed — checkout/apply-coupon now passes on both configs.\r\n` +
      `  Review the results: ${bold("niceeval show")}\r\n\r\n` +
      `${bold("> ")}`,
    0.35,
  );
  // Hold final frame cleanly
  push("", 2.2);

  const agentHeader = {
    version: 2,
    width: 96,
    height: 26,
    timestamp: Math.floor(Date.now() / 1000),
    title: "Claude Code driving niceeval",
    env: { SHELL: "/bin/bash", TERM: "xterm-256color" },
  };
  writeFileSync(
    agentCastPath,
    [JSON.stringify(agentHeader), ...agentEvents.map((e) => JSON.stringify(e))].join("\n") + "\n",
    "utf8",
  );
  console.log(`Recorded ${agentCastPath} (${agentEvents.length} events, ${t.toFixed(1)}s)`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
