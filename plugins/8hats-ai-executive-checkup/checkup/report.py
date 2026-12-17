"""Executive memo for the agent-work diagnostic: one self-contained HTML file (no network, no external fonts or images).

Layout: one headline finding, three big numbers with the 8Hats
reference, why it matters, three changes the reader makes alone, an appendix with every measure, one offer line.
Only aggregates from the diagnostic package are used; nothing here reads logs or sends anything.
"""
import base64
import datetime as dt
import gzip
import html
import re
import math
import setup_profile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSISTANT_NAMES = {
    'claude': 'Claude Code', 'codex': 'Codex',
    'antigravity': 'Antigravity', 'gemini': 'Gemini CLI', 'kimi': 'Kimi Code', 'other': 'Another AI agent in Paseo',
}

# «Average» and «Best performers»: totals of the diagnostic runs we hold (benchmarks.json). Average is the mean of the runs'
# shares; best is the lowest share, and the highest value for the two times: agent minutes per task not sent back and the time the agent works between messages. Since 22.11.2026 the memo shows agent
# minutes per task without a better/worse label, only what the number means.
def _bench():
    import json as _j
    try:
        runs = _j.loads((HERE / 'benchmarks.json').read_text(encoding='utf-8'))['runs']
    except (OSError, ValueError, KeyError):
        runs = []
    out = {}
    for key in ('M2', 'M3', 'M4', 'M1', 'M5'):
        vals = [r[key][0] / r[key][1] for r in runs if key in r and r[key][1]]
        out[key] = (sum(vals) / len(vals), min(vals)) if vals else (None, None)
    for key, better in (('M8_min', max), ('M7_median', max)):
        vals = [r[key] for r in runs if r.get(key) is not None]
        out[key] = (sum(vals) / len(vals), better(vals)) if vals else (None, None)
    return runs, out


BENCH_RUNS, BENCH = _bench()
RULES = 'v7'   # labelling rules of this package (CLASSIFY.md, 19.11.2026); a run without `rules` in benchmarks.json predates them
CONTACT = 'coach@8hats.ai'     # every contact, the paid offer too
FIT_MIN = 20     # style-only shares lead only with this many accepted tasks
MIN_CASES = 30   # any other share leads the headline only with this many cases
MIN_EVENTS = 10  # and only with this many events: «3 of 131 tasks» is not a finding (real-user test, 21.11.2026)
RARE = ('M3', 'M5')   # shown as counts and not compared with the reference runs (Slava's remarks, 18.11.2026)
# The v6 layout (range under the value only when cases are few, counts for rare measures, the new notes) is used for English;
# the Russian memo stays as in v5.1 until its new text is approved..
NEW_LAYOUT = ('en',)
STRONG_CASES = 96  # «what already works» needs a share this well supported
LOGO = 'data:image/svg+xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIiBlbmNvZGluZz0iVVRGLTgiPz4KPHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA5OTguNTkgMTMzLjM3Ij4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjM2IzYjM4OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmMjhjMjE7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTUwLjk2LDI0LjI0Yy0xMi4zMiwwLTIxLjA5LDUuNTMtMjEuMDksMTQuNSwwLDkuOTIsMTMuNDMsMTQuMywyMS4wOSwxNS40NSw3LjY1LTEuMTUsMjAuOTEtNS41MywyMC45MS0xNS40NSwwLTguOTYtOC43Ny0xNC41LTIwLjkxLTE0LjVNNTAuOTYsNzYuNTFjLTcuODQuOTUtMjMuMTQsNi4yOS0yMy4xNCwxNy4zNSwwLDkuMzQsMTAuMDgsMTUuMjYsMjMuMTQsMTUuMjZzMjMuMTUtNS45MSwyMy4xNS0xNS4yNmMwLTExLjA2LTE1LjQ5LTE2LjQtMjMuMTUtMTcuMzVNMjcuNjMsNjQuNDljLTEzLjgxLTQuNzctMjQuNjMtMTQuMTItMjQuNjMtMjkuOTVDMywxMC43LDI3LjgxLjk4LDUwLjk2Ljk4czQ3Ljk3LDkuNzIsNDcuOTcsMzMuNTZjMCwxNS44My0xMS4wMSwyNS4xOC0yNC44MiwyOS45NSwxNC45Myw1LjM0LDI2Ljg3LDE3LjE3LDI2Ljg3LDMyLjYyLDAsMjMuNjUtMjMuODksMzUuMjktNTAuMDIsMzUuMjlTLjk0LDEyMC45NC45NCw5Ny4xYzAtMTUuNDUsMTEuNzYtMjcuMjgsMjYuNjktMzIuNjIiLz4KICA8cG9seWdvbiBjbGFzcz0iY2xzLTEiIHBvaW50cz0iMjA3LjE1IDEzMC4xIDIwNy4xNSA3Ni42OSAxNDguMzcgNzYuNjkgMTQ4LjM3IDEzMC4xIDEyMS44NiAxMzAuMSAxMjEuODYgMi44OCAxNDguMzcgMi44OCAxNDguMzcgNTIuODUgMjA3LjE1IDUyLjg1IDIwNy4xNSAyLjg4IDIzMy44NCAyLjg4IDIzMy44NCAxMzAuMSAyMDcuMTUgMTMwLjEiLz4KICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0zMTEuODUsMjYuMzRsLTIwLjcxLDU4LjM2aDQxLjI0bC0yMC41My01OC4zNlpNMzQ3LjQ5LDEzMC4xbC03Ljg0LTIxLjkzaC01NS42MWwtNy44NCwyMS45M2gtMjkuMTFMMjk1LjI0LDIuODhoMzMuMjJsNDcuOTcsMTI3LjIyaC0yOC45M1oiLz4KICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik00OTYuNDMsOTEuNTdjOC43Nyw5LjM1LDIyLjM5LDE3LjE3LDM5LjU2LDE3LjE3LDE0LjU2LDAsMjEuNjUtNy4wNSwyMS42NS0xNC4zLDAtOS41NC0xMC44Mi0xMi43OC0yNS4xOS0xNi4yMS0yMC4zNC00Ljc3LTQ2LjQ3LTEwLjQ5LTQ2LjQ3LTM4LjkxLDAtMjEuMTcsMTcuOTItMzguMzQsNDcuMjItMzguMzQsMTkuNzgsMCwzNi4yMSw2LjEsNDguNTIsMTcuNzNsLTE0Ljc1LDE5Ljg0Yy0xMC4wOC05LjUzLTIzLjUyLTEzLjkyLTM1LjY0LTEzLjkycy0xOC4yOSw1LjM0LTE4LjI5LDEyLjk3YzAsOC41OCwxMC40NSwxMS4yNSwyNC44MiwxNC42OCwyMC41Myw0Ljc3LDQ2LjY2LDExLjA3LDQ2LjY2LDM5LjI5LDAsMjMuMjctMTYuMjQsNDAuODItNDkuODMsNDAuODItMjMuODksMC00MS4wNi04LjItNTIuODEtMjAuMjJsMTQuNTYtMjAuNloiLz4KICA8cG9seWdvbiBjbGFzcz0iY2xzLTEiIHBvaW50cz0iNjY0LjUzIDEzMC4xIDY2NC41MyAyLjg4IDY5MS4wMyAyLjg4IDY5MS4wMyAxMDYuMjYgNzQzLjY2IDEwNi4yNiA3NDMuNjYgMTMwLjEgNjY0LjUzIDEzMC4xIi8+CiAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNODE5LjA4LDI2LjM0bC0yMC43MSw1OC4zNmg0MS4yNGwtMjAuNTMtNTguMzZaTTg1NC43MiwxMzAuMWwtNy44NC0yMS45M2gtNTUuNjFsLTcuODQsMjEuOTNoLTI5LjExTDgwMi40NiwyLjg4aDMzLjIybDQ3Ljk3LDEyNy4yMmgtMjguOTNaIi8+CiAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNOTIwLjM4LDEwNy4wMmgzNC4xNmMxMC4wOCwwLDE2LjA1LTUuOTEsMTYuMDUtMTUuMDcsMC04LjAxLTUuNi0xNC44OC0xNi4wNS0xNC44OGgtMzQuMTZ2MjkuOTVaTTkyMC4zOCw1My45OWgzMy4yMmM4Ljk2LDAsMTQuNTYtNS45MSwxNC41Ni0xNC4xMXMtNS42LTEzLjkzLTE0LjU2LTEzLjkzaC0zMy4yMnYyOC4wNFpNODkzLjg4LDEzMC4xVjIuODhoNjUuNTFjMjMuNywwLDM1LjgzLDE1LjQ1LDM1LjgzLDMyLjQzLDAsMTYuMDItOS43LDI2LjctMjEuNDYsMjkuMTgsMTMuMjUsMi4xLDIzLjg5LDE1LjI2LDIzLjg5LDMxLjI4LDAsMTkuMDgtMTIuNTEsMzQuMzMtMzYuMjEsMzQuMzNoLTY3LjU2WiIvPgogIDxwb2x5Z29uIGNsYXNzPSJjbHMtMiIgcG9pbnRzPSI0NzUuNjcgMi44OCAzNzYuMzggMi44OCAzNzYuMzggMjYuNjggNDc1LjY3IDI2LjcyIDQ3NS42NyAyLjg4Ii8+CiAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI0MTIuNzciIHk9IjQ3LjYxIiB3aWR0aD0iMjYuNjkiIGhlaWdodD0iODIuNDkiLz4KPC9zdmc+'

