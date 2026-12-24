"""Kimi Code CLI history (checkup-kimi-1): discovery and one normalised stream per session.

Two stores, both written by Kimi's own CLI, whether it runs in a terminal or under Paseo over ACP:
- Kimi Code (current): $KIMI_CODE_HOME, default ~/.kimi-code; sessions/<workspace>/<session>/agents/main/wire.jsonl.
  Flat records {"type": ..., "time": <epoch ms>, ...} after a {"type": "metadata", "protocol_version": ...} header.
- Kimi CLI (legacy): $KIMI_SHARE_DIR, default ~/.kimi; sessions/<md5 of the folder>/<session>/wire.jsonl and
  imported_sessions/<session>/wire.jsonl. Lines {"timestamp": <epoch s>, "message": {"type": ..., "payload": {...}}}.

One authoritative stream per event:
- Only the main agent's wire.jsonl of a session is read. Sub-agent wires (agents/<id>/ other than main, subagents/<id>/)
  are child sessions: never the person's, never counted again. The parent's SubagentEvent copies are skipped too.
- Paseo's own timeline of an ACP session is a mirror: it is never read as a session (only paseo_author reads Paseo,
  for who typed a message).
- In Kimi Code the person's input is the turn.prompt/turn.steer record. The role-user copy in context.append_message is
  used only when a file has no turn records (older protocol). Streaming loop events (context.append_loop_event) repeat
  content that context.append_message carries and are skipped.
- The same session found in both stores (an import or migration) is read once: the Kimi Code copy wins (diagnose dedups
  on the session id and the event signature).

Unsupported or partial history is never zero: a session folder with no readable main wire (only context.jsonl, which has
no timestamps, or files this version does not know) is reported through `errors`, and a wire whose records this version
cannot parse raises UnsupportedKimiHistory. Nothing here reads credentials, config.toml, logs or user-history files.
No model is ever inferred from a file name or a folder; the wire records carry none.
"""
import datetime as dt
import errno
import os
from pathlib import Path

UTC = dt.timezone.utc
CODE, LEGACY = 'kimi-code', 'kimi-cli'


class UnsupportedKimiHistory(OSError):
    """A Kimi history file this version cannot read: reported as partial or unreadable history, never as zero."""

    def __init__(self, path, why):
        super().__init__(errno.EINVAL, why, str(path))


def roots(home, environ=None):
    """(store, root) in reading order: the current Kimi Code store first, then the legacy Kimi CLI store."""
    environ = os.environ if environ is None else environ
    home = Path(home)
    code, share = environ.get('KIMI_CODE_HOME'), environ.get('KIMI_SHARE_DIR')
    return ((CODE, Path(code).expanduser() if code else home / '.kimi-code'),
            (LEGACY, Path(share).expanduser() if share else home / '.kimi'))


def _owned(path):
    return not hasattr(os, 'getuid') or path.lstat().st_uid == os.getuid()


class LinkedWire(str):
    """Carry the linked root through discovery, including the reader's tail probe."""

    def __new__(cls, path, root):
        wire = super().__new__(cls, path)
        wire.root = root
        return wire

    def open_checked(self):
        import stat
        path = Path(self)
        for item in [self.root, *reversed(_way(path, self.root))]:
            if item.is_symlink() or not _owned(item):
                raise PermissionError(errno.EACCES, 'Unsafe linked Kimi store', str(item))
        # Pin each directory while descending. Recheck the actual descriptors before reading.
        parts = [self.root, *path.relative_to(self.root).parts]
        parent = None
        try:
            for i, part in enumerate(parts):
                last = i == len(parts) - 1
                flags = os.O_RDONLY | os.O_NOFOLLOW | (os.O_NONBLOCK if last else os.O_DIRECTORY)
                fd = os.open(part, flags, dir_fd=parent)
                if parent is not None:
                    os.close(parent)
                parent = fd
                info = os.fstat(fd)
                if info.st_uid != os.getuid() or last and not stat.S_ISREG(info.st_mode):
                    raise PermissionError(errno.EACCES, 'Unsafe linked Kimi store', self)
            stream = os.fdopen(parent, 'rb')
            parent = None
            return stream
        finally:
            if parent is not None:
                os.close(parent)


