# 8Hats AI Executive Checkup (version 7.26)

Checkup analyzes the last 14 full days of AI work. Your history can be in any language. Checkup replies and reports are in English.

## Run the check

For Checkup labelling, the AI agent starts a mid-tier worker at medium reasoning effort and passes both settings explicitly, for example a subagent with `model: "sonnet"` and `effort: "medium"` (the settings for each AI agent are in `AGENT-INSTRUCTIONS.md`); flagship models and high effort are unnecessary.

Use a session that can run local commands, read your history and write to a working folder. Open this checkout in Claude Code or Codex and say “Follow `AGENT-INSTRUCTIONS.md` in this folder and walk me through the Checkup.” The assistant starts with `python3 checkup.py next` (`py -3 checkup.py next` on Windows). Python 3.9 or newer is required. Checkup keeps private run data under `~/.8hats/checkup/` outside the checkout.

Before reading history, the assistant lists the folders it found on this computer. Check the list and add or exclude paths in the same chat. You can include moved profiles and archives. Once you confirm, the assistant continues with the available folders. Sending results to 8Hats requires a separate choice.

The check reads Claude Code, OpenCode, Codex, Antigravity, and Gemini CLI history, plus Kimi Code history and the structure of other AI agents run in Paseo, from the 14 calendar days before the day of the check (that day itself is not read); days without activity stay in the window. It uses `CLAUDE_CONFIG_DIR` (default `~/.claude`), `CODEX_HOME` (default `~/.codex`), `ANTIGRAVITY_HOME` (default `~/.gemini/antigravity-cli`), and `GEMINI_HOME` (default `~/.gemini`). The preview counts sessions by AI agent. Eligible Agent SDK sessions are included automatically only when this run is in an Agent SDK host, such as Paseo. The report shows totals and a short split. To read just one history, run `prepare --preview --agent claude`, `--agent codex`, `--agent antigravity`, or `--agent gemini` with the same run folders. Counting uses the computer’s time zone. The AI agent shows the preview, then the AI model reads short excerpts for labelling without another question. Say “stop” at any time.

Claude Code sessions that ran in the cloud (claude.ai/code or the mobile app) are included only if you continued them on this computer. Only history saved on this computer is read. If you continue the same cloud session on this computer more than once, Checkup may count the shared part more than once.

The AI agent estimates the time after counting and reports whether the browser opened. It always gives you the file link and absolute path for `report.html`.

## Read the report

Your local report shows three readings from the confirmed Claude Code, Codex and Antigravity readers and their linked workers. The report identifies which readers were included. You can see how many AI agents were active in your busiest minute, daily AI agent time and how many tasks AI reported completing across all types of work. Each top-level task counts once. Business tasks are shown separately when available. A completion claim alone does not prove the work was done.

“Not measured” means Checkup could not calculate that reading. It does not mean zero.

Try the prompt in the report. To send your results to your 8Hats account → Reports, choose **Get my free detailed report** and paste the prompt into the same chat. If copying is blocked, select the text and copy it manually. The prompt includes local paths. Keep it in that chat. You can review the results file before deciding whether to upload it.

## Keep or share your result

Your report and `diagnostic-package.json` stay on this computer. The report makes no network request when you open it. Working copies of the excerpts are deleted when the report is ready. Messages you type and excerpts your AI agent reads are handled like other AI agent messages.

The separate result file, `diagnostic-share.json`, uses share format 4. Ask your AI agent to run `python3 checkup.py share-check --preview`. The preview sends nothing.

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

The file includes results for five ways of working, activity counts and dates, your time zone, working durations, the share of work at night, usage and estimated cost, as precise figures and as ranges, and details about your AI agent setup (OS, shell, setup model families, the exact labeller model ID (or "other"), and counts of skills, MCP servers and plugins). It includes permission and sandbox settings, hooks, and readings on whether standing instructions reach your AI agents.

It also includes how the readings were made and checked, work and handoff patterns, time-saving estimates, and the measure you chose to track, if any.

We keep a few basic facts about this computer and your AI agent — the operating system and its version, the chip type, which AI agent you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.

No computer name, user name, file paths or serial numbers are included.

The check removes values that look like keys, tokens or passwords, or hides them with [REDACTED]. It also hides email addresses and full file paths.

