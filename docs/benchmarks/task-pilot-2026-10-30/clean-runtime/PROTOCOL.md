# Clean-runtime exploratory lot (v2)

This is a separate follow-up to the first, runtime-contaminated lot. The first lot remains unchanged and its usage counts toward the total pilot cost.

The fixture and nine-case hidden oracle are the same as v1: 27 visible tests, two baseline business failures, and the same coupon/shipping contract. Three fresh clones start from one Git snapshot. Fixed order: Two-Tier, silent failures, normal. One Codex CLI Sol low-reasoning session per arm, no retry, 240-second timeout. The prompt differs only by designated check mode.

Every check and log read uses the absolute bundled Node 24.22.1 path. The adapter rejects any other runtime. The helper and built RepoTwin sieve are hashed before and after sessions. Oracle rejection of the baseline is rechecked before each session. Exact prompts, raw logs, rendered outputs, diffs, filtered traces and usage are saved. The agent can inspect code and run other commands; deviations remain visible in the trace.

`silent-failures` and `two-tier` are experimental shell renderers of the same Node spec reporter. This does not measure the native MCP envelope or validate `repotwin_run_checks` on edited code. `cached_input_tokens` and `reasoning_output_tokens` are subsets of input and output totals, not extra tokens. This one-task lot is exploratory and does not establish an effect on subscription limits.
