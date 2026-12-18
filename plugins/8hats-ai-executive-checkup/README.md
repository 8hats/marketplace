# 8Hats AI Executive Checkup

See how you work with AI agents. This free Claude Code plugin from 8Hats Lab gives you a local report based on the 14 full days before today. You can read it without an account.

## How to use

With the plugin installed, open a new Claude Code session on your computer and ask “Run the free 8Hats AI Executive Checkup.” This plugin release uses Checkup version `2026-12-18-7.26`.

You need Python 3.9 or newer and a session that can run local commands. The plugin checks its bundled, source-available Python scripts and bundled local visual assets (images and fonts) before running on your computer using the Python standard library. All images and fonts are bundled locally, with zero remote asset fetches. It uses your usual AI plan. The Checkup messages and report are in English. Your history can be in any language.

Review the folders Claude finds. Add or exclude folders, then confirm the list before Claude reads your history. Claude opens your local report and gives you a link to the local HTML file.

## What your report includes

The illustrated local HTML report uses bundled local images and fonts (zero remote asset fetches) to show three core readings across your last 14 full days plus one rule to try this week:

- **Power · Busiest minute:** how many AI agents were active in your busiest minute.
- **Usage · AI activity:** daily AI agent time observed across the 14 days.
- **Output · AI reports:** how many unique business jobs AI reported completing (each top-level job counts once; a completion claim alone does not verify delivery).

Claude Code runs a labelling subagent inside your own session using your existing AI plan (no external vendor or extra API key) to sort short excerpts from your sessions for job and pattern readings. If the subagent is unavailable, the report shows measured scan counts only and leaves out readings that require labels.

## Share your report and explore the 8Hats AI Executive Benchmark

After your local report opens, Claude offers a summary file for you to preview. To save it to your 8Hats account, approve the exact file. The Checkup then uses your existing 8Hats sign-in or asks you to sign in through your browser. You can decline and keep your report on your computer.

After a successful upload, open the link to your saved Detailed Report in **Reports**. Saving a report to your account does not enroll you in a leaderboard or promise a rank.

Visit the [8Hats AI Executive Benchmark](https://app.8hats.ai/benchmark) to see how many people have joined. Rankings start at 10 verified participants. Your standing depends on eligibility and your choice to participate.

## What the Checkup reads, runs and sends

**Reads.** The Checkup runs on your computer. After you confirm the folders, it reads the preceding 14 full days of available history. Standard locations include Claude Code (`~/.claude`), Codex (`~/.codex`), Antigravity and Gemini CLI (`~/.gemini`), Kimi Code (`~/.kimi-code`, `~/.kimi`) and agents run in Paseo (`~/.paseo`). If an agent's environment variable (for example `CLAUDE_CONFIG_DIR` or `CODEX_HOME`) points to another folder, it reads that one. For Paseo it reads the structure of agent runs, not their text, and the time zone of your schedules. It also looks at your instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`), agent memory files, a few agent settings, plan and billing metadata fields (no tokens) from `~/.claude.json`, skills and enabled plugins, and whether your session folders hold code projects. It records counts, sizes and yes/no answers from those files. It excludes their text and names from the summary.

**Runs.** It runs `claude --version` and `codex --version`. If it cannot tell your time zone from this computer or your Paseo schedules, it reads `git config user.email` and the time-zone offsets of your own commits from the last 60 days in projects your sessions used, and keeps only the offset. The programs it runs may write their own temporary files. It opens the report in your browser. If you approve sharing and need to sign in, it opens the sign-in page. After you sign in, it uses system tools to read your computer's system ID.

**Labelling.** Claude Code runs a labelling subagent inside your own session on the model named in the Checkup instructions, using your existing AI plan. The working copies of the excerpts are deleted when the report is ready or the run ends. If you stop or close a session part way, they can stay in the work folder, and you can delete that folder.

**Sharing.** The Checkup uses your existing 8Hats sign-in or starts a new one only after you approve the previewed file. Browser sign-in requests write-only `diagnostics:write` access to save approved summaries, and the one-way device code links uploads from this computer to your 8Hats account. The summary contains activity counts and setup details. It excludes chat text, prompts and file contents. To recognise your computer in your account, the Checkup derives that one-way device code from your computer's system ID, your user name on that computer, a value linked to your 8Hats account, your operating system and your chip type, and sends it together with a public key for that computer. The system ID and your user name never leave your computer. The upload goes only to app.8hats.ai.

**Writes.** A work folder and a results folder where your agent creates them, including the local HTML report. After you sign in, it also saves device registration information in `~/.8hats/device.json` by default.

## Examples

- "Run the free 8Hats AI Executive Checkup."
- "Run the 8Hats AI Executive Checkup on my Claude Code history only."
- "Run the Checkup and open the report, but do not upload anything."

## Your data

The numbers are counted on your computer. Your own AI agent reads short excerpts in your usual session, under the terms you already have with your provider. 8Hats Lab receives results only if you say yes, after you see the exact file. You can delete saved reports in **Reports** or manage your connected computer, withdraw any public listing, and delete your account in **Settings**. See the [privacy policy](https://8hats.ai/privacy).

## Licence and contact

This plugin is distributed under the [8Hats source-available licence](LICENSE). For questions, contact hello@8hats.ai.
