# Exploratory correction pilot — 30 October 2026

Three one-turn Sol CLI sessions, one deterministic JavaScript pricing bug, no automatic retries. These are exploratory runs and do not establish a general token or subscription saving.

## Task and oracle

The public contract states that the free-shipping threshold is computed on discounted physical goods, excluding gift cards. Each arm starts from the same committed Git snapshot. Visible tests include many ordinary order cases plus cases crossing the threshold after a coupon. An independent oracle outside the agent workspace checks boundary values, mixed carts, the visible test hash, and limits edits to the production module. The oracle is never presented to the agents.

## Arms

1. `normal`: full Node 24 spec reporter output.
2. `silent-failures`: experimental adapter removes only successful test announcements; failure blocks and summary lines remain verbatim.
3. `two-tier`: experimental adapter runs the same Node 24 spec reporter and renders RepoTwin `sieveCommandOutput`; the full log is saved per run and can be paged with `get-log`. This is **not** the product `repotwin_run_checks` integration: that tool validates an intact candidate and cannot verify an agent's edited prototype in place.

The renderer helper lives outside the agent repositories and its SHA-256 is checked before and after every run. The same prompt template differs only in the designated check command. Agents may inspect code and run other commands as needed; the trace records deviations and log reads. Run order is fixed and cache is reported separately.

## Cost and recording

Maximum three `codex exec` sessions with `gpt-6.1-sol`, low reasoning, 240-second timeout, no retry. Stop on quota/auth failure. Preserve parsed event traces with redaction, usage, command calls, checks and log reads. Use `turn.completed` usage as the total for a turn; `cached_input_tokens` is a subset of `input_tokens`, and `reasoning_output_tokens` a subset of `output_tokens`, so neither is added again. No price or forfait claim.
