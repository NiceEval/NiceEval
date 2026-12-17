---
name: adapter-review
description: Read-only Adapter taste review for NiceEval defineAgent, defineAdapter, defineAdapterContract, and built-in sandbox/direct adapters.
---

# Adapter Taste Review

Review NiceEval adapters against the real failure modes surfaced across NiceEval built-in adapters (`packages/niceeval/src/agents/`) and production downstream adapters (such as `reader`). Read the full adapter, client, experiment hook, and protocol tests before judging; never edit target files during review.

Anchor every finding in `docs/taste.md` (`T-1`, `T-8`, `T-9`, `T-18`, `T-24`, `T-36`, `T-44`, `T-45`) and cite exact file paths and line numbers.

## Eight-Point Checklist

1. **Entry-point & protocol fidelity (`T-18`, `T-44`)**
   - Connects to the target system's real public entry point (HTTP, WebSocket, gRPC, CLI, or official SDK), not a private stdio wrapper or direct internal function import.
   - Reuses built-in converters (`niceeval/adapter` OpenAI Chat/Responses, AI SDK UI stream, SSE/JSONL) when the protocol matches instead of hand-rolling brittle parsers.
   - Custom streaming parsers handle split frames, mid-stream error frames, EOF without terminal frame, and payload validation at the boundary.

2. **Honest `evidenceCoverage` & per-turn downgrade (`T-9`, `T-24`)**
   - Never blindly copies `completeEvidenceCoverage` when only reply text is mapped or when tool arguments, errors, reasoning, data, or usage are omitted.
   - Declares per-channel `complete` / `partial` / `unavailable` with concrete reasons; downgrades a channel dynamically on the returned `Turn` when that specific turn is unsettled or truncated (for example, unsettled billing sets turn `usage` coverage to `unavailable`).

3. **Lifecycle, concurrency isolation & `AbortSignal` boundaries (`T-18`, `T-36`)**
   - Experiment-wide auth/target setup lives in `before` / `after` hooks keyed by `experimentId`; per-Attempt state lives in `create(ctx)` and is released via `ctx.onCleanup((cleanupCtx) => ...)`.
   - Zero module-level mutable singletons (`let activeClient`, shared `Map` without isolation).
   - Never captures `create(ctx)`'s `ctx.signal` for later `send()` or Eval helper calls (`create`'s signal expires after setup); every network/RPC call receives the active turn or Eval `AbortSignal`.
   - `send()` never spawns or tears down a global app server per turn.

4. **Session continuity & isolation (`T-18`)**
   - Uses `ctx.session.id` + `ctx.session.capture(...)` for server-managed sessions, or `createSessionKey<T>()` + `ctx.session.get/set` for client-side history/pending HITL state.
   - Never stores conversation history in a module-level `Map` or reads a non-existent `ctx.sessionId`.
   - `t.newSession()` must start completely clean with zero state bleed.

5. **Event & tool-receipt fidelity (`T-9`, `T-19`)**
   - Emits paired `operation.started` / `operation.finished` with stable `operationId`, raw tool names, real `completed` / `failed` / `rejected` status, and `skill.loaded` when applicable.
   - Maps `Turn.status` truthfully (`completed` / `waiting` / `failed` / `cancelled`) instead of hardcoding `"completed"`.
   - Handles truncated or omitted upstream tool payloads gracefully (structured fallback or explicit error when a required receipt is truncated), without crashing `JSON.parse` or fabricating empty objects.

6. **Error taxonomy (`T-8`, `T-9`)**
   - Distinguishes infrastructure/transport/protocol corruption (non-2xx, disconnect, timeout, malformed JSON, incomplete receipt) from application-level failures: transport/protocol failures throw (so the Attempt becomes `errored`) and emit `ctx.diagnostic(...)`; application failures return `Turn.status: "failed"` with an `error` event.
   - Never swallows HTTP errors or parse failures into `{ status: "completed", events: [{ type: "message", text: "" }] }`.

7. **Usage delta accounting, trace propagation & runtime feedback (`T-9`, `T-19`, `T-21`)**
   - Excludes setup/background billing via a baseline before the first turn; reports only observed usage deltas and omits `usage` when unavailable (never fabricates `0` or double-counts reasoning/cached tokens).
   - Forwards `ctx.model`, `ctx.flags`, and `ctx.telemetry?.headers` (W3C `traceparent`) on every turn so OTLP/Langfuse waterfalls correlate under concurrency.
   - Reports long operations through `ctx.progress(...)` (rebound per turn in `try / finally` when shared with a client) and post-mortem caveats through `ctx.diagnostic(...)`; never writes directly to `console.log` / `stdout` / `stderr`.

8. **Domain primitives (`ctx.app`) & protocol-level self-tests (`T-18`, `T-45`)**
   - Separates conversation transport (`send`) from domain setup/verification helpers returned by `create(ctx)` (for `agent.defineEval`) or non-chat `defineAdapter` / `defineAdapterContract`.
   - Has fast local mock-server tests covering framing, truncation, disconnect, timeout/cancellation, session isolation, and usage delta without calling paid models.

## Output Format

Group findings by severity:
- **Blocker**: Silent false passes/fails (`evidenceCoverage` overclaim, swallowed errors, cross-attempt state bleed, expired `AbortSignal`, fake/bypassed entry point).
- **Major**: Missing cancellation/timeout, broken truncation handling, fabricated `0` usage, missing `traceparent` or `ctx.flags`/`ctx.model` forwarding, leaked cleanup resources.
- **Minor**: Missing `ctx.progress`, noisy `console.log`, missing mock protocol unit tests.

For each item, report: file + line range, exact failure mode, and concrete NiceEval-idiomatic fix. State explicitly what was verified and what could not be verified.
