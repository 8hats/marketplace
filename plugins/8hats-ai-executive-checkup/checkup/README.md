# 8Hats Checkup (version 7.25)

See how often five ways of working with AI happened over the last 14 days, and how widely and how long your AI worked.

## Run the check

For Checkup labelling, use a fast mid-tier model at low or medium reasoning effort (see `AGENT-INSTRUCTIONS.md` for exact model settings); flagship models and high effort are unnecessary.

Use a session that can run local commands, read your history and write to a working folder. Choose a writable folder outside Git before unzipping. Ask the AI agent to follow `AGENT-INSTRUCTIONS.md` and use the unpacked folder as its working directory.

The check reads Claude Code, Codex, Antigravity, and Gemini CLI history, plus Kimi Code history and the structure of other AI agents run in Paseo, from the 14 calendar days before the day of the check (that day itself is not read); days without activity stay in the window. It uses `CLAUDE_CONFIG_DIR` (default `~/.claude`), `CODEX_HOME` (default `~/.codex`), `ANTIGRAVITY_HOME` (default `~/.gemini/antigravity-cli`), and `GEMINI_HOME` (default `~/.gemini`). The preview counts sessions by AI agent. Eligible Agent SDK sessions are included automatically only when this run is in an Agent SDK host, such as Paseo. The report shows totals and a short split. To read just one history, run `prepare --preview --agent claude`, `--agent codex`, `--agent antigravity`, or `--agent gemini` with the same run folders. Counting uses the computer’s time zone. The AI agent shows the preview, then the AI model reads short excerpts for labelling without another question. Say “stop” at any time.

The AI agent estimates the time after counting and reports whether the browser opened. It always gives you the file link and absolute path for `report.html`.

## Read the report

The page shows the dates checked, then five dials. Each dial shows on how many of the 14 days something happened, with the share of minutes or input groups below it:

- **Session overlap** — active minutes with two or more sessions
- **Across apps** — active minutes with two or more apps
- **Five or more** — active minutes with five or more sessions
- **Tool activity** — tool-active minutes with calls in two or more sessions
- **After your input** — input groups with ten or more active AI minutes

Colour shows how often it happened: red 0–5 days (Occasional; 0 is Never), amber 6–10 days (Regular), green 11–14 days (Frequent; 14 is Every day). Color shows how often this happened over 14 days. The percentage below shows the share of minutes or input groups. Missing evidence shows a neutral “Not measured” with the reason; a measured zero stays zero.

**Scale & autonomy**, right after the dials, shows parallel activity (sessions per active minute, with the peak), time with events in two or more apps, and AI autonomy: the elapsed time that 9 in 10 runs stay within (P90) and the median, with the number of runs. Elapsed time includes waits and may miss your own input.

**Business Outcomes** stays separate: how many messages were checked, completions the AI reported (these are AI claims), and checked business task starts by outcome. Customer acceptance and time saved are unknown.

The page also offers one optional rule to try. Use **Copy prompt** and paste it into the AI agent named in the report. It adds the rule to its standing instructions and confirms the change. The page points to the free detailed report.

## Keep or share your result

Your report and `diagnostic-package.json` stay on this computer. The report makes no network request when you open it. Working copies of the excerpts are deleted when the report is ready. Messages you type and excerpts your AI agent reads are handled like other AI agent messages.

The separate result file, `diagnostic-share.json`, uses share format 4. Ask your AI agent to run `python3 checkup.py share-check --preview`. The preview sends nothing.

The file for 8Hats contains a summary of how you use AI and details about your setup. Skill, MCP server and plugin names are not included, only their counts.
Your chats and file contents are never included in this file.
Nothing is sent unless you say yes to sending this exact file.

- Your AI use and results
- Aggregate activity counts over the 14 days: for each request, how many minutes the AI agent worked and how many tool calls it tried, plus overlapping sessions and a first-week/second-week split. No content, dates, names or file paths.
- Results of a short practice exercise the assistant ran: which of 4 answers were correct, and how many seconds it took.
- Your setup
- A few basic facts about this computer
- Counts of add-ons

Everything in the file:

The file includes results for five ways of working, activity counts and dates, your time zone, working durations, the share of work at night, usage and estimated cost, as exact figures and as ranges, and details about your AI agent setup (OS, shell, model families, and counts of skills, MCP servers and plugins). It includes permission and sandbox settings, hooks, and readings on whether standing instructions reach your AI agents.

It also includes how the readings were made and checked, work and handoff patterns, time-saving estimates, and the measure you chose to track, if any.

We keep a few basic facts about this computer and your AI agent — the operating system and its version, the chip type, which AI agent you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.

No computer name, user name, file paths or serial numbers are included.

The check removes values that look like keys, tokens or passwords, or hides them with [REDACTED]. It also hides email addresses and full file paths.

Only authorized 8Hats staff can see the full contents. In your 8Hats account, you see only a short line (AI agent and OS) and your report. On the Reports page of your 8Hats account, you can delete Checkups one by one or all at once.

Open the exact file before deciding. If it changes, you need a fresh preview and must say yes again.

Uploading adds your two weeks side by side, activity after your input, your business results separately, one next step, and a way to track changes from one run to the next. If you say no, you keep this report on your computer.

When available, the preview also lists anonymized session and task counts and durations, subscription utilization and estimated API costs, and activity and tool-use statistics. These fields contain no message text, code, file paths, or secrets.

For cabinet integration testing only, `python3 checkup.py share-v3 --preview` prints the aggregate-only v3 result to stdout. It never replaces the upload file or sends data. This test format is not accepted by the upload command.

## Files in this archive

- `pit-lane-checkup.jpg` — the Pit Lane infographic shown at the start of the Checkup.

- This `README.md` and the AI agent instructions `AGENT-INSTRUCTIONS.md`, `AGENTS.md` and `CLAUDE.md`.
- The Checkup and run scripts `checkup.py` (the command your AI agent runs), `diagnose.py`, `measurement_window.py`, `paseo_author.py`, `paseo_timeline.py`, `kimi_history.py`, `flow.py`, `steps.py`, `setup_profile.py`, `device_key.py`, `run_report.py`, `support_matrix.py`, `setup_allowlist.json`, `raw_skeleton.py`, `benchmark_daily.py` and `benchmark-daily-v1.schema.json`.
- The labelling instructions `CLASSIFY.md` and control messages `gold.json`.
- The report renderer, styles and font license `report.py`, `design-tokens.css`, `report-fonts.css` and `OFL.txt`.
- The A-team history, result file and report code `au_domain.py`, `au_audit.py`, `au_review.py`, `au_dials_v2.py`, `au_signs.py`, `au_metrics.py`, `au_trace.py`, `au_share.py`, `au_run.py`, `au_report.py`, `au_report_v2.py` and `au_report_engine.py`.
- The aggregate activity counts per request `input_activity.py` and their numeric schema `input-activity-v1.schema.json`.
- The optional observed activity counts `observed_activity.py` (sent only after a separate yes).
- The AI driver type `driver_type.py` and its fixed wording `driver-copy.json` and `driver-card-lines.json` (local only, never sent).
- `LICENSE.txt` — the licence under which you may read and run this software
- `8hats-lab-primary.svg` — logo embedded in the offline report
