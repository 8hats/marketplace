# Business Task Telemetry (/bt)

Use `/bt` to link the current AI session to a business task with one click in supported clients. Set up folder, workspace, or skill anchors to match sessions automatically without a click. Record one of three outcomes when you finish.

Requires Python 3.9+ with `python3` on your PATH. The bundled CLI uses only the standard library and works without Base.

## Install

Choose one line for Claude Code, Codex, or the standalone skill, respectively.

```sh
claude plugin install business-task-telemetry --marketplace 8hats/marketplace
codex plugin marketplace add 8hats/marketplace && codex plugin add business-task-telemetry@8hats
npx skills add 8hats/marketplace --skill bt
```

## Quick start

Run `/bt` to see active tasks. If the catalog is empty, ask the agent to add your first task and give it a short ID such as `sales-deck`.

| Command | Action |
| --- | --- |
| `/bt <task_id>` | Bind this session, for example `/bt sales-deck`. |
| `/bt shipped` | Record that you used the result as delivered. |
| `/bt edited_by_hand` | Record that you revised the result yourself. |
| `/bt dropped` | Record that you discarded the result. |
| `/bt status` | Review local task activity. |
| `/bt doctor` | Check the local setup for problems. |

## Local privacy

Task names and configured folder paths stay on your computer in `~/.8hats/tasks.json`. The event log in `~/.8hats/task-events.jsonl` records no prompts, chat text, code, paths, or emails. Use opaque IDs. The CLI refuses symlinks for the storage directory and both files.

The local summary for future Checkup integration replaces task names with anonymized codes such as `bt_01` through `bt_12` for a 12-task catalog. Running `/bt` does not upload your data.

## License

[MIT License](LICENSE)
