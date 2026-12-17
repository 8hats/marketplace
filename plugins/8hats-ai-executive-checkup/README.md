# 8Hats AI Executive Checkup

By 8Hats Lab. For founders, CEOs and other leaders who use an AI agent for work beyond code.

See how powerful your AI agent is, and how you work with it. You get a short report and one rule to try this week. The full report needs your AI agent to run a labelling step; without it, you get a report with the scan results only.

## How to use

Install in Claude Code:

```text
/plugin install 8hats-ai-executive-checkup --marketplace 8hats/marketplace
```

Ask your AI agent: "Run the free 8Hats AI Executive Checkup". You need Python 3.9 or newer. It takes about 10 to 20 minutes and uses your normal usage limits.

The plugin contains the Checkup program (Python, standard library only) and its instructions. It runs on your computer and installs no packages.

## What you need for the full report

The full report needs a labelling worker: your AI agent starts a helper, on the model set in the Checkup instructions, to sort short excerpts of your sessions. If your agent cannot run that helper, the Checkup says so and makes nothing up. You still get a report with the scan results, the counts from your histories; the estimates that need labels are not shown.

## What the Checkup reads, runs and sends

**Reads.** The Checkup runs on your computer. It reads the 14 full days before today of your AI agent histories in their standard folders: Claude Code (`~/.claude`), Codex (`~/.codex`), Antigravity and Gemini CLI (`~/.gemini`), Kimi Code (`~/.kimi-code`, `~/.kimi`) and agents run in Paseo (`~/.paseo`). If an agent's environment variable (for example `CLAUDE_CONFIG_DIR` or `CODEX_HOME`) points to another folder, it reads that one. For Paseo it reads the structure of agent runs, not their text, and the time zone of your schedules. It also looks at your instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`), agent memory files, a few agent settings, skills and enabled plugins, and whether your session folders hold code projects. From these it keeps counts, sizes and yes/no answers, not their text or names.

**Runs.** It runs `claude --version` and `codex --version`. If it cannot tell your time zone from this computer or your Paseo schedules, it reads `git config user.email` and the time-zone offsets of your own commits from the last 60 days in projects your sessions used, and keeps only the offset. The programs it runs may write their own temporary files. It opens the report, and later the sign-in page, in your browser. After you sign in, it uses system tools to read your computer's system ID.

**Labelling.** Your own AI agent labels short excerpts of your sessions with a helper on the model the Checkup instructions name. The working copies of the excerpts are deleted when the report is ready or the run ends. If you stop or close a session part way, they can stay in the work folder, and you can delete that folder.

**Sends.** Nothing, unless you say yes to sharing at the end and approve the exact file preview. Then you sign in to 8Hats Lab in your browser. To recognise your computer in your account, the Checkup sends a one-way code made from your computer's system ID, your user name on that computer, a value linked to your 8Hats account, your operating system and your chip type, together with a public key for that computer. The system ID and your user name never leave your computer. The upload goes only to app.8hats.ai.

**Writes.** A work folder and a results folder where your agent creates them, including the local HTML report. After you sign in, it also writes `~/.8hats/device.json`.

## Examples

- "Run the free 8Hats AI Executive Checkup."
- "How powerful is my AI agent, and how do I work with it? Run the Checkup."
- "Run the Checkup and open the report, but do not upload anything."

## Your data

The numbers are counted on your computer. Your own AI agent reads short excerpts in your usual session, under the terms you already have with your provider. 8Hats Lab receives results only if you say yes, after you see the exact file. See the [privacy policy](https://8hats.ai/privacy).

Works with Claude Code, Codex, Antigravity, Gemini CLI and Kimi Code on your computer. Browser-only chats are not covered.

## Licence and contact

Source-available, not open source. See [LICENSE](LICENSE). More at [8hats.ai/checkup](https://8hats.ai/checkup). Questions: hello@8hats.ai.
