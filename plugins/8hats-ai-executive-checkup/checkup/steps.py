"""The run step by step (spec v2). The script decides; the agent
does what one step says and comes back.

    python3 checkup.py next [--json]                        # the one thing to do now, from the files on disk only
    python3 checkup.py answer <step> <option> [--text-file F] --work W --out O   # record the person's answer to `next`'s question
    python3 checkup.py reset --yes --work W --out O         # start over: the work folder is deleted, the results archived

`next` changes nothing and gives the same answer until a command or an answer changes the files. A step is a list of
blocks, done in the order printed: RUN one command, DO one task, SAY a text to the person word for word, ASK one group
of questions (the exact `answer` command for each option). Every step ends with the same RULE.
"""
import datetime as dt
import hashlib
import json
import math
import os
import re
import shutil
import sys
from pathlib import Path

import au_run
import diagnose as d
import flow
import report
import run_report
import support_matrix

NEXT_STEPS = 'NEXT-STEPS.txt'
NAMES = report.T['en']['metric_names']   # the memo's own names, so the chat and the page say the same
RULE = ('Do not add your own analysis of the conversations, recommendations or questions beyond this step: 8Hats compares memos '
        'across people and weeks, and an uncalibrated reading is easily mistaken for the measured result. Show SAY and ASK as '
        'printed: add no translation, paraphrase or summary of them.')   # conformance early signal (a)
TOOL = ('Use one native choice window for the entire ASK if available. Otherwise send the entire FALLBACK as one message, '
        'without imitating a window. Record only explicit answers, in printed order. If an answer is missing, ask only for '
        'what is missing.')
AS_PRINTED = 'Show it as printed; add no translation, paraphrase or summary of it.'   # every SAY and ASK
NETWORK_PERMISSION = ('This session may need permission to use the network for {what}.')
STEPS = ('preview', 'consent', *(('ratings',) if au_run.ASK_SELF_RATINGS else ()), 'label', 'memo', 'offer', 'share')   # the person's steps 3–10
NUMBER = {name: i for i, name in enumerate(STEPS, 3)}
PRACTICE = True   # the 8Hats edition build turns it on: practice A1 after labelling, before the memo
# The questions and their options. Free text (their own measure, their time zone) goes through a file, never the command line.
OPTIONS = {
    'agent': {'claude': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'gemini': 'Gemini CLI', 'kimi': 'Kimi Code',
              'both': 'All supported assistants', 'other': 'Another assistant'},
    'sdk': {'yes': 'Include them', 'no': 'Leave them out', 'unknown': 'Not sure'},
    'zone': {'unknown': 'Not sure', 'no': 'Enter time zone'},
    'consent': {'yes': "Yes, let's go", 'no': 'No'},   # 7.15
    'offer': {'yes': 'Yes, upload my results', 'no': 'Not now'},   # T2; texts2 r1: no «anonymized»
    'allow': {'yes': 'Yes, upload it', 'no': 'No'},
    'upload_problem': {'retry': 'Try again', 'other': 'Use another way'},
    'upload_uncertain': {'there': 'File is there', 'retry': 'Retry upload', 'other': 'Use another way'},
    'run_report_offer': {'want': 'Yes, send a problem report', 'no': 'Not now'},   # 7.25 (contract run-report-1)
}
RU_OPTIONS = {
    'agent': {'claude': 'Claude Code', 'codex': 'Codex', 'antigravity': 'Antigravity', 'gemini': 'Gemini CLI', 'kimi': 'Kimi Code',
              'both': 'Все поддерживаемые помощники', 'other': 'Другой помощник'},
    'sdk': {'yes': 'Учесть', 'no': 'Не учитывать', 'unknown': 'Не знаю'},
    'zone': {'unknown': 'Не знаю', 'no': 'Ввести часовой пояс'},
    'consent': {'yes': 'Да, начнём', 'no': 'Нет'},
    'offer': {'yes': 'Загрузить результаты', 'no': 'Нет, спасибо'},
    'upload_problem': {'retry': 'Повторить попытку', 'other': 'Другой способ'},
    'upload_uncertain': {'there': 'Файл на месте', 'retry': 'Повторить загрузку', 'other': 'Другой способ'},
}
RU_LATER = {
    'offer': 'Отправить результаты в ваш аккаунт 8Hats для подробного отчёта?',
    'upload_problem': 'Файл не загрузился. Попробовать снова? Можно загрузить файл самостоятельно на https://app.8hats.ai/dashboard/diagnostics, но сначала проверьте точный файл в новом предпросмотре и снова подтвердите отправку.',
    'upload_uncertain': 'Возможно, файл загрузился. Проверьте его в «Моих диагностиках» (https://app.8hats.ai/dashboard/diagnostics). Если файла нет, повторить загрузку?',
}
DESCRIPTIONS = {
    'sdk': {'unknown': ('Leave these sessions out.', 'Не учитывать эти сессии.')},
    'zone': {'unknown': ('Use the computer’s time zone.', 'Использовать часовой пояс компьютера.')},
    'upload_uncertain': {'retry': ('Only if the file is missing.', 'Только если файла нет.')},
    'run_report_offer': {'want': (run_report.DISCLOSURE + ' You see the exact file before it is sent.', None),
                         'no': ('Nothing is sent. The problem report stays on this computer.', None)},
    'offer': {'yes': ('Counts, dates and setup details, without skill, plugin and connector names. No message text, code or file contents. You see the exact file before it is sent.', None),   # 7.24; Russian unchanged
              'no': ('Nothing is uploaded. The button in your report lets you do it any time later.', None)},
}
FALLBACK = {
    'en': ('Reply with the question number and option letter, for example 1A or 1A 2B. '
           'If you choose to enter a time zone, add its name or offset.'),
    'ru': ('Укажите номер вопроса и номер варианта через дефис, например 1-1 или 1-1 2-2. '
           'Если выбрали ввод часового пояса, добавьте его название или смещение.'),
}
OPTIONS.update({step: au_run.RATING_OPTIONS for step in au_run.RATING_STEPS})
FREE_TEXT = {'zone_name': 'their time zone'}
# Not part of the normal flow: asked once, in the preview step, only when neither the device nor the
# evidence gives the person's zone (flow.person_zone returns unknown). Until it is answered, night readings stay empty.
ZONE_QUESTION = ('What is your time zone? This computer’s clock is set to {host}, which may not be where you are. '
                 'Night-time work is counted in your own time zone.')
ZONE_FREE = 'Enter time zone'
ORDER = ('agent', 'sdk', 'zone', 'zone_name', 'consent', *au_run.RATING_STEPS, 'offer', 'allow', 'upload_problem', 'upload_uncertain')
# T1/T2: the branded editions ask these, so they carry the same approved words as SHARE_QUESTION and OPTIONS.
# texts2: the three benefits, then the question; names wording follows what the share file really carries.
DETAILED_REPORT_QUESTION = ('Want your detailed report? It adds what this computer alone can’t show: your two weeks side by '
                            'side, activity after your input, your business results separately, and how your numbers change from '
                            'one run to the next. To build it, your results file needs to be uploaded to your 8Hats account.')   # texts2 r1: agrees with BENEFIT
DETAILED_REPORT_OPTIONS = (
    ('Yes, upload my results', 'Counts, dates and setup details, without skill, plugin and connector names. No message text, code or file contents. You see the exact file before it is sent.'),   # 7.24
    ('Not now', 'Nothing is uploaded. The button in your report lets you do it any time later.'),
)
SHARE_QUESTION = DETAILED_REPORT_QUESTION   # T1
DISCOVERY_NEXT = 'To book a free 15-minute discovery call, choose “Book a free discovery call” in the memo. It opens the calendar. You can book without an 8Hats account.'
SHARE_LATER = {
    'en': 'Nothing was uploaded. Whenever you want the detailed report, click “Get detailed report” in your report and paste the prompt into this session, or upload the file yourself at https://app.8hats.ai/dashboard/diagnostics',   # texts2
    'ru': 'Ничего не отправлено. Чтобы отправить результаты позже, нажмите «Получить подробный отчёт» и вставьте скопированный запрос в ту же сессию или загрузите файл на https://app.8hats.ai/dashboard/diagnostics',
}
LINK_SAY = {
    'en': 'Open this link to sign in and allow the upload: {url}. It works once, for 30 minutes. Allow lets me add this one file to your account, once, and gives me no access to anything else there.',
    'ru': 'Откройте эту ссылку, чтобы войти и разрешить загрузку: {url}. Она действует один раз в течение 30 минут. Кнопка Allow разрешает мне один раз добавить этот файл в ваш аккаунт и не даёт доступа ни к чему другому.',
}
EXPIRY_SAY = {'en': 'This link expired. Would you like a new one?',
              'ru': 'Срок действия ссылки истёк. Хотите новую?'}
