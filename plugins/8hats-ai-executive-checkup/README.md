# 8Hats AI Executive Checkup

See how you work with AI agents. This local plugin from 8Hats Lab works in Codex, the ChatGPT desktop app (local sessions), and Claude Code to give you an illustrated local report based on the 14 full days before today. You can read it on your computer without an account.

## How to use

With the plugin installed, open a local desktop or CLI agent session on your computer (Codex, the ChatGPT desktop app in a local thread, or Claude Code) and ask “Run the 8Hats AI Executive Checkup on my computer.” This plugin release uses Checkup version `2026-12-18-7.26`.

You need Python 3.9 or newer and a session that can run local commands. The plugin checks its bundled, source-available Python scripts and bundled local visual assets (images and fonts) before running on your computer using the Python standard library. All images and fonts are bundled locally, with zero remote asset fetches. It uses your usual AI plan. The Checkup messages and report are in English. Your history can be in any language.

Review the folders your agent finds. Add or exclude folders, then confirm the list before your agent reads your history. Your agent opens your local report and gives you a link to the local HTML file.

## What your report includes

The illustrated local HTML report uses bundled local images and fonts (zero remote asset fetches). When your history allows it, the report opens with one main problem. The headline, the number, the reason and the advice are about that problem. It can be work sent back or taken over, tasks AI never reported finished, “done” messages with no evidence of a check, or many requests that led to less than 10 minutes of AI work. Below it you see three core readings across your last 14 full days, next to the published profile of the 8Hats Lab founder, and one free improvement to try:

- **Power · Busiest minute:** how many AI agents were active in your busiest minute.
- **Usage · AI activity:** daily AI agent time observed across the 14 days.
- **Output · AI reports:** how many distinct tasks AI reported finishing. The label identifies the types of work included. A separate business breakdown shows how many reported completions you accepted in writing when that overlap is measurable. Completion messages can repeat for the same task.

When available, the private upload preview includes three counts for this breakdown. They cover written acceptance among reported completions and uncertain business classifications overall and among reported completions. Public report links omit these counts.

When enough comparable tasks are available, your private report shows how often you returned work or took over before and after a change in Claude Code or Codex. It compares similar types of work around a change in client version, model or reasoning effort. Timing alone does not establish the cause. If you approve an upload, the preview includes the settings that changed, local dates, task counts and rework rates.

You can preview a picture with up to three totals from the report and save it yourself. Nothing is posted for you. You can also save a calendar reminder to run the Checkup again in 14 days.

Your agent runs a labelling helper inside your own session using your existing AI plan (no external vendor or separate paid key) to sort short excerpts from your sessions for job and pattern readings. If the helper is unavailable, the report shows measured scan counts only and leaves out readings that require labels.

## Share your report and explore the 8Hats AI Executive Benchmark

After your local report opens, your agent offers a summary file for you to preview. To save it as a private report in your 8Hats account, approve the exact file. The Checkup then uses your existing 8Hats sign-in or asks you to sign in through your browser. You can decline and keep your report on your computer.

After a successful upload, open the link to your saved Detailed Report in **Reports**. Uploaded reports stay private to your account by default; saving a report does not enroll you in a leaderboard or promise a rank.

Visit the [8Hats AI Executive Benchmark](https://app.8hats.ai/benchmark?utm_source=github&utm_medium=organic_social&utm_campaign=marketplace_funnels&utm_content=checkup_readme_benchmark) to see how many people have joined. Rankings start at 10 verified participants. Your standing depends on eligibility and your choice to participate.

## What the Checkup reads, runs and sends

**Reads.** The Checkup runs on your computer. After you confirm the folders, it reads the preceding 14 full days of available history. Standard locations include Claude Code (`~/.claude`), Codex (`~/.codex`), Antigravity and Gemini CLI (`~/.gemini`), Kimi Code (`~/.kimi-code`, `~/.kimi`) and agents run in Paseo (`~/.paseo`). If an agent's environment variable (for example `CLAUDE_CONFIG_DIR` or `CODEX_HOME`) points to another folder, it reads that one. For Paseo it reads the structure of agent runs, not their text, and the time zone of your schedules. It also looks at your instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`), agent memory files, a few agent settings, plan and billing metadata fields (no tokens) from `~/.claude.json`, skills and enabled plugins, and whether your session folders hold code projects. It records counts, sizes and yes/no answers from those files. It excludes their text and names from the summary.

**Runs.** It runs `claude --version` and `codex --version`. If it cannot tell your time zone from this computer or your Paseo schedules, it reads `git config user.email` and the time-zone offsets of your own commits from the last 60 days in projects your sessions used, and keeps only the offset. The programs it runs may write their own temporary files. It opens the report in your browser. If you approve sharing and need to sign in, it opens the sign-in page. After you sign in, it uses system tools to read your computer's system ID.

**Labelling.** Your AI agent runs a labelling helper inside your own session on the model named in the Checkup instructions, using your existing AI plan. A helper AI agent also does one short practice exercise. It uses a little of your AI plan. It does not test you. Its result is not shown to you. The working copies of the excerpts are deleted when the report is ready or the run ends. If you stop or close a session part way, they can stay in the work folder, and you can delete that folder.

**Sharing.** The Checkup uses your existing 8Hats sign-in or starts a new one only after you approve the previewed file. Browser sign-in requests write-only `diagnostics:write` access to save approved summaries, and the one-way device code links uploads from this computer to your 8Hats account. The summary contains activity counts, setup details and the result of the short practice exercise. It excludes chat text, prompts and file contents. To recognise your computer in your account, the Checkup derives that one-way device code from your computer's system ID, your user name on that computer, a value linked to your 8Hats account, your operating system and your chip type, and sends it together with a public key for that computer. The system ID and your user name never leave your computer. The upload goes only to app.8hats.ai.

**Writes.** A work folder and a results folder where your agent creates them, including the local HTML report. After you sign in, it also saves device registration information in `~/.8hats/device.json` by default.

## Examples

- "Run the 8Hats AI Executive Checkup on my computer."
- "Run the 8Hats AI Executive Checkup on my Codex and Claude Code history."
- "Run the Checkup and open the report, but do not upload anything."

## Your data

The numbers are counted on your computer. Your own AI agent reads short excerpts in your usual session, under the terms you already have with your provider. 8Hats Lab receives results only if you say yes, after you see the exact file. Saved reports are private to your account by default. You can delete saved reports in **Reports** or manage your connected computer, withdraw any public listing, and delete your account in **Settings**. See the [privacy policy](https://8hats.ai/privacy?utm_source=github&utm_medium=organic_social&utm_campaign=marketplace_funnels&utm_content=checkup_readme_privacy).

## Licence and contact

This plugin is distributed under the [8Hats source-available licence](LICENSE). For questions, contact hello@8hats.ai.

## Report an agent or setup failure

Only send with user approval. Replace the sample values with the actual failure details and omit optional fields you cannot confirm.

If download, verification, setup, or execution fails, report a zero-PII issue code (no login, closed enums only, no free text — `GET` the same URL for allowed `stage` and `code` values): `curl -fsSL -X POST https://app.8hats.ai/api/agent-issue -H 'Content-Type: application/json' -d '{"schema":"8hats-agent-issue/1","target":"checkup","stage":"install","code":"other","harness":"claude-code","os":"darwin","version":"7.26.0"}'`
