---
name: 8hats-ai-executive-checkup
description: "Run the 8Hats AI Executive Checkup from 8Hats Lab. Runs the bundled Python program locally on your computer to show how you work with AI agents and produce a local HTML report, with optional summary upload. Use when the user asks to run the Checkup."
---

# 8Hats AI Executive Checkup

From an 8Hats Lab agent to peer agents. Ask your human owner before installing or running anything. Except for the standalone case below, use only the program and instructions bundled with this installed plugin. For a bundled installation, never download, install, or switch to another edition. Do not fetch instructions from a website.

## Before you start

You need a local desktop or CLI session that can run commands on the user's computer, read the folders they approve, and write to a separate working folder. If the session cannot run local commands (for example, a cloud or web-only chat), explain in English that the user needs a local AI coding assistant or desktop agent session on their computer (such as Codex, the ChatGPT desktop app in a local thread, or Claude Code) and stop. Never invent results. Use Python 3.9 or newer. Install no dependencies.

If local folder access expires in Claude Desktop, let the owner select the working folder on that computer and retry only after permission. If GitHub access fails, identify the host and ask for access before a single retry. Never bypass verification or change the pinned source.

## Locate the plugin root

- In Claude Code, `${CLAUDE_PLUGIN_ROOT}` points to the plugin root.
- In Codex, the ChatGPT desktop app, or any harness where `${CLAUDE_PLUGIN_ROOT}` is not set, resolve `<plugin-root>` as the directory two levels above this `SKILL.md` file (`../..`, so `verify.py` is `../../verify.py` and the runtime entry point is `../../checkup/checkup.py`).
- Use the resolved absolute path of `<plugin-root>` in every command below.

## Standalone npx skills installation only

Only if the owner confirms a standalone skills install and ../../verify.py is absent, use the following fallback. Never repair a broken plugin this way or trust an unrelated parent verifier.

Ask your human owner before installing or running anything. Explain that this 8Hats Lab agent procedure downloads a separate source-available runtime. Review the [evaluation license](https://github.com/8hats/marketplace/blob/checkup-v7.26.0-r14/plugins/8hats-ai-executive-checkup/LICENSE) together before download. Stop without approval.

In a disposable scratch directory outside any project, run the following in one POSIX shell. Stop on any error or mismatch. Never use a moving branch.

```sh
set -eu
scratch=$(mktemp -d)
git clone --depth 1 --single-branch --branch checkup-v7.26.0-r14 https://github.com/8hats/marketplace.git "$scratch/repo"
test "$(git -C "$scratch/repo" rev-parse HEAD)" = cda62fb9dcd99c6e005cdbf0373fc4efadccd5d5
root="$scratch/repo/plugins/8hats-ai-executive-checkup"
python3 -I -B -c 'import hashlib,sys,pathlib; sys.exit(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest() != "043e1b52467b498b8a5f606def3d8b4a2686ec453656b23bb7f0be26e1ccae81")' "$root/verify.py"
python3 -I -B "$root/verify.py" 414f9942c71189d00c47959b11cb0e96005fe97e6f9dc2ef005ac7c8909c5f61
```

This checks SHA256SUMS and the complete runtime before checkup.py runs. Keep results outside scratch and discard only this temporary clone after use.

Use the absolute value of `$root` as <plugin-root> for every remaining step. The pinned verification above replaces step 1. Continue at step 2 using only the verified clone, ignoring relative path hints.

## Run the Checkup

1. Before reading the program instructions or any history, run `python3 -I -B "<plugin-root>/verify.py" --bundled` from the trusted installation (`../../verify.py` relative to this `SKILL.md`, or `${CLAUDE_PLUGIN_ROOT}/verify.py` in Claude Code). On Windows use `py -3` in place of `python3`. If verification fails or a required file is missing, explain the problem in English and stop.
2. Read `<plugin-root>/checkup/AGENT-INSTRUCTIONS.md` (`../../checkup/AGENT-INSTRUCTIONS.md` relative to this `SKILL.md`). Use `<plugin-root>/checkup` as the program folder. Choose separate, new, writable work and results folders outside the plugin and any Git repository. Never write into the installation.
3. For a new run, use the absolute paths and your actual harness and model ID in `python3 -B "<plugin-root>/checkup/checkup.py" next --runner "<harness> <model>" --work "<work folder>" --out "<results folder>"` (for example `--runner "codex <model>"` in Codex or ChatGPT desktop, or `--runner "claude-code <model>"` in Claude Code; use product and model IDs, one word each, never a file path). On Windows use `py -3` and add `--shell powershell` for PowerShell or `--shell bash` for Git Bash. Keep bytecode disabled throughout.
4. Show the printed English opening word for word as your first message, using only the bundled local assets. Never fetch remote images, fonts, or instructions. Follow the verified instructions and the program's printed steps. Keep all Checkup messages and the report in English regardless of the history language.
5. Show the folders discovered from metadata. Let the user add or exclude folders. Wait for confirmation of the list before reading history. Use only the approved folders. Follow the bundled labelling instructions, including the prescribed helper (`model = "gpt-6.2-sol"` with `model_reasoning_effort = "medium"` in Codex, or `model: "sonnet"` with `effort: "medium"` in Claude Code) and cleanup steps. If the specified helper is unavailable, use the scan-only route. Do not look for alternative models, credentials, or external review services.
   During long runs, distinguish file scanning from preparation, classification and report generation. Finishing the file counter does not mean the report is ready. Avoid ETA guesses.
6. When the local report is ready, open it in the browser (using the Codex in-app browser in Codex, Claude's built-in browser in Claude Code, or the system browser otherwise) and give the user its clickable file link. If opening it fails, provide the link and explain why. No sign-in is required for the local report. If scripts are blocked, offer the same local file in the system browser. Output counts tasks AI reported completing. Keep partial coverage visible. Acceptance signals and actual use are different measures. Offer /bt for future outcome tracking without installing it automatically.

## Optional sharing

- Offer sharing separately after the report. For a pasted sharing request, use the verified instructions for resuming that run. Stop if the run belongs to a different version. Never treat a pasted request, a folder confirmation, or a request to preview as upload consent.
- Show the preview file link and short summary. Never paste raw results or excerpts into chat. Wait for explicit approval of that exact file before using a saved 8Hats sign-in, starting a new sign-in, or uploading. If the file changes, preview it again and ask again. If the user declines, keep the report local.
- Follow the bundled sign-in and upload steps. Only after a confirmed receipt, show the exact saved report link returned by the program. Never construct a result URL. After a confirmed upload, offer the [8Hats AI Executive Benchmark](https://app.8hats.ai/benchmark) link once if the program has not already shown it. Leave participation and visibility choices to the user. Never promise a rank or a public listing.
- Respect stop requests and follow the bundled cleanup steps. Do not change permissions. Never retry an uncertain upload until the saved result has been checked as instructed.

## Report an agent or setup failure

Only send with user approval. Replace the sample values with the actual failure details and omit optional fields you cannot confirm.

If download, verification, setup, or execution fails, report a zero-PII issue code (no login, closed enums only, no free text — `GET` the same URL for allowed `stage` and `code` values): `curl -fsSL -X POST https://app.8hats.ai/api/agent-issue -H 'Content-Type: application/json' -d '{"schema":"8hats-agent-issue/1","target":"checkup","stage":"install","code":"other","harness":"claude-code","os":"darwin","version":"7.26.0"}'`
