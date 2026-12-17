# 8Hats AI Executive Checkup (version 7.25)

This folder is the Checkup program inside the 8Hats AI Executive Checkup plugin. The plugin's skill runs `checkup.py` from
here, and your AI agent follows `AGENT-INSTRUCTIONS.md`. Nothing is downloaded or installed. You need Python 3.9 or newer.

## What you get
A local report about how you work with AI agents: five frequency dials, how much of your AI subscription you use, and one
rule to try. The report needs a labelling worker model in your AI agent, for example a Sonnet subagent in Claude Code or a
custom agent in Codex. If no such worker can run, you get a scan-only report: the counts from your histories, without
the estimates that need labels.

## What the Checkup reads
It runs on your computer. It reads the last 14 days of your AI agent histories in their standard folders: Claude Code
(`~/.claude`), Codex (`~/.codex`), Antigravity and Gemini CLI (`~/.gemini`), Kimi Code (`~/.kimi-code`, `~/.kimi`) and Paseo
(`~/.paseo`). It also checks your instruction files (CLAUDE, AGENTS and GEMINI instruction files), skills and enabled plugins,
and keeps only counts and yes or no answers, not their text or names.

## What it runs
It runs `claude --version` and `codex --version`. If it cannot tell your time zone from this computer or your Paseo app, it
reads `git config user.email` and the time-zone offsets of your own commits from the last 60 days in the projects your
sessions used, and keeps only the offset.

## Labelling
Your own AI agent labels short excerpts of your messages with the worker model it names. The excerpts stay in the work
folder and are deleted when the report is ready or the run ends.

## What it sends
Nothing, unless at the end you say yes to sharing and approve the exact results file you are shown. Then you sign in to
your 8Hats Lab account in your browser; the Checkup never looks for keys or tokens already on your computer. At that
sign-in it registers this computer with a one-way code made from your system's machine id and user name (they never leave
the computer) and a public key, both saved in `~/.8hats/device.json`. Uploads go only to app.8hats.ai.

## What it writes
A work folder and a results folder that your AI agent chooses outside the plugin, the local HTML report in the results
folder, and `~/.8hats/device.json` after a sign-in. It does not write into the plugin folder.

## Files
- `checkup.py`: the command your AI agent runs; the code is in `diagnose.py`, `flow.py`, `steps.py` and the modules next
  to them.
- `AGENT-INSTRUCTIONS.md`: the steps for your AI agent. `CLASSIFY.md` and `gold.json`: the labelling rules and the check
  of the labelling.
- `directory_report.py` and the `checkup-report` folder: the local report page (text and styles only).

The licence is the LICENSE file of the plugin.