Only authorized 8Hats staff can see the full contents. In your 8Hats account, you see only a short line (AI agent and OS) and your report. On the Reports page of your 8Hats account, you can delete Checkups one by one or all at once.

Open the file before deciding. If it changes, you need a fresh preview and must say yes again.

Uploading saves your Short Report in your 8Hats account → Reports so you can open it there and track changes across runs. Uploading does not opt you in. On a free account, opening the Detailed Report requires joining the 8Hats AI Executive Benchmark publicly or anonymously, sharing only aggregate metrics, never your chats. On a paid plan, you can keep your results private and still open the Detailed Report. If you say no, you keep this report on your computer.

When available, the preview also lists anonymized session and task counts and durations, subscription utilization and estimated API costs, and activity and tool-use statistics. These fields contain no message text, code, file paths, or secrets.

The optional activity counts cover local reporting only: the legacy `observed_activity_v1` counts are computed locally; this build never uploads them. When available, `agent_activity_v2` carries the scoped AI activity and reported business-job counts. When available, `all_tasks_v1` includes reviewed and reported-complete task counts across all domains, completion message counts, unresolved claims and coverage. When available, `business_detail_v1` counts accepted tasks among reported completions and uncertain business categories overall and among completions. When available, `quality_changes_v1` includes up to three observed changes in client version, model or reasoning effort, local dates, comparison lengths, task counts and rework rates. Review the exact upload preview and approve the file before sending it.

For integration testing only, `python3 checkup.py share-v3 --preview` prints the aggregate-only v3 result to stdout. It never replaces the upload file or sends data. This test format is not accepted by the upload command.

## Files in this checkout

- `pit-lane-checkup.jpg` — the Pit Lane infographic shown at the start of the Checkup.

- This `README.md` and the AI agent instructions `AGENT-INSTRUCTIONS.md`.
- The Git checkout launch helper `git_launch.py`.
- The Checkup and run scripts `checkup.py` (the command your AI agent runs), `diagnose.py`, `readers/` (pluggable history reader adapters), `registry_loader.py`, `registry.json`, `history_sources.py`, `measurement_window.py`, `agent_activity.py`, `paseo_author.py`, `paseo_timeline.py`, `kimi_history.py`, `flow.py`, `flow_zone_evidence.py`, `flow_scan.py`, `flow_labels.py`, `flow_potential.py`, `flow_shell.py`, `steps.py`, `setup_profile.py`, `device_key.py`, `device_status.py`, `link_recovery.py`, `run_report.py`, `support_matrix.py`, `setup_allowlist.json`, `schema_flow.py`, `harness_schema.py`, `raw_skeleton.py`, `benchmark_daily.py` and `benchmark-daily-v1.schema.json`.
- The labelling instructions `CLASSIFY.md` and control messages `gold.json`.
- The report renderer, styles and font license `report.py`, `design-tokens.css`, `report-fonts.css` and `OFL.txt`.
- The A-team history, result file and report code `au_domain.py`, `au_audit.py`, `au_review.py`, `au_dials_v2.py`, `au_signs.py`, `au_metrics.py`, `au_trace.py`, `au_share.py`, `au_run.py`, `au_report.py`, `au_report_v2.py` and `au_report_engine.py`.
- The scoped AI activity and business job counts `activity_projection.py`, and local setup comparisons `quality_changes.py`.
- The aggregate activity counts per request `input_activity.py` and their numeric schema `input-activity-v1.schema.json`.
- The local report builder `basic_report_data.py` with local history in `env_timeline.py` and its `checkup-report/` templates.
- The optional observed activity counts `observed_activity.py` (computed locally; this build never sends them).
- The short practice exercise `practice.py` and `practice_a1.txt`.
- The AI driver type `driver_type.py` and its fixed wording `driver-copy.json` and `driver-card-lines.json` (local only, never sent).
- The split of active AI agent minutes by LLM provider `provider_minutes.py` (valid aggregate included in the optional results preview).
- Local task-report aggregates from `level1_telemetry.py`, `au_work_slices.py`, `au_rework_profile.py`, `au_task_outcomes.py`, with local model/harness detail from `raw_telemetry.py`. Valid task aggregates and bounded public identifier counts may be included in the results preview; private local names and detail maps stay on this computer.
- `LICENSE.txt` — the licence under which you may read and run this software
- `8hats-lab-primary.svg` — logo embedded in the offline report