def _dirs(folder, failed, linked=False):
    from history_sources import excluded
    if excluded(folder):
        return []
    try:
        if linked and not _owned(folder):
            raise PermissionError(errno.EACCES, 'Foreign Kimi folder', str(folder))
        with os.scandir(folder) as entries:
            out = []
            for entry in entries:
                try:
                    if not entry.name.startswith('.') and not entry.is_symlink() and entry.is_dir(follow_symlinks=False):
                        if linked and not _owned(Path(entry.path)):
                            raise PermissionError(errno.EACCES, 'Foreign Kimi folder', entry.path)
                        out.append(Path(entry.path))
                except OSError as error:
                    failed(error)
            return sorted(out)
    except OSError as error:
        failed(error)
        return []


def _way(path, session):
    """The file and every folder between it and its session folder."""
    return [path, *path.parents][:len(path.relative_to(session).parts)]


def _regular(path, session, linked=False):
    """A file with no link on the way to it."""
    from history_sources import link
    try:
        return all(not link(p) and (not linked or _owned(p)) for p in reversed(_way(path, session))) and path.is_file()
    except OSError:
        return False


def _has_files(folder):
    from history_sources import excluded
    try:
        return not excluded(folder) and any(not entry.name.startswith('.') for entry in os.scandir(folder))
    except OSError:
        return False


def _linked_store(root, home):
    """The real folder of a store that is itself a link: only a folder of the same user inside the home folder, else None."""
    try:
        real, base = root.resolve(strict=True), Path(home).resolve(strict=True)
        mine = hasattr(os, 'getuid') and os.open in os.supports_dir_fd and _owned(real)
        return real if mine and real.is_dir() and base in real.parents else None
    except (OSError, RuntimeError):
        return None


def log_files(home, errors=None, environ=None):
    """Main-agent wire files of every Kimi session, current store first. A session folder with files but no readable main
    wire is an error (unsupported or partial), not an absent session. Denied access is an error, not absence."""
    files = []

    def failed(error):
        if errors is not None and not isinstance(error, FileNotFoundError):
            errors.append(getattr(error, 'filename', None) or str(error))

    def unsupported(folder):
        if errors is not None:
            errors.append(str(folder))

    import history_sources
    doc = history_sources.CURRENT.get()
    stores = roots(home, environ)
    if doc is not None:
        selected = history_sources.selected('kimi')
        stores = {(r['store'], Path(r['root'])): None for r in doc['rows']
                  if r['provider'] == 'kimi' and Path(r['path']) in selected}
    for store, root in stores:
        trees = [root / name for name in (('sessions',) if store == CODE else ('sessions', 'imported_sessions'))]
        linked = history_sources.link(root)
        if linked:
            real = _linked_store(root, home)
            # One link, the store itself. A tree inside it that is a link again, or that the person did not confirm, stays closed.
            trees = [] if real is None else [tree for name in trees if not history_sources.link(tree := real / name.name)
                                             and (doc is None or tree in selected)]
        elif doc is not None and store == LEGACY:
            trees = [tree for tree in trees if tree in selected]
        if store == CODE:
            for workspace in [w for tree in trees for w in _dirs(tree, failed, linked)]:
                for session in _dirs(workspace, failed, linked):
                    wire = session / 'agents' / 'main' / 'wire.jsonl'
                    if any(map(history_sources.excluded, _way(wire, session))):
                        continue                       # left out by the person: neither read nor an error
                    if _regular(wire, session, linked):
                        files.append(LinkedWire(wire, real) if linked else str(wire))
                    elif _has_files(session):
                        unsupported(session)
        else:
            folders = []
            for tree in trees:
                found = _dirs(tree, failed, linked)
                folders += found if tree.name == 'imported_sessions' else [s for w in found for s in _dirs(w, failed, linked)]
            for session in folders:
                wire = session / 'wire.jsonl'
                if _regular(wire, session, linked):
                    files.append(LinkedWire(wire, real) if linked else str(wire))
                elif _has_files(session):
                    unsupported(session)            # e.g. only context.jsonl: no timestamps, so no measurement
    return files


def session_id(path):
    """The session folder name (in memory only, for one-to-one matching across the two stores)."""
    p = Path(path)
    return (p.parents[2] if p.parent.name == 'main' and p.parent.parent.name == 'agents' else p.parent).name


def _stamp(value, unit):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        seconds = value / 1000 if unit == 'ms' else float(value)
        if not 946684800 <= seconds < 4102444800:          # 2000-01-01 .. 2100-01-01: anything else is not a wall clock
            return None
        return dt.datetime.fromtimestamp(seconds, UTC)
    except (OverflowError, OSError, ValueError):
        return None


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        content = [content]
    if isinstance(content, list):
        return '\n'.join(p['text'] for p in content if isinstance(p, dict) and p.get('type') in (None, 'text')
                         and isinstance(p.get('text'), str))
    return ''


