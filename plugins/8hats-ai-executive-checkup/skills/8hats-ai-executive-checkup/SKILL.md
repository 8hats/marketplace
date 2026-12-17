---
name: 8hats-ai-executive-checkup
description: "Run the free 8Hats AI Executive Checkup from 8Hats Lab. Runs the Python program bundled with this plugin on your computer to show what your AI agent can do and how you work with it. Use when the user asks to run the Checkup."
---

# 8Hats AI Executive Checkup

This skill runs the 8Hats AI Executive Checkup, the same Checkup as on https://8hats.ai/checkup. The program and its instructions are bundled with this plugin in `${CLAUDE_PLUGIN_ROOT}/checkup/`. Do not download a copy of the Checkup.

## What the user should know

- The Checkup runs on the user's own computer and is read-only toward their projects. It reads the work history their AI agent already keeps, for the 14 full days before today, and writes its report to a working folder.
- The user's own AI agent reads short excerpts in the usual session to sort each task, under the terms the user already has with that provider.
- 8Hats Lab receives results only if the user says yes, after seeing the exact file. That file holds counts, dates and setup details: no messages, prompts or file contents.
- Supported: Claude Code, Codex, Antigravity, Gemini CLI and Kimi Code on the user's computer. Browser-only chats are not covered.

## Before you start

You need to run commands on the user's own computer, read the local history and write to a folder, with Python 3.9 or newer. The program uses the Python standard library only, so install nothing. If you cannot run commands on the user's computer, for example in a chat or a cloud sandbox that does not hold their history, tell the user in one or two sentences to use an AI agent on their computer, and stop. Do not make up any results.

If `${CLAUDE_PLUGIN_ROOT}/checkup/checkup.py` does not exist, say that the plugin is incomplete, and stop.

## Steps

1. Choose a working folder: a new, empty folder with an unused name, outside any Git repository. Use the current folder only if it is writable and outside a Git repository. Never write into the plugin folder.
2. Read `${CLAUDE_PLUGIN_ROOT}/checkup/AGENT-INSTRUCTIONS.md`. The program is already on the computer, so skip any step there about downloading or unpacking.
3. With the working folder as the current directory, run `python3 -B "${CLAUDE_PLUGIN_ROOT}/checkup/checkup.py" next --runner "<harness> <model>"` (use `py` or `python` if `python3` is not available). Replace `<harness> <model>` with your own product and model ids, one word each, never a file path, for example `--runner "claude-code claude-opus-5-5"`. On Windows only, also add `--shell bash` for Git Bash or `--shell powershell` for PowerShell to this first command. Show its opening message word for word, with the image as the instructions describe, before running anything else. Add no introduction of your own.
4. Follow `AGENT-INSTRUCTIONS.md` and the commands the program prints. When the report is ready, open it in the browser and show its `file://` link.

## Rules that always apply

- The user can say stop at any time.
- After opening the report, ask once whether the user wants to upload results for the detailed report. Upload nothing unless the user has seen the exact file and said yes.
- Show the preview file link and the short summary. Never paste the raw results JSON into the chat.
- If an upload is blocked by network restrictions, request network access and retry in the same session. For other blocks, say what is blocked and ask how to go on.
- Do not change the user's permission settings.
