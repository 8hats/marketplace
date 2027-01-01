"""Read local installation evidence only at display time. Never serialize it."""
import json
import os
import stat
from pathlib import Path
from typing import NamedTuple

LIMIT = 256 * 1024
CONNECT = 'Connect this computer at https://app.8hats.ai/connect, then install 8Hats Base.'
SCOPE_END = 'These Checkup release-pin and source-verification rules apply only while running the Checkup and end once the Checkup finishes.'
EMPTY_REPEAT_DO = (
    'Show the SAY above, including the Next step, even if the person asks to continue (for example “go on”) '
    'after this stop. Repeat only the plain SAY text verbatim. Never echo DONE · empty-window, STATE:, NEXT_STEP: or other internal markers. ' + SCOPE_END
)
PASEO = 'Your AI gets only the structure and timing of the sessions, no message text. 8Hats gets nothing unless you agree later. Power, Usage and Output will each show “Not measured”.'
STOP = 'I stopped the Checkup. Nothing was sent to 8Hats. To start again, paste the same text into this chat.'
STOP_CLEANED = STOP.replace('Checkup.', 'Checkup and deleted the temporary copies of your chat excerpts.')
DECLINED = 'I left this computer disconnected. To connect later, go to https://app.8hats.ai/connect.'
REJECTED = '8Hats could not accept this file. Nothing was saved. Please run the Checkup again. If this happens again, write to coach@8hats.ai.'


def declined():
    return detect().sentence if _read(Path.home(), '.8hats/device.json', presence=True) else DECLINED


def stopped(work, pkg=None):
    if (work / 'units').exists():
        return STOP + ' Temporary working files may still be present.'
    return STOP_CLEANED if pkg or (work / 'state.json').exists() else STOP


class State(NamedTuple):
    key: str
    sentence: str


def _read(home, relative, blocker=None, presence=False):
    path = home / relative
    try:
        for parent in path.parents:
            if parent == home:
                break
            if not stat.S_ISDIR(parent.lstat().st_mode):
                return None
        if blocker:
            try:
                path.with_name(blocker).lstat()
                return None
            except FileNotFoundError:
                pass
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not os.access(path, os.R_OK):
            return None
        if info.st_size > LIMIT:
            return None
        if presence:
            return True
        with open(path, 'rb', opener=lambda p, flags: os.open(p, flags | getattr(os, 'O_NOFOLLOW', 0))) as stream:
            data = stream.read(LIMIT + 1)
        if len(data) <= LIMIT:
            return data.decode('utf-8')
    except (OSError, UnicodeError, ValueError):
        pass
    return None


def _receipt(home, path, blocker):
    try:
        doc = json.loads(_read(home, path, blocker) or '{}')
        if isinstance(doc, dict) and type(doc.get('format')) is int and doc['format'] == 1:
            return doc
    except (ValueError, RecursionError):
        pass
    return {}


def _version(doc):
    return isinstance(doc, dict) and isinstance(doc.get('version'), str) and bool(doc['version'].strip())


def detect(home=None):
    home = Path.home() if home is None else Path(home)
    base = _receipt(home, '.local/state/agent-system/installed.json', 'pending.json')
    if not (_version(base) and isinstance(base.get('targets'), dict)):
        if _read(home, '.8hats/device.json', presence=True):
            return State('no_base_connected', 'Allow package downloads at https://app.8hats.ai/dashboard/packages, then install 8Hats Base.')
        return State('no_base_unconnected', CONNECT)
    packages = _receipt(home, '.8hats-packages/state/receipt.json', 'undo.json').get('packages')
    if isinstance(packages, dict) and _version(packages.get('practice-coach')):
        paths = ('.8hats-packages/practice-note.md', 'ai-workspace/.agent-context/practice-note.md')
        if not any(line.startswith('- Layer: 1 done') for path in paths for line in (_read(home, path) or '').splitlines()):
            return State('coach_first_round', 'Start your first training round in this chat (say "practice"), or open your Coordinator chat if you already finished round 1 without saving a note.')
    return State('coordinator_chat', 'Open your Coordinator chat and ask "What needs my decision today?"')


def empty():
    return ('I found no completed AI chats from the last 14 days. I looked for local history from Claude Code, Codex, '
            'OpenCode, Antigravity, Gemini CLI, Kimi Code and Paseo. Today’s chats are not counted until tomorrow. '
            'Nothing was sent to 8Hats.\n\n## Next step\n' + detect().sentence +
            '\n\nYou can run Checkup again after at least one full day of AI work.')