def _int(v):
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) < 1e15 and v >= 0 else 0


# Token usage: (input, output, cache read, cache write). Legacy TokenUsage names are confirmed from source; the current
# store's TokenUsage lives outside the package read, so both spellings are accepted and an unknown shape stays None.
_USAGE_KEYS = (('input_other', 'inputOther', 'input_tokens', 'inputTokens', 'input'),
               ('output', 'output_tokens', 'outputTokens'),
               ('input_cache_read', 'inputCacheRead', 'cache_read_input_tokens', 'cacheReadTokens', 'cachedTokens'),
               ('input_cache_creation', 'inputCacheCreation', 'cache_creation_input_tokens', 'cacheWriteTokens'))


def usage(value):
    if not isinstance(value, dict):
        return None
    parts = [next((_int(value[k]) for k in keys if k in value), None) for keys in _USAGE_KEYS]
    if all(p is None for p in parts):
        return None
    return tuple(p or 0 for p in parts)


def _call(raw, index, owner):
    if not isinstance(raw, dict):
        return None
    fn = raw.get('function') if isinstance(raw.get('function'), dict) else {}
    name = raw.get('name') if isinstance(raw.get('name'), str) else fn.get('name') if isinstance(fn.get('name'), str) else ''
    cid = raw.get('id') if isinstance(raw.get('id'), str) and raw.get('id') else f'{owner}:{index}'
    args = raw.get('arguments', raw.get('args', fn.get('arguments')))
    return {'id': cid, 'name': name, 'args': args if isinstance(args, dict) else {}}


# Kimi Code origin kinds the CLI itself treats as visible user input (wire/human.ts).
def _visible(origin):
    if not isinstance(origin, dict) or not isinstance(origin.get('kind'), str):
        return None                                           # unknown: decided by text (relays) and Paseo
    kind = origin['kind']
    return (kind == 'user' or (kind in ('skill_activation', 'plugin_command') and origin.get('trigger') == 'user-slash')
            or (kind == 'shell_command' and origin.get('phase') == 'input'))


# Event types this version recognises. An event of any other type is «unknown»: a file with events but none recognised is
# unsupported, and recognised events beside unknown ones make the session partial, never empty.
LEGACY_TYPES = frozenset(('TurnBegin', 'TurnEnd', 'SteerInput', 'StepBegin', 'StepRetry', 'StepInterrupted', 'ContentPart',
                          'ToolCall', 'ToolCallPart', 'ToolResult', 'StatusUpdate', 'CompactionBegin', 'CompactionEnd',
                          'ApprovalRequest', 'ApprovalResponse', 'SubagentEvent'))
CODE_TYPES = frozenset(('turn.prompt', 'turn.steer', 'turn.cancel', 'context.apply_compaction', 'context.append_message',
                        'context.append_loop_event'))
CODE_QUIET = frozenset(('agent', 'config', 'tool', 'tools', 'plan', 'session'))   # event families (before the first dot) with no activity


