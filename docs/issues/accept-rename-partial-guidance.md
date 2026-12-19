# CLI guidance gap when adopting unchanged cells after experiment rename

## Observation
On niceeval 0.23.1-canary.168 (Linux / Node 24.22.2 / pnpm), when an Experiment is renamed (for example `billing-v1` -> `billing`) while some Evals in that Experiment also changed via a shared imported module, two CLI errors lack actionable next-step guidance:

1. `niceeval exp rename billing --run <old-run-id> --dry` rejects the whole run with `Source locator @<id> has changed or unprovable execution identity (...); rename cannot adopt it.` without indicating how to adopt only the unchanged cells.
2. Falling back to `niceeval accept @<unchanged-1> @<unchanged-2> --dry` fails with `adoption-target-experiment-not-found: Current discovery does not contain Experiment "billing-v1".` without suggesting `--to <new-experiment-id>`.

During a dogfood run (`harness/workflow/cache-and-accept-boundary`), a coding agent hit both errors sequentially and concluded NiceEval could not carry over unchanged cells after rename, leaving those cells unrun instead of passing `--to billing`.

## Reproduction
1. Run an Experiment `billing-v1` with 4 Evals, two of which import a shared module `support/rates.ts`.
2. Rename `experiments/billing-v1.ts` to `experiments/billing.ts` and edit `support/rates.ts`.
3. Run `niceeval exp rename billing --run <old-run-id> --dry` and observe it fails on the changed Eval without pointing to selective `accept --to`.
4. Run `niceeval accept @<unchanged-locator> --dry` and observe `adoption-target-experiment-not-found` without mentioning `--to <experiment>`.

## Expected
- When `niceeval accept` fails with `adoption-target-experiment-not-found`, suggest passing `--to <experiment>` if the Experiment was renamed.
- When `niceeval exp rename` fails because only a subset of cells changed identity, hint at adopting unchanged locators selectively with `niceeval accept <locators...> --to <new-experiment>`.

## Impact
Users and coding agents migrating renamed Experiments with partial invalidation fail to discover `accept --to`, causing either unnecessary paid reruns or incomplete Experiment coverage.

## Provenance
Sanitized dogfood observation from NiceEval-Eval (`harness/workflow/cache-and-accept-boundary`, attempt `@1F19XA3JPRESH` on `0.23.1-canary.168`). No secrets or private material. Suggested labels: enhancement, area:cli, needs-triage. Local `docs/issues/` checked for duplicates; no existing issue covers `accept --to` / partial `exp rename` error guidance.
