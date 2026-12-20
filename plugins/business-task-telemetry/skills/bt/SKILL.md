---
name: bt
description: Bind the current AI agent session to a business task, record its outcome (shipped, edited_by_hand, or dropped), or manage the local ~/.8hats/tasks.json catalog using the standalone 8Hats Task Telemetry Layer v1 (zero Base dependency). Use when the user invokes /bt or asks to tag a session, mark a task outcome, list business tasks, or inspect task telemetry.
---

# `/bt` — Standalone Business Task Telemetry Skill

Tag your current agent session with a business task and record lightweight outcomes in `~/.8hats/` without Base (`agent-setup/`). Use the local Python 3.9+ CLI across the harnesses listed by `matrix`.

## Primary interactive UX

- Prefer native one-click question buttons in Claude App / Desktop and Claude Code (`AskUserQuestion`), Codex App and CLI (`request_user_input`), Antigravity (`ask_question`), and OpenCode (`question`). Offer active tasks and the three outcome choices through the native question tool.
- First resolve zero-click folder and skill anchors. Ask only when a choice or confirmation is needed.
- When native buttons are unavailable, use the local CLI and Checkup's local HTML confirmation screen where supported. A remote-only surface can leave the session unassigned until local confirmation is available.
- The Paseo composer pill is an optional add-on for Paseo users.
- Run `$TT matrix` for the current supported-tools view.

## Local Storage & Strict Privacy Rules

- Task catalog: `~/.8hats/tasks.json` (mode `0600` in `0700` dir; stays strictly local).
- Event log: `~/.8hats/task-events.jsonl` (append-only JSONL, mode `0600`).
- Override storage path for testing with `--home <dir>` (uses `<dir>/.8hats`) or `HATS_HOME=<dir>`.
- **NEVER** log message text, prompts, code snippets, file paths, client emails, API keys, or secrets into `task-events.jsonl`. Events hold only timestamps, opaque session IDs, harness slugs, task IDs, and closed enums (`bind` / `outcome`).
- **NEVER** follow symlinks on `~/.8hats`, `tasks.json`, or `task-events.jsonl`.

## Locating `task_telemetry.py`

Use the bundled script beside this file at `<dir-of-this-SKILL.md>/task_telemetry.py`. In Claude Code the same file is `${CLAUDE_PLUGIN_ROOT}/skills/bt/task_telemetry.py`. Only for a standalone installation without the bundle, use `~/.8hats/bin/task_telemetry.py`.

In the examples below, replace `$TT` with `python3 "<absolute path to task_telemetry.py>"`, keeping the path quoted even when it contains spaces.

Pass `--json` to any subcommand for machine-readable output.

## Supported `/bt` Actions

### 1. List Active Business Tasks

```bash
$TT list
$TT list --all --json
```

If `~/.8hats/tasks.json` does not exist yet, initialize it (optionally seeding from Checkup Level 1 slices):

```bash
$TT init --add-task sales-proposals:"Client Proposals & Emails":business
# Or seed from Checkup Level 1 slices without overwriting existing tasks:
$TT init --from-slices /path/to/work-slices.json
```

### 2. Add a Business Task (5–12 Active Tasks Recommended)

```bash
$TT add-task sales-proposals \
  --title "Client Proposals & Emails" \
  --domain business \
  --path ~/work/sales \
  --workspace wks_sales_01 \
  --skill lead-search \
  --hourly-value 150
```

- `id` must match `^[a-z0-9][a-z0-9_-]{0,47}$` and cannot be `unassigned`.
- `domain` must be `business`, `engineering`, or `mixed`.

### 3. Bind Current Session to a Business Task

Use the current harness slug (see `matrix --format engineering`) and the current opaque session ID:

```bash
$TT bind sales-proposals --session "$SESSION_ID" --harness claude --surface cli --source skill
```

To explicitly opt a session out of auto-anchors for this run:

```bash
$TT bind unassigned --session "$SESSION_ID" --harness claude --surface cli --source skill
```

### 4. Record Session Outcome

At the end of a task, record one of the three closed outcomes:
- `shipped` — delivered or used directly with no substantial manual rewrite.
- `edited_by_hand` — useful draft, but you manually rewrote or fixed parts of it.
- `dropped` — abandoned, superseded, or unusable.

```bash
# Auto-resolves task_id from the session's bind or anchor:
$TT outcome shipped --session "$SESSION_ID" --harness claude --surface cli --source skill

# Or specify --task explicitly:
$TT outcome edited_by_hand --session "$SESSION_ID" --task sales-proposals --harness codex --surface app --source skill
$TT outcome dropped --session "$SESSION_ID" --task sales-proposals --harness gemini --surface cli --source skill
```

### 5. Check Current Resolution, Status, and Health

```bash
$TT resolve --session "$SESSION_ID" --harness claude --surface cli --cwd "$PWD" --json
$TT status --json
$TT doctor --json
```

Resolution follows the deterministic 5-level cascade:
1. Latest `bind` event for `(harness, session_id)` referencing an existing task (or explicit `unassigned`).
2. Exact `paseo_workspace` anchor match among active tasks.
3. Longest normalized `cwd` path-prefix match among active tasks (segment-safe: `/a/b` never matches `/a/bc`).
4. Exact `skill` anchor match among active tasks.
5. Otherwise `unassigned`.

## Agent Workflow When User Invokes `/bt`

1. If the user writes `/bt` with no arguments: run `resolve` (with current session/cwd) and `list`, then show the resolved task and ask whether to switch or record an outcome (`shipped`, `edited_by_hand`, `dropped`).
2. If the user writes `/bt <task_id>`: verify `<task_id>` via `list` and run `bind`.
3. If the user writes `/bt shipped`, `/bt edited_by_hand`, or `/bt dropped`: run `outcome <value>` for the current session.
4. If the user writes `/bt status` or `/bt doctor`: run the corresponding command and report concisely.
5. Always confirm the recorded event in one short line without echoing secrets, private paths, or raw conversation text.

## Report an agent or setup failure

Only send with user approval. Replace the sample values with the actual failure details and omit optional fields you cannot confirm.

If download, verification, setup, or execution fails, report a zero-PII issue code (no login, closed enums only, no free text — `GET` the same URL for allowed `stage` and `code` values): `curl -fsSL -X POST https://app.8hats.ai/api/agent-issue -H 'Content-Type: application/json' -d '{"schema":"8hats-agent-issue/1","target":"bt","stage":"install","code":"other","harness":"claude-code","os":"darwin","version":"7.26.0"}'`