T = {
    'en': {
        'title': 'Your work with your personal AI assistant', 'memo': 'Memo', 'window': '{a} – {b}',
        'counted': '{n} of your messages on {d}. Counted on your computer; this file holds only totals.',
        'counted_src': '{n} of your messages in {src} on {d}. Counted on your computer; this file holds only totals.',
        'big_sent': 'of tasks you asked to redo', 'big_proof': 'of «done» messages came without proof',
        'big_cost': 'of AI assistant work per task you kept',
        'ref': 'Average {a} · best performers {b}', 'ref_avg': 'Average {a}', 'meaning_h': 'What these numbers mean',
        'mean_sent': 'Sent back: {n} of {d} tasks ({p}). A task runs from one new request of yours to the next. It counts as sent back only if you asked to fix or redo it. When you moved on without a word, the task counts as fine, so the real share may be higher.',
        'mean_sent_all': 'Sent back: {n} of {d} tasks ({p}). A task runs from one new request of yours to the next. It counts as sent back only if you asked to fix or redo it.',
        'mean_sent_r_all': 'You commented on the result of all {d} tasks, so here no task counts as fine just because you said nothing.',
        'mean_sent_r': 'You did not comment on the result of {s} of the {d} tasks; the Checkup counts them as not sent back. You commented on {r} and sent {k} of them back ({q}): people tend to speak up when something is wrong, so this share runs high. How many of the tasks you did not comment on also needed rework is unknown.',
        'mean_not': 'This is not an error rate. A task you accepted may still be wrong, and one you sent back may have been fine. Watch how the share moves on the same kind of work.',
        'mean_proof': '«Done» without proof: {n} of {d} final messages ({p}). The AI assistant wrote that the work was done but showed no test, file, link or output. The Checkup only checks whether such evidence was there, not whether it proves the result.',
        'mean_ref': 'Average and best performers come from the {k} Checkup runs we hold so far (November 2026). Best performers shows the best value of each measure across those runs, not a target. These are reference points, not statistics.',
        'mean_cost': '{v} min of AI assistant work per task you kept: {t} min of AI assistant work in the window, divided by the {n} tasks you kept. Tasks you kept: not sent back in the end and not finished by you (a task you sent back and later accepted counts as kept).{split} More minutes per kept task means you hand the AI assistant bigger pieces it completes — or that it works slowly. It is neither good nor bad on its own; read it next to the share sent back.',
        'cost_split': ' Here {x} of your {d} tasks ended sent back or finished by you, so {n} count as kept.',
        'mean_who': 'Software on your computer calculated the measures. A model read your messages to tell where you accepted the work, asked for changes or finished it yourself; it can make mistakes. 8Hats wrote the interpretation and the advice.',
        'refline': '8Hats = our own run, 2–16 Nov 2026: one reference point, not a norm.',
        'selfref': "This example uses the 8Hats founder's data. That run is part of the average, so it is not compared with itself.",
        'provisional': 'Provisional: ', 'why': 'Why it matters', 'todo': 'What to do this week', 'appendix': 'Appendix · all measures',
        'th': ('Measure', 'You', 'Average', 'Best performers', 'What it means', 'What to aim for'),
        'range': '95% range {r}',
        'n_range': 'The small range under a share appears when there are few cases. It is the 95% confidence interval: where your real share probably lies, given the number of cases. It does not cover labeling errors or returns you never voiced.',
        'unknown': 'unknown', 'min': 'min',
        'strengths': 'What already works: {items}.', 'strength_m3': 'you rarely finish the work yourself ({v})', 'strength_m1': 'you rarely repeat yourself ({v})',
        'rerun': 'Run the Checkup again in two weeks, on {date}; your account sets it against today\'s.',
        'rerun_metric': 'Run the Checkup again in two weeks, on {date}, and compare the number you chose: {metric}, now {value}. Your account sets it against today\'s.',
        'rerun_own': 'Run the Checkup again in two weeks, on {date}. The measure you chose to watch, «{text}», is not in the logs: note where it stands today and compare it yourself.',
        'metric_names': {'M4_done_without_proof': '«done» without proof', 'M2_fix_output': 'sent back for rework', 'M1_explain_again': 'explained again'},
        'watch': 'The number you chose to watch: {metric}, now {value}. Apply the recommendations from your 8Hats account, then run the Checkup again in two weeks, on {date}: your account will show whether it moved.',
        # the detailed report in two lines
        'more_short': 'Your free 8Hats account shows every measure, what it means for you and one concrete next step. Only the file of totals goes there, after your yes; to start, tell your AI assistant: «Prepare the file for the detailed report.»',
        'watch_own': 'The measure you chose to watch: «{text}». The logs cannot count it: note where it stands today and compare on {date}.',
        'todo_lead': 'Start with the first step; add the others one at a time, so the next run can show what helped.',
        # our method in brief, with the account link
        'level_h': 'Overall', 'level_you': 'You', 'level_ref': '8Hats reference',
        'level_why_attention': 'Needs attention because {k} {s} attention', 'level_why_between': 'Typical because no measure needs attention and not all are good',
        'level_why_good': 'Good because every rated measure is good', 'level_tally': '{g} good · {b} typical · {a} needs attention (of {r} rated)',
        'level_tally_none': 'Measures with enough data so far: {r} of {k}. An overall position needs 2.',
        'level_count': 'Shown as a count: it is rare, and a few tasks say little whether you had 10 tasks or 200. It is not part of the overall position.', 'level_none_overall': 'Not enough data for an overall position yet',
        'level_none': 'No position yet: {d} of {need} needed.',
        'level_note': 'Typical and Good are 8Hats targets set from early runs, not other people\'s averages; your account uses the same levels.',
        'pace': 'Pace, no better or worse: about {v} min of AI assistant work per task you kept, and {m7} min between your messages (median). Read them next to the share sent back.',
        'method_eyebrow': 'Not just metrics', 'method_h': 'How 8Hats raises your personal AI assistant',
        # skills too, and the subscription link instead of the price
        # 7.9: the WhatsApp training is not built yet (agent-kit#6), so it is a
        # can-do on request; none of the three examples is installable today
        'method_skills': 'We can also build training packages for your work on request — for example, reading the WhatsApp messages you choose, keeping your conversations with people from every channel in one place, or finding new clients through outreach.',
        'method_details': 'Learn the details',
        # 7.9: training packages built for
        # each person, not a ladder picked by the numbers
        'method_intro': 'The numbers show where your AI assistant stands today. 8Hats trains it with training packages, one at a time. '
                        'A training package is a set of instructions, skills and tools that your AI assistant installs, with your '
                        'permission, into the Claude Code or Codex you already use. 8Hats does not change the model.',
        'method_loop': ('It starts with the Onboarding training package, the same for everyone',
                        'Then we have a call: you tell us what your AI assistant still can\'t do for you',
                        'We build its next training package for exactly that'),
        'method_after': 'After that, you write to us what you need, and we prepare the next training package. Your next Checkup shows what changed. '
                        'The 8Hats subscription includes the Onboarding training package, the call, and the next training packages built for you.',
        'account_btn': 'Open your free 8Hats account',
        'account_sub': 'Upload this run there to follow your progress from run to run.',
        'nofind': 'Too little labeled data for a finding yet.', 'clear': 'No returns, takeovers or repeats in this window.',
        'clear_sub': 'The measures with enough cases show none. The scales below show every measure, including those with few cases.',
        'example': "Example · our founder's reference run",   # 7.15: the title section's cap
        'nofind_sub': 'The scales below show what was counted. Run the Checkup again in two weeks.',
        'notes_h': 'How to read the numbers',
        'n_lower': '«Sent back» counts only returns you asked for. Tasks you moved on from in silence count as fine, so the real share can be higher. You sent back {k} of the {r} tasks you commented on. This group can overrepresent problems.',
        'n_lower_all': '«Sent back» counts only returns you asked for. You commented on the result of every task, so none counts as fine by silence.',
        'n_plan': 'Comments on a plan before the AI assistant starts working do not count as a return.',
        'old_rules_1': 'One of the {n} runs was counted under the labeling rules used before 19 November 2026; on our own data the current rules count 2 to 4 points less “sent back”.',
        'old_rules_k': 'The {n} runs were counted under the labeling rules used before 19 November 2026; on our own data the current rules count 2 to 4 points less “sent back”.',
        'n_rare': 'Finished by hand and style-only fixes are rare, so they are shown as counts and not compared with other runs.',
        'more_h': 'A more detailed report from 8Hats, free',
        'more': 'This memo is what your computer can work out alone. 8Hats uses your shared numbers for aggregate statistics and to suggest improvements based on our work with other teams. You get one concrete next step, and later runs show your progress. The file holds totals only: numbers, the date window, your time zone, the AI assistant and model names. It has no conversation text, names, email addresses, file or project names, links or times of day. Your AI assistant shows you the file and checks it first, and uploads it only after your yes: with your 8Hats key straight to your account; otherwise it opens the 8Hats page in your browser, you sign in at app.8hats.ai (free; the first sign-in creates your account) and click Allow. You then see right away your numbers against reference levels and one concrete step in your account. If you would rather not, upload it yourself in Reports, or email it to coach@8hats.ai, and we reply by email. Sharing is optional. If you do not want an account, keep the memo and stop here. To start, tell your AI assistant: «Prepare the file for the detailed report.»',
        'par': 'None of your measures is worse than the average of our reference runs.',
        'par_sub': 'Your shares are at or below the average; the scales below show where each one stands.',
        'n_few': '«few cases»: fewer than 96, so the share is rough.',
        'n_model': 'A model ({m}) labeled what your messages meant, with one fixed instruction; its labels can be wrong. {ev}',
        'n_wrong': 'Its labels can be wrong.',
        'n_approx': 'A «task» runs from one new request to the next; the logs do not mark where a result ends.',
        'n_incomplete': 'Some messages could not be labeled; the numbers that depend on them are marked incomplete.',
        'n_m7': 'When several AI assistants run in parallel, the time one AI assistant works alone cannot be measured well.',
        'n_author': 'Incomplete: {k} messages have no known author and count as yours; before messages from AI assistants and scripts were removed there were {b}.',
        'n_none': 'Your own time and the money spent are not in the logs: unknown, not zero.',
        'too_few': 'few cases', 'incomplete': 'incomplete',
        'M': {
            'M2': ('Sent back for rework', 'Share of tasks you asked to fix or redo at least once. Only returns you voiced count.', 'Lower is better, as long as you still check the work.'),
            'M4': ('«Done» without proof', 'Share of final messages where the AI assistant wrote «done» but showed no test, file, link or output.', 'Lower is better. Aim for close to 0.'),
            'M3': ('Finished by hand', 'Tasks you finished or carried on yourself instead of the AI assistant.', 'Lower is better: you decide, the AI assistant finishes.'),
            'M1': ('Explained again', 'Share of tasks where you repeated background, rules or preferences given before.', 'Lower is better. Aim for close to 0.'),
            'M5': ('Style-only fixes', 'Accepted tasks with text (writing meant for people) that you sent back only for the tone or format of that text. Fixes to code style do not count.', 'Lower is better. Aim for close to 0.'),
            'M8': ('AI assistant minutes per task', 'All AI assistant working minutes in the window divided by the tasks you did not, in the end, send back or finish yourself. Tasks sent back and later accepted are included.', 'Read it next to the share sent back: larger tasks raise it, and so does slower work.'),
            'M7': ('AI assistant time between your messages (median)', "Median time from your message to the AI assistant's last action before your next one, over {k} stretches. Parallel AI assistants are merged, so it says little about one AI assistant working alone.", 'Higher is better: longer stretches that end in a result.'),
        },
        'areas': {
            # 7.10 (persona read-backs of 7.8 and 7.9): «stands out» over a measure badged Typical read as a contradiction; the headline
            # now says where to start
            'verification': {'head': 'Two places to start: work you send back, and «done» without proof.', 'head2': 'Start with the work you send back.',
                             'head4': 'Start with «done» without proof.', 'sub2': 'You sent back about 1 task in {n}, counting only the times you asked',
                             'sub4': '1 «done» in {n} comes without a test, file, link or output',
                             'zero2': 'no task went back for rework', 'zero4': 'every final message showed a test, file, link or output (the Checkup does not check whether they prove the result)',
                             'why': 'Each return costs you reading, fixing and waiting. Our hypothesis: if the AI assistant shows its check with the result, you will send less back. The next run will tell.',
                             'do': ['Give your AI assistant a standing rule: no «done» without the test, file, link or output that proves it; for an analysis, the sources it used and the checks it ran. Put it in your AI assistant\'s standing instructions for every project: CLAUDE.md for Claude Code, AGENTS.md for Codex (in each project folder, or once in your user-level file, ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md, for all projects; the AI assistant reads both).',
                                    'For your most common kind of work, write down the checks you always make and hand them to the AI assistant.'],
                             'do_redo': ['Start each task with one sentence to your AI assistant: «Before you start, tell me what you will deliver and how you will check it.» Correct the plan if it misses something, then let it work.',
                                         'For your most common kind of work, write down the checks you always make and hand them to the AI assistant.',
                                         'Give your AI assistant a standing rule: no «done» without the test, file, link or output that proves it. Put it in your AI assistant\'s standing instructions: CLAUDE.md for Claude Code, AGENTS.md for Codex (in each project folder, or once in your user-level file, ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md, for all projects; the AI assistant reads both).'],
                             'keep_proof': 'Your AI assistant already shows proof with «done» ({p} came without it); to keep it that way, give it a standing rule: no «done» without the test, file, link or output that proves it. Put it in your AI assistant\'s standing instructions: CLAUDE.md for Claude Code, AGENTS.md for Codex (in each project folder, or once in your user-level file, ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md, for all projects; the AI assistant reads both).'},
            'context': {'head': 'You often explain again what you already said.', 'sub': 'In about 1 task in {n1} you repeat background, rules or preferences.',
                        'why': 'Every repeat costs your time, and the AI assistant may read it a little differently each time.',
                        'do': ['Put your standing rules, people and preferences in one file the AI assistant reads before every task.',
                               'When you catch yourself repeating something, add it to that file instead of the chat.']},
            'orchestration': {'head': 'You finish a lot of the work yourself.', 'sub': 'In at least 1 task in {n3} you finished or carried on the work by hand.',
                              'why': 'Work you finish yourself is time the AI assistant was meant to save. It also hides what the AI assistant cannot do.',
                              'do': ['When you take over, note why in one line, then hand that step back with the missing instruction.',
                                     'Split your largest recurring task into steps, with a check after each.']},
            'fit': {'head': "You rework your AI assistants' output for style.", 'sub': '{k} of {n} accepted tasks needed a return only for tone or format.',
                    'why': 'Style fixes are small one by one and costly in total. Our hypothesis: they repeat until your style is written down.',
                    'do': ['Give the AI assistant three of your best texts as the style to follow.',
                           "Write your five tone and format rules into the AI assistant's standing instructions."]},
        },
    },
    'ru': {
        'title': 'Ваша работа с ИИ-агентами', 'memo': 'Записка', 'window': '{a} – {b}', 'counted': '{n} за {d}. Посчитано на вашем компьютере; в этом файле только итоги.',
        'counted_src': '{n} в {src} за {d}. Посчитано на вашем компьютере; в этом файле только итоги.',
        'big_sent': 'задач вы вернули на доработку (только те, что прямо попросили переделать)', 'big_proof': '«готово» без доказательства', 'big_cost': 'работы ИИ-агента на задачу, которая не закончилась возвратом или вашей доделкой: число растёт и от более крупных задач, и от медленной работы',
        'ref': 'Среднее {a} · лучшие {b}', 'meaning_h': 'Что значат эти цифры', 'mean_sent': 'Возвращено: {n} из {d} {d_tasks} ({p}). Задача — от вашего нового запроса до следующего; возвратом она считается, только если вы попросили исправить или переделать. Задачи, после которых вы молча перешли к следующей, считаются удачными, поэтому настоящая доля может быть выше.', 'mean_sent_r': 'Среди {r} {r_tasks}, на которые вы отреагировали явно (вернули, доделали сами или приняли), возвращено {k} ({q}). Здесь проблемные задачи могут встречаться чаще: о проблемах обычно говорят охотнее; сколько задач, после которых вы промолчали, тоже требовали доработки, неизвестно.', 'mean_not': 'Это не доля ошибок: невозвращённая работа не обязательно верна, а возвращённая — не обязательно плоха. Сама по себе доля не хороша и не плоха; важно, как она меняется на той же работе.', 'mean_proof': '«Готово» без доказательства: {n} из {d} {d_hand} ({p}) — ИИ-агент сказал, что готово, но не показал тест, файл, ссылку или вывод. Доказывают ли показанные тест, файл, ссылка или вывод сам результат, здесь не проверяется.', 'mean_ref': 'Среднее и лучшие — по {k} прогонам диагностики, которые у нас есть на сегодня (ноябрь 2026); «лучшие» — лучшее значение среди них. Это ориентир, а не статистика по многим людям.', 'mean_cost': '{v} мин работы ИИ-агента приходится на каждую задачу, которая не закончилась возвратом или вашей доделкой (возвращённая и потом принятая задача считается): всё рабочее время ИИ-агентов за период ({t} мин), делённое на эти {n} задач. Число растёт, когда вы отдаёте ИИ-агенту куски работы крупнее и он доводит их без возврата, и когда ИИ-агент работает медленно, поэтому смотрите его рядом с долей возвратов. Это не время выполнения одной задачи: конец задачи в логах не отмечен.', 'mean_who': 'Кто что сделал: итоги посчитала программа на вашем компьютере; смысл ваших сообщений (вернули, готово, повторили) размечала модель, и она может ошибаться; толкование и советы — от 8Hats.', 'refline': '8Hats — наш собственный прогон, 2–16 ноября 2026: один ориентир, не норма.', 'selfref': 'Это пример на данных основателя 8Hats — одного из прогонов, по которым считается среднее, поэтому сравнения с самим собой нет.', 'provisional': 'Предварительно: ', 'why': 'Почему это важно', 'todo': 'Что сделать на этой неделе', 'appendix': 'Приложение · все показатели',
        'th': ('Показатель', 'Вы', '95 % диапазон', 'Среднее', 'Лучшие', 'Что значит', 'К чему стремиться'), 'n_range': '95 % диапазон — доверительный интервал: правдоподобные значения вашей доли с учётом того, сколько случаев посчитано. Ошибки разметки модели и невысказанные возвраты он не учитывает.',
        'offer': 'Платная помощь (подробно: 8hats.ai/pricing). Подписка 8Hats — US$500 в месяц за человека, с первого месяца: готовые инструменты, которые поддерживаются в рабочем виде, и ответы людей 8Hats простым языком; лёгкий письменный онбординг с вашим ассистентом включён, онбординг с человеком — US$500 разово. На подписке 8Hats можно остановиться после любого месяца. Если диагностика после первого месяца покажет, что метрика, которую вы выбираете при старте подписки 8Hats, не улучшилась, мы вернём первый месяц и онбординг с человеком. Для нескольких человек в одной компании: напишите нам. Вопросы или бесплатный звонок с основателем 8Hats:', 'unknown': 'неизвестно', 'min': 'мин',
        'strengths': 'Что уже работает: {items}.', 'strength_m3': 'вы редко доделываете работу сами ({v})', 'strength_m1': 'вы редко повторяете уже сказанное ({v})',
        'rerun': 'Запустите эту диагностику снова {date} и сравните.',
        'rerun_metric': 'Запустите эту диагностику снова {date} и сравните число, которое вы выбрали для наблюдения: {metric}, сейчас {value}.',
        'rerun_own': 'Запустите эту диагностику снова {date}. Выбранную вами меру «{text}» логи не показывают: запишите, где она сейчас, и сравните сами.',
        'metric_names': {'M4_done_without_proof': '«готово» без доказательства', 'M2_fix_output': 'возвраты на доработку', 'M1_explain_again': 'повторные объяснения'},
        'watch': 'Число, которое вы выбрали для наблюдения: {metric}, сейчас {value}. Запустите диагностику снова {date} и посмотрите, сдвинулось ли оно.',
        'watch_own': 'Мера, которую вы выбрали для наблюдения: «{text}». Логи её не считают: запишите, где она сейчас, и сравните {date}.',
        'weekly': 'Запускайте её каждую неделю: каждый прогон охватывает две недели, поэтому My diagnostics сравнивает прогоны с разницей в две недели, а еженедельный прогон держит вашу линию прогресса в актуальном виде.',
        'nofind': 'Размеченных данных пока мало для вывода.', 'clear': 'За это окно не размечено ни возвратов, ни доделок, ни повторов.', 'clear_sub': 'Среди мер, где случаев достаточно, ничего не размечено; в приложении — все меры, включая те, где случаев мало.', 'example': 'Пример · прогон-ориентир 8Hats (данные нашего основателя)', 'nofind_sub': 'В приложении — что удалось посчитать. Запустите снова через неделю работы.',
        'notes_h': 'Как читать цифры',
        'n_lower': '«Возвращено» считает только возвраты, о которых вы сказали: задачи, после которых вы молча перешли к следующей, считаются удачными, поэтому настоящая доля может быть выше. Среди задач, на которые вы отреагировали явно: {v}.',
        'more_h': 'Подробный отчёт от 8Hats — бесплатно',
        'more': 'Эта записка — то, что ваш компьютер может посчитать сам. 8Hats сравнит ваши цифры с другими прогонами, добавит конкретные улучшения из работы с другими командами и один рекомендуемый следующий шаг, а на следующих прогонах покажет ваш прогресс. В файле только итоги: числа, окно дат, ваш часовой пояс, вид ИИ-агента и название модели; ни текста переписки, ни имён, ни адресов почты, ни названий файлов и проектов, ни ссылок, ни времени суток. ИИ-агент покажет вам сам файл и проверит его до отправки. Потом ИИ-агент откроет страницу 8Hats в вашем браузере, вы войдёте на app.8hats.ai (бесплатно; при первом входе создаётся аккаунт) и нажмёте Allow, а ИИ-агент загрузит файл, только если вы скажете «да»; потом в аккаунте сразу видны ваши числа рядом с опорными уровнями и один конкретный шаг. Если не хотите так, загрузите его сами в My diagnostics или отправьте на coach@8hats.ai — тогда мы ответим по почте. Делиться необязательно. Если аккаунт вам не нужен, оставьте записку себе и на этом закончите. Чтобы начать, скажите ИИ-агенту: «Подготовь файл для подробного отчёта».',
        'par': 'Ни одна ваша мера не хуже среднего по нашим прогонам.', 'par_sub': 'Ваши доли на уровне среднего или ниже; в приложении — каждая рядом со средним и лучшим.',
        'n_few': '«мало случаев» — меньше 96 случаев; диапазон широкий.', 'n_model': 'Смысл реплик (вернули, готово, повторили) размечала модель ({m}) по одному фиксированному промпту; метка модели может ошибаться. {ev}',
        'n_approx': '«Задача» — от одного нового запроса до следующего; в логах не отмечено, где кончается результат.', 'n_incomplete': 'Часть сообщений разметить не удалось; зависящие от них числа помечены как неполные.',
        'n_m7': 'Время, которое ИИ-агент работает сам, ненадёжно, когда параллельно работают много ИИ-агентов.', 'n_author': 'Неполно: у {k} сообщений автор неизвестен, они посчитаны как ваши; до удаления сообщений ИИ-агентов и скриптов найдено {b}.', 'n_none': 'Ваших минут и денег в логах нет: неизвестно, а не ноль.',
        'too_few': 'мало случаев', 'incomplete': 'неполно',
        'M': {
            'M2': ('Возвращено на доработку', 'Доля задач, которые вы хоть раз вернули исправить или переделать; считаются только возвраты, о которых вы сказали.', 'Мало возвратов при той же проверке качества.'),
            'M4': ('«Готово» без доказательства', 'Доля сдач, где ИИ-агент сказал «готово», но не показал тест, файл, ссылку или вывод.', 'Каждое «готово» — с проверкой; около 0.'),
            'M3': ('Доделано вручную', 'Доля задач, которые вы закончили или продолжили сами вместо ИИ-агента.', 'Редко: вы решаете, ИИ-агент доделывает.'),
            'M1': ('Объясняли заново', 'Доля задач, где вы повторяли контекст, правила или предпочтения, которые уже давали.', 'Около 0: ИИ-агент помнит ваш контекст.'),
            'M5': ('Правки только стиля', 'Из принятых задач — сколько возвращались только из-за тона или формата.', 'Около 0: ваш стиль записан для ИИ-агента.'),
            'M8': ('Время ИИ-агента на задачу без возврата в конце', 'Все рабочие минуты ИИ-агента за период, делённые на задачи, которые не закончились возвратом или вашей доделкой; возвращённая и потом принятая задача считается (готовый результат в логах не отмечен).', 'Смотрите рядом с долей возвратов: растёт и от более крупных задач, и от медленной работы.'),
            'M7': ('Работа ИИ-агента между вашими сообщениями (медиана)', 'Медиана времени от вашего сообщения до последнего действия ИИ-агента перед следующим, по {k} интервалам. Параллельные ИИ-агенты склеиваются, поэтому это мало говорит о том, сколько один ИИ-агент может работать сам.', 'Более длинные отрезки, которые заканчиваются результатом.'),
        },
        'areas': {
            'verification': {'head': 'Выделяются две вещи: возвраты и «готово» без доказательства.', 'head2': 'Больше всего трения — в возвратах на доработку.', 'head4': 'ИИ-агенты говорят «готово» без доказательства.', 'sub2': 'Вы вернули на доработку примерно 1 задачу из {n}, считая только те разы, когда сказали об этом', 'sub4': '1 «готово» из {n} приходит без теста, файла, ссылки или вывода',
                             'zero2': 'ни одна задача не вернулась на доработку', 'zero4': 'во всех сдачах модель увидела тест, файл, ссылку или вывод (доказывают ли они результат, здесь не проверяется)',
                             'why': 'Каждый возврат — это ваше чтение, правка и ожидание. Наша гипотеза: если ИИ-агент будет показывать проверку вместе с результатом, возвратов станет меньше — следующий прогон покажет, так ли это.',
                             'do': ['Дайте ИИ-агенту постоянное правило: не говорить «готово» без теста, файла, ссылки или вывода, которые это доказывают.',
                                    'Для трёх самых частых видов работы запишите ту одну проверку, которую вы делаете всегда, и отдайте её ИИ-агенту.']},
            'context': {'head': 'Вы часто объясняете заново то, что уже говорили.', 'sub': 'Примерно в 1 задаче из {n1} вы повторяете контекст, правила или предпочтения, которые уже давали.',
                        'why': 'Каждый повтор — ваше время на то, что у ИИ-агента могло бы уже быть, и риск, что он поймёт немного иначе.',
                        'do': ['Соберите постоянные правила, людей и предпочтения в один файл, который ИИ-агент читает в начале каждой задачи.',
                               'Когда ловите себя на повторе, добавьте это в файл, а не в чат.']},
            'orchestration': {'head': 'Слишком много работы вы доделываете сами.', 'sub': 'Не меньше чем в 1 задаче из {n3} вы закончили или продолжили работу вручную.',
                              'why': 'Доделанное вами — это время, которое ИИ-агент должен был сэкономить; заодно не видно, чего ИИ-агент не умеет.',
                              'do': ['Когда берёте работу на себя, запишите одну строку — почему, и верните этот шаг ИИ-агенту с недостающей инструкцией.',
                                     'Разбейте самую большую повторяющуюся задачу на шаги, которые ИИ-агент передаёт сам себе, с проверкой после каждого.']},
            'fit': {'head': 'Вы переписываете ИИ-агентов ради стиля.', 'sub': '{k} из {n} принятых задач возвращались только из-за тона или формата.',
                    'why': 'Правки стиля дёшевы по одной и дороги в сумме; наша гипотеза — они повторяются, пока стиль не записан.',
                    'do': ['Отдайте ИИ-агенту три своих лучших текста как образец стиля.',
                           'Запишите пять своих правил тона и формата в постоянные инструкции ИИ-агента.']},
        },
    },
}