FINAL_SAY = {
    'en': ('Your results are in your 8Hats account: {url}', 'Done. Your detailed report is ready: {url}'),   # texts2
    'ru': ('Ваши результаты в вашем аккаунте 8Hats: {url}', 'Готово. Ваш подробный отчёт: {url}'),
}
KEY_SAY = ('I have your 8Hats key on this computer, so I upload the checked file straight to your 8Hats account now: there is no '
           'page to open and nothing to click. If your account does not take uploads from me, I open the 8Hats page instead, where '
           'you sign in and click Allow.')   # 7.12: the upload by the person's key
MINE = 'https://app.8hats.ai/dashboard/diagnostics'
UNSURE_Q = ('The upload may have reached your 8Hats account. Please check Reports (' + MINE + '): if the file is there, '
            'we are done; if not, shall I try again?')       # 7.12 review r1: a key upload whose outcome is unknown
UNSURE_SENT = ('The checked results file may already be in your 8Hats account: check Reports ('
               + MINE + ') before you try uploading again.')
# T12: the opening is the first SAY of a run, printed by the
# program once, so the agent shows it instead of a one-sentence paraphrase. Urgent fix (three live 7.24
# runs showed a paraphrase and no image): shorter text with no "counting your sessions" line for the agent to retell, and the
# image as a public https line inside the same SAY, so one block is copied as is. Change the wording only on an owner decision.
OPENING_SAY = ('**Your AI setup is entering the 8Hats Pit Lane.**\n\n'
               'Everyone has the same AI engines (Claude, Codex, Gemini). What makes the difference is the **pit-lane setup**: '
               'standing rules, clear instructions, proof checks and telemetry. The Checkup runs **locally on this computer**: '
               '8Hats receives nothing unless you choose to share your numbers at the end.\n\n'
               '**Your visual report in a few minutes:**\n'
               '- **Five frequency dials** — how often your AI agents work in parallel, across apps, with tools and on their own '
               'after your input — plus one rule to try, ready to copy-paste in 10 seconds;\n'
               '- **How much of your AI subscription you’re actually using**;\n'
               '- **Your free private detailed report** in your 8Hats account.')
OPENING_IMAGE = 'pit-lane-checkup.jpg'      # shipped in the package; the chat shows the public copy below
OPENING_IMAGE_URL = 'https://8hats.ai/downloads/pit-lane-checkup.jpg'   # live, the same bytes as OPENING_IMAGE (sha bda75f90…)
OPENING_IMAGE_LINE = f'![8Hats Pit Lane]({OPENING_IMAGE_URL})'
OPENING_MESSAGE = OPENING_SAY + '\n\n' + OPENING_IMAGE_LINE    # the whole first chat message: words and image, one block
OPENING_FILE = 'opening-shown.json'   # in the work folder: the opening was printed for this run (= flow.OPENING_FILE)
NO_RECORDED_UPLOAD = 'This run has no record of an upload to 8Hats.'
# 7.16: the app's own browser first, the system browser as the fallback, the link
# in the chat always, and «open» only on a tool's evidence. No product is named: any app with a browser it can drive does (a).
SHOW_MEMO = (
    'Open the HTML report yourself using its absolute local path {path}. In Codex use the in-app browser. '
    'In Claude Code use the built-in browser or side panel if available, otherwise use the system browser fallback. '
    'Verify that the page shows “{head}” before saying it opened. A launch command alone does not verify visibility. '
    'The report link is [Open your report]({link}). Use the report-ready SAY from the next command. '
    'For an in-app browser attempt, replace --no-browser with --browser-result opened or --browser-result failed based on what you verified. '
    'For the system browser fallback, run {system} in place of the next command.'
)

def show_memo(work, out):
    """7.16: the memo step's instruction, with this run's file:// link, its plain path and the fallback command."""
    memo = (Path(out) / 'report.html').resolve()
    try:
        head = report.memo_parts(memo.read_text(encoding='utf-8'))['head'] or 'Your results'
    except OSError:
        head = 'Your results'
    return SHOW_MEMO.format(link=memo.as_uri(), head=head, system=cmd(work, out, 'open', '--say'), path=memo)