def records(lines):
    """Parsed lines → normalised records, in file order:
    {'kind': 'input', 'time', 'text', 'visible': True|False|None}
    {'kind': 'reply', 'time', 'id', 'text', 'calls': [...], 'usage': tuple|None}
    {'kind': 'result', 'time', 'call': id, 'error': bool}
    {'kind': 'retry'|'interrupt'|'compaction', 'time'}
    plus format facts in the last item {'kind': 'format', 'store_format': CODE|LEGACY|None, 'known': n, 'unknown': n,
    'lines': n} where lines counts event lines (the metadata header excluded) and known only recognised event types."""
    out, fmt, known, unknown, total, turn_records = [], None, 0, 0, 0, False
    fallback_users = []
    replies = {}
    for d in lines:
        if not isinstance(d, dict):
            continue
        if d.get('type') == 'metadata':
            continue
        total += 1
        env = d.get('message')
        if isinstance(env, dict) and isinstance(env.get('type'), str) and 'timestamp' in d:     # legacy Kimi CLI
            fmt = fmt or LEGACY
            if env['type'] not in LEGACY_TYPES:
                unknown += 1
                continue
            known += 1
            t, kind, p = _stamp(d.get('timestamp'), 's'), env['type'], env.get('payload')
            p = p if isinstance(p, dict) else {}
            if t is None:
                unknown += 1
                continue
            if kind in ('TurnBegin', 'SteerInput'):
                out.append({'kind': 'input', 'time': t, 'text': _text(p.get('user_input')), 'visible': None})
            elif kind == 'StepBegin':
                out.append({'kind': 'reply', 'time': t, 'id': None, 'text': '', 'calls': [], 'usage': None})
            elif kind == 'ContentPart' and out and out[-1]['kind'] == 'reply' and p.get('type') == 'text':
                out[-1]['text'] += p.get('text') if isinstance(p.get('text'), str) else ''
            elif kind == 'ToolCall' and out and out[-1]['kind'] == 'reply':
                c = _call(p, len(out[-1]['calls']), len(out))
                if c:
                    out[-1]['calls'].append(c)
            elif kind == 'StatusUpdate':
                u = usage(p.get('token_usage'))
                last = next((r for r in reversed(out) if r['kind'] == 'reply'), None)
                if u and last is not None and last['usage'] is None:
                    last['usage'] = u
            elif kind == 'ToolResult':
                rv = p.get('return_value') if isinstance(p.get('return_value'), dict) else {}
                if isinstance(p.get('tool_call_id'), str):
                    out.append({'kind': 'result', 'time': t, 'call': p['tool_call_id'], 'error': rv.get('is_error') is True})
            elif kind == 'StepRetry':
                out.append({'kind': 'retry', 'time': t})
            elif kind == 'StepInterrupted':
                out.append({'kind': 'interrupt', 'time': t})
            elif kind == 'CompactionBegin':
                out.append({'kind': 'compaction', 'time': t})
            # SubagentEvent: a copy of the child's own wire (read nowhere); the other events carry no activity.
            continue
        kind = d.get('type')
        if not isinstance(kind, str) or 'time' not in d:
            unknown += 1
            continue
        kind = kind[len('human.'):] if kind.startswith('human.') else kind
        fmt = fmt or CODE
        if kind not in CODE_TYPES and kind.split('.', 1)[0] not in CODE_QUIET:
            unknown += 1
            continue
        known += 1
        t = _stamp(d.get('time'), 'ms')
        if t is None:
            unknown += 1
            continue
        if kind in ('turn.prompt', 'turn.steer'):
            turn_records = True
            out.append({'kind': 'input', 'time': t, 'text': _text(d.get('input')), 'visible': _visible(d.get('origin'))})
        elif kind == 'turn.cancel':
            out.append({'kind': 'interrupt', 'time': t})
        elif kind == 'context.apply_compaction':
            out.append({'kind': 'compaction', 'time': t})
        elif kind == 'context.append_message':
            m = d.get('message') if isinstance(d.get('message'), dict) else {}
            if m.get('partial'):
                continue                                        # a streaming partial: the final message follows
            role = m.get('role')
            if role == 'assistant':
                mid = m.get('id') if isinstance(m.get('id'), str) and m.get('id') else None
                tools = m.get('toolCalls') or []
                if not isinstance(tools, list):
                    unknown += 1
                    tools = []
                calls = [c for c in (_call(x, i, len(out)) for i, x in enumerate(tools)) if c]
                row = {'kind': 'reply', 'time': t, 'id': mid, 'text': _text(m.get('content')), 'calls': calls,
                       'usage': usage(m.get('usage'))}
                if mid and mid in replies:                       # the same message written again (retry, repair): once
                    out[replies[mid]].update({k: row[k] for k in ('text', 'calls', 'usage')})
                    continue
                if mid:
                    replies[mid] = len(out)
                out.append(row)
            elif role == 'tool' and isinstance(m.get('toolCallId'), str):
                out.append({'kind': 'result', 'time': t, 'call': m['toolCallId'], 'error': m.get('isError') is True})
            elif role == 'user':
                fallback_users.append({'kind': 'input', 'time': t, 'text': _text(m.get('content')),
                                       'visible': _visible(m.get('origin'))})
        # context.append_loop_event (a streaming mirror), agent.* lifecycle, config, tools, plans: no activity of their own.
    if not turn_records and fallback_users:
        out = sorted(out + fallback_users, key=lambda r: r['time'])
    out.append({'kind': 'format', 'store_format': fmt, 'known': known, 'unknown': unknown, 'lines': total})
    return out
