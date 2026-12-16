---
name: memory
description: Record, search, rewrite, or link NiceEval development problems, decisions, and reusable insights.
metadata:
  command: concord memory
  design: docs/engineering/feedback-memory/README.md
---

# Memory

Run `concord --skill memory` for the Memory model and workflow, and `concord memory --help` for current syntax. Read the [Memory design](../../../docs/engineering/feedback-memory/README.md#memory) for NiceEval-specific rules.

Search existing Memory with `concord memory search <query>` before writing a new one. Do not create an Issue merely to justify a Memory. Read the result with `concord memory show <id>`. Write sanitized lessons with `nmem m add --space-id default -l concord-niceeval --stdin`. Cite the exact Spec path in the record. Use the returned `nmem:default:<id>` for Issue links. Keep `memory/` for historical references only.

Run `concord check` after edits and include only the changed repository files in explicit Git paths.