def answers(out):
    """The person's recorded answers: step -> {'value', 'at'} (and 'text' for free text)."""
    try:
        a = json.loads((Path(out) / flow.ANSWERS_FILE).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return a if isinstance(a, dict) else {}


def _value(ans, step):
    v = ans.get(step)
    return v.get('value') if isinstance(v, dict) else None




def _shell(work, out):
    return flow.shell_for(work)


def _python(shell='bash'):
    """The Python command to print: its short name when the command line resolves it to this interpreter, else its path,
    which PowerShell runs only with its call operator."""
    exe = Path(sys.executable)
    for name in dict.fromkeys((exe.name, exe.stem, 'python3', 'python')):
        found = shutil.which(name)
        if found and Path(found).resolve() == exe.resolve():
            return flow.executable_word(name, shell)
    return flow.executable_word(exe, shell)


def cmd(work, out, *args):
    """One stable interpreter and absolute paths, quoted for the command shell."""
    sh = _shell(work, out)
    words = [flow._q(x, sh) for x in (flow.HERE / 'checkup.py', *args, '--work', Path(work), '--out', Path(out))]
    return ' '.join([_python(sh)] + words)


def _ask(work, out, step, question, options, free=None, *, lang='en', scope=None):
    if lang == 'ru' and step in RU_LATER:
        question = RU_LATER[step]
    if step == 'upload_problem':
        question += '\n' + flow.manual_upload_file(out, lang)
    descriptions = DESCRIPTIONS.get('zone' if step == 'zone_name' else step, {})
    options = RU_OPTIONS.get(step, options) if lang == 'ru' else options
    choices = [{'value': value, 'label': report._en_quotes(label), 'answer': cmd(work, out, 'answer', step, value),
                **({'description': descriptions[value][lang == 'ru']}
                   if value in descriptions and descriptions[value][lang == 'ru'] is not None else {})}
               for value, label in options.items()]
    if scope:
        for choice in choices:
            if choice['value'] == 'yes':
                choice['answer'] = cmd(work, out, 'answer', step, 'yes', '--analysis-preview', scope)
    free_text = None
    if free:
        free_text = {'value': 'given', 'label': free, 'answer': cmd(work, out, 'answer', 'zone_name', '--text-file', 'FILE'),
                     'requires_text': True}
        choices.append(free_text)
    q = {'id': step, 'step': step, 'question': report._en_quotes(question), 'options': choices, 'free_text': free_text}
    return _group(lang, q)


def _group(lang, *questions):
    # Single questions retain the legacy top-level fields. All consumers can use questions.
    rows = [q['questions'][0] if 'questions' in q else q for q in questions]
    lines = []
    for i, q in enumerate(rows, 1):
        lines.append(f"{i}. {q['question']}")
        for j, o in enumerate(q['options']):
            marker = str(j + 1) if lang == 'ru' else chr(ord('A') + j)
            lines.append(f"   {marker}. {o['label']}" + (f" — {o['description']}" if 'description' in o else ''))
    instructions = FALLBACK[lang]
    if not any(o.get('requires_text') for q in rows for o in q['options']):
        instructions = instructions.split('. ', 1)[0] + '.'
    return {'kind': 'ask', **(rows[0] if len(rows) == 1 else {}), 'questions': rows,
            'fallback': '\n'.join([*lines, '', instructions]), 'how': TOOL + ' ' + AS_PRINTED}


def analysis_preview_id(pv, lang):
    return hashlib.sha256(json.dumps([pv, lang], sort_keys=True).encode()).hexdigest()


def _step(name, *blocks, done=None):
    return {'step': name, 'number': NUMBER.get(name), 'of': len(STEPS) + 2, 'blocks': [b for b in blocks if b], 'done': done, 'rule': RULE}


def _say(text, lang='en'):
    return {'kind': 'say', 'text': report._en_quotes(text) if lang == 'en' else text, 'how': AS_PRINTED}     # the English memo's typography: “…”


def _run(command):
    return {'kind': 'run', 'command': command}


def _do(text):
    return {'kind': 'do', 'text': text}


def zone_question_due(pv, ans):
    """The person's zone is unknown (flow.person_zone) and they have not answered the zone question yet."""
    return (pv.get('tz_source') == 'unknown' and not _zone_override(ans)
            and _value(ans, 'zone') not in ('unknown', 'host'))


def _zone_override(ans):
    return (ans.get('zone_name') or {}).get('text') if _value(ans, 'zone') in (None, 'no') else None


def _preview_args(pv, ans):
    """The prepare flags that follow from the preview and the person's answers."""
    limit = _value(ans, 'agent') or pv.get('agent_limit', pv.get('agent'))
    if limit in ('both', 'other'):
        limit = None
    args = ['--agent', limit] if limit else []
    if _value(ans, 'sdk') == 'yes' or (_value(ans, 'sdk') is None and pv.get('include_sdk')):
        args.append('--include-sdk')
    elif _value(ans, 'sdk') is not None or 'include_sdk' in pv:
        args.append('--no-include-sdk')
    zone = _zone_override(ans) or pv.get('tz_spec')
    if zone:
        args += ['--tz', zone]
    if pv.get('requested_days'):
        args += ['--days', str(pv['requested_days'])]
    return args


# Said in the preview only when the local Paseo history was found (paseo_author.py).
PASEO_AUTHORS = {
    'en': 'Paseo’s local history on this computer is read only to tell which messages you typed yourself; its message texts are not read.',
    'ru': 'Локальная история Paseo на этом компьютере читается только чтобы отличить сообщения, которые вы набрали сами; тексты сообщений из неё не читаются.',
}


CONSENT_CONTEXT = {
    'en': 'Counting runs locally. The AI model in this session reads short excerpts from whichever of the two histories are available to label them. Nothing is sent to 8Hats during labelling. You can say “stop” at any time.',
    'ru': 'Подсчёт идёт локально. Для разметки ИИ-модель в этой сессии читает короткие фрагменты доступных историй. Во время разметки в 8Hats ничего не отправляется. Вы можете сказать «стоп» в любой момент.',
}


MIXED_CONSENT_CONTEXT = {
    'en': 'Counting runs locally. To label your work, the AI model in this session reads short excerpts from both histories, including your messages and the other AI assistant’s replies. Nothing is sent to 8Hats during labelling. You can say “stop” at any time.',
    'ru': 'Подсчёт идёт локально. Для разметки ИИ-модель в этой сессии читает фрагменты обеих историй, включая ваши сообщения и ответы другого ИИ-помощника. Во время разметки в 8Hats ничего не отправляется. Вы можете сказать «стоп» в любой момент.',
}
MIXED_LABELLED = {
    'en': 'During labelling, the AI model in this session read excerpts from both histories, including the other AI assistant’s replies. These excerpts became part of this session. Working copies were deleted when the report was ready.',
    'ru': 'При разметке ИИ-модель в этой сессии прочитала фрагменты обеих историй, включая ответы другого ИИ-помощника. Эти фрагменты стали частью этой сессии. Рабочие копии удалены после создания отчёта.',
}


def mixed_labelled(pkg):
    if pkg.get('mixed_history'):
        return MIXED_LABELLED['ru' if pkg.get('analysis_language') == 'ru' else 'en']
    return None


def mixed_closing_block(pkg):
    text = mixed_labelled(pkg)
    return _say(text, pkg.get('analysis_language', 'en')) if text else None


def _counts_say(pv):
    return (f"History found on this computer: {flow._n(pv.get('sessions', 0), 'session')}, "
            f"{flow._n(pv['active_days'], 'active day')} and {flow._n(pv['person_turns'], 'message')}. "
            f'{minutes_say(pv)} you get a short HTML report on five signs, with one rule to try. '
            'That estimate is rough and depends on how quickly this session can label the excerpts. '
            'I also check whether the instructions set up for me reach me and count your add-ons without their names; '
            'I keep results such as yes/no answers, versions and counts. '
            'Working copies are deleted when your memo is ready.')


# 7.16. PROVISIONAL, one
# measurement: the 7.13 run, 860 messages on 14 days (about 24 batches), 5 minutes from the yes
# to the memo (answers.json consent 03:00:34Z, report.html 03:05:35Z). 1 minute plus 10 seconds a batch of 40, rounded up to 5
# minutes, at least 5: 410 messages → 5, 860 → 5, 3,000 → 15; above 30 minutes (over 174 batches), «In 30 minutes or more».
# Recalibrate from recorded runs.
MINUTES_FIXED, MINUTES_PER_BATCH, MINUTES_CAP = 1, 1 / 6, 30


def minutes_estimate(batches):
    """Minutes from the yes to the memo for a run with this many batches to label: a multiple of 5, at least 5; None over the cap."""
    m = MINUTES_FIXED + max(0, int(batches or 0)) * MINUTES_PER_BATCH
    m = max(5, 5 * math.ceil(round(m, 6) / 5))
    return None if m > MINUTES_CAP else m


def minutes_say(pv):
    """«In about M more minutes» (7.18 persona read, gap 3) for the start paragraph; the batches the preview counted (or the messages, 40 to a batch)."""
    batches = pv.get('batches')
    if batches is None:
        batches = -(-int(pv.get('lines') or pv.get('person_turns') or 0) // flow.BATCH)
    m = minutes_estimate(batches)
    return f'In about {m} more minutes' if m else 'In 30 minutes or more'


def _sent(out):
    """The upload status recorded by this run."""
    up = flow._try_json(Path(out) / flow.UPLOADED_FILE)
    if not isinstance(up, dict):
        return UNSURE_SENT if (Path(out) / flow.UNCERTAIN_FILE).exists() else NO_RECORDED_UPLOAD
    return ('This run uploaded the checked results file to your 8Hats account'
            + (f' as measurement {up["measurement"]}' if up.get('measurement') else '') + '.')


def _done(work, out, why, ans, pkg):
    texts = {
        'no-consent': 'The run has stopped. Working copies of excerpts have been removed. ' + _sent(out),
        'calibration-failed': ("Your AI assistant's labelling did not pass the check, so its numbers would not be comparable with other "
                               'runs. Nothing was sent.'),
        'unsupported': 'This Checkup reads only Claude Code, Codex, Antigravity, Gemini CLI, and Kimi Code logs, and AI agents run in Paseo, so it cannot run here. Nothing was read or sent.',
    }
    return _step('done', _say(texts[why]), done=why)


def _handoff_next(handoff):
    return 'next --handoff'     # 7.24: one file, always without add-on names


def compute(work, out, *, handoff=False):
    """The step to do now. Reads the work and output folders; writes nothing."""
    work, out = Path(work).resolve(), Path(out).resolve()
    ans = answers(out)
    pkg = flow._try_json(out / 'diagnostic-package.json') or {}
    if _value(ans, 'consent') == 'no':
        return _done(work, out, 'no-consent', ans, pkg)
    # E2 (7.25): «another assistant» no longer stops the run: every reader runs and the run report says what was found
    if handoff and isinstance(flow._try_json(out / flow.UPLOADED_FILE), dict):
        return _after_share(work, out, ans, pkg, repeat=True)
    if (handoff and _value(ans, 'consent') == 'yes' and pkg and not (out / 'report.html').is_file()
            and (out / 'diagnostic-share.json').is_file()):
        return _step('memo', _run(cmd(work, out, 'open', '--restore', '--no-browser', '--say')),
                     _do(f'Show the report-ready SAY once, then run {_handoff_next(handoff)} for the pasted request.'))
    if _value(ans, 'consent') == 'yes' and pkg and (out / 'report.html').is_file():
        pv = flow._try_json(work / flow.PREVIEW_FILE) or pkg
        return _after_report(work, out, ans, pkg, pv, flow.analysis_language(work), handoff=handoff)
    pv = flow._try_json(work / flow.PREVIEW_FILE)
    want_agent = _value(ans, 'agent')
    sdk_answer = _value(ans, 'sdk')
    want_sdk = sdk_answer == 'yes' or (sdk_answer is None and bool(pv and pv.get('include_sdk')))
    want_tz = _zone_override(ans)
    stale = pv and ((want_agent and pv.get('agent_limit', pv.get('agent')) != (None if want_agent in ('both', 'other') else want_agent))
                    or bool(pv.get('include_sdk')) != want_sdk
                    or (want_tz and pv.get('tz_spec') != want_tz)
                    or (not pv.get('assistant_history') and not pv.get('agent')))
    stopped = _history_stop(work, pv)
    if stopped:
        return _problem_report(work, out, 'no-history', ans, pkg, flow.analysis_language(work))
    if not pv or stale:
        args = ['prepare', '--preview'] + _preview_args(pv or {}, ans)
        return _step('preview', _run(cmd(work, out, *args)), _do('Then run next.'))
    lang = flow.analysis_language(work)
    ru = lang == 'ru'
    scope = report.assistant_history_lines(pv, lang, preview=True)
    mixed = sum(bool(row['sessions']) for row in pv.get('assistant_history', {}).values()) > 1
    if pv.get('empty_window'):
        return _step('done', _say('No eligible events in this measurement window.'), done='empty-window')
    if not pv['sessions'] and not pv.get('setup_only'):
        reason = ('Нет сессий для разметки. Фрагменты не извлечены.' if ru else
                  'No sessions to label. No excerpts were extracted.')
        return _step('done', _say('\n'.join([*scope, reason]), lang), done='no-history')
    if zone_question_due(pv, ans) and not (work / 'state.json').exists():
        host = pv.get('host_zone') or (pv.get('window') or {}).get('timezone') or 'UTC'
        ask = _ask(work, out, 'zone', ZONE_QUESTION.format(host=host),
                   {'host': f'Use {host}', 'unknown': 'Not sure'}, free=ZONE_FREE)
        return _step('preview', ask, _do('Record only the person’s answer with its command, then run next.'))
    preview_id = analysis_preview_id(pv, lang)
    saved_id = (ans.get('consent') or {}).get('analysis_preview')
    if _value(ans, 'consent') != 'yes' or (not (work / 'state.json').exists() and saved_id != preview_id):
        intro = _counts_say(pv)
        if lang == 'ru':
            estimate = minutes_estimate(pv.get('batches'))
            duration = f'около {estimate} мин.' if estimate else '30 минут или больше.'
            intro = (f"История найдена на этом компьютере. Сессий: {pv.get('sessions', 0)}, "
                     f"активных дней: {pv['active_days']}, сообщений: {pv['person_turns']}. "
                     f'До отчёта {duration} Это приблизительная оценка, она зависит от скорости разметки. '
                     'Я также проверяю некоторые настройки компьютера и папок проектов и вижу ли я заданные инструкции. '
                     'Сохраняются такие результаты, как ответы «да» или «нет», версии и количества. '
                     'Рабочие копии удаляются, когда отчёт готов.')
        if pv.get('paseo_authors'):
            intro += ' ' + PASEO_AUTHORS[lang]
        if pv.get('history_warning'):
            warning = pv['history_warning'] if lang == 'en' else (
                'Часть истории не удалось прочитать. Подсчёт охватывает только доступную этой сессии историю.')
            intro += '\n\n' + warning
        if pv.get('setup_only'):
            intro = ('Сессии ИИ не найдены. Сейчас я готовлю отчёт только о настройках.'
                     if ru else 'No AI sessions were found. I am now preparing a setup-only report.')
        if scope:
            intro = '\n'.join(scope) + '\n\n' + intro
        untested = support_matrix.notices(run_report.load(work))      # C-4: local only
        if untested:
            intro += '\n\n' + '\n'.join(untested)
        context = (MIXED_CONSENT_CONTEXT if mixed else CONSENT_CONTEXT)[lang]
        if pv.get('setup_only'):
            context = ('Настройки будут собраны локально. Отправка в 8Hats потребует отдельного согласия.'
                       if ru else 'Setup details are collected locally. Sending them to 8Hats requires separate approval.')
        return _step('consent', _say(intro + '\n\n' + context, lang),
                     _run(cmd(work, out, 'answer', 'consent', 'yes', '--analysis-preview', preview_id)),
                     _do('Then run next immediately. Do not wait for a reply.'))
    rating = au_run.pending(ans) if not pkg else None
    if rating:
        intro = au_run.intro(rating)
        ask = _ask(work, out, rating, au_run.question(rating), OPTIONS[rating])
        ask['how'] = ('If your question tool cannot show all seven options, print them in the chat and end your turn. '
                      'Record only the option the person gives you. ' + AS_PRINTED)
        return _step('ratings', _say(intro) if intro else None, ask)
    state = flow._try_json(work / 'state.json')
    if not state:
        return _step('label', _run(cmd(work, out, 'prepare', *_preview_args(pv, ans))),
                     _do('Then run next.'))
    if not (out / "report.html").is_file():
        if not state.get('setup_only') and not flow.labeller(work):
            if flow.labeller_unavailable(work):          # E3 (7.25): not scored; a consented problem report is offered
                return _problem_report(work, out, 'no-worker', ans, pkg, lang)
            line = flow._labeller_line(work)
            again = f' The current line {flow.labeller_problem(line)}.' if line else ''
            return _step('label', _do(f"Write one line into {work / 'labels' / 'LABELLER.txt'}: your product and the worker model "
                                      'that will label, for example `Claude Code claude-sonnet-5-5 medium` or `Codex gpt-6.2-sol medium`.'
                                      f'{again} Choose it before calibration and set it explicitly: in Claude Code a native subagent '
                                      'with BOTH parameters, `model: "sonnet"` and `effort: "medium"` (this instruction explicitly '
                                      'requests medium effort: pass `effort` even if your tool sets it only on request), in Codex a custom AI agent with `model = "gpt-6.2-sol"` and '
                                      '`model_reasoning_effort = "medium"`. If your Claude Code runs on a Kimi Code subscription '
                                      '(every model name there is the one Kimi model), use a fresh subagent on that Kimi model '
                                      'and name it exactly, for example `Claude Code k3.1-pro` or `Claude Code kimi-for-coding`. The same model and effort label the calibration set and '
                                      'every batch; the line names the effort you actually passed. Never label in its place with the parent model. If that worker model cannot be '
                                      'used, write `unavailable` as the line instead. Then run next.'))
        cal = flow.calibration_result(work, state)
        if cal is not None and cal.get('pending'):          # spec v2 step 5a: the labelling is checked before the batches
            name = cal['pending']
            again = '' if cal['problem'] == 'no labels yet' else f' Its labels need redoing: {cal["problem"]}.'
            first = ('First, a check of the labelling: ' if not cal['retry'] else
                     'The first check of the labelling did not pass, so here is a second, different set: ')
            return _step('label', _do(f"{first}label {work / 'units' / name} into {work / 'labels' / name}: 20 lines written by "
                                      f"8Hats, labelled exactly like the batches.{again} Read {work / 'TASK.md'} and "
                                      f"{work / 'CLASSIFY.md'} again first; one JSON object per input line, in the same order, "
                                      'with the same id, nothing else. Then run next.'))
        if cal is not None and cal.get('passed') is False:       # E18 (7.25): terminal; a problem report is offered
            return _problem_report(work, out, 'calibration-failed', ans, pkg, lang)
        _, problems = flow.load_labels(work, state)
        if problems:
            name = sorted(problems)[0]
            done_n = len(state['batches']) - len(problems)
            again = '' if problems[name] == 'no labels yet' else f' Its labels need redoing: {problems[name]}.'
            return _step('label', _do(f"Label batch {name} ({done_n + 1} of {len(state['batches'])}).{again} Read "
                                      f"{work / 'TASK.md'} and {work / 'CLASSIFY.md'} again first. Read {work / 'units' / name} and write "
                                      f"{work / 'labels' / name}: exactly one JSON object per input line, in the same order, with "
                                      'the same id, in the format CLASSIFY.md gives, nothing else. Some lines are control messages '
                                      'from 8Hats; label them like any other. Use the same worker model and effort that labelled the calibration (the one in LABELLER.txt), set explicitly on each subagent; never the parent model in its place. Assign separate batches and have each subagent write only its own labels file. Then run next.'))
        if PRACTICE and not state.get('setup_only'):      # no labelling, no practice
            import practice
            if blocks := practice.due(work, lambda *args: cmd(work, out, *args)):
                s = _step('label', *blocks)       # numbered as the labelling it follows; nothing is said to the person
                s['step'] = 'practice'
                return s
        report_args = ('--lang', 'ru') if lang == 'ru' and 'ru' in flow.d.memo_langs() else ()
        return _step('memo', _run(cmd(work, out, 'report', *report_args)),
                     _do('Then run next for the report-ready SAY, and do not start the sharing step in the same message.'))
    return _after_report(work, out, ans, pkg, pv, lang, handoff=handoff)


REPLACE_SAY = {'ru': ('У этого аккаунта 8Hats уже есть компьютер. Чтобы пользоваться этим, откройте {url} и нажмите Replace. '
                      'Проверка ждёт до 10 минут и продолжит сама; входить заново не нужно.')}
PROBLEM_SAY = {   # 7.25 (contract run-report-1, C-2): no false zero; the labelled measures are not measured
    'no-worker': flow.NO_WORKER + ' This run is ' + run_report.NOT_SCORED + '. Labelled measures: ' + run_report.NOT_MEASURED + '.',
    'calibration-failed': ("Your AI assistant's labelling did not pass the check, so its numbers would not be comparable with "
                           'other runs. This run is ' + run_report.NOT_SCORED + '. Nothing was sent.'),
    'share-failed': 'The results file did not pass its checks, so it is not sent. This run is ' + run_report.NOT_SCORED + '.',
    'no-history': ('The Checkup could not read history it can measure on this computer, so this run is ' + run_report.NOT_SCORED
                   + '. Nothing was sent.'),
}
PROBLEM_DONE = {
    'problem-sent': 'This run sent a problem report to 8Hats. It was ' + run_report.NOT_SCORED + '. Your local files are in {out}.',
    'problem-kept': ('Nothing was sent. This run was ' + run_report.NOT_SCORED + '. The problem report stays on this computer, '
                     'in {out}.'),
}
RUN_REPORT_Q = 'May I send 8Hats a problem report about this run, so they can fix it?'


def _history_stop(work, pv):
    """E5/E6: the preview or the scan stopped on the history (run_report recorded its code), so the same command would
    stop again: the run ends with a problem report instead of a loop."""
    stages = run_report.load(work)['stages']
    codes = ('history_outside_window', 'other_provider_has_history', 'history_unreadable', 'build_without_share4')
    failed = lambda stage: stages.get(stage, '').partition(':')[2] in codes and stages[stage].startswith('failed:')
    return (not pv and failed('discover')) or (pv and not (work / 'state.json').exists() and failed('read'))


def _problem_report(work, out, why, ans, pkg, lang):
    """C1 finish(problem_report): say why the run is not scored, offer the problem report, preview it with its own ID,
    and send it only after an explicit yes for those exact bytes (W4)."""
    said = PROBLEM_SAY[why]
    untested = support_matrix.notices(run_report.load(work))
    if untested:
        said += '\n\n' + '\n'.join(untested)
    value = run_report.offer(out, ans).get('value')
    if value is None:
        return _step('share', _say(said, lang), mixed_closing_block(pkg) if why == 'share-failed' else None, _ask(work, out, 'run_report_offer', RUN_REPORT_Q, OPTIONS['run_report_offer'], lang=lang),
                     _do('Record only the person’s explicit choice with its command, then run next.'))
    closing = mixed_closing_block(pkg) if why == 'share-failed' else None
    if value == 'no':
        return _step('done', _say(PROBLEM_DONE['problem-kept'].format(out=out)), closing, done='problem-kept')
    if value == 'want':
        return _step('share', _run(cmd(work, out, 'run-report', '--preview')),
                     _do('If the preview fails or has no Preview ID, stop without recording yes or sending. Otherwise show its '
                         'one-line disclosure and exact local file link, not the contents. Replace PREVIEW_ID in the following '
                         'command with the ID from stderr of this same preview.'),
                     _run(cmd(work, out, 'answer', 'run_report_offer', 'yes', '--preview', 'PREVIEW_ID')),
                     _do('Then run next.'))
    if isinstance(flow._try_json(out / run_report.UPLOADED_FILE), dict):
        return _step('done', _say(PROBLEM_DONE['problem-sent'].format(out=out)), closing, done='problem-sent')
    result = flow._try_json(out / run_report.RESULT_FILE)
    if not isinstance(result, dict):
        return _step('share', _run(cmd(work, out, 'run-report')), _do('Tell the person what it printed. Then run next.'))
    return _step('done', _say(PROBLEM_DONE['problem-kept'].format(out=out)), closing, done='problem-kept')


def _preview_blocks(work, out, lang):
    return (_run(cmd(work, out, 'share-check', '--preview', *(('--lang', 'ru') if lang == 'ru' else ()))),
            _do('If the preview fails, do not record yes: run next, which offers a problem report instead. '
                'If it has no Preview ID, stop without recording yes or uploading. '
                'Otherwise show the three summary lines and the exact local file link. Keep the file contents out of chat. '
                'Replace PREVIEW_ID in the following command with the ID from stderr of this same preview. '
                'Ask one confirmation with two choices: Upload now or Cancel. Ask for explicit yes to the exact preview before recording yes. Only Upload now authorizes the next command. For Cancel, “I don’t know” or no, run answer offer no.'),
            _run(cmd(work, out, 'answer', 'offer', 'yes', '--preview', 'PREVIEW_ID')),
            _do('Then run next for the normal share check.'))


def _after_report(work, out, ans, pkg, pv, lang, *, handoff=False):
    if isinstance(flow._try_json(out / flow.UPLOADED_FILE), dict):
        return _after_share(work, out, ans, pkg, repeat=handoff)
    opened = flow._try_json(out / flow.OPENED_FILE) or {}
    memo = out / 'report.html'
    if opened.get('mtime') != _mtime(memo):
        return _step('memo', _do(show_memo(work, out)), _run(cmd(work, out, 'open', '--no-browser', '--say')),
                     _do((f'Show the report-ready SAY once. Then run {_handoff_next(handoff)} for the pasted request.'
                          if handoff else 'Show the report-ready SAY once. Then run next and ask its upload question right away with the question tool. Always ask it. Do not ask whether to ask it.')))   # T5
    offer = _value(ans, 'offer')
    if offer is None and flow.upload_hold(work):
        return _step('offer', _say(flow.UPLOAD_HOLD, lang), _run(cmd(work, out, 'answer', 'offer', 'no')),
                     _do('Then run next. Do not ask the upload question.'))
    if handoff and offer == 'no':
        return _step('offer', _run(cmd(work, out, 'answer', 'offer', 'reconsider')),
                     _do(f'Then run {_handoff_next(handoff)} for the pasted request.'))
    if offer != 'no' and flow.check_result(out) is False:     # review r1 P1: a failed preview check → problem report
        return _problem_report(work, out, 'share-failed', ans, pkg, lang)
    if offer is None:
        if handoff:
            return _step('offer', *_preview_blocks(work, out, lang))
        yes, no = DETAILED_REPORT_OPTIONS
        q = {'id': 'offer', 'step': 'offer', 'question': DETAILED_REPORT_QUESTION, 'free_text': None,
              'options': [
                  {'value': 'upload', 'label': yes[0], 'description': yes[1],
                    'answer': cmd(work, out, 'next', '--handoff')},
                  {'value': 'no', 'label': no[0], 'description': no[1],
                    'answer': cmd(work, out, 'answer', 'offer', 'no')},
              ]}
        ask = _group('en', q)
        ask['how'] = 'Use AskUserQuestion in Claude Code or request_user_input in Codex if available. ' + ask['how']
        return _step('offer', ask, _do('Show the preview and ask for explicit confirmation before uploading. Run only the command for the chosen option. Treat “I don’t know” as no.'))
    if offer == 'no':
        return _after_share(work, out, ans, pkg)
    try:
        unchanged = ans['offer'].get('sha256') == flow.share_digest(out)
    except SystemExit:
        unchanged = False
    if not unchanged:
        return _step('share', _say('The results no longer match the approved file. Nothing was sent.'),
                     _run(cmd(work, out, 'answer', 'offer', 'no')),
                     _run(cmd(work, out, 'answer', 'offer', 'reconsider')),
                     _do('Run next without --handoff and require a fresh affirmative action before previewing again.'))
    checked = flow.check_result(out)
    if checked is False:                      # E20 (7.25): the share file is not sent; a problem report is offered
        return _problem_report(work, out, 'share-failed', ans, pkg, lang)
    if checked is None:
        return _step('share', _run(cmd(work, out, 'share-check', *(('--lang', 'ru') if lang == 'ru' else ()))),
                     _do('Show the check result without pasting the file contents. Continue with next only if it passed.'))
    if (out / flow.UPLOADED_FILE).exists() or _value(ans, 'allow') == 'no' or _value(ans, 'upload_problem') == 'other':
        return _after_share(work, out, ans, pkg)
    unsure = flow._try_json(out / flow.UNCERTAIN_FILE)
    if isinstance(unsure, dict):              # 7.12 review r1: never resend on its own; the person's look at Reports decides
        said = ans.get('upload_uncertain') or {}
        if said.get('for') != unsure.get('at'):
            return _step('share', _do('Tell the person what the last command printed.'),
                         _ask(work, out, 'upload_uncertain', UNSURE_Q, OPTIONS['upload_uncertain'], lang=lang))
        if said.get('value') == 'retry':
            return _step('share', _run(cmd(work, out, 'upload', '--after-checking')), _do('Tell the person what it printed. Then run next.'))
        return _after_share(work, out, ans, pkg)
    lr = flow._try_json(out / flow.LINK_RESULT_FILE) or {}
    link = flow._try_json(out / flow.LINK_FILE)
    dauth = flow._device_auth_state(out)
    if lr.get('error') == 'insufficient_scope':
        return _step('share', _do('Tell the person the device needs permission to upload Checkups. '
                                  'Ask them to reconnect and approve that permission, then run '
                                  + cmd(work, out, 'link') + ' if they agree.'))
    if lr.get('state') == 'expired':
        return _step('share', _say(EXPIRY_SAY[lang], lang),
                     _do('Wait for the person’s answer. Only if they want a replacement, run '
                         + cmd(work, out, 'link') + ' and follow the same link SAY and Allow steps.'))
    if lr.get('state') == 'cancelled':        # they clicked Cancel on the page: nothing was sent
        return _after_share(work, out, ans, pkg)
    problem = lr.get('error') not in (None, 'expired', 'not_allowed_yet', 'cancelled')
    if problem and (ans.get('upload_problem') or {}).get('for') != lr.get('at'):
        return _step('share', _do('Tell the person what the last command printed.'),
                     _ask(work, out, 'upload_problem', 'The file did not go up this time. Shall I try again? You can upload it yourself in Reports at https://app.8hats.ai/dashboard/diagnostics. First review the exact file in a fresh preview and say yes again before uploading.', OPTIONS['upload_problem'], lang=lang))
    rep = flow._replace_state(out)
    if rep and not dauth:     # UPDATE 6: the account has another computer; wait for Replace with the same sign-in
        say = _say(REPLACE_SAY[lang].format(url=rep['url']) if lang in REPLACE_SAY else flow.replace_say(rep['url']), lang)
        if handoff:
            return _step('share', say, _run(cmd(work, out, 'link', '--check')),
                         _do('Continue with next (without --handoff) from that status.'))
        return _step('share', say, _run(cmd(work, out, 'link', '--wait')),
                     _do('Show the SAY as a separate short message, the link first. While waiting, repeat link --wait '
                         'without asking for status until it prints allowed or a final status. Then run next.'))
    if not link and not dauth and flow.device_route(out):
        return _step('share', _say(KEY_SAY + ' ' + NETWORK_PERMISSION.format(what='the upload')), _run(cmd(work, out, 'upload')),
                     _do('Tell the person what it printed. Then run next.'))
    if not link and not dauth and flow.key_route(out):      # 7.12: the person's 8Hats key is here: the file goes straight up, no page, no Allow
        return _step('share', _say(KEY_SAY + ' ' + NETWORK_PERMISSION.format(what='the upload')), _run(cmd(work, out, 'upload')),
                     _do('Tell the person what it printed. Then run next.'))
    link_say = LINK_SAY[lang]
    if dauth:
        if lr.get('code') == dauth.get('user_code') and lr.get('state') in ('allowed', 'approved'):
            return _step('share', _run(cmd(work, out, 'upload')), _do('Tell the person what it printed. Then run next.'))
        if handoff:
            return _step('share', _say(flow.link_say(dauth['verification_uri_complete'], dauth.get('user_code'),   # T10
                                                    dauth.get('expires_at')) if lang == 'en' else
                                       link_say.format(url=dauth['verification_uri_complete']), lang),
                         _run(cmd(work, out, 'link', '--check')),
                         _do('Continue with next (without --handoff) from that status.'))
        return _step('share', _run(cmd(work, out, 'link', '--wait')),
                     _do('While waiting, repeat link --wait within the 10-minute lifetime without asking for status. '
                         'If the turn ends first, run link --check on the next message before continuing. '
                         'On any terminal status or approval, run next.'))
    if not link:
        if lang != 'en':       # T10 is English only: a Russian run keeps the localized link SAY as before
            return _step('share', _say(NETWORK_PERMISSION.format(what='this page and the upload')),
                         _run(cmd(work, out, 'link')),
                         _do('If link creation failed, skip the link SAY and run next for the error. '
                             'Always give the full URL in chat, even if the browser opened. Replace <url> with the printed URL. '
                             'Mention that the first sign-in creates a free account.'),
                         _say(link_say.format(url='<url>'), lang), _do('Then run next.'))
        return _step('share', _say(NETWORK_PERMISSION.format(what='this page and the upload')),
                     _run(cmd(work, out, 'link')),
                     _do('If link creation failed, skip the link SAY and run next for the error. '
                         'Always give the full URL in chat, even if the browser opened. '
                         'Show the SAY that link printed as a separate short message: the link first, nothing else in it (T10).'),
                     _do('Then run next.'))
    if handoff:
        return _step('share', _say(link_say.format(url=link['url']), lang),
                     _run(cmd(work, out, 'link', '--check')),
                     _do('Continue with next (without --handoff) from that status.'))
    if not (lr.get('code') == link.get('code') and lr.get('state') == 'allowed'):
        return _step('share', _run(cmd(work, out, 'link', '--wait')),
                     _do('While waiting, repeat link --wait within the original 30-minute lifetime without asking for status. '
                         'If the turn ends first, run link --check on the next message before continuing. '
                         'On any terminal status or Allow, run next.'))
    return _step('share', _run(cmd(work, out, 'upload')), _do('Tell the person what it printed. Then run next.'))


def _cross_check_offer(work, out, lang):
    preview = cmd(work, out, 'cross-check', '--limit', '3')
    text = (
        'Optional accuracy check: available once the 8Hats Pit Crew client (cross-validate.py) is installed. '
        'Ask me to run ' + preview +
        ' to preview up to 3 recent tasks (up to 5 if you prefer). The free Checkup trial includes '
        '5 review rounds. After you approve the preview, I can run the printed command with --yes '
        'to send scrubbed excerpts for external-model review.'
    )
    if lang == 'ru':
        text = (
            'Необязательная проверка точности доступна после установки клиента 8Hats Pit Crew (cross-validate.py). '
            'Попросите меня запустить ' + preview +
            ', чтобы увидеть выборку из 3 недавних задач (до 5 по желанию). В бесплатную пробную '
            'версию входят 5 раундов проверки. После вашего согласия я могу выполнить команду '
            'с --yes и отправить очищенные выдержки на проверку внешней модели.'
        )
    return _say(text, lang)


def _after_share(work, out, ans, pkg, *, repeat=False):
    lang = flow.analysis_language(work)
    up = flow._try_json(out / flow.UPLOADED_FILE)
    blocks = []
    if _value(ans, 'offer') == 'no' and not up:
        blocks.append(_say(SHARE_LATER[lang] + '\n' + flow.manual_upload_file(out, lang), lang))
    if isinstance(up, dict):
        url = up.get('results_url')
        if url:
            if repeat:
                blocks.append(_say('Результаты уже загружены.' if lang == 'ru' else 'Your results are already uploaded.', lang))
            blocks.append(_say(FINAL_SAY[lang][bool(up.get('results_exact'))].format(url=url), lang))
            blocks.append(_do('Give the saved link in chat and open it, unless the upload command already opened it. Do not resend.'))
        blocks.append(_say(_sent(out)))
    if _value(ans, 'offer') == 'yes' and not (out / flow.UPLOADED_FILE).exists() and (out / flow.UNCERTAIN_FILE).exists():
        blocks.append(_say(UNSURE_SENT + ' If it is not there, you can try again. ' + flow.OTHER_WAYS))
    elif _value(ans, 'offer') == 'yes' and not (out / flow.UPLOADED_FILE).exists():
        blocks.append(_say(NO_RECORDED_UPLOAD + ' ' + flow.OTHER_WAYS))
    if _value(ans, 'offer') == 'yes' and not up:
        blocks.append(_say(flow.manual_upload_file(out, lang), lang))
    return _step('done', *blocks, mixed_closing_block(pkg), done='no-offer' if _value(ans, 'offer') == 'no' else 'complete')


def next_steps_text(out):
    out = Path(out).resolve()
    ans = answers(out)
    lines = [f'8Hats Checkup (version {report.DISPLAY_VERSION})',
             f'Report: {out / "report.html"}', '', _sent(out)]
    mixed = mixed_labelled(flow._try_json(out / 'diagnostic-package.json') or {})
    if mixed:
        lines.extend(['', '- ' + mixed])
    lines.append(detail_next_line(out))
    for step, label in (('consent', 'reading and labelling the excerpts'),
                        ('offer', 'uploading the file for the detailed report')):
        if _value(ans, step):
            lines.append(f"- {label}: {_value(ans, step)}")
    return '\n'.join(lines) + '\n'


def detail_next_line(out):
    up = flow._try_json(Path(out) / flow.UPLOADED_FILE) or {}
    if up.get('results_url'):
        return f'{report.result_label(up.get("results_exact", False))}: {up["results_url"]}'
    return report.DETAIL_BEFORE


def write_next_steps(out):
    if (Path(out) / 'diagnostic-package.json').exists():
        (Path(out) / NEXT_STEPS).write_text(next_steps_text(out), encoding='utf-8')


def _mtime(f):
    try:
        return Path(f).stat().st_mtime_ns
    except OSError:
        return None


def _pending(work, out):
    """The questions `next` is asking now, in presentation order."""
    return [q for b in compute(work, out)['blocks'] if b['kind'] == 'ask' for q in b['questions']]


def show(s):
    """The step as text for the agent."""
    head = f"STEP {s['number']} of {s['of']} · {s['step']}" if s['number'] else f"DONE · {s['done']}"
    lines = [] if s.get('step') == 'opening' else [head]     # 17.12: the opening SAY is the very first thing printed
    for b in s['blocks']:
        if b['kind'] == 'run':
            lines.append('RUN: ' + b['command'])
        elif b['kind'] == 'do':
            lines.append('DO: ' + b['text'])
        elif b['kind'] == 'say':
            lines += ['=== SAY (verbatim) ===', b['text'], '=== END SAY ===', b['how']]
        else:
            lines += ['=== ASK ===', '=== FALLBACK (one message) ===', b['fallback'], '=== END FALLBACK ===']
            for i, q in enumerate(b['questions'], 1):
                lines += [f"{i}{chr(ord('A') + j)} [{q['id']}/{o['value']}] run: {o['answer']}"
                          for j, o in enumerate(q['options'])]
            lines += [b['how'], '=== END ASK ===']
    lines.append('RULE: ' + s['rule'])
    if s.get('step') == 'opening':
        lines.append(head)
    return '\n'.join(lines)


def opening_due(work, out, before_scan=None):
    """The opening is printed once, by the first next of a run, before the preview scan: not after it was printed (the
    marker in this run's work folder, which reset keeps on purpose), not once the scan or the run has started (preview
    counted, consent recorded, batches made or a report written), and not in a Russian build's Russian run."""
    work, out = Path(work), Path(out)
    if before_scan is None:
        before_scan = not (work / flow.PREVIEW_FILE).exists()
    if not before_scan or opening_sent(work) or (work / 'state.json').exists() or (out / 'report.html').exists():
        return False
    if _value(answers(out), 'consent') is not None:
        return False
    return not (flow.analysis_language(work) == 'ru' and 'ru' in d.memo_langs())


def opening_sent(work):
    """The agent recorded `answer opening sent` for this run (or reset kept the marker of a run that had shown it)."""
    shown = flow._try_json(Path(work) / OPENING_FILE) if (Path(work) / OPENING_FILE).is_file() else None
    return isinstance(shown, dict) and bool(shown.get('sent') or shown.get('kept_by_reset'))


def opening_step(same_command=False, work=None, out=None):
    then = 'Then run this same next command again, with the same options.' if same_command else 'Then run next.'
    sent = (cmd(work, out, 'answer', 'opening', 'sent') if work is not None and out is not None
            else 'python3 checkup.py answer opening sent')
    # Company 7.23: the opening is the agent's FIRST chat message, before any narration; next does not go on
    # until the agent records that it was sent. 7.25: the image line is part of the SAY (https); the packaged file is opened
    # once with the image tool as the fallback (earlier chats showed the picture only that way; a double picture is better
    # than none).
    s = _step('preview', {'kind': 'say', 'text': OPENING_MESSAGE, 'how': AS_PRINTED + ' Keep its last line: it shows the image.'},
              _do('Send that SAY as your first chat message of this session, exactly as printed: nothing before it, nothing '
                  f'added. Then open the packaged image {flow.HERE / OPENING_IMAGE} once with your image tool (view_image / '
                  'Read) so it shows in this chat, unless your chat already shows the picture from the line above. '
                  f'Then run: {sent} {then}'))
    s['image_markdown'] = OPENING_IMAGE_LINE
    s['step'] = 'opening'                 # numbered as the preview it comes before
    return s


def print_opening(a, same_command=False):
    """Print the opening step and mark it shown for this run. Nothing is scanned."""
    work = Path(a.work)
    s = opening_step(same_command, work.resolve(), Path(a.out).resolve())
    work.mkdir(parents=True, exist_ok=True)
    shown = flow._try_json(work / OPENING_FILE) if (work / OPENING_FILE).is_file() else None
    if not isinstance(shown, dict):        # printed again until `answer opening sent`: keep the first time
        flow._write_private(work / OPENING_FILE, {'at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')})
    print(json.dumps(s, indent=1, ensure_ascii=False) if getattr(a, 'as_json', False) else show(s))
    return 0


def cmd_next(a):
    handoff = getattr(a, 'handoff', False)
    if handoff:
        work, out = Path(a.work), Path(a.out)
        if not (work.is_absolute() and out.is_absolute() and work.is_dir() and out.is_dir()
                and ((work / flow.PREVIEW_FILE).is_file() or (work / 'state.json').is_file()
                     or ((out / 'report.html').is_file() and (out / flow.ANSWERS_FILE).is_file()))):
            sys.exit('Could not resolve the Checkup run from these folders. Nothing was sent.')
    out = Path(a.out)
    marker = out / flow.HANDOFF_FILE
    offer = _value(answers(out), 'offer')
    # T12: the opening first, alone, before the preview scan starts; never for a pasted share request
    if not handoff and flow.active_handoff(out) is None and opening_due(a.work, out):
        return print_opening(a)
    # The pasted intent replaces the optional question, not the normal Allow polling.
    pasted = handoff or (offer is None and flow.active_handoff(out) is not None)
    s = compute(a.work, a.out, handoff=True) if pasted else compute(a.work, a.out)
    if s['step'] == 'done':
        marker.unlink(missing_ok=True)
        offer_marker = out / flow.CROSS_CHECK_OFFERED_FILE
        if (s['done'] in ('complete', 'no-offer') and not offer_marker.exists()
                and not (out / flow.CROSS_CHECK_FILE).exists()):
            pkg = flow._try_json(out / 'diagnostic-package.json') or {}
            if pkg.get('au_signs'):
                work = Path(a.work).resolve()
                candidates, reason = flow.cross_check_candidates(work, pkg)
                if candidates and reason is None:
                    try:
                        offer_marker.touch(exist_ok=False)
                    except FileExistsError:
                        pass
                    else:
                        s['blocks'].append(_cross_check_offer(work, out.resolve(), flow.analysis_language(work)))
    elif handoff:
        flow.start_handoff(out)
    print(json.dumps(s, indent=1, ensure_ascii=False) if a.as_json else show(s))
    return 0


def cmd_answer(a):
    work, out = Path(a.work).resolve(), Path(a.out).resolve()
    step, value = a.step, a.value
    if step == 'offer' and value in ('skip', 'unknown'):
        value = 'no'
    if step == 'opening':                  # the gate after the opening: the agent confirms it sent SAY + image line
        shown = flow._try_json(work / OPENING_FILE) if (work / OPENING_FILE).is_file() else None
        if value != 'sent' or not isinstance(shown, dict):
            sys.exit('answer opening sent records that the opening was sent; run next first to print it')
        flow._write_private(work / OPENING_FILE, dict(shown, sent=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')))
        print('Recorded. Run next.')
        return 0
    if step == run_report.ANSWER:             # 7.25: the problem report's own consent (contract run-report-1, W4)
        return _answer_run_report(work, out, value, getattr(a, 'preview', None))
    questions = _pending(work, out)
    ids = [q['id'] for q in questions]
    pending = step if step in ids else next(iter(ids), None)
    ans = answers(out)
    if step in au_run.RATING_STEPS and step != pending:
        sys.exit('That rating is not pending. Run next.')
    if step not in ORDER:
        sys.exit(f'unknown step {step}: the steps with questions are ' + ', '.join(ORDER))
    if step not in ('agent', 'sdk', 'zone', 'zone_name', 'consent') and step != pending and step not in ans:
        sys.exit(f'not asked yet: run next' + (f' (it asks about {pending} now)' if pending else ''))
    if (step, value) == ('offer', 'reconsider') and _value(ans, 'offer') == 'no':
        ans.pop('offer')
        for marker in (flow.SHARE_PREVIEW_FILE, flow.SHARE_PREVIEW_JSON, flow.SHARE_PREVIEW_NO_NAMES_JSON, flow.CHECKED_FILE,
                       flow.CHECK_RAN_FILE, flow.LINK_FILE, flow.LINK_RESULT_FILE):
            (out / marker).unlink(missing_ok=True)
        flow._write_private(out / flow.ANSWERS_FILE, ans)
        print('Run next to continue. Nothing was sent.')
        return 0
    if step == 'consent' and value == 'yes':
        pv = flow._try_json(work / flow.PREVIEW_FILE)
        scope = analysis_preview_id(pv, flow.analysis_language(work))
        if compute(work, out)['step'] != 'consent' or getattr(a, 'analysis_preview', None) != scope:
            sys.exit('No matching analysis preview. Run next and show its SAY before recording the start.')
    if step in ('agent', 'sdk', 'zone', 'zone_name') and (work / 'state.json').exists():
        sys.exit(f'the batches were already made with this {step}; to change it, run reset and start again')
    if step == 'offer' and value == 'yes' and _value(ans, 'offer') == 'yes':
        if ans[step].get('sha256') != flow.share_digest(out):
            flow.require_share_consent(out, (out / 'diagnostic-share.json').read_bytes())
        sys.exit(f'the file for 8Hats was already checked with this {step}; to change it, run reset and start again')
    text = None
    if step == 'zone' and value == 'host':      # the person confirms this computer's zone: it becomes an explicit --tz
        host = (flow._try_json(work / flow.PREVIEW_FILE) or {}).get('host_zone')
        if not host:
            sys.exit('zone host needs a preview: run next')
        step, text, value = 'zone_name', host, 'given'
        ans.pop('zone', None)
    elif step == 'zone' and value and value not in ('yes', 'skip', *OPTIONS['zone']):
        flow.resolve_tz(value)
        step, text, value = 'zone_name', value, 'given'
        ans.pop('zone', None)
    elif step in FREE_TEXT and (a.text_file or value == 'own'):
        if not a.text_file:
            sys.exit(f'{step} {value or ""} needs the person\'s words in a file: --text-file FILE')
        try:
            text = ' '.join(Path(a.text_file).read_text(encoding='utf-8').split())
        except (OSError, UnicodeDecodeError):
            sys.exit(f'cannot read {a.text_file} as UTF-8 text')
        if not text or len(text) > 200:
            sys.exit('the words must be between 1 and 200 characters')
        if step == 'zone_name':
            try:
                flow.resolve_tz(text)
            except SystemExit as e:
                sys.exit(f'{e} — ask the person again')
            value = 'given'
        else:
            value = 'own'
    elif (value == 'skip' and 'unknown' in OPTIONS.get(step, {})) or (step, value) == ('zone', 'yes'):
        value = 'unknown'
    elif value not in OPTIONS.get(step, {}):
        sys.exit(f'{step} takes ' + ', '.join(OPTIONS.get(step, {})))
    if step == 'zone' and value == 'unknown':
        ans.pop('zone_name', None)
    ans[step] = {'value': value, 'at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}
    if step == 'consent' and value == 'yes':
        ans[step]['analysis_preview'] = scope
    if step == 'offer' and value == 'yes':
        ans[step]['sha256'] = flow.previewed_digest_for_yes(out, getattr(a, 'preview', None))
    if step == 'offer' and value == 'no':
        for marker in (flow.SHARE_PREVIEW_FILE, flow.SHARE_PREVIEW_JSON, flow.SHARE_PREVIEW_NO_NAMES_JSON, flow.CHECKED_FILE,
                       flow.CHECK_RAN_FILE, flow.LINK_FILE, flow.LINK_RESULT_FILE):
            (out / marker).unlink(missing_ok=True)
    if text is not None:
        ans[step]['text'] = text
    if step == 'allow':                       # the yes holds for this one link only
        link = flow._try_json(out / flow.LINK_FILE)
        if not link:
            sys.exit('no link yet: run next')
        ans[step]['code'] = link.get('code')
    if step == 'upload_uncertain':
        unsure = flow._try_json(out / flow.UNCERTAIN_FILE)
        if not isinstance(unsure, dict):
            sys.exit('not asked: run next')
        ans[step]['for'] = unsure.get('at')
        if value == 'there':                  # they saw the file in Reports: that is the upload, confirmed by them
            flow._write_private(out / flow.UPLOADED_FILE, {'measurement': None, 'results_url': flow._app_base() + '/dashboard/diagnostics', 'route': 'key',
                                                           'confirmed_by': 'person', 'results_exact': False})
            flow.refresh_uploaded_report(out, work)
            (out / flow.UNCERTAIN_FILE).unlink(missing_ok=True)
            (out / flow.LINK_RESULT_FILE).unlink(missing_ok=True)
    if step == 'upload_problem':
        ans[step]['for'] = (flow._try_json(out / flow.LINK_RESULT_FILE) or {}).get('at')
        if value == 'retry':
            (out / flow.LINK_RESULT_FILE).unlink(missing_ok=True)
    out.mkdir(parents=True, exist_ok=True)
    if step == 'consent' and value == 'no':
        shutil.rmtree(work / 'units', ignore_errors=True)            # withdrawn: no message text stays behind
    if step == 'consent' and value == 'no':
        state = flow._try_json(work / 'state.json') or {}
        au_run.clean(work, out, state, ans, flow.ANSWERS_FILE)
        ans = {key: saved for key, saved in ans.items() if key not in (*au_run.RATING_STEPS, 'au_share_ratings')}
        au_run.withdraw(out, flow._try_json(out / 'diagnostic-package.json') or {})
    (out / flow.ANSWERS_FILE).write_text(json.dumps(ans, indent=1, ensure_ascii=False), encoding='utf-8')
    if value == 'no' and step in ('consent', 'offer', 'allow'):
        (out / flow.HANDOFF_FILE).unlink(missing_ok=True)
    write_next_steps(out)
    print(f'recorded: {step} = {value}. Now run next.')
    return 0


def _answer_run_report(work, out, value, preview_id):
    ans = answers(out)
    if value not in ('want', 'no', 'yes'):
        sys.exit('run_report_offer takes want, no or yes --preview PREVIEW_ID')
    record = {'value': value, 'at': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}
    if value == 'yes':
        data = run_report.document_bytes(out)
        previewed = flow._try_json(out / run_report.PREVIEW_FILE) or {}
        if not preview_id or data is None or preview_id != run_report.digest(data) or previewed.get('sha256') != preview_id:
            sys.exit('The problem report was not the one previewed. Nothing was sent. Run next and show the new preview.')
        record['sha256'] = preview_id
    if value != 'yes':
        for name in (run_report.PREVIEW_FILE, run_report.RESULT_FILE):
            (out / name).unlink(missing_ok=True)
    out.mkdir(parents=True, exist_ok=True)
    ans[run_report.ANSWER] = record
    flow._write_private(out / flow.ANSWERS_FILE, ans)
    print(f'recorded: {run_report.ANSWER} = {value}. Now run next.')
    return 0


RUN_FILES = {flow.RUN_OPTIONS, OPENING_FILE, flow.RUN_REPORT_FILE, flow.RUN_REPORT_FILE + '.tmp', 'preview.json', 'state.json', 'TASK.md', 'CLASSIFY.md',
             'practice-start.json', 'practice-answer.txt', 'practice.json'}
OUT_FILES = {flow.CROSS_CHECK_FILE, flow.CROSS_CHECK_OFFERED_FILE, flow.HANDOFF_FILE, flow.SHARE_PREVIEW_FILE, flow.SHARE_PREVIEW_JSON, flow.SHARE_PREVIEW_NO_NAMES_JSON, 'answers.json', 'report.html', 'diagnostic-package.json', 'diagnostic-share.json', 'opened.json', 'metric-own.txt',
             'share-check.json', 'share-checked.json', 'uploaded.json', 'link.json', 'link-result.json', 'key-route.json', 'upload-uncertain.json',
             flow.RAW_SKELETON_FILE, flow.BENCHMARK_DAILY_FILE, flow.DEVICE_AUTH_FILE, flow.REPLACE_FILE, flow.DEVICE_PUSH_KEY_FILE, flow.DEVICE_PUSH_KEY_LOCK, 'NEXT-STEPS.txt',
             *run_report.OUT_FILES}
BATCH_RE = re.compile(r'batch-\d{3}\.jsonl|calibration-[12]\.jsonl')
OWN = {'work': (flow.RUN_OPTIONS, OPENING_FILE, 'state.json', 'preview.json'), 'out': ('answers.json', 'diagnostic-package.json')}


def _belongs(rel, p, kind):
    """One file or folder of a run folder, by its place and name: anything else is not this run's."""
    parts = rel.parts
    if kind == 'out':
        return len(parts) == 1 and parts[0] in OUT_FILES and p.is_file()
    if len(parts) == 1:
        return (parts[0] in RUN_FILES and p.is_file()) or (parts[0] in ('units', 'labels') and p.is_dir())
    return len(parts) == 2 and p.is_file() and (BATCH_RE.fullmatch(parts[1]) is not None
                                                 or (parts[0] == 'labels' and parts[1] == 'LABELLER.txt'))


def _not_ours(raw, kind):
    """Why `reset` must not touch this folder, or None: a plain folder, reached through no link, holding nothing but this
    run's own files at any depth (code review P2 r1, r2)."""
    if not raw.exists() and not raw.is_symlink():
        return None
    if raw.resolve() != raw:
        return f'{raw} is reached through a link'
    if not raw.is_dir():
        return f'{raw} is not a folder'
    alien = sorted(str(p.relative_to(raw)) for p in raw.rglob('*') if p.is_symlink() or not _belongs(p.relative_to(raw), p, kind))
    if alien:
        return f'{raw} holds files that are not this run\'s ({", ".join(alien[:3])})'
    if any(raw.iterdir()) and not any((raw / f).is_file() for f in OWN[kind]):
        return f'{raw} is not a Checkup {"work" if kind == "work" else "results"} folder'
    return None


def cmd_reset(a):
    raw_work, raw_out = Path(os.path.abspath(a.work)), Path(os.path.abspath(a.out))     # normalised, links not followed
    work, out = raw_work.resolve(), raw_out.resolve()
    keep = out.parent / 'diagnostic-previous' / dt.datetime.now().strftime('%Y%m%d-%H%M%S')
    guard = [p for p in (flow.HERE, Path.home(), Path(work.anchor)) if p in (work, out)]
    nested = work == out or work in out.parents or out in work.parents or work in flow.HERE.parents or out in flow.HERE.parents
    why = _not_ours(raw_work, 'work') or _not_ours(raw_out, 'out') or (
        f'{work} and {out} overlap with each other or with the package folder' if nested or guard else None)
    if why:
        sys.exit(f'reset refused: {why}. Nothing was deleted.')
    if not a.yes:
        print(f'reset deletes {work} (this run\'s working files, message excerpts included) and moves {out} to {keep}. '
              'Run it again with --yes to do it.')
        return 1
    shown = flow._try_json(work / OPENING_FILE) if (work / OPENING_FILE).is_file() else None
    shutil.rmtree(work, ignore_errors=True)
    if shown is not None:          # T12: the person saw the opening in this run; starting over does not show it again
        work.mkdir(parents=True, exist_ok=True)
        flow._write_private(work / OPENING_FILE, dict(shown if isinstance(shown, dict) else {}, kept_by_reset=True))
    if out.exists():
        keep.parent.mkdir(parents=True, exist_ok=True)
        (out / flow.LINK_FILE).unlink(missing_ok=True)                # an unused one-time link is not kept
        (out / flow.DEVICE_AUTH_FILE).unlink(missing_ok=True)
        (out / flow.REPLACE_FILE).unlink(missing_ok=True)
        (out / flow.CROSS_CHECK_FILE).unlink(missing_ok=True)
        shutil.move(str(out), str(keep))
    print(f'deleted {work}' + (f'; the previous results are in {keep}' if keep.exists() else '') + '. Now run next.')
    return 0
