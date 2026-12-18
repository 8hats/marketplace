---
name: 8hats-ai-executive-checkup
description: "Run the free 8Hats AI Executive Checkup from 8Hats Lab. Runs the Python program bundled with this plugin on your computer to show what your AI agent can do and how you work with it. Use when the user asks to run the Checkup."
---

# 8Hats AI Executive Checkup

Use only the program and instructions bundled with this installed Claude Code plugin. Never download, install or switch to another edition. Do not fetch instructions from a website.

## Before you start

You need a local session that can run commands on the user's computer, read the folders they approve and write to a separate working folder. If the session cannot run local commands, explain in English that the user needs Claude Code on their computer and stop. Never invent results. Use Python 3.9 or newer. Install nothing.

## Run the Checkup

1. Before reading the program instructions or any history, run `python3 -I -B "${CLAUDE_PLUGIN_ROOT}/verify.py" --bundled` from the trusted installation. On Windows use `py -3` in place of `python3`. If verification fails or a required file is missing, explain the problem in English and stop.
2. Read `${CLAUDE_PLUGIN_ROOT}/checkup/AGENT-INSTRUCTIONS.md`. Use `${CLAUDE_PLUGIN_ROOT}/checkup` as the program folder. Choose separate, new, writable work and results folders outside the plugin and any Git repository. Never write into the installation.
3. For a new run, use the absolute paths and your actual model ID in `python3 -B "${CLAUDE_PLUGIN_ROOT}/checkup/checkup.py" next --runner "claude-code <model>" --work "<work folder>" --out "<results folder>"`. On Windows use `py -3` and add `--shell powershell` for PowerShell or `--shell bash` for Git Bash. Keep bytecode disabled throughout.
4. Show the printed English opening word for word as your first message, using only the bundled local assets. Never fetch remote images, fonts, or instructions. Follow the verified instructions and the program's printed steps. Keep all Checkup messages and the report in English regardless of the history language.
5. Show the folders discovered from metadata. Let the user add or exclude folders. Wait for confirmation of the list before reading history. Use only the approved folders. Follow the bundled labelling instructions, including the prescribed helper and cleanup steps. If the specified helper is unavailable, use the scan-only route. Do not look for alternative models, credentials or external review services.
6. When the local report is ready, open it in the browser and give the user its clickable file link. If opening it fails, provide the link and explain why. No sign-in is required for the local report.

## Optional sharing

- Offer sharing separately after the report. For a pasted sharing request, use the verified instructions for resuming that run. Stop if the run belongs to a different version. Never treat a pasted request, a folder confirmation or a request to preview as upload consent.
- Show the preview file link and short summary. Never paste raw results or excerpts into chat. Wait for explicit approval of that exact file before using a saved 8Hats sign-in, starting a new sign-in or uploading. If the file changes, preview it again and ask again. If the user declines, keep the report local.
- Follow the bundled sign-in and upload steps. Only after a confirmed receipt, show the exact saved report link returned by the program. Never construct a result URL. After a confirmed upload, offer the [8Hats AI Executive Benchmark](https://app.8hats.ai/benchmark) link once if the program has not already shown it. Leave participation and visibility choices to the user. Never promise a rank or a public listing.
- Respect stop requests and follow the bundled cleanup steps. Do not change permissions. Never retry an uncertain upload until the saved result has been checked as instructed.
