---
name: 8hats-checkup
description: Guide a local 8Hats Checkup, compare saved reports about work with AI agents or check anonymous benchmark enrollment.
---

# 8Hats Checkup

## Start a local report

For a new run, guide the user to the separate 8Hats AI Executive Checkup plugin in Codex or Claude Code. Ask them to say “Run the 8Hats AI Executive Checkup on my computer.” Have them confirm the folders first and inspect the local HTML report before deciding whether to save a summary. MCP only reads saved results. Never send local history, prompts or source code to it.

## Read saved summaries

When the user asks for saved results, call `list_checkup_reports`. If authentication fails, ask the user to sign in to 8Hats. Report other errors directly. Only a successful empty list means this account has no saved reports.

Select the requested runs by `saved_on`. Ask which to use if several match. Call `get_checkup_report` with each selected identifier. Show `active_days` and `session_count` beside each save date.

For a comparison, subtract earlier counts from later counts. With one run, show its counts and explain that a comparison needs two. Mark missing values as unavailable and omit their changes. Counts alone cannot establish productivity.

For benchmark questions, call `get_benchmark_status`. Report enrollment and group readiness separately. Neither indicates rank.