def _en_quotes(x):
    """English typography: “…” instead of the Russian «…»."""
    if isinstance(x, str):
        return x.replace('«', '\u201c').replace('»', '\u201d')
    if isinstance(x, dict):
        return {k: _en_quotes(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return type(x)(_en_quotes(v) for v in x)
    return x


T['en'] = _en_quotes(T['en'])

MONTHS = {'en': ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
          'ru': ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря']}

# 7.13: every colour, type size and space below comes from the design-system tokens,
# inlined at report time from TOKENS_FILE, a copy of the design system's web tokens (8Hats Lab) at the pinned commit. Type sizes
# use the product roles (--type-ui-*, --leading-ui-*), as the account's app kit (style B) does. No hex, rgb or pixel font size
# here: the tests fail on any, and on a copy that differs from the pinned commit.
DESIGN_SYSTEM_COMMIT = 'cd6eeba474053b62dc44a921a365dcf073da3518'   # 8hats/design-system origin/main, 26.11.2026
TOKENS_FILE = 'design-tokens.css'   # shipped in the package (build_package.COMMON)
TYPE_ROLES = ('--type-ui-small', '--type-ui-body', '--type-ui-lede', '--type-ui-h3', '--type-ui-h2', '--type-ui-h1', '--type-ui-figure')


def design_tokens():
    """The vendored tokens without their comments, for the memo's <style>; empty when the file is missing."""
    import re
    try:
        text = (HERE / TOKENS_FILE).read_text(encoding='utf-8')
    except OSError:
        return ''
    return '\n'.join(line.strip() for line in re.sub(r'/\*.*?\*/', '', text, flags=re.S).splitlines() if line.strip())


CSS = """
*{box-sizing:border-box}
body{margin:0;background:var(--product-ground);color:var(--text);font-family:var(--font);font-size:var(--type-ui-body);line-height:var(--leading-ui-body)}
main{max-width:680px;margin:0 auto;padding:var(--space-2)}
header{display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);margin-bottom:var(--space-2)}
header img{height:20px}
.eyebrow{font-size:var(--type-ui-small);letter-spacing:var(--tracking-eyebrow);text-transform:uppercase;color:var(--text-secondary)}
h1{color:var(--ink);font-weight:var(--weight-display);font-size:var(--type-ui-h1);line-height:var(--leading-ui-heading);letter-spacing:var(--tracking-heading);margin:var(--space-1) 0}
h2{color:var(--ink);font-weight:var(--weight-heading);font-size:var(--type-ui-h2);line-height:var(--leading-ui-heading);letter-spacing:var(--tracking-heading);margin:var(--space-5) 0 var(--space-2)}
h3{font-size:var(--type-ui-h3);line-height:var(--leading-ui-heading)}
.lede{font-size:var(--type-ui-body);color:var(--text);margin:0 0 var(--space-2)}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--space-2);margin-bottom:var(--space-3)}
.meaning ul{margin:0;padding-left:20px}.meaning li{margin-bottom:var(--space-1)}
.card{background:var(--surface);border:1px solid var(--line);padding:var(--space-3)}
.num{font-size:var(--type-ui-figure);font-weight:var(--weight-display);color:var(--ink);line-height:var(--leading-ui-heading);letter-spacing:var(--tracking-display)}
.num small{font-size:var(--type-ui-small);font-weight:var(--weight-body);color:var(--text-secondary);letter-spacing:0;margin-right:4px}
.label{margin-top:var(--space-1);color:var(--text)}
.ref{margin-top:var(--space-2);font-size:var(--type-ui-small);color:var(--jade-deep)}
ol.todo{padding:0;list-style:none;counter-reset:s;margin:0}
ol.todo li{counter-increment:s;position:relative;padding:var(--space-2) 0 var(--space-2) 56px;border-top:1px solid var(--line)}
ol.todo li::before{content:counter(s);position:absolute;left:0;top:var(--space-2);width:36px;height:36px;background:var(--amber);color:var(--ink);font-weight:var(--weight-display);display:flex;align-items:center;justify-content:center}
table{width:100%;border-collapse:collapse;background:var(--surface);border:1px solid var(--line);font-size:var(--type-ui-small)}
th,td{text-align:left;vertical-align:top;padding:12px var(--space-2);border-bottom:1px solid var(--line)}
th{color:var(--ink);font-weight:var(--weight-heading)}
td.v{white-space:nowrap;color:var(--ink);font-weight:var(--weight-heading)}
.tag{display:inline-block;font-weight:var(--weight-body);color:var(--text-secondary)}
.notes{font-size:var(--type-ui-small);color:var(--text-secondary);margin-top:var(--space-3)}
.notes p{margin:0 0 var(--space-1)}
.offer{margin-top:var(--space-5);padding:var(--space-3);background:var(--band-warm);color:var(--ink)}
.offer a{color:var(--jade);font-weight:var(--weight-heading)}
.levels{margin:var(--space-2) 0 var(--space-3)}.lv-overall,.lv-row{display:grid;grid-template-columns:220px minmax(0,1fr);gap:var(--space-3);align-items:center}
.lv-overall{background:var(--surface);border:1px solid var(--line);padding:var(--space-3);margin-bottom:var(--space-1)}
.lv-overall p{margin:0 0 4px}.lv-h{margin:0;font-size:var(--type-ui-h2)}.lv-word{font-size:var(--type-ui-figure);font-weight:var(--weight-display);color:var(--ink);line-height:var(--leading-ui-heading)}
.lv-tally{color:var(--text-secondary);font-size:var(--type-ui-small)}.lv-note{font-size:var(--type-ui-small);color:var(--text-secondary);margin:0 0 var(--space-2)}
.lv-row{border-top:1px solid var(--line);padding:var(--space-2) 0}.lv-row h3{margin:0;color:var(--ink);font-size:var(--type-ui-h3)}
.lv-read{margin:2px 0}.lv-read strong{font-size:var(--type-ui-figure);color:var(--ink);font-weight:var(--weight-display);margin-right:6px}
.lv-tag{font-size:var(--type-ui-small);font-weight:var(--weight-heading);padding:1px 8px;border:1px solid var(--line);border-radius:var(--radius-sm);color:var(--ink)}
.lv-attention .lv-tag{background:color-mix(in srgb,var(--amber) 15%,var(--surface));border-color:var(--amber)}
.lv-good .lv-tag{background:color-mix(in srgb,var(--jade) 14%,var(--surface));border-color:var(--jade)}
.lv-base{margin:0;font-size:var(--type-ui-small);color:var(--text-secondary)}.lv-none{margin:0;font-size:var(--type-ui-small);color:var(--text-secondary)}
.lv-scale{min-width:0}.lv-track{position:relative;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));height:22px;border:1px solid var(--line);border-radius:var(--radius)}
.lv-track .za,.legend .la{background:repeating-linear-gradient(135deg,transparent 0 7px,color-mix(in srgb,var(--amber) 45%,transparent) 7px 8px),color-mix(in srgb,var(--amber) 12%,transparent)}
.lv-track .za{border-radius:var(--radius) 0 0 var(--radius)}
.lv-track .zt{background:var(--surface);border-inline:1px solid var(--line)}
.lv-track .zg,.legend .lg{background:color-mix(in srgb,var(--jade) 15%,transparent)}.lv-track .zg{border-radius:0 var(--radius) var(--radius) 0}
.lv-track .mk{position:absolute;top:50%;width:16px;height:16px;border-radius:50%;background:var(--ink);box-shadow:0 0 0 2px var(--surface);transform:translate(-50%,-50%)}
.lv-ticks{position:relative;height:22px;font-size:var(--type-ui-small);color:var(--text)}.lv-ticks span{position:absolute;top:2px;white-space:nowrap;transform:translateX(-50%)}
.lv-ticks span:nth-child(1){left:0;transform:none}.lv-ticks span:nth-child(2){left:33.333%}.lv-ticks span:nth-child(3){left:66.667%}.lv-ticks span:nth-child(4){right:0;transform:none}
.lv-zones{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));text-align:center;font-size:var(--type-ui-small);line-height:1.3;color:var(--text-secondary)}
.lv-zones b{display:block;color:var(--ink)}.lv-zones small{display:block;color:var(--text-secondary);font-size:var(--type-ui-small)}
.big .lv-track{height:40px}.big .mk{width:22px;height:22px}.lv-pins{position:relative;height:34px}
.lv-pins strong{position:absolute;bottom:8px;transform:translateX(-50%);padding:4px 8px;border-radius:var(--radius);background:var(--ink);color:var(--text-on-dark);font-size:var(--type-ui-small)}
.big .lv-zones{margin-top:6px}.pace{font-size:var(--type-ui-small);color:var(--text-secondary);margin:var(--space-1) 0 0}
@media (max-width:720px){.lv-overall,.lv-row{grid-template-columns:1fr;gap:var(--space-1)}}
.method{margin-top:var(--space-5)}.method h2{margin-top:var(--space-1)}.method-intro{margin:0 0 var(--space-3)}
.loop{display:grid;grid-template-columns:1fr auto 1fr auto 1fr;align-items:stretch;gap:var(--space-1);margin:0 0 var(--space-3);font-size:var(--type-ui-small);color:var(--ink)}
.loop .step{display:flex;align-items:center;gap:10px;background:var(--surface);border:1px solid var(--line);padding:10px 12px;line-height:1.35}
.loop .arr{align-self:center}
.loop svg{width:22px;height:22px;flex:none}.loop .arr{color:var(--text-secondary)}
.account{display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;margin-top:var(--space-3)}
.btn{display:inline-block;background:var(--product-button);color:var(--product-button-label);font-weight:var(--weight-heading);text-decoration:none;padding:12px 20px}
.btn.ghost{background:transparent;color:var(--jade);box-shadow:inset 0 0 0 2px var(--jade)}
.method-skills{margin:var(--space-2) 0 0;color:var(--ink)}.checked{font-size:var(--type-ui-small);color:var(--text-secondary);margin:0 0 var(--space-3)}
.account p{margin:0;font-size:var(--type-ui-small);color:var(--text-secondary);max-width:520px}
@media (max-width:720px){.loop{grid-template-columns:1fr}.loop .arr{display:none}}
@media (max-width:720px){.cards{grid-template-columns:1fr}
thead{display:none}table,tbody,tr,td{display:block;width:100%}tr{border-bottom:1px solid var(--line);padding:var(--space-1) 0}
td{border:0;padding:4px var(--space-2)}td:first-child{color:var(--ink);font-weight:var(--weight-heading)}
td:nth-child(n+2)::before{content:attr(data-l);display:block;font-size:var(--type-ui-small);color:var(--text-secondary)}}
@media print{body{background:var(--surface)}main{padding:0}.card,table{break-inside:avoid}}
"""

# The short first screen: spaces only from --space-*, type only from the roles.
SHORT_CSS = """
.title-line{margin:0 0 var(--space-1);font-size:var(--type-ui-small);color:var(--text-secondary)}
.accuracy{margin:0 0 var(--space-2);padding:var(--space-1) var(--space-2);border-left:4px solid var(--amber);border-radius:var(--radius);background:color-mix(in srgb,var(--amber) 8%,var(--surface));font-size:var(--type-ui-small);color:var(--ink)}
.accuracy a,.cta-col h2 a{color:var(--jade-deep);font-weight:var(--weight-display)}
.lede b{color:var(--ink)}
.one-thing,.value,.m{background:var(--surface);border:1px solid var(--line);border-radius:calc(var(--radius) * 2)}
.one-thing,.value{margin:0 0 var(--space-2);padding:var(--space-1) var(--space-2) var(--space-2)}
.one-thing h2,.value h2{margin:0 0 var(--space-1);font-size:var(--type-ui-h3);letter-spacing:0}
.one-thing .for{margin:0 0 var(--space-1);font-size:var(--type-ui-small);color:var(--text-secondary)}
.one-thing .rule{margin:0 0 var(--space-1);color:var(--ink)}
.one-thing .chat{margin:var(--space-1) 0 0;font-size:var(--type-ui-small);color:var(--text-secondary)}
.scope,.define{margin:0 0 var(--space-1);font-size:var(--type-ui-small);color:var(--text-secondary)}
.define{margin:0 0 var(--space-2)}
.cta-col .cta-note{flex:0;margin:var(--space-1) 0 0;font-size:var(--type-ui-small);color:var(--text-secondary)}
.copy-fallback{width:100%;margin-top:var(--space-1);font:inherit;font-size:var(--type-ui-small)}
.action-copy{min-height:44px;padding:var(--space-1) var(--space-2);border:1px solid var(--jade);border-radius:var(--radius);background:var(--surface);color:var(--jade-deep);font:inherit;font-weight:var(--weight-display);cursor:pointer}
.value .big{margin:0 0 var(--space-1);font-size:var(--type-ui-h2);font-weight:var(--weight-display);color:var(--jade-deep)}
.value h3{margin:var(--space-1) 0 0;font-size:var(--type-ui-small);color:var(--ink)}
.value ul{margin:0;padding:0 0 0 var(--space-3);font-size:var(--type-ui-small)}
.value .note{margin:var(--space-1) 0 0;font-size:var(--type-ui-small);color:var(--text-secondary)}
.thin{margin:0 0 var(--space-2);color:var(--ink)}
.ctas{display:grid;grid-template-columns:1fr;gap:var(--space-2);margin:0 0 var(--space-1)}
@media (min-width:640px){.ctas{grid-template-columns:1fr 1fr}}
.cta-col{display:flex;flex-direction:column;padding:var(--space-2);border:1px solid var(--line);border-radius:calc(var(--radius) * 2);background:var(--surface)}
.cta-col.call{background:var(--band-warm);border-color:var(--band-warm)}
.cta-col h2{margin:0 0 var(--space-1);font-size:var(--type-ui-h3);letter-spacing:0}
.cta-col p{flex:1;margin:0 0 var(--space-2);color:var(--ink)}
.cta,.cta2{display:block;padding:var(--space-2);border-radius:var(--radius);text-align:center;text-decoration:none;font-size:var(--type-ui-lede);font-weight:var(--weight-display)}
.cta{background:var(--product-button);color:var(--product-button-label)}
.cta:hover{background:var(--product-button-hover)}
.cta2{border:2px solid var(--jade);background:var(--surface);color:var(--jade-deep)}
summary.cta2{list-style:none;cursor:pointer}
summary.cta2::-webkit-details-marker{display:none}
summary.cta2::marker{content:""}
.detail-hint{margin:var(--space-1) 0}
.upload{margin:0 0 var(--space-2);font-size:var(--type-ui-small);color:var(--text-secondary)}
.measures{margin:var(--space-3) 0 var(--space-2)}
.measures h2{margin:0 0 var(--space-1)}
.legend{display:flex;flex-wrap:wrap;gap:var(--space-2);margin:0 0 var(--space-1);font-size:var(--type-ui-small);color:var(--text-secondary)}
.legend i{display:inline-block;width:12px;height:12px;margin:0 calc(var(--space-1) / 2) 0 0;border:1px solid var(--line);border-radius:var(--radius-sm);vertical-align:-2px}
.legend .lt{background:var(--surface)}
.m{margin:0 0 var(--space-1);padding:var(--space-1) var(--space-2) calc(var(--space-1) / 2)}
.m-head{display:flex;justify-content:space-between;align-items:baseline;gap:var(--space-1)}
.m h3{min-width:0;margin:0;font-size:var(--type-ui-body);color:var(--ink)}
.m-head p{margin:0;white-space:nowrap;font-size:var(--type-ui-small)}
.m-head strong{margin:0 calc(var(--space-1) / 2) 0 0;font-size:var(--type-ui-h3);font-weight:var(--weight-display);color:var(--ink)}
.m .lv-track{height:16px;margin:var(--space-1) 0 0}
.m .lv-track .mk{width:14px;height:14px}
.m .lv-ticks{color:var(--text-secondary)}
.m-base,.m-note{margin:0;font-size:var(--type-ui-small);color:var(--text-secondary)}
.m-note{margin:calc(var(--space-1) / 2) 0 0}
.overnight{margin:var(--space-3) 0;padding:var(--space-2);border:1px solid var(--line);border-radius:calc(var(--radius) * 2);background:var(--band-warm)}
.overnight h3{margin:0 0 var(--space-1);color:var(--ink)}
.overnight p{margin:0 0 var(--space-1)}
.overnight .figure{font-size:var(--type-ui-figure);font-weight:var(--weight-display);color:var(--jade-deep)}
.overnight .note{font-size:var(--type-ui-small);color:var(--text-secondary)}
header .eyebrow{white-space:nowrap;letter-spacing:0}
.all-numbers{margin:var(--space-5) 0 0;padding:var(--space-1) 0 0;border-top:1px solid var(--line)}
.all-numbers > h2:first-child{margin:var(--space-2) 0}
"""


# Where the person stands, drawn as in the account. The levels and the marker follow
# ai-native-app apps/assessment-web/src/lib/assessment-results/levels.ts and progress.ts (main b69b44a), so the memo and the
# account say the same.
LEVELS = {'good': 'Good', 'between': 'Typical', 'attention': 'Needs attention', 'unknown': 'Not enough data yet', 'count': 'A count, no zone'}
BANDS = {'M2': (.10, .25), 'M4': (.05, .15)}
# Initial, provisional reference bands for the median, in minutes.
A_BANDS = (5, 15)
A_AXIS_END = 30


def level_of_a(v):
    """Zone of measure A from its share-file row, with at least 30 stretches."""
    if not isinstance(v, dict) or not v.get('enough') or not isinstance(v.get('median_minutes'), (int, float)):
        return 'unknown'
    attention, good = A_BANDS
    median = v['median_minutes']
    return 'good' if median >= good else 'attention' if median < attention else 'between'


def level_marker_a(median):
    """A third of the horizontal scale per zone."""
    attention, good = A_BANDS
    v = max(0, median or 0)
    if v < attention:
        return v / attention * (100 / 3)
    if v < good:
        return 100 / 3 + (v - attention) / (good - attention) * (100 / 3)
    return min(100, 200 / 3 + (v - good) / (A_AXIS_END - good) * (100 / 3))


RATED = (('M2', 'M2_fix_output', True, '{n} of {d} tasks: you asked to fix or redo them.'),
         ('M4', 'M4_done_without_proof', False, '{n} of {d} times the AI assistant said «done» without a test, file, link or output.'))


def level_reading(m, key, all_tasks, mid):
    """A rated share with its numerator and denominator."""
    v = m.get(key) or {}
    v = v.get('all_tasks') if all_tasks else v
    if not isinstance(v, dict):
        return None, None, 0
    n, den = v.get('numerator'), v.get('denominator') or 0
    share = v.get('share') if isinstance(v.get('share'), (int, float)) else (n / den if n is not None and den else None)
    return share, n, den


def level_of(mid, value, den):
    if value is None or den < 30:
        return 'unknown'
    good, attention = BANDS[mid]
    return 'good' if value <= good else 'attention' if value > attention else 'between'


def level_marker(mid, value):
    """Left 0 % (far into «Needs attention») to right 100 % (no case), as the account places «You now»."""
    good, attention = BANDS[mid]
    v = max(0, value or 0)
    if v <= good:
        return 100 - v / good * (100 / 3)
    if v <= attention:
        return 200 / 3 - (v - good) / (attention - good) * (100 / 3)
    return max(0, 100 / 3 - (v - attention) / attention * (100 / 3))


ACCOUNT_URL = 'https://app.8hats.ai/dashboard/diagnostics'   # «Reports»: the person's own runs


def _pct(x, lang='ru'):
    """27 % in Russian, 27% in English."""
    return (f'{round(x * 100)}%' if lang == 'en' else f'{round(x * 100)} %') if x is not None else None


def _one_in(x, lower_bound=False):
    """«1 in N» for a share: the N whose 1/N is nearest to the share (24 % reads «about 1 in 4», 40 % «about 1 in 3»).
    For a lower bound («at least 1 in N») N is rounded up, so the shown share never exceeds the measured one."""
    if not x:
        return None
    if lower_bound:
        return max(1, math.ceil(1 / x - 1e-9))
    lo = max(1, math.floor(1 / x))
    return min((lo, lo + 1), key=lambda n: (abs(1 / n - x), n))


def _ru_plural(n, one, few, many):
    """Russian noun form after a number: 1 день, 2 дня, 5 дней (21 день, 12 дней)."""
    n = abs(int(n or 0))
    if n % 10 == 1 and n % 100 != 11:
        return one
    return few if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else many


def _ru_gen(n, one, many):
    """Genitive after and: из 91 задачи, из 228 задач."""
    n = abs(int(n or 0))
    return one if n % 10 == 1 and n % 100 != 11 else many


def _date(iso, lang):
    d = dt.date.fromisoformat(iso)
    return f'{d.day} {MONTHS[lang][d.month - 1]} {d.year}'


def _share(v, all_tasks=False):
    """(share, ci95, enough, numerator, denominator) of a measure, or Nones."""
    if not isinstance(v, dict):
        return (None,) * 5
    s = v.get('all_tasks') if all_tasks else v
    if not isinstance(s, dict) or s.get('share') is None:
        return (None,) * 5
    return s['share'], s.get('ci95'), s.get('enough'), s.get('numerator'), s.get('denominator')


def averages():
    """The «Average» column of each share (benchmarks.json), for comparing in the headline."""
    return {k: BENCH[k][0] for k in ('M2', 'M4', 'M3', 'M1', 'M5') if BENCH.get(k, (None,))[0] is not None}


def finding(m, avg=None):
    """The weakest area by a fixed rule: the largest friction share among Verification (sent back, all tasks; «done»
    without proof), Context (explained again), Orchestration (finished by hand, all tasks) and Fit (style-only). A share
    takes part only with at least MIN_CASES cases (Fit: FIT_MIN accepted tasks), since a handful of cases gives a range
    too wide to lead with. None when no share qualifies; 'clear' when the qualifying shares are all zero.
    With `avg` (the «Average» column) a share leads only when it is above that average, and the area with the largest
    excess over its average leads, so the headline never names a measure the table shows as better than average; 'par'
    when no qualifying share is above it."""
    def ok(v, all_tasks=False, need=MIN_CASES):
        sh, _, _, n, den = _share(v, all_tasks)
        return (sh, n or 0) if sh is not None and (den or 0) >= need else (None, 0)
    raw = {'M2': ok(m.get('M2_fix_output'), True), 'M4': ok(m.get('M4_done_without_proof')),
           'M3': ok(m.get('M3_finish_by_hand'), True), 'M1': ok(m.get('M1_explain_again')),
           'M5': ok(m.get('M5_style_rewrite'), need=FIT_MIN)}
    areas = {'verification': ('M2', 'M4'), 'context': ('M1',), 'orchestration': ('M3',), 'fit': ('M5',)}
    found = [v for v, _ in raw.values() if v is not None]
    if not found:
        return None
    if max(found) == 0:
        return 'clear'   # enough cases, and no friction labelled
    # a share leads only with enough events, so a rare measure («3 of 131») never names the headline
    shares = {k: (v if v is not None and n >= MIN_EVENTS else None) for k, (v, n) in raw.items()}
    if all(v is None for v in shares.values()):
        return 'par'
    if avg:
        excess = {k: v - avg[k] for k, v in shares.items() if v is not None and k in avg and v > avg[k]}
        excess.update({k: v for k, v in shares.items() if v is not None and k not in avg and v > 0})
        cand = {a: max(excess[k] for k in ks if k in excess) for a, ks in areas.items() if any(k in excess for k in ks)}
        return max(cand, key=lambda k: cand[k]) if cand else 'par'
    cand = {a: max(shares[k] for k in ks if shares[k] is not None) for a, ks in areas.items() if any(shares[k] is not None for k in ks)}
    return max(cand, key=lambda k: cand[k])


# 7.5.7: the English memo has no paid-help paragraph; its terms no longer matched 8hats.ai, which carries them alone. The saved Russian memo keeps its paragraph.
# 7.8: the method owner's action catalog (kept on 8Hats' side). One entry per measure
# in Needs attention: the rated measures (M2, M4) furthest past their line first, A last since it is never the focus (Q12l);
# the account shows the same entries by id. Texts verbatim from the catalog, with English quotation marks in titles and reasons.
ACTIONS = {
    'M2': ('act.M2.check-first', 'Agree on the check before the work starts',
           'Work often comes back when “done” meant something different to you and to your AI assistant.',
           'Before you start any task for me, write in two lines what "done" means and how you will check it; if anything is '
           'unclear, ask me in that same message. If there is nobody to ask, write down your assumption and go on. Run that check '
           'yourself before you hand the work back, and show me its result.'),
    'M4': ('act.M4.show-proof', 'Ask for proof with every “done”',
           'A “done” you cannot verify often means you spend the time to check it yourself.',
           'When you say a task is done, show the proof in the same message: what you checked and how — the test you ran and its '
           'output, the source you checked it against, or a screenshot of the result — and where the result is. If you could not '
           'check it, say "not checked" instead of "done".'),
    'A': ('act.A.ask-once', 'Let your AI assistant ask once, then work to the end',
          'Short stretches usually mean your AI assistant comes back to you after every small step.',
          'Before you start a task, ask me everything you need in one message. Then work on it to the end, check the result '
          'yourself, and come back only with the result or a real blocker.')}


def actions_needed(m):
    """Measures in Needs attention: M2 and M4 furthest past their attention line first, then A (never the focus)."""
    out = []
    for mid, key, all_t, _ in RATED:
        value, _, den = level_reading(m, key, all_t, mid)
        if level_of(mid, value, den) == 'attention':
            out.append((value / BANDS[mid][1], mid))
    rated = [mid for _, mid in sorted(out, reverse=True)]
    return rated + (['A'] if level_of_a(m.get('A_works_on_own')) == 'attention' else [])


# 7.13: the short first screen (the mocks in feedback-wagner-2026-11-25). The old action cards and «Potential we see» left the page: the short screen
# carries them («One thing to do today», «What you could win back»). The rest of the memo stays below as «All numbers».
# 7.15 (the one-click import, the app pull request 179): both calls open the 8Hats account with this run's share file in the URL fragment (never sent to a
# server; nothing is saved before the person clicks Save there). The call button adds next=call: the account opens the calendar
# itself, so the memo carries no calendar link. The contract: 8hats/ai-native-app#179 at be06149.
# 7.15: the line under «Your results», one constant (neutral). The first mention
# of the assistant on the page says «personal AI assistant». The title section's cap is 25 words.
TITLE_LINE = ('These measures cover rework, claims of completion without proof, and time your AI assistant works on its own.')
MEASURE_EXPLAINER = (
    ('Sent back for rework.', 'The share of tasks you asked your AI assistant to fix or redo. Lower is better.'),
    ('“Done” without proof.', 'The share of “done” messages with no test result, file, link or actual output. Lower is better.'),
    ('AI assistant works on its own (median).', 'The median time your AI assistant keeps working after your message. Longer is better.'),
)
DISPLAY_VERSION = '7.25'
DISCOVERY_CALL_URL = 'https://calendar.app.google/JYc4YexfbsxaDTF97'
NIGHT_TIP_TITLE = 'Overnight tip'
NIGHT_TIP = ('No savings figure: we show one from one hour a week. Before you stop, give your AI assistant one task with a '
             'clear finish line. Review it in the morning.')
IMPORT_URL = 'https://app.8hats.ai/diagnostics/import'
DETAILS_URL = 'https://app.8hats.ai/dashboard/diagnostics?from=diagnostic-memo#upload-diagnostic'
UPLOAD_URL = 'https://app.8hats.ai/dashboard/diagnostics?from=diagnostic-memo#upload-diagnostic'   # above IMPORT_MAX, or without a share file
IMPORT_MAX = 60000                   # characters of the encoded payload
NEXT_CALL = 'call'
VALUE_MIN_MONTHLY_MINUTES = 240
RATE = 200                           # US$ an hour, the 7.10 default of the time estimate
# The rules of the one-thing catalog (feedback-wagner-2026-11-25) in the short v4 form, with examples that are not about code (the method owner's catalog; ACTIONS above). Variant 7 (no measure has enough cases) is a proposal awaiting the method owner.
ONE_THING = {
    'M4': ('act.M4.show-proof', 'When you say a task is done, show the proof in the same message: for code, the test you ran and its '
           'output; for a document or an analysis, the sources you used and a link to the draft. If you could not check it, say '
           '“not checked”.'),
    # 7.15: seven words fewer, the same steps (the one-thing section's cap of 90 with the lead line)
    'M2': ('act.M2.check-first', 'Before you start any task, write in two lines what “done” means and how you will check it, '
           'for example the test to run or the points a draft must cover. If anything is unclear, ask me in that message; '
           'if nobody can answer, write down your assumption and go on. Run that check before you hand the work back, and show '
           'its result.'),
    'A': ('act.A.ask-once', 'Before you start a task, ask me everything you need in one message. Then work on it to the end, check '
          'the result yourself, and come back only with the result or a real blocker.'),
    'sources': ('', 'When you give me an answer I will use, list the sources you used, say what you checked and how, and say plainly '
                'what you could not check.')}
S = {
    # 7.15: the free-call sentence
    'results_h': 'Your results', 'results_prov': 'Provisional: ',   # on the scope line: the title stays neutral (its cap of 25)
    'built': TITLE_LINE, 'results_example': 'Example results',
    'one_h': 'One thing to do today',
    # 7.14 (persona read-back of 7.13, fix 2): the person sees one plain line and the rule; the instruction to the AI assistant
    # (wrap, wrap_chat) is no longer on the page, only in the text the button copies
    # 7.15: one line, the browser chat folded in (the one-thing section's cap of 90 with the longest rule, M2)
    # 7.15 persona re-read (lead's decision 3): what the assistant does with it, and a copied text that works in a chat app too
    'one_for': 'Paste this to your AI assistant — it adds the rule to its standing instructions and confirms.',
    'wrap': 'Add this rule to your standing instructions (CLAUDE.md or AGENTS.md; in a chat app, your custom instructions) so you '
            'follow it in every session, then tell me where you saved it. The rule: ',
    # variant 7 (too little data, mostly chat): the catalog's chat wrapper and lead, not the CLAUDE.md/AGENTS.md one (code review r1)
    'one_for_chat': 'Paste this to your AI assistant.',
    'wrap_chat': 'Save this rule in the standing instructions of the project you work in, not this Checkup folder (CLAUDE.md for '
                 'Claude Code, AGENTS.md for Codex), and tell me which file you used. The rule:\n\n',
    'copy': 'Copy for your AI assistant', 'copied': 'Copied', 'copy_failed': 'Select the text below and copy it',
    'value_h': 'What you could win back', 'value_big': '≈ {h} hours · ${usd} a month',
    # persona read-back of rc2: the window's count scaled to a month is shown, so
    # the figure adds up from the bullets, and the assumptions are named as 8Hats' own
    # 7.15 persona re-read (decision 5): each count says what it counts — the last {d} days the run read (the header shows the
    # calendar dates they touch), the full nights inside them
    'value_sent': 'You sent back {a} of {t} tasks in the last {d} days{month}.',
    # 7.15: the value section's cap of 80 with every line shown (the split, the night line)
    'value_either': '{a} of {t} tasks in the last {d} days{month} were sent back or finished by you.',
    'value_month': ' (about {m} a month)',
    # 7.15: the value section's cap of 80 with the night line and its note (persona re-read, decision 5)
    'value_how': 'If {part} had been right the first time: {m} minutes saved on each, at ${rate}/hour (editable 8Hats assumptions).',
    'night': 'Idle on {idle} of {nights} full nights: about {month} tasks a month your AI assistant could finish while you sleep.',
    'value_note': '', 'value_note_nights': 'The nights are not in the figure.',
    'thin': 'Too little data to put a number on your time yet:', 'thin_n': '{n} tasks on {d} days', 'thin_tool': ', in {tool} only',
    'thin_more': 'Treat the scores above as a first look.',   # 7.15 persona re-read (decision 2)
    'call_h': 'Free 15-minute call with an 8Hats expert', 'call_btn': 'Book a free discovery call',
    # 7.15: the call is booked from the account, which opens the calendar after the save
    'call_how': 'You book it in your free 8Hats account: save your results there, and the calendar opens.',
    'call_direct': 'You book it in your free 8Hats account: upload your results there, then book the call.',
    'detail_h': 'Your detailed report', 'detail': 'Every number, what it means and your next step, free in your 8Hats account.',
    'detail_btn': 'Get detailed report',
    # 7.15 persona re-read (decision 4); true of diagnostic-share.json: numbers, coded setup bands, the date window, the time zone and
    # model, product, OS and shell names — share-check fails any other text
    'detail_upload': 'Opens your 8Hats account. Nothing is sent until you click Save there, and then only counts and setup details, '
                     'never your messages or file names.',
    'detail_upload_manual': 'Opens your 8Hats account, where you upload diagnostic-share.json from the folder on the computer where '
                            'the Checkup ran.',   # a file too long for a link (decision 6)
    # code review r1: an example memo (build_package --example) has no share file of the reader's
    'call_example': 'This is an example. Run the Checkup on your own computer to get your results and book the call from your '
                    'account.',
    'call_plain': 'You book it in your free 8Hats account.', 'detail_upload_plain': 'Opens your 8Hats account.',
    # 7.14 (persona read-back of 7.13, fix 3): what the headline counted, and the two words it rests on
    'scope': '{tool} only · active on {a} of {n} days', 'scope_any': 'On {a} of {n} days.',
    # 7.15: the same two definitions in fewer words
    'define': '“Proof” means a test with its result, a file, a link or the actual output. “Sent back” means you asked your AI '
              'assistant to fix or redo a result it had delivered.',
    'not_enough': 'Not enough data',
    'reference': 'Typical and Good are provisional reference levels that 8Hats set using early runs.',
    'first_step': 'Copy the prompt under “One thing to do today” and paste it into the AI assistant named there. '
                  'It adds the rule to its standing instructions and confirms. The rule: {rule}',
}
# old steps of the hidden list that say the same as the chosen rule, so NEXT-STEPS.txt does not list it twice
SAME_STEP = {'M4': ('Give your AI assistant a standing rule: no “done”', 'Your AI assistant already shows proof'),
             'M2': ('Start each task with one sentence',)}


def short_window(start, end):
    """«27 Oct – 26 Nov 2026», as in the approved mock (one line on a phone). 7.15 (code review r1): the end year only, also when
    the window crosses New Year («20 Dec – 19 Jan 2026»), so the title section never grows past its cap of 25 words."""
    a, b = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
    mon = lambda d: MONTHS['en'][d.month - 1][:3]
    return f'{a.day} {mon(a)} – {b.day} {mon(b)} {b.year}'


def _half_up(x):
    return math.floor(x + 0.5)


def _freq(share, one, many):
    """«about 1 task in 3» below a half; «6 times in 7» (the nearest k in n, n up to 10) from a half; «every …» at 100 %."""
    if share >= 1:
        return None
    if share < 0.5:
        return f'about 1 {one} in {_one_in(share)}'
    k, n = min(((k, n) for n in range(2, 11) for k in range(1, n)), key=lambda kn: (abs(kn[0] / kn[1] - share), kn[1]))
    return f'{k} {many} in {n}'


def _minutes_phrase(v):
    if v < 1:
        return 'less than a minute'
    n = _half_up(v)
    return f'about {n} minute{"" if n == 1 else "s"}'


def rated_levels(m):
    """{mid: (level, share, events, cases)} of the two rated measures, as the account rates them."""
    out = {}
    for mid, key, all_t, _ in RATED:
        value, n, den = level_reading(m, key, all_t, mid)
        out[mid] = (level_of(mid, value, den), value, n or 0, den or 0)
    return out


def one_thing(m, labelled=True):
    """(variant, measure) by the one-thing catalog: 1 «done» without proof or 2 sent back, whichever in Needs attention is further
    past its attention line (a tie goes to «done» without proof), with at least 30 cases and 10 events; else 3 the AI assistant
    working on its own, if in Needs attention; else 4 the rated measure with a level closest to (or past) its attention line, so a
    measure shown in Needs attention with fewer than 10 events gets the lighter headline, never «nothing needs attention»; else 7.
    Variants 5–6 (everything Good) are proposals awaiting the method owner: until then everything Good takes variant 4."""
    levels = rated_levels(m) if labelled else {}      # without labels the two rated measures cannot lead
    past = [(v / BANDS[mid][1], mid == 'M4', mid) for mid, (lv, v, n, den) in levels.items() if lv == 'attention' and n >= MIN_EVENTS]
    if past:
        mid = max(past)[2]
        return (1 if mid == 'M4' else 2), mid
    if level_of_a(m.get('A_works_on_own')) == 'attention':
        return 3, 'A'
    known = [(v / BANDS[mid][1], mid == 'M4', mid) for mid, (lv, v, n, den) in levels.items() if lv != 'unknown']
    if known:
        return 4, max(known)[2]
    return 7, None


def one_thing_html(variant, mid, pkg=None):
    esc = html.escape
    aid, rule = ONE_THING['sources' if variant == 7 else mid]
    data = f' data-action="{esc(aid)}"' if aid else ''
    lead, prompt = standing_prompt(pkg or {}, rule)
    return (f'<section class="one-thing" data-section="one_thing" data-variant="{variant}"{data}><h2>{esc(S["one_h"])}</h2><p class="for">{esc(lead)}</p>'
            f'<p class="rule" id="one-thing-rule" data-rule="{esc(rule)}" data-copy-text="{esc(prompt)}">{esc(prompt)}</p>'
            f'<button type="button" class="action-copy" data-copy="one-thing-rule">{esc(S["copy"])}</button>'
            # 7.15: when the clipboard is refused, the whole copied text (the instruction and the rule) appears in
            # a selectable box, so what the reader selects is what Copy would have copied
            f'<textarea class="copy-fallback" id="one-thing-rule-fallback" readonly hidden rows="7">{esc(prompt)}</textarea>'
            '<script>document.querySelectorAll(\'.action-copy\').forEach((b) => b.addEventListener(\'click\', () => {'
            'const el = document.getElementById(b.dataset.copy); const text = el.dataset.copyText || el.textContent;'
            'const fail = () => { const f = document.getElementById(b.dataset.copy + \'-fallback\'); f.value = text; f.hidden = false; '
            f'f.focus(); f.select(); b.textContent = {S["copy_failed"]!r}; }};'
            'try { navigator.clipboard.writeText(text).then(() => { b.textContent = '
            f'{S["copied"]!r}; }}, fail); }} catch (e) {{ fail(); }} }}));</script></section>')


def value_parts(pkg):
    """Return the estimate from four hours per four-week month, before rounding."""
    wp = pkg.get('work_potential') or {}
    c = (wp.get('parts') or {}).get('corrections') or {}
    tasks, minutes, affected = c.get('tasks'), c.get('monthly_minutes'), c.get('affected_tasks')
    if not (isinstance(tasks, int) and isinstance(minutes, (int, float)) and isinstance(affected, int)):
        return None
    if not math.isfinite(minutes) or minutes < VALUE_MIN_MONTHLY_MINUTES:
        return None
    nights = wp.get('nights') or {}
    observed, complete = nights.get('observed'), nights.get('complete')
    idle = complete - observed if isinstance(observed, int) and isinstance(complete, int) and complete > 0 else 0
    days = c.get('days')
    per_month = _half_up(affected * (365.25 / 12) / days) if isinstance(days, (int, float)) and days > 0 else affected
    return {'tasks': tasks, 'affected': affected, 'days': days, 'per_month': per_month, 'minutes': minutes, 'hours': round(minutes / 60, 1),
            'usd': round(minutes / 60, 1) * RATE, 'minutes_each': c.get('minutes_each', 15), 'avoid': c.get('avoid_percent', 50),
            'idle': max(0, idle), 'nights': complete, 'idle_month': _half_up(idle * (365.25 / 12) / complete) if idle > 0 else 0}


def value_html(pkg, tool):
    """Show the person's estimated time and value, or the overnight tip."""
    esc = html.escape
    v = value_parts(pkg)
    if v is None:
        return (f'<section class="night-tip" data-section="win_back" data-variant="thin" data-say="{esc(NIGHT_TIP)}">'
                f'<h2>{esc(NIGHT_TIP_TITLE)}</h2><p>{esc(NIGHT_TIP)}</p></section>')
    sent = ((pkg['measures'].get('M2_fix_output') or {}).get('all_tasks') or {}).get('numerator')
    a, t = v['affected'], v['tasks']
    month = S['value_month'].format(m=v['per_month']) if abs(v['per_month'] - a) >= 1 else ''
    if isinstance(sent, int) and sent == a:
        first = S['value_sent'].format(a=a, t=t, d=v['days'], month=month)
    else:
        first = S['value_either'].format(a=a, t=t, d=v['days'], month=month)
    part = 'half' if v['avoid'] == 50 else f'{v["avoid"]}%'
    big = S['value_big'].format(h=f'{v["hours"]:g}', usd=f'{v["usd"]:,.0f}')
    note = S['value_note']
    spoken = f'{S["value_h"]}: {big}.'
    if note:
        spoken += f' {note}'
    note_html = f'<p class="note">{esc(note)}</p>' if note else ''
    # Use the same one-decimal estimate for the default amount and live updates.
    monthly_minutes = round(v['hours'] * 60)
    rate_input = (f'<input id="hourly-rate" type="number" min="1" max="10000" step="any" value="{RATE}" '
                  'aria-label="Hourly rate in USD" style="width:7ch;font:inherit;background:var(--surface);'
                  'border:1px solid var(--product-line);color:var(--ink);border-radius:var(--radius)">')
    how = esc(S['value_how']).format(part=esc(part), m=esc(str(v['minutes_each'])), rate=rate_input)
    return (f'<section class="value" data-section="win_back" data-say="{esc(spoken)}"><h2>{esc(S["value_h"])}</h2>'
            f'<p class="big">≈ {v["hours"]:g} hours · '
            f'<span id="monthly-value" aria-live="polite" data-monthly-minutes="{monthly_minutes}">${v["usd"]:,.0f} a month</span></p>'
            f'<ul><li>{esc(first)}</li><li>{how}</li></ul>{note_html}'
            """<script>(() => {
              const input = document.getElementById('hourly-rate');
              const amount = document.getElementById('monthly-value');
              const update = (event) => {
                const value = input.valueAsNumber;
                if (!Number.isFinite(value)) return;
                const rate = Math.min(Number(input.max), Math.max(Number(input.min), value));
                if (event.type === 'change') input.value = rate;
                const dollars = Math.round(Number(amount.dataset.monthlyMinutes) * rate / 60);
                amount.textContent = '$' + dollars.toLocaleString('en-US') + ' a month';
              };
              input.addEventListener('input', update);
              input.addEventListener('change', update);
            })();</script></section>""")


def import_payload(share):
    """base64url (no padding) of gzip of the share file's own bytes, as the 8Hats account's import page decodes them; mtime 0, so
    the same file gives the same link."""
    return base64.urlsafe_b64encode(gzip.compress(share, compresslevel=9, mtime=0)).decode('ascii').rstrip('=')


def import_links(share):
    """(See more…, Book a call) hrefs: the import page with this run, the call one with next=call; the account's upload page when
    there is no share file or its payload is longer than IMPORT_MAX characters (the import contract's fallback)."""
    payload = import_payload(share) if share is not None else None
    if payload is None or len(payload) > IMPORT_MAX:
        return UPLOAD_URL, UPLOAD_URL
    return f'{IMPORT_URL}#r={payload}', f'{IMPORT_URL}#r={payload}&next={NEXT_CALL}'


DETAIL_REQUEST = 'Send my Checkup results to my 8Hats account for the detailed report. Checkup package: {}. Work folder: {}. Results: {}.'
DETAIL_REQUEST_RU = 'Отправь результаты моей диагностики в мой аккаунт 8Hats для подробного отчёта. Папка диагностики: {}. Рабочая папка: {}. Папка результатов: {}.'
DETAIL_BEFORE = ('Click “Get detailed report” to see the prompt. Copy it, or use Copy, then paste it into the same session where '
                 'you ran this Checkup.')


# T8: the Copy button of the detailed-report prompt (the default edition; the branded editions bind it in au_report.COPY). Without
# a script the disclosure still opens and the prompt stays selectable.
DETAIL_COPY_SCRIPT = ('<script>(() => { const b = document.getElementById("copy-detail-again"); if (!b) return;'
                      'const f = document.getElementById("detail-phrase"); const s = document.getElementById("detail-copy-status");'
                      'b.hidden = false; b.addEventListener("click", async () => { let ok = false;'
                      'try { await navigator.clipboard.writeText(f.value); ok = true; } catch {'
                      'f.focus(); f.select(); try { ok = document.execCommand("copy"); } catch {} }'
                      'if (ok) s.textContent = b.dataset.copied; else { f.focus(); f.select(); } }); })();</script>')


def result_label(exact, lang='en'):
    if lang == 'ru':
        return 'Открыть подробный отчёт' if exact else 'Открыть мои диагностики в 8Hats'
    return 'Open your detailed report' if exact else 'Open your 8Hats reports'


def detail_button(results_url=None, lang='en', *, exact=False, paths=None, host=None, example=False, shared_copy=False):
    esc = html.escape
    secondary = 'Загрузить самостоятельно в «Моих диагностиках»' if lang == 'ru' else 'Upload it yourself in Reports'
    label = 'Получить подробный отчёт' if lang == 'ru' else 'Get detailed report'
    if results_url:
        primary = f'<a class="cta2" href="{esc(results_url)}">{result_label(exact, lang)}</a>'
    elif paths:
        request = (DETAIL_REQUEST_RU if lang == 'ru' else DETAIL_REQUEST).format(*paths)
        tool = host if host in ('Claude Code', 'Codex') else ('ИИ-ассистента' if lang == 'ru' else 'AI assistant')
        # T8: the button is a native disclosure, so a
        # click opens the prompt to select and copy with no script and no clipboard (Claude's built-in browser on file://). The
        # script only reveals the Copy button, which says "Prompt copied." where copying works.
        line = ('Скопируйте его и вставьте в ту же сессию' if lang == 'ru' else
                f'Copy this prompt and paste it into the same {tool} session where you ran this Checkup.')
        copied = (f'Запрос скопирован. Вставьте его в ту же сессию {tool}, где вы запускали эту диагностику.'
                  if lang == 'ru' else 'Prompt copied.')
        primary = (f'<details class="detail-request"><summary class="cta2" id="request-detail">{label}</summary>'
                   f'<p class="detail-hint">{esc(line)}</p>'
                   '<div id="detail-prompt" class="detail-prompt">'
                   f'<button id="copy-detail-again" class="copy-detail-again" type="button" hidden data-copied="{esc(copied)}"'
                   + (f' aria-label="{esc(line)}"' if lang == 'ru' else '') + '>'
                   '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
                   'stroke-width="1.8" aria-hidden="true">'
                   '<rect x="8" y="8" width="12" height="12" rx="2"/>'
                   '<path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>'
                   f'{"" if lang == "ru" else "Copy"}</button>'
                   f'<textarea id="detail-phrase" aria-label="{label}" readonly rows="6" '
                   f'style="width:100%;box-sizing:border-box">{esc(request)}</textarea></div>'
                   '<p id="detail-copy-status" role="status"></p></details>')
        if not shared_copy:
            primary += DETAIL_COPY_SCRIPT
    else:
        # An example has no originating run. Show the control without copying a fabricated path.
        primary = f'<button class="cta2" type="button" disabled>{label}</button>'
    if example or shared_copy:
        return primary
    return primary + f'<p><a href="{esc(DETAILS_URL)}">{secondary}</a></p>'


def detail_control(pkg, lang='en', *, example=False, shared_copy=False):
    return detail_button(pkg.get('_results_url'), lang, exact=pkg.get('_results_exact', False),
                         paths=pkg.get('_handoff_paths'), host=pkg.get('_report_host'), example=example, shared_copy=shared_copy)


def standing_prompt(pkg, rule, *, example=False):
    if example:
        return ('Paste this into your AI assistant',
                f'Add this rule to your standing instructions and confirm. {rule}')
    history = pkg.get('assistant_history') or {}
    counts = {name: (row.get('person_messages') or 0, row.get('sessions') or 0)
              for provider, name in ASSISTANT_NAMES.items() if isinstance(row := history.get(provider), dict)}
    most = max(counts.values(), default=(0, 0))
    leaders = [name for name, count in counts.items() if count == most and count > (0, 0)]
    model = (pkg.get('model') or '').lower()
    primary = ('Codex' if 'codex' in model else 'Claude Code' if 'claude' in model else
               pkg.get('_report_host') or 'your AI assistant')
    tool = leaders[0] if len(leaders) == 1 else primary
    return (f'Paste this into {tool}',
            'Add this rule to your standing instructions and confirm.\n\n' + rule)


def calls_html(share=None, example=False, results_url=None, *, pkg=None):
    """Show independent calendar and upload links without embedding the diagnostic. An example memo (build_package --example, no
    share file of the reader's) says in its call block that it is an example, as in 7.20."""
    esc = html.escape
    call_text = S['call_example'] if example and share is None else 'Pick a time in the calendar. No account needed. Booking sends none of your Checkup data.'
    # 7.22: the upload line names the file, where it is and what it holds; a memo
    # without a share file of this run (the package's example, code review r1) keeps the 7.21 line, which names no file
    upload_text = ('Your results are in your 8Hats account.' if results_url else
                   'Optional, with a free account.' if example else
                   'Optional. Free account. Counts, dates, versions, setup. Nothing is sent until you ask your AI assistant to send it.')
    return (f'<div data-section="calls"><section class="ctas"><div class="cta-col call"><h2>{esc(S["call_h"])}</h2>'
            f'<p>{esc(call_text)}</p>'
            f'<a class="cta" href="{esc(DISCOVERY_CALL_URL)}">{esc(S["call_btn"])}</a></div>'
            f'<div class="cta-col"><h2>{esc(S["detail_h"])}</h2>'
            f'<p>{esc(upload_text)}</p>'
            f'{detail_control(dict(pkg or {}, _results_url=results_url))}</div></section></div>')


PEER_COMPARISON_NOTE = 'Your private group comparison is in your detailed report.'


def local_measures_html(m):
    """Show the measured shares and median when the private reference data is absent."""
    rows = []
    for key, metric, all_tasks, unit in (
        ('M2', 'M2_fix_output', True, 'tasks'),
        ('M4', 'M4_done_without_proof', False, '“done” messages'),
    ):
        value, _, _, count, total = _share(m.get(metric), all_tasks)
        rows.append((T['en']['M'][key][0], _pct(value, 'en') if value is not None else '—',
                     f'{count} of {total} {unit}' if total else 'Not counted yet'))
    autonomy = m.get('A_works_on_own') or {}
    median = autonomy.get('median_minutes')
    rows.append(('AI assistant works on its own (median)', f'{median:g} min' if median is not None else '—',
                 f'{autonomy.get("count") or 0} work periods'))
    esc = html.escape
    return ''.join(
        f'<article class="m measured" data-value="{esc(value)}" data-label="{esc(name)}">'
        f'<div class="m-head"><h3>{esc(name)}</h3><p><strong>{esc(value)}</strong></p></div>'
        f'<p class="m-base">{esc(detail)}</p></article>' for name, value, detail in rows
    ) + f'<p class="m-note">{esc(PEER_COMPARISON_NOTE)}</p>'


def measures_html(m):
    """7.15 «results»: one compact three-zone scale per measure, the same levels and markers as the account (no heading: the
    page's title says «Your results»)."""
    esc = html.escape
    if not BENCH_RUNS:
        return local_measures_html(m)
    rows = []
    levels = rated_levels(m)
    for mid, ticks, base in (('M2', None, '{n} of {d} tasks'), ('M4', None, '{n} of {d} “done” messages')):
        lv, value, n, den = levels[mid]
        good, attention = BANDS[mid]
        ticks = [f'{round(attention * 200)}%+', f'{round(attention * 100)}%', f'{round(good * 100)}%', '0']
        if lv == 'unknown':
            shown, mk = '—', None
            base = (base.format(n=n, d=den) + '; a level needs at least 30') if den else 'Not counted yet; a level needs at least 30 cases'
        else:
            shown, mk, base = _pct(value, 'en'), level_marker(mid, value), base.format(n=n, d=den)
        rows.append((T['en']['M'][mid][0], shown, lv, mk, ticks, base))
    a = m.get('A_works_on_own') or {}
    lv = level_of_a(a)
    count = a.get('count', 0) if isinstance(a, dict) else 0
    ticks = ['0', f'{A_BANDS[0]} min', f'{A_BANDS[1]} min', f'{A_AXIS_END}+ min']
    if lv == 'unknown':
        rows.append(('AI assistant works on its own (median)', '—', lv, None, ticks, f'{count} stretches; a level needs at least 30'))
    else:
        rows.append(('AI assistant works on its own (median)', f"{a['median_minutes']:g} min", lv, level_marker_a(a['median_minutes']),
                     ticks, f'{count} work periods · provisional reference levels'))
    body = ''
    for name, shown, lv, mk, ticks, base in rows:
        tag = S['not_enough'] if lv == 'unknown' else LEVELS[lv]
        marker = f'<span class="mk" style="left:{mk:.1f}%"></span>' if mk is not None else ''
        body += (f'<article class="m lv-{lv}" data-value="{esc(shown)}" data-label="{esc(name)} — {esc(tag)}"><div class="m-head">'
                 f'<h3>{esc(name)}</h3><p><strong>{esc(shown)}</strong> <span class="lv-tag">{esc(tag)}</span></p></div>'
                 f'<div class="lv-track"><span class="za"></span><span class="zt"></span><span class="zg"></span>{marker}</div>'
                 + ('' if lv == 'unknown' else f'<div class="lv-ticks">{"".join(f"<span>{esc(x)}</span>" for x in ticks)}</div>')
                 + f'<p class="m-base">{esc(base)}</p></article>')   # 7.15: no axis numbers on a scale without a value (the cap of 80)
    return (f'<div class="legend"><span><i class="la"></i>{esc(LEVELS["attention"])}'
            f'</span><span><i class="lt"></i>{esc(LEVELS["between"])}</span><span><i class="lg"></i>{esc(LEVELS["good"])}</span></div>'
            f'{body}<p class="m-note">{esc(S["reference"])}</p>')


def scope_line(pkg, tool):
    """7.14: what the headline counted — the AI assistant whose logs the run read, and its active days of the calendar days the
    header's date range shows (27 Oct – 26 Nov: 31), so the two agree (after the persona re-read)."""
    a = (pkg.get('counts') or {}).get('active_days') or 0
    w = pkg['window']
    n = max((dt.date.fromisoformat(w['end_date']) - dt.date.fromisoformat(w['start_date'])).days + 1, a)
    return S['scope'].format(tool=tool, a=a, n=n) if tool else S['scope_any'].format(a=a, n=n)


def short_html(pkg, variant, mid, tool, share=None, provisional=False, example=False):
    """7.15: results first (the scope, the three scales, the reference line, the two definitions),
    then what you could win back, the one thing to do today and the two calls. No headline conclusion."""
    esc = html.escape
    scope = (S['results_prov'] if provisional else '') + scope_line(pkg, tool)
    coverage = assistant_history_html(pkg)
    history = f'<details class="history-coverage"><summary>History coverage</summary>{coverage}</details>' if coverage else ''
    explainer = ''.join(f'<li><strong>{esc(label)}</strong> {esc(detail)}</li>' for label, detail in MEASURE_EXPLAINER)
    return (f'<section class="measures results" data-section="results"><p class="scope">{esc(scope)}</p><h2>What we measured</h2><ul>{explainer}</ul>'
            + measures_html(pkg['measures']) + f'<p class="define">{esc(S["define"])}</p>{history}</section>'
            + value_html(pkg, tool) + one_thing_html(variant, mid, pkg) + calls_html(share, example, pkg.get('_results_url'), pkg=pkg))


def build(pkg, lang='en', share_bytes=None, example=False):
    """The memo page. `share_bytes`: the bytes of this run's diagnostic-share.json, for the one-click import (7.15); `example`:
    a memo built as the package's example, with no share file of the reader's."""
    lang = lang if lang in T else 'en'
    t, m, c = T[lang], pkg['measures'], pkg['counts']
    v6 = lang in NEW_LAYOUT       # the v6 table and notes; other languages keep the v5.1 memo
    pct = lambda x: _pct(x, lang)
    esc = html.escape
    # The reference run itself (an example on our own data) is not compared with the average it is part of.
    own = any(all((_share(m.get(k), a_)[3], _share(m.get(k), a_)[4]) == tuple(run.get(r, ()))
                  for k, a_, r in (('M2_fix_output', True, 'M2'), ('M4_done_without_proof', False, 'M4'), ('M1_explain_again', False, 'M1')))
              for run in BENCH_RUNS)
    show_benchmarks = bool(BENCH_RUNS) and not own
    hidden_columns = () if show_benchmarks else ((2, 3) if v6 else (3, 4))
    avg = averages() if show_benchmarks else None
    above = lambda key, share: share is not None and (not avg or key not in avg or share > avg[key])
    finding_measures = {key: m.get(key) for _, key, _, _ in RATED} if v6 else m
    area = finding(finding_measures, avg) if pkg.get('classifier') not in (None, 'none') else None
    m2s, m2ci, m2en, m2n, m2d = _share(m.get('M2_fix_output'), True)
    m2r = _share(m.get('M2_fix_output'))
    m4s, m4ci, m4en, _, _ = _share(m.get('M4_done_without_proof'))
    m3s = _share(finding_measures.get('M3_finish_by_hand'), True)
    m1s = _share(finding_measures.get('M1_explain_again'))
    m5 = _share(m.get('M5_style_rewrite'))
    m8 = m.get('M8_cost_per_accepted') or {}
    end = pkg['window']['end_date']
    # the next run a week after the window
    # the next run in two weeks: it is also the account's first comparison (before: weekly)
    rerun = _date((dt.date.fromisoformat(end) + dt.timedelta(days=14 if lang == 'en' else 7)).isoformat(), lang)   # the saved Russian memo: weekly
    date3 = _date((dt.date.fromisoformat(end) + dt.timedelta(days=14)).isoformat(), lang)   # the third run: the first comparison
    chosen = pkg.get('chosen_metric') if lang != 'en' else None                 # the number the person chose to watch
    watch_txt = ''                                    # the same choice, right under the three numbers (persona read 22.11: the rerun line was missed)
    if chosen in t['metric_names']:
        cv = _share(m.get(chosen), chosen == 'M2_fix_output')[0]   # «sent back»: all tasks, as the big number (show 24.11)
        cvt = pct(cv) if cv is not None else t['unknown']
        rerun_txt = t['rerun_metric'].format(date=rerun, metric=t['metric_names'][chosen], value=cvt)
        watch_txt = t['watch'].format(metric=t['metric_names'][chosen], value=cvt, date=rerun, date3=date3)
    elif chosen == 'own' and pkg.get('chosen_metric_text'):
        rerun_txt = t['rerun_own'].format(date=rerun, text=pkg['chosen_metric_text'])
        watch_txt = t['watch_own'].format(text=pkg['chosen_metric_text'], date=rerun)
    else:
        rerun_txt = t['rerun'].format(date=rerun)  # no choice
    if 'weekly' in t:                                    # the saved Russian memo keeps its weekly sentence
        rerun_txt += ' ' + t['weekly'].format(date3=date3)

    chk = pkg.get('labelling_check') or {}
    shaky = (not (m.get('coverage') or {}).get('complete', True) or (bool(chk) and not chk.get('passed'))
             or pkg.get('quality') == 'provisional')
    if area in ('clear', 'par'):
        head, sub, why, todo = t[area], t[area + '_sub'], '', [rerun_txt]
        if shaky:
            head = t['provisional'] + head
    elif area:
        a = t['areas'][area]
        head = a['head']
        if area == 'verification':
            m2e = m2s if (m2d or 0) >= MIN_CASES and (m2n or 0) >= MIN_EVENTS else None   # the same evidence thresholds as finding
            m4n, m4d = _share(m.get('M4_done_without_proof'))[3:5]
            m4e = m4s if (m4d or 0) >= MIN_CASES and (m4n or 0) >= MIN_EVENTS else None
            if avg:                                    # only what is worse than the average is named
                m2e = m2e if above('M2', m2e) else None
                m4e = m4e if above('M4', m4e) else None
            pos2, pos4 = bool(m2e), bool(m4e)          # supported and nonzero
            head = a['head'] if pos2 and pos4 else a['head2'] if pos2 else a['head4']
            parts = []
            for share, key in ((m2e, '2'), (m4e, '4')):
                if share is None:
                    continue
                parts.append(a['zero' + key] if share == 0 else a['sub' + key].format(n=_one_in(share)))
            sub = ('. Separately, ' if lang == 'en' else '. Отдельно: ').join(parts) + '.'
            sub = sub[0].upper() + sub[1:]
        else:
            sub = a['sub'].format(n1=_one_in(m1s[0]), n3=_one_in(m3s[0], lower_bound=True), k=m5[3], n=m5[4])
        if shaky:
            head = t['provisional'] + head
        m3r = _share(m.get('M3_finish_by_hand'))
        strengths = []
        if (area != 'orchestration' and m3s[0] is not None and m3s[0] < 0.05 and (m3s[4] or 0) >= STRONG_CASES
                and m3r[0] is not None and m3r[0] < 0.10 and (m3r[4] or 0) >= MIN_CASES and not above('M3', m3s[0])):
            strengths.append(t['strength_m3'].format(v=pct(m3s[0])))
        if (area != 'context' and m1s[0] is not None and m1s[0] < 0.10 and (m1s[4] or 0) >= STRONG_CASES
                and not above('M1', m1s[0])):
            strengths.append(t['strength_m1'].format(v=pct(m1s[0])))
        why = a['why'] + (' ' + t['strengths'].format(items='; '.join(strengths)) if strengths else '')
        steps_ = a['do']
        if area == 'verification' and 'do_redo' in a and pos2 and not pos4:   # a fix whose measure is at or better moves down
            steps_ = a['do_redo']
            if 'keep_proof' in a and avg and 'M4' in avg and m4s is not None and m4s <= avg['M4']:   # its proof is already there
                steps_ = steps_[:-1] + [a['keep_proof'].format(p=pct(m4s))]
        todo = steps_ + [rerun_txt]
    else:
        head, sub, why, todo = t['nofind'], t['nofind_sub'], '', [rerun_txt]

    dec = (lambda x: str(x).replace('.', ',')) if lang == 'ru' else str

    def bench(key, minutes=False):
        avg, best = BENCH.get(key, (None, None))
        if own or avg is None:
            return '—', '—'
        if minutes:
            f = (lambda x: f'{round(x)} {t["min"]}') if key == 'M8_min' else (lambda x: f'{dec(round(x, 1))} {t["min"]}')
            return f(avg), f(best)
        return pct(avg), pct(best)

    def card(value, prefix, label, ref, neutral=False):
        v = esc(value) if value is not None else esc(t['unknown'])
        pre = '<small>' + esc(prefix) + '</small>' if prefix and value is not None else ''
        refline = '' if own or ref[0] == '—' else esc((t['ref_avg'] if neutral and 'ref_avg' in t else t['ref']).format(a=ref[0], b=ref[1]))
        return (f'<div class="card"><div class="num">{pre}{v}</div>'
                f'<div class="label">{esc(label)}</div><div class="ref">{refline}</div></div>')

    settled_min = m8.get('agent_active_minutes_per_settled')
    cost = f'{round(settled_min)} {t["min"]}' if settled_min is not None else None
    cards = (card(pct(m2s), '', t['big_sent'], bench('M2')) + card(pct(m4s), '', t['big_proof'], bench('M4'))
             + card(cost, '', t['big_cost'], bench('M8_min', True), neutral=True))   # neither good nor bad: no «best» (show 24.11)

    def rng(ci):
        return (f'{round(ci[0] * 100)}–{round(ci[1] * 100)}' + ('%' if lang == 'en' else ' %')) if ci else None

    def marks(v, enough=True):
        out = []
        if enough is False:
            out.append(t['too_few'])
        if isinstance(v, dict) and str(v.get('status', '')).startswith('incomplete'):
            out.append(t['incomplete'])
        return f' <span class="tag">· {esc(", ".join(out))}</span>' if out else ''

    def tr(name_html, *cells, note=None):
        """One appendix row; each value cell carries its column name for the stacked phone layout. `note` is a small line under
        the value (the range of a share with few cases), so it never reads as a separate value."""
        cols = [(h, x) for i, (h, x) in enumerate(zip(t['th'][1:], cells), 1) if i not in hidden_columns]
        tds = ''.join(f'<td data-l="{esc(h)}"{" class=v" if i == 0 else ""}>{esc(x)}'
                      + (f'<br><small class="tag">{esc(note)}</small>' if i == 0 and note else '') + '</td>'
                      for i, (h, x) in enumerate(cols))
        return f'<tr><td>{name_html}</td>{tds}</tr>'

    rows = []
    for key, mk, all_tasks in (('M2', 'M2_fix_output', True), ('M4', 'M4_done_without_proof', False), ('M3', 'M3_finish_by_hand', True),
                               ('M1', 'M1_explain_again', False), ('M5', 'M5_style_rewrite', False)):
        s, ci, en, n, d = _share(m.get(mk), all_tasks)
        name, means, good = t['M'][key]
        if not v6:           # the v5.1 row: share, range column, comparison
            rows.append(tr(esc(name) + marks(m.get(mk), en), f'{pct(s)} ({n}/{d})' if s is not None else t['unknown'],
                           rng(ci) or '—', *bench(key), means, good))
            continue
        if key in RARE:      # rare events: a count, not a share, and no comparison with the reference runs
            val = (f'{n} {"of" if lang == "en" else "из"} {d}') if s is not None else t['unknown']
            rows.append(tr(esc(name) + marks(m.get(mk)), val, '—', '—', means, good))
            continue
        val = f'{pct(s)} ({n}/{d})' if s is not None else t['unknown']
        r = rng(ci) if en is False else None
        rows.append(tr(esc(name) + marks(m.get(mk), en), val, *bench(key), means, good, note=t['range'].format(r=r) if r else None))
    mins, unknown = t['min'], t['unknown']
    name, means, good = t['M']['M8']
    v8 = f'{round(settled_min)} {mins}' if settled_min is not None else unknown
    avg8_, best8_ = bench('M8_min', True)
    rows.append(tr(esc(name) + marks(m8), v8, *([] if v6 else ['—']), avg8_, '—' if v6 else best8_, means, good))
    m7 = m.get('M7_time_between_checkins') or {}
    name, means, good = t['M']['M7']
    means = means.format(k=m7.get('count', '?'))
    med = m7.get('median_minutes')
    v7 = f'{dec(med)} {mins}' if med is not None else unknown
    rows.append(tr(esc(name) + marks(m7), v7, *([] if v6 else ['—']), *bench('M7_median', True), means, good))

    notes = []
    if m2r[0] is not None:
        notes.append(t['n_lower_all'] if v6 and m2r[4] == m2d else t['n_lower'].format(v=f'{pct(m2r[0])} ({m2r[3]}/{m2r[4]})', k=m2r[3], r=m2r[4]))
    notes += [t['n_range'], t['n_few']] + ([t['n_plan']] if v6 else [])
    if v6 and pkg.get('classifier') == 'agent':      # the person's own agent labeled: its note already names it and the check
        notes.append((pkg.get('evaluation_note', '') + ' ' + t['n_wrong']).strip())
    elif pkg.get('classifier') not in (None, 'none'):
        notes.append(t['n_model'].format(m=f"{pkg['classifier']} {pkg.get('model') or ''}".strip(), ev=pkg.get('evaluation_note', '')))
    notes += [t['n_approx'], t['n_none']] if v6 else [t['n_approx'], t['n_m7'], t['n_none']]
    if c.get('person_turns_unknown_author'):
        notes.append(t['n_author'].format(k=c['person_turns_unknown_author'], b=c.get('person_turns_before_author_filter', '?')))
    if not (m.get('coverage') or {}).get('complete', True):
        notes.append(t['n_incomplete'])

    win = t['window'].format(a=_date(pkg['window']['start_date'], lang), b=_date(end, lang))
    # «What to do this week» and the appendix live only in the account; the steps and the notes stay in the file inside <template>, which no browser shows, for the agent's first step,
    # NEXT-STEPS.txt and the reason a memo is provisional. The price leaves the memo.
    why_html = '<h2>' + esc(t['why']) + '</h2><p>' + esc(why) + '</p>' if why and not v6 else ''
    tool = {'claude-code': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'gemini-cli': 'Gemini CLI', 'kimi-code': 'Kimi Code'}.get(pkg.get('logs'))
    if sum(bool(row['sessions']) for row in pkg.get('assistant_history', {}).values()) > 1:
        tool = None  # Legacy exported log code is not the scope of a mixed memo.
    if v6:   # 7.13: the short screen leads; its rule is also the first suggested step (first_step, NEXT-STEPS.txt)
        variant, one_mid = one_thing(m, pkg.get('classifier') not in (None, 'none'))
        rule = ONE_THING['sources' if variant == 7 else one_mid][1]
        todo = [S['first_step'].format(rule=rule)] + [x for x in todo if not x.startswith(SAME_STEP.get(one_mid, ()) or ('\0',))]
    todo_html = ''.join('<li>' + esc(x) + '</li>' for x in todo)
    th_html = ''.join('<th>' + esc(h) + '</th>' for i, h in enumerate(t['th']) if i not in hidden_columns)
    notes_html = ''.join('<p>' + esc(n) + '</p>' for n in notes)
    src = tool
    nn, dd = c.get('person_turns'), c.get('active_days')
    if lang == 'ru':
        n_ph = f"{nn} {_ru_plural(nn, 'ваше сообщение', 'ваших сообщения', 'ваших сообщений')}"
        d_ph = f"{dd} {_ru_plural(dd, 'активный день', 'активных дня', 'активных дней')}"
    else:
        n_ph, d_ph = f'{nn}', f"{dd} active day{'' if dd == 1 else 's'}"
    counted = esc(t['counted_src'].format(n=n_ph, d=d_ph, src=src) if src else t['counted'].format(n=n_ph, d=d_ph))
    mean = []
    if m2s is not None:
        every = v6 and m2r[0] is not None and m2r[4] == m2d          # every task commented on: no silent tasks to caveat
        mean.append(t['mean_sent_all' if every else 'mean_sent'].format(n=m2n, d=m2d, p=pct(m2s), d_tasks=_ru_gen(m2d, 'задачи', 'задач')))
        if every:
            mean.append(t['mean_sent_r_all'].format(d=m2d))
        elif m2r[0] is not None:
            mean.append(t['mean_sent_r'].format(r=m2r[4], k=m2r[3], q=pct(m2r[0]), s=(m2d or 0) - (m2r[4] or 0), d=m2d,
                                                r_tasks=_ru_gen(m2r[4], 'задачи', 'задач')))
        mean.append(t['mean_not'])
    m4f = _share(m.get('M4_done_without_proof'))
    if m4f[0] is not None:
        mean.append(t['mean_proof'].format(n=m4f[3], d=m4f[4], p=pct(m4f[0]), d_hand=_ru_gen(m4f[4], *(('итогового сообщения', 'итоговых сообщений') if v6 else ('сдачи', 'сдач')))))
    if settled_min is not None and m8.get('agent_active_minutes_total') is not None and m8.get('settled'):
        x = (m2d or 0) - m8['settled']
        split = t.get('cost_split', '').format(x=x, d=m2d, n=m8['settled']) if m2d and x >= 0 else ''
        mean.append(t['mean_cost'].format(v=round(settled_min), t=round(m8['agent_active_minutes_total']), n=m8['settled'], split=split))
    ref_txt = t['mean_ref'].format(k=len(BENCH_RUNS))
    old = sum(1 for r in BENCH_RUNS if r.get('rules') != RULES)   # comparisons across a rule change are named (method review 19.11)
    if v6 and old:
        ref_txt += ' ' + (t['old_rules_1'] if old == 1 and len(BENCH_RUNS) > 1 else t['old_rules_k']).format(n=len(BENCH_RUNS))
    if own or show_benchmarks:
        mean.append(t['selfref'] if own else ref_txt)
    else:
        mean.append(PEER_COMPARISON_NOTE if lang == 'en'
                    else 'Сравнение с другими участниками доступно в подробном отчёте.')
    mean.append(t['mean_who'])
    mean_html = '<section class="meaning"><h2>' + esc(t['meaning_h']) + '</h2><ul>' + ''.join('<li>' + esc(x) + '</li>' for x in mean) + '</ul></section>'
    try:
        fonts = (HERE / 'report-fonts.css').read_text(encoding='utf-8')  # embedded Mulish; without it the system font is used
    except OSError:
        fonts = ''
    if v6:
        # 7.15: «A more detailed report», «How 8Hats raises…» and «Your setup» left the page; the
        # steps and notes stay for the agent in <template>, which no browser shows
        memo_tail = (f'<template id="for-the-agent"><ol class="todo">{todo_html}</ol><div class="notes">{notes_html}</div></template>')
    else:
        memo_tail = (f"<h2>{esc(t['todo'])}</h2><ol class=\"todo\">{todo_html}</ol><h2>{esc(t['appendix'])}</h2><p>{counted}</p>"
                     f"<table><thead><tr>{th_html}</tr></thead><tbody>{''.join(rows)}</tbody></table>"
                     f"<div class=\"notes\"><h3 class=\"eyebrow\">{esc(t['notes_h'])}</h3>{notes_html}</div>"
                     f"<h2>{esc(t['more_h'])}</h2><p>{esc(t['more'])}</p>"
                     f"<p class=\"offer\">{esc(t['offer'])} <a href=\"mailto:{CONTACT}\">{CONTACT}</a></p>")
    meta = f'<meta name="design-system" content="8hats/design-system@{DESIGN_SYSTEM_COMMIT}">'
    style = f"<style>{fonts}{design_tokens()}{CSS}{SHORT_CSS if v6 else ''}</style>"
    if v6:   # 7.13: the short first screen, then everything else of the memo under «All numbers»
        return f"""<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
{meta}<title>{esc(t['title'])} · {esc(win)}</title>{style}</head><body><main>
<header data-section="title"><img src="{LOGO}" alt="8Hats Lab"><div class="eyebrow">{esc(short_window(pkg['window']['start_date'], end))} · Checkup version {esc(DISPLAY_VERSION)}</div></header>
<h1 data-section="title">{esc(S['results_example'] if own else S['results_h'])}</h1>
<p class="built" data-section="title">{esc(S['built'])}</p>
{short_html(pkg, variant, one_mid, tool, share_bytes, shaky, example)}
{memo_tail}
</main></body></html>"""
    return f"""<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
{meta}<title>{esc(t['title'])} · {esc(win)}</title>{style}</head><body><main>
<header><img src="{LOGO}" alt="8Hats Lab"><div class="eyebrow">{esc(t['memo'])} · {esc(win)}</div></header>
<div class="eyebrow">{esc(t['example'] if own else t['title'])}</div>
<h1>{esc(head)}</h1><p class="lede">{esc(sub)}</p>
<section class="cards">{cards}</section>{'<p class="watch"><b>' + esc(watch_txt) + '</b></p>' if watch_txt else ''}
{mean_html}
{why_html}
{assistant_history_html(pkg, lang)}
{memo_tail}
<p>{'Результаты в вашем аккаунте 8Hats.' if pkg.get('_results_url') else 'Делиться результатами необязательно. В бесплатном аккаунте можно сравнивать показатели. В файле — числа, даты, версии инструментов и сведения о настройке. Ничего не отправляется, пока вы не попросите своего ИИ-ассистента отправить результаты.'}</p>
{detail_control(pkg, lang)}
</main></body></html>"""


# 7.15: the locked structure of the memo. The
# English memo sections, word limits and button destinations checked by check_report.
REPORT_CONTRACT = {
    'sections': (('title', 34), ('results', 200), ('win_back', 80), ('one_thing', 90), ('calls', 85)),   # calls 85: persona re-read
    'win_back_thin': 32,  # legacy memo section marker
    'total': 410,
    'calls': (('button', 'Copy for your AI assistant', 'one_thing', None),
              ('a', 'Book a free discovery call', 'calls', re.escape(DISCOVERY_CALL_URL)),
              ('button', 'Get detailed report', 'calls', None),
              ('a', 'Upload it yourself in Reports', 'calls', re.escape(DETAILS_URL))),
    'forbidden': ('#r=', 'Treat the scores above as a first look.'),
}
_HIDDEN = ('script', 'style', 'template', 'title', 'head')
_VOID = ('area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr')


def words(text):
    """Visible words: whitespace-separated tokens with a letter or a digit («27», «33%», «we’ll»; not «–», «→» or «·»)."""
    import re
    return sum(1 for w in text.split() if re.search(r'[0-9A-Za-z]', w))


def report_sections(page, *, expanded=False):
    """The memo's visible text by section, in page order: [(section id or None, text, thin)], consecutive pieces of one
    section merged, and every visible link and button: [(tag, text, section, href)]. Text outside a data-section is section None.
    Count the initial layout by default. The history disclosure can be measured expanded for review."""
    from html.parser import HTMLParser

    class P(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.stack, self.hidden, self.body = [], 0, False
            self.pieces, self.calls, self.call = [], [], None

        def section(self):
            return next((sec for _, sec, _, _, _ in reversed(self.stack) if sec), None)

        def handle_starttag(self, tag, attrs):
            a = dict(attrs)
            if tag == 'body':
                self.body = True
            if tag in _VOID:
                return
            closed_history = (tag == 'details' and 'open' not in a
                              and (a.get('class') == 'detail-request' or (a.get('class') == 'history-coverage' and not expanded)))
            hidden = (tag in _HIDDEN or 'hidden' in a
                      or (bool(self.stack) and self.stack[-1][4] and tag != 'summary'))
            self.stack.append((tag, a.get('data-section'), a.get('data-variant') == 'thin', hidden, closed_history))
            if hidden:
                self.hidden += 1
            if tag in ('a', 'button', 'summary') and not self.hidden and (tag != 'summary' or a.get('class') == 'cta2'):
                # T8: the detailed-report disclosure's summary is that button, opened without a script
                self.call = ['button' if tag == 'summary' else tag, [], self.section(), a.get('href'), tag]

        def handle_endtag(self, tag):
            if tag in _VOID or not self.stack:
                return
            while self.stack:
                open_tag, _, _, hidden, _ = self.stack.pop()
                if hidden:
                    self.hidden -= 1
                if open_tag == tag:
                    break
            if tag in ('a', 'button', 'summary') and self.call and self.call[4] == tag:
                self.calls.append((self.call[0], ' '.join(' '.join(self.call[1]).split()), self.call[2], self.call[3]))
                self.call = None

        def handle_data(self, data):
            if self.hidden or not self.body or not data.strip() or (self.stack and self.stack[-1][4]):
                return
            sec = self.section()
            thin = any(t for _, s_, t, _, _ in self.stack if s_ == sec and t)
            if self.pieces and self.pieces[-1][0] == sec:
                self.pieces[-1][1].append(data)
                self.pieces[-1][2] = self.pieces[-1][2] or thin
            else:
                self.pieces.append([sec, [data], thin])
            if self.call is not None:
                self.call[1].append(data)

    parser = P()
    parser.feed(page)
    return [(sec, ' '.join(' '.join(parts).split()), thin) for sec, parts, thin in parser.pieces], parser.calls


def report_words(page, *, expanded=False):
    """{section id: visible words} of a built memo, and 'total'."""
    pieces, _ = report_sections(page, expanded=expanded)
    out = {}
    for sec, text, _ in pieces:
        out[sec] = out.get(sec, 0) + words(text)
    out['total'] = sum(out.values())
    return out


def check_report(page, contract=REPORT_CONTRACT):
    """Every way the memo breaks its contract, as lines; [] when it keeps it: text outside a section, a section missing,
    extra, repeated or out of order, a section over its cap, the total over, a link or button that is not one of the
    allowed five in its own section, or an allowed one missing."""
    problems = []
    pieces, calls = report_sections(page)
    caps = dict(contract['sections'])
    order = [sec for sec, _ in contract['sections']]
    seen = [sec for sec, _, _ in pieces]
    for sec, text, _ in pieces:
        if sec is None:
            problems.append(f'text outside a section: {text[:60]!r}')
        elif sec not in caps:
            problems.append(f'section not in the contract: {sec}')
    if [x for x in seen if x is not None] != order:
        problems.append(f'sections {seen} are not exactly {order}')
    total = 0
    for sec, text, thin in pieces:
        n = words(text)
        total += n
        cap = contract['win_back_thin'] if sec == 'win_back' and thin else caps.get(sec)
        if cap is not None and n > cap:
            problems.append(f'{sec}: {n} words, cap {cap}')
    if total > contract['total']:
        problems.append(f'total: {total} words, cap {contract["total"]}')
    allowed = list(contract['calls'])
    for call in calls:
        match = next((c for c in allowed if c[:3] == call[:3] and (c[3] is None) == (call[3] is None)
                      and (c[3] is None or re.fullmatch(c[3], call[3]))), None)
        if match:
            allowed.remove(match)
        else:
            problems.append(f'call not allowed here: {call}')
    problems += [f'allowed call missing: {c}' for c in allowed]
    problems += [f'forbidden in the memo: {x}' for x in contract.get('forbidden', ()) if x in page]
    return problems


def assistant_history_lines(pkg, lang='en', preview=False):
    split = pkg.get('assistant_history')
    if not split:
        return []
    ru = lang == 'ru'
    read = []
    status_text = {
        'not_selected': ('not selected', 'не выбрана'),
        'unreadable': ('history unavailable', 'история недоступна'),
        'empty': ('no eligible sessions', 'нет подходящих сессий'),
    }
    for provider, name in ASSISTANT_NAMES.items():
        row = split.get(provider)
        if not row:
            continue
        n, m, status = row['sessions'], row['person_messages'], row['status']
        if (preview and (provider in ('claude', 'codex') or n or status in ('unreadable', 'partial'))) or n:
            counts = (f'сессий {n}, ваших сообщений {m}' if ru else
                      f'{n} {"session" if n == 1 else "sessions"}, {m} of your messages')
            if preview and status in ('not_selected', 'unreadable'):
                counts += f' ({status_text[status][ru]})'
            if status == 'partial':
                counts += ' (часть истории недоступна)' if ru else ' (some history unavailable)'
            read.append(f'{name} — {counts}')
    heading = ('ИИ-помощники' if ru else 'AI assistants') if preview else ('Прочитано' if ru else 'History read')
    return [heading + ' · ' + ' · '.join(read) + '.'] if read else []


def assistant_history_html(pkg, lang='en'):
    return ''.join(f'<p class="assistant-history">{html.escape(line)}</p>' for line in assistant_history_lines(pkg, lang))


def memo_parts(page):
    """The parts of a built memo page (build), as plain text: head, sub, cards [(number, label)], watch, meaning [..],
    why, todo [..], more_h, more. The agent's walkthrough is printed from these, so it says what the page says."""
    from html.parser import HTMLParser

    class P(HTMLParser):
        def __init__(self):
            super().__init__()
            self.parts = {'head': '', 'sub': '', 'cards': [], 'overall': '', 'watch': '', 'meaning': [], 'why': '', 'todo': [], 'todo_hidden': False, 'more_h': '',
                          'more': '', 'notes': [], 'accuracy': '', 'scope': '', 'define': '', 'one_thing': '', 'value': '', 'calls': False, 'measures': [], 'all_numbers': False,
                          'built': '', 'reference': '', 'one_click': False, 'assistant_history': []}
            self.stack, self.buf, self.h2 = [], None, ''

        def handle_starttag(self, tag, attrs):
            cls = dict(attrs).get('class', '')
            self.stack.append((tag, cls))
            if tag == 'section' and cls == 'levels':                      # the account's scales (24.11): where the person stands
                self.parts['overall'] = dict(attrs).get('data-overall', '')
            if tag == 'article' and cls.startswith('lv-row'):
                self.parts['cards'].append([dict(attrs).get('data-value', ''), dict(attrs).get('data-label', '')])
            a = dict(attrs)                                              # 7.13: the short first screen
            if tag == 'article' and cls.startswith('m '):
                self.parts['measures'].append([a.get('data-value', ''), a.get('data-label', '')])
            if tag == 'p' and cls == 'rule':
                self.parts['one_thing'] = a.get('data-rule', '')
            if tag == 'section' and cls == 'one-thing':
                self.parts['one_variant'] = a.get('data-variant', '')
            if (tag, cls) in (('section', 'value'), ('p', 'thin'), ('section', 'night-tip')):   # 7.21: the overnight tip reaches the chat too
                self.parts['value'] = a.get('data-say', '')
            if tag == 'section' and cls == 'ctas':
                self.parts['calls'] = True
            if tag == 'a' and cls == 'cta2':                             # 7.15: the one-click import, or the upload page
                self.parts['one_click'] = a.get('href', '').startswith(IMPORT_URL + '#r=')
            if tag == 'h2' and a.get('id') == 'all-numbers':
                self.parts['all_numbers'] = True
            if (tag, cls) in (('h1', ''), ('p', 'lede'), ('p', 'watch'), ('h2', ''), ('li', ''), ('p', ''), ('p', 'accuracy'), ('p', 'scope'), ('p', 'define'), ('p', 'built'), ('p', 'm-note'), ('p', 'assistant-history')) or \
                    (tag == 'div' and cls in ('num', 'label')):
                self.buf = []

        def handle_data(self, data):
            if self.buf is not None:
                self.buf.append(data)

        def handle_endtag(self, tag):
            if not self.stack:
                return
            open_tag, cls = self.stack.pop()
            if self.buf is None or open_tag != tag:
                return
            text = ' '.join(''.join(self.buf).split())
            inside = [x for x in self.stack]
            if tag == 'h1':
                self.parts['head'] = text
            elif tag == 'p' and cls == 'lede':
                self.parts['sub'] = text
            elif tag == 'p' and cls == 'accuracy':
                self.parts['accuracy'] = text
            elif tag == 'p' and cls in ('scope', 'define'):              # 7.14: the headline's scope and the two words it rests on
                self.parts[cls] = text
            elif tag == 'p' and cls in ('built', 'm-note'):              # 7.15: the title's line and the reference line
                self.parts['built' if cls == 'built' else 'reference'] = text
            elif tag == 'p' and cls == 'assistant-history':
                self.parts['assistant_history'].append(text)
            elif tag == 'p' and cls == 'watch':
                self.parts['watch'] = text
            elif tag == 'div' and cls == 'num':
                self.parts['cards'].append([text, ''])
            elif tag == 'div' and cls == 'label' and self.parts['cards']:
                self.parts['cards'][-1][1] = text
            elif tag == 'h2':
                self.h2 = text
                if ('section', 'night-tip') in inside and self.parts['value']:   # the chat says the tip under the page's own heading
                    self.parts['value'] = f"{text}: {self.parts['value']}"
            elif tag == 'li' and ('section', 'meaning') in inside:
                self.parts['meaning'].append(text)
            elif tag == 'li' and ('ol', 'todo') in inside:
                self.parts['todo'].append(text)
                self.parts['todo_hidden'] = self.parts['todo_hidden'] or any(x[0] == 'template' for x in inside)
            elif tag == 'p' and not cls and ('div', 'notes') in inside:
                self.parts['notes'].append(text)
            elif tag == 'p' and not cls and self.h2 == T['en']['why'] and not self.parts['why']:
                self.parts['why'] = text
            elif tag == 'p' and not cls and self.h2 == T['en']['more_h'] and not self.parts['more']:
                self.parts['more_h'], self.parts['more'] = self.h2, text
            if tag in ('h1', 'p', 'li', 'div', 'h2'):
                self.buf = None

    parser = P()
    parser.feed(page)
    return parser.parts
