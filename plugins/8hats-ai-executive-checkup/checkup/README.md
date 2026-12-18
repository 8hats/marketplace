# 8Hats AI Executive Checkup (version 7.26)

The plugin runs its own `checkup.py` with Python 3.9 or newer. Follow
`AGENT-INSTRUCTIONS.md` in this folder. No code download or account is
needed for a local report. Reports and replies are in English.

## Before the scan

Review the list of local history folders. Add moved profiles or archives,
exclude folders you want to skip, then confirm the revised list. Discovery
checks directory entries and file metadata before confirmation. The analysis
covers the last 14 full calendar days. You can stop at any time.

Sources include Claude Code, Codex, Antigravity, Gemini CLI, Kimi Code and
the structure of sessions in Paseo, including schedules. Configured history
locations can differ from the default folders. The program checks local
setup information such as instructions, installed skills and enabled plugins.
It can run `claude --version` and `codex --version`. These programs can create
temporary files. For a time zone fallback it can use `git config user.email`
and offsets of your own commits over the last 60 days in relevant projects.

Your AI assistant can use a labelling worker model to classify short excerpts
under your provider’s terms. Without that worker you get a scan-only report.
The program writes work and results folders outside the plugin. It removes
temporary excerpt batches when the report is ready or the run ends normally.
An interrupted run can leave local files. Keep these folders private.

## Read the report

Your local report shows three readings from Claude Code, Codex and their linked workers. You can see how many AI agents were active in your busiest minute, daily AI agent time and how many business jobs AI reported completing. Each job counts once. A completion claim alone does not prove the work was done.

“Not measured” means Checkup could not calculate that reading. It does not mean zero.

Try the prompt in the report. To preview the file for optional sharing, choose **Preview sharing** and paste the prompt into the same chat. If copying is blocked, select the text and copy it manually. The prompt includes local paths. Keep it in that chat. You can review the results file before deciding whether to upload it.

## Optional sharing

The file for 8Hats contains a summary of how you use AI and details about your setup. Skill, MCP server and plugin names are not included, only their counts.
Your chats and file contents are never included in this file.
Nothing is sent unless you say yes to uploading this file.

- Your AI use and results
- Aggregate activity counts over the 14 days: for each request, how many minutes the AI agent worked and how many tool calls it tried, plus overlapping sessions and a first-week/second-week split. No content, dates, names or file paths. The file can also include 14-day AI agent and chat peaks, active minutes including linked workers, SDK and automation counts, AI-reported business jobs and review coverage. Review the file and approve it separately before upload.
- Results of a short practice exercise the assistant ran: which of 4 answers were correct, and how many seconds it took.
- Your setup
- A few basic facts about this computer
- Counts of add-ons

Everything in the file:

The file includes results for five ways of working, activity counts and dates, your time zone, working durations, the share of work at night, usage and estimated cost, as precise figures and as ranges, and details about your AI agent setup (OS, shell, model families, the labelling model ID when used, and counts of skills, MCP servers and plugins). It includes permission and sandbox settings, hooks, and readings on whether standing instructions reach your AI agents.

It also includes how the readings were made and checked, work and handoff patterns, time-saving estimates, and the measure you chose to track, if any.

We keep a few basic facts about this computer and your AI agent — the operating system and its version, the chip type, which AI agent you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.

No computer name, user name, file paths or serial numbers are included.

The check removes values that look like keys, tokens or passwords, or hides them with [REDACTED]. It also hides email addresses and full file paths.

Only authorized 8Hats staff can see the full contents. In your 8Hats account, you see only a short line (AI agent and OS) and your report. On the Reports page of your 8Hats account, you can delete Checkups one by one or all at once.

Open the file before deciding. If it changes, you need a fresh preview and must say yes again.

Uploading saves the reviewed file to your 8Hats account. Benchmark participation and visibility are separate choices. Uploading does not publish your results or guarantee a rank.

When available, the preview also lists aggregate session and task counts and durations, subscription utilization and estimated API costs, and activity and tool-use statistics. These fields contain no message text, code, file paths, or secrets.

When available, the preview offers additional activity and private business outcome counts. They are included only if you approve them separately. You still decide whether to upload the file.

The local report needs no sign-in. After you approve the exact file, the
program can use a previous 8Hats device sign-in or ask you to sign in in
your browser. Device registration uses a public key and a one-way code
derived from the system ID, user name, OS, chip type and account salt.
The device sign-in is stored in `~/.8hats/device.json`. Uploads go to
app.8hats.ai. Declining leaves your report on this computer.

The plugin’s LICENSE applies to the files in this folder.
