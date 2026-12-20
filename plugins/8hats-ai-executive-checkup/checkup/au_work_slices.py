"""Checkup Level 1 work-slice detection with local and anonymized share projections.

Detects work slices from session metadata (cwd, Paseo workspace, git repo basename,
and loaded skills). Emits two clean projections:
- local (schema: 'au-work-slices-local-1'): human-readable labels, anchors, and
  confirmable task list for local diagnostic-package.json only (never leaves the
  user's machine).
- share (schema: 'au-work-slices-1'): strictly anonymized ws_01..ws_10 matching
  au-work-slices-1.schema.json (Draft 2020-12, additionalProperties: false),
  containing zero paths, zero repo names, zero workspace names, zero skill names,
  and only closed enums (anchor_kind, domain), counts, share_pct, and rate triples
  (sent_back, no_proof, took_over).

Stdlib Python 3.9+ only; zero third-party dependencies.
"""
from collections import Counter
import datetime as dt
import hashlib
import math
import os
from pathlib import Path
import posixpath
import re
import stat

from au_domain import classify_domain

SCHEMA = 'au-work-slices-1'
LOCAL_SCHEMA = 'au-work-slices-local-1'
ANCHOR_KINDS = ('cwd_cluster', 'paseo_workspace', 'git_repo', 'skill', 'mixed')
DOMAINS = ('business', 'engineering', 'mixed', 'unknown')
MAX_NAMED_SLICES = 10
DEFAULT_WINDOW_DAYS = 14
MIN_WINDOW_DAYS = 1
MAX_WINDOW_DAYS = 366
GAP_ACTIVE_SEC = 600.0

_SLICE_ID_RE = re.compile(r'^ws_(?:0[1-9]|10)$')
_SHARE_TOP_KEYS = frozenset((
    'schema',
    'window_days',
    'total_sessions',
    'assigned_sessions',
    'unassigned_sessions',
    'slices',
))
_SHARE_SLICE_KEYS = frozenset((
    'slice_id',
    'anchor_kind',
    'domain',
    'sessions',
    'turns',
    'share_pct',
    'sent_back',
    'no_proof',
    'took_over',
))
_RATE_TRIPLE_KEYS = frozenset(('n', 'd', 'pct'))

_DOMAIN_KEYWORDS = {
    'engineering': frozenset((
        'ansible', 'api', 'app', 'backend', 'cd', 'ci', 'cli', 'cloud', 'code',
        'coding', 'compiler', 'deploy', 'deployment', 'dev', 'devops', 'docker',
        'engine', 'frontend', 'helm', 'incident', 'infra', 'infrastructure',
        'k8s', 'kubernetes', 'lib', 'mobile', 'monitor', 'monitoring', 'oncall',
        'ops', 'package', 'pipeline', 'pkg', 'plugin', 'prod', 'release', 'repo',
        'sdk', 'server', 'service', 'src', 'sre', 'terraform', 'test', 'tests',
        'ui', 'web', 'worker',
    )),
    'business': frozenset((
        'analysis', 'analytics', 'audit', 'benchmark', 'blog', 'competitor',
        'content', 'copy', 'counterparty', 'crm', 'deck', 'discovery', 'doc',
        'docs', 'documentation', 'dossier', 'draft', 'email', 'finance', 'guide',
        'handbook', 'lead', 'leads', 'market', 'marketing', 'memo', 'notes',
        'pitch', 'post', 'presentation', 'pricing', 'proposal', 'readme',
        'report', 'research', 'sales', 'slides', 'spec', 'strategy', 'study',
        'survey', 'tender', 'tenders', 'writing',
    )),
}

_TOKEN_SPLIT_RE = re.compile(r'[^a-z0-9]+')
_HOME_PATH_RE = re.compile(r'^(?:/(?:home|users)/[^/]+|[a-z]:/(?:users)/[^/]+|~)$', re.I)
_WIN_DRIVE_RE = re.compile(r'^([a-zA-Z]):/(.*)$')


def _finite_nonneg(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def _nonneg_int(value):
    return type(value) is int and value >= 0


def _opt_pct(value):
    if value is None:
        return True
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 0.0 <= value <= 100.0


def _pct(n, d):
    if d <= 0:
        return None
    return round(min(100.0, max(0.0, n * 100.0 / d)), 1)


def _rate_triple(n, d):
    return {'n': int(n), 'd': int(d), 'pct': _pct(n, d)}


def _norm_path_text(raw):
    if not isinstance(raw, str):
        return ''
    text = raw.strip().replace('\\', '/')
    while len(text) > 1 and text.endswith('/'):
        text = text[:-1]
    return text


def _path_basename(raw):
    text = _norm_path_text(raw)
    if not text or text in ('/', '.', '~'):
        return ''
    if _HOME_PATH_RE.fullmatch(text):
        return ''
    parts = [p for p in text.split('/') if p and p != '.']
    return parts[-1] if parts else ''


def _canonical_path_id(raw):
    """Return a canonical normalized path identity for local slice keying."""
    text = _norm_path_text(raw)
    if not text:
        return ''
    m = _WIN_DRIVE_RE.match(text)
    if m:
        drive = m.group(1).lower()
        norm = posixpath.normpath('/' + m.group(2))
        return f'{drive}:{norm}'.lower()
    if text.startswith('/'):
        norm = posixpath.normpath(text)
        while norm.startswith('//'):
            norm = norm[1:]
        return norm
    return posixpath.normpath(text)


def _path_is_symlink_free_dir(path_obj):
    """Verify path_obj is an existing directory with zero symlink components from root down."""
    parts = path_obj.parts
    if not parts or '..' in parts:
        return False
    if path_obj.is_absolute():
        acc = Path(parts[0])
        tail = parts[1:]
    else:
        acc = Path('.')
        tail = parts
    try:
        st = os.lstat(acc)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return False
        for part in tail:
            if part in ('', '.'):
                continue
            acc = acc / part
            st = os.lstat(acc)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return False
    except OSError:
        return False
    return True


def _git_repo_from_disk(cwd):
    """Safely find (canonical_repo_root, repo_basename) without traversing any symlinked component."""
    if not isinstance(cwd, str) or not cwd.strip():
        return '', ''
    current = Path(cwd.strip())
    if not _path_is_symlink_free_dir(current):
        return '', ''
    for _ in range(12):
        try:
            st = os.lstat(current)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                return '', ''
            git_marker = current / '.git'
            try:
                gst = os.lstat(git_marker)
            except FileNotFoundError:
                gst = None
            if gst is not None:
                if stat.S_ISLNK(gst.st_mode):
                    return '', ''
                if stat.S_ISDIR(gst.st_mode) or stat.S_ISREG(gst.st_mode):
                    name = current.name
                    if name and name not in ('/', '.', '..'):
                        return _canonical_path_id(str(current)), name
                    return '', ''
        except OSError:
            return '', ''
        parent = current.parent
        if parent == current:
            break
        try:
            pst = os.lstat(parent)
            if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
                return '', ''
        except OSError:
            return '', ''
        current = parent
    return '', ''


def _git_repo_basename_from_disk(cwd):
    """Safely find git repo basename for an existing local directory without following symlinks."""
    _, name = _git_repo_from_disk(cwd)
    return name


def _extract_skills(session):
    """Return Counter of skill names loaded in the session."""
    found = Counter()
    for source in (session.get('skills'), (session.get('setup_counter') or {}).get('skills')):
        if isinstance(source, dict):
            for k, v in source.items():
                if isinstance(k, str) and k.strip():
                    count = int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 1
                    found[k.strip()] += count
        elif isinstance(source, (list, tuple, set)):
            for item in source:
                if isinstance(item, str) and item.strip():
                    found[item.strip()] += 1
    return found


def _session_cwd(session):
    meta = (session.get('setup_counter') or {}).get('meta') or {}
    for candidate in (session.get('cwd'), meta.get('cwd'), session.get('workdir'), meta.get('workdir')):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return ''


def _session_workspace_info(session):
    meta = (session.get('setup_counter') or {}).get('meta') or {}
    for candidate in (
        session.get('paseo_workspace'),
        session.get('workspace'),
        meta.get('paseo_workspace'),
        meta.get('workspace'),
    ):
        if isinstance(candidate, str) and candidate.strip():
            text = candidate.strip()
            if '/' in text or '\\' in text:
                label = _path_basename(text) or text
                return _canonical_path_id(text), label
            return text.lower(), text
    return '', ''


def _session_workspace(session):
    _, label = _session_workspace_info(session)
    return label


def _session_git_repo_info(session, cwd):
    meta = (session.get('setup_counter') or {}).get('meta') or {}
    for candidate in (
        session.get('git_repo'),
        session.get('repo'),
        meta.get('git_repo'),
        meta.get('repo'),
    ):
        if isinstance(candidate, str) and candidate.strip():
            text = candidate.strip()
            if text.endswith('.git'):
                text = text[:-4]
            if ('/' in text or '\\' in text) and '://' not in text:
                label = _path_basename(text) or text
                return _canonical_path_id(text), label
            label = _path_basename(text) if ('/' in text or '\\' in text) else text
            return text.lower(), (label or text)
    if cwd:
        disk_root, disk_name = _git_repo_from_disk(cwd)
        if disk_name:
            return disk_root, disk_name
    return '', ''


def _session_git_repo(session, cwd):
    _, label = _session_git_repo_info(session, cwd)
    return label


def _parse_ts(val):
    if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val):
        return float(val)
    if isinstance(val, dt.datetime):
        return val.timestamp()
    if isinstance(val, str) and val.strip():
        try:
            text = val.strip()
            if text.endswith('Z'):
                text = text[:-1] + '+00:00'
            return dt.datetime.fromisoformat(text).timestamp()
        except ValueError:
            return None
    return None


def _session_active_minutes(session):
    if _finite_nonneg(session.get('active_minutes')):
        return float(session['active_minutes'])
    events = session.get('events') or ()
    total_sec = 0.0
    last_agent = None
    for ev in events:
        if not isinstance(ev, (tuple, list)) or len(ev) < 2:
            continue
        stamp = _parse_ts(ev[0])
        role = ev[1]
        if stamp is None:
            continue
        if role == 'agent':
            if last_agent is not None:
                delta = stamp - last_agent
                if 0.0 < delta <= GAP_ACTIVE_SEC:
                    total_sec += delta
            last_agent = stamp
    return round(total_sec / 60.0, 2)


def _session_turns(session):
    if _nonneg_int(session.get('turns')):
        return session['turns']
    events = session.get('events') or ()
    if events:
        person = sum(1 for ev in events if isinstance(ev, (tuple, list)) and len(ev) >= 2 and ev[1] == 'person')
        if person:
            return person
    counter_turns = (session.get('setup_counter') or {}).get('turns') or ()
    return len(counter_turns)


def _slice_attribution(session):
    """Determine canonical slice key, human-readable label, and schema anchor_kind."""
    cwd = _session_cwd(session)
    workspace_id, workspace = _session_workspace_info(session)
    git_repo_id, git_repo = _session_git_repo_info(session, cwd)
    skills = _extract_skills(session)
    explicit_ak = session.get('anchor_kind')

    if workspace_id:
        label = workspace
        anchor_kind = 'paseo_workspace'
        key = ('paseo_workspace', workspace_id)
    elif git_repo_id:
        label = git_repo
        anchor_kind = 'git_repo'
        key = ('git_repo', git_repo_id)
    else:
        cwd_base = _path_basename(cwd)
        if cwd_base:
            label = cwd_base
            anchor_kind = 'cwd_cluster'
            key = ('cwd_cluster', _canonical_path_id(cwd))
        elif skills:
            top_skill = sorted(skills.items(), key=lambda kv: (-kv[1], kv[0].lower()))[0][0]
            label = top_skill
            anchor_kind = 'skill'
            key = ('skill', top_skill.lower())
        else:
            label = 'Unassigned'
            anchor_kind = None
            key = None

    if anchor_kind is not None and explicit_ak == 'mixed':
        anchor_kind = 'mixed'

    return {
        'key': key,
        'label': label,
        'anchor_kind': anchor_kind,
        'cwd': cwd,
        'workspace': workspace,
        'git_repo': git_repo,
        'skills': sorted(skills.keys()),
    }


def _tokens_from_strings(*values):
    tokens = []
    for val in values:
        if isinstance(val, str) and val:
            tokens.extend(t for t in _TOKEN_SPLIT_RE.split(val.lower()) if t)
    return tokens


def _domain_votes_for_session(session, attr, session_labels):
    """Collect domain votes across business/engineering for one session."""
    votes = Counter()
    explicit_domain = session.get('domain')
    if explicit_domain == 'engineering':
        votes['engineering'] += 4
    elif explicit_domain == 'business':
        votes['business'] += 4
    elif explicit_domain == 'mixed':
        votes['engineering'] += 2
        votes['business'] += 2

    explicit_kind = session.get('work_kind') or session.get('slice_kind')
    if explicit_kind in ('code', 'ops'):
        votes['engineering'] += 3
    elif explicit_kind in ('docs', 'research'):
        votes['business'] += 3
    elif explicit_kind == 'mixed':
        votes['engineering'] += 2
        votes['business'] += 2

    if session_labels:
        inferred = classify_domain(session_labels)
        if inferred == 'engineering':
            votes['engineering'] += 4
        elif inferred == 'business':
            votes['business'] += 4
        elif inferred == 'mixed':
            votes['engineering'] += 2
            votes['business'] += 2

    counter = session.get('setup_counter') or {}
    misc = counter.get('misc') or {}
    if misc.get('commit') or misc.get('test'):
        votes['engineering'] += 3
    if _finite_nonneg(counter.get('added')) and counter.get('added', 0) > 0:
        votes['engineering'] += 2
    if _finite_nonneg(counter.get('removed')) and counter.get('removed', 0) > 0:
        votes['engineering'] += 2

    calls = counter.get('structural_calls') or ()
    edit_code = edit_doc = 0
    for item in calls:
        if not isinstance(item, (tuple, list)) or len(item) < 2:
            continue
        pair = item[1]
        if not isinstance(pair, (tuple, list)) or len(pair) < 2:
            continue
        artifact = pair[1]
        if artifact == 'coding':
            edit_code += 1
        elif artifact == 'non_coding':
            edit_doc += 1
        elif artifact == 'mixed':
            edit_code += 1
            edit_doc += 1
    if edit_code:
        votes['engineering'] += 3
    if edit_doc:
        votes['business'] += 3

    meta_tokens = _tokens_from_strings(attr['label'], attr['git_repo'], attr['workspace'], *attr['skills'])
    for tok in meta_tokens:
        for dom, kw_set in _DOMAIN_KEYWORDS.items():
            if tok in kw_set:
                votes[dom] += 1

    return votes


def _resolve_domain(votes, bucket_labels):
    """Map domain evidence to a closed DOMAINS value (business|engineering|mixed|unknown)."""
    if bucket_labels:
        inferred = classify_domain(bucket_labels)
        if inferred in ('business', 'engineering', 'mixed'):
            return inferred
    eng = votes.get('engineering', 0)
    biz = votes.get('business', 0)
    total = eng + biz
    if total <= 0:
        return 'unknown'
    if eng > 0 and biz == 0:
        return 'engineering'
    if biz > 0 and eng == 0:
        return 'business'
    if eng / total >= 0.75:
        return 'engineering'
    if biz / total >= 0.75:
        return 'business'
    return 'mixed'


def _extract_session_rate_pair(session, key):
    nested = session.get(key)
    if isinstance(nested, dict):
        n = nested.get('n', 0)
        d = nested.get('d', 0)
    else:
        n = session.get(f'{key}_n', 0)
        d = session.get(f'{key}_d', 0)
    if _nonneg_int(n) and _nonneg_int(d) and n <= d:
        return n, d
    return 0, 0


def _session_quality_counts(session, session_items, labels):
    """Compute (sent_back_n, sent_back_d, no_proof_n, no_proof_d, took_over_n, took_over_d) for one session."""
    if session_items and labels:
        tasks = []
        cur_task = None
        done_claims = 0
        no_proof_claims = 0

        for item in session_items:
            if not isinstance(item, dict):
                continue
            lab = labels.get(item.get('id'))
            if not isinstance(lab, dict):
                continue
            if not item.get('person'):
                if lab.get('claims_done') is True:
                    done_claims += 1
                    if lab.get('proof') == 'none':
                        no_proof_claims += 1
                continue
            if lab.get('author', 'person') != 'person':
                continue
            if cur_task is None or lab.get('kind') == 'new_task':
                cur_task = []
                tasks.append(cur_task)
            cur_task.append(lab)
            if lab.get('claims_done') is True:
                done_claims += 1
                if lab.get('proof') == 'none':
                    no_proof_claims += 1

        if tasks or done_claims:
            sb_n = sum(1 for t in tasks if any(x.get('kind') == 'sent_back' for x in t))
            to_n = sum(1 for t in tasks if any(x.get('kind') == 'took_over' for x in t))
            t_d = len(tasks)
            return sb_n, t_d, no_proof_claims, done_claims, to_n, t_d

    sb_n, sb_d = _extract_session_rate_pair(session, 'sent_back')
    np_n, np_d = _extract_session_rate_pair(session, 'no_proof')
    to_n, to_d = _extract_session_rate_pair(session, 'took_over')
    return sb_n, sb_d, np_n, np_d, to_n, to_d


def _extract_tasks_by_session(sessions, tasks=None, items=None, labels=None):
    """Build confirmable local task entries indexed by session index."""
    by_session = {i: [] for i in range(len(sessions))}

    if tasks is not None:
        for idx, t in enumerate(tasks):
            if not isinstance(t, dict):
                continue
            si = t.get('session_index', t.get('session', 0))
            if not isinstance(si, int) or si not in by_session:
                continue
            by_session[si].append({
                'task_id': str(t.get('task_id') or t.get('id') or f'task_{idx + 1}'),
                'session_index': si,
                'title': str(t.get('title') or t.get('brief') or '').strip()[:120],
                'confirmed': bool(t.get('confirmed', False)),
                'domain': t.get('domain') if t.get('domain') in DOMAINS else 'unknown',
            })
        return by_session

    embedded_found = False
    for si, sess in enumerate(sessions):
        sess_tasks = sess.get('tasks')
        if isinstance(sess_tasks, list) and sess_tasks:
            embedded_found = True
            for ti, t in enumerate(sess_tasks):
                if isinstance(t, dict):
                    by_session[si].append({
                        'task_id': str(t.get('task_id') or t.get('id') or f's{si}_t{ti + 1}'),
                        'session_index': si,
                        'title': str(t.get('title') or t.get('brief') or '').strip()[:120],
                        'confirmed': bool(t.get('confirmed', False)),
                        'domain': t.get('domain') if t.get('domain') in DOMAINS else 'unknown',
                    })
    if embedded_found:
        return by_session

    if items and labels:
        cur_si = None
        task_num = 0
        for item in items:
            if not isinstance(item, dict) or not item.get('person'):
                continue
            lab = labels.get(item.get('id'))
            if not isinstance(lab, dict):
                continue
            if lab.get('author', 'person') != 'person':
                continue
            si = item.get('session')
            if not isinstance(si, int) or si not in by_session:
                continue
            if cur_si != si or lab.get('kind') == 'new_task' or not by_session[si]:
                task_num += 1
                cur_si = si
                title = ' '.join(str(item.get('person', '')).split())[:120]
                dom = lab.get('domain') if lab.get('domain') in DOMAINS else (
                    'engineering' if lab.get('work') == 'code' else ('business' if lab.get('work') == 'text' else 'unknown')
                )
                by_session[si].append({
                    'task_id': f's{si}_t{task_num}',
                    'session_index': si,
                    'title': title,
                    'confirmed': False,
                    'domain': dom,
                })
    return by_session


def _items_and_labels_by_session(items, labels):
    items_out = {}
    labels_out = {}
    if not items:
        return items_out, labels_out
    for item in items:
        if not isinstance(item, dict):
            continue
        si = item.get('session')
        if type(si) is int:
            items_out.setdefault(si, []).append(item)
            if labels:
                lab = labels.get(item.get('id'))
                if isinstance(lab, dict) and item.get('person') and lab.get('author', 'person') == 'person':
                    labels_out.setdefault(si, []).append(lab)
    return items_out, labels_out


def _deterministic_tie_hash(key):
    if isinstance(key, tuple):
        raw = '\x00'.join(str(part) for part in key)
    else:
        raw = str(key)
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def detect_work_slices(sessions, *, tasks=None, items=None, labels=None, window_days=DEFAULT_WINDOW_DAYS):
    """Detect work slices and return {'local': ..., 'share': ...} projections."""
    if type(window_days) is not int or not (MIN_WINDOW_DAYS <= window_days <= MAX_WINDOW_DAYS):
        raise ValueError(f'window_days must be an int in {MIN_WINDOW_DAYS}..{MAX_WINDOW_DAYS}')

    sessions = list(sessions or ())
    tasks_by_sess = _extract_tasks_by_session(sessions, tasks=tasks, items=items, labels=labels)
    items_by_sess, labels_by_sess = _items_and_labels_by_session(items, labels)

    buckets = {}
    total_sessions = 0
    total_turns = 0
    total_tasks = 0
    total_active_minutes = 0.0

    for si, sess in enumerate(sessions):
        if not isinstance(sess, dict):
            continue
        total_sessions += 1
        turns = _session_turns(sess)
        active_min = _session_active_minutes(sess)
        sess_tasks = tasks_by_sess.get(si, ())
        total_turns += turns
        total_tasks += len(sess_tasks)
        total_active_minutes += active_min

        attr = _slice_attribution(sess)
        key = attr['key']
        if key is None:
            continue

        bucket = buckets.get(key)
        if bucket is None:
            bucket = {
                'key': key,
                'label': attr['label'],
                'anchor_kinds': set(),
                'cwd_samples': set(),
                'repo_names': set(),
                'workspace_names': set(),
                'skills': set(),
                'sessions': 0,
                'turns': 0,
                'active_minutes': 0.0,
                'tasks': [],
                'labels': [],
                'votes': Counter(),
                'sent_back_n': 0,
                'sent_back_d': 0,
                'no_proof_n': 0,
                'no_proof_d': 0,
                'took_over_n': 0,
                'took_over_d': 0,
            }
            buckets[key] = bucket

        bucket['anchor_kinds'].add(attr['anchor_kind'])
        bucket['sessions'] += 1
        bucket['turns'] += turns
        bucket['active_minutes'] += active_min
        if attr['cwd']:
            bucket['cwd_samples'].add(attr['cwd'])
        if attr['git_repo']:
            bucket['repo_names'].add(attr['git_repo'])
        if attr['workspace']:
            bucket['workspace_names'].add(attr['workspace'])
        bucket['skills'].update(attr['skills'])
        bucket['tasks'].extend(sess_tasks)
        sess_labels = labels_by_sess.get(si, ())
        bucket['labels'].extend(sess_labels)
        bucket['votes'].update(_domain_votes_for_session(sess, attr, sess_labels))

        sb_n, sb_d, np_n, np_d, to_n, to_d = _session_quality_counts(sess, items_by_sess.get(si, ()), labels)
        bucket['sent_back_n'] += sb_n
        bucket['sent_back_d'] += sb_d
        bucket['no_proof_n'] += np_n
        bucket['no_proof_d'] += np_d
        bucket['took_over_n'] += to_n
        bucket['took_over_d'] += to_d

    ordered = sorted(
        buckets.values(),
        key=lambda b: (
            -round(b['active_minutes'], 2),
            -b['sessions'],
            -len(b['tasks']),
            -b['turns'],
            _deterministic_tie_hash(b['key']),
        ),
    )

    total_active_minutes = round(total_active_minutes, 2)
    local_slices = []
    share_slices = []

    for idx, b in enumerate(ordered):
        active_min = round(b['active_minutes'], 2)
        ak_set = b['anchor_kinds']
        anchor_kind = next(iter(ak_set)) if len(ak_set) == 1 else 'mixed'
        domain = _resolve_domain(b['votes'], b['labels'])
        share_pct = _pct(b['sessions'], total_sessions)
        sent_back = _rate_triple(b['sent_back_n'], b['sent_back_d'])
        no_proof = _rate_triple(b['no_proof_n'], b['no_proof_d'])
        took_over = _rate_triple(b['took_over_n'], b['took_over_d'])
        is_named = idx < MAX_NAMED_SLICES
        slice_id = f'ws_{idx + 1:02d}' if is_named else None

        local_slices.append({
            'slice_id': slice_id,
            'label': b['label'],
            'anchor_kind': anchor_kind,
            'domain': domain,
            'anchors': {
                'paths': sorted(b['cwd_samples']),
                'paseo_workspaces': sorted(b['workspace_names']),
                'skills': sorted(b['skills']),
            },
            'cwd_samples': sorted(b['cwd_samples']),
            'repo_names': sorted(b['repo_names']),
            'workspace_names': sorted(b['workspace_names']),
            'skills': sorted(b['skills']),
            'sessions': b['sessions'],
            'turns': b['turns'],
            'share_pct': share_pct,
            'sent_back': sent_back,
            'no_proof': no_proof,
            'took_over': took_over,
            'task_count': len(b['tasks']),
            'tasks': b['tasks'],
            'active_minutes': active_min,
        })

        if is_named:
            share_slices.append({
                'slice_id': slice_id,
                'anchor_kind': anchor_kind,
                'domain': domain,
                'sessions': b['sessions'],
                'turns': b['turns'],
                'share_pct': share_pct,
                'sent_back': sent_back,
                'no_proof': no_proof,
                'took_over': took_over,
            })

    assigned_sessions = sum(s['sessions'] for s in share_slices)
    unassigned_sessions = total_sessions - assigned_sessions

    local_doc = {
        'schema': LOCAL_SCHEMA,
        'window_days': window_days,
        'total_sessions': total_sessions,
        'assigned_sessions': assigned_sessions,
        'unassigned_sessions': unassigned_sessions,
        'total_turns': total_turns,
        'total_tasks': total_tasks,
        'total_active_minutes': total_active_minutes,
        'slices': local_slices,
    }
    share_doc = {
        'schema': SCHEMA,
        'window_days': window_days,
        'total_sessions': total_sessions,
        'assigned_sessions': assigned_sessions,
        'unassigned_sessions': unassigned_sessions,
        'slices': share_slices,
    }
    return {'local': local_doc, 'share': share_doc}


def _valid_rate_triple(triple):
    if not isinstance(triple, dict) or set(triple.keys()) != _RATE_TRIPLE_KEYS:
        return False
    if not (_nonneg_int(triple['n']) and _nonneg_int(triple['d'])):
        return False
    if triple['n'] > triple['d']:
        return False
    if not _opt_pct(triple['pct']):
        return False
    return True


def valid_share(doc):
    """Strictly validate an anonymized au-work-slices-1 document against the canonical schema."""
    if not isinstance(doc, dict) or set(doc.keys()) != _SHARE_TOP_KEYS:
        return False
    if doc['schema'] != SCHEMA:
        return False
    wd = doc['window_days']
    if type(wd) is not int or not (MIN_WINDOW_DAYS <= wd <= MAX_WINDOW_DAYS):
        return False
    for key in ('total_sessions', 'assigned_sessions', 'unassigned_sessions'):
        if not _nonneg_int(doc[key]):
            return False
    if doc['assigned_sessions'] + doc['unassigned_sessions'] != doc['total_sessions']:
        return False

    slices = doc['slices']
    if not isinstance(slices, list) or len(slices) > MAX_NAMED_SLICES:
        return False

    seen_ids = set()
    slice_sessions = 0
    for idx, row in enumerate(slices):
        if not isinstance(row, dict) or set(row.keys()) != _SHARE_SLICE_KEYS:
            return False
        sid = row['slice_id']
        if not isinstance(sid, str) or not _SLICE_ID_RE.fullmatch(sid) or sid in seen_ids:
            return False
        if sid != f'ws_{idx + 1:02d}':
            return False
        seen_ids.add(sid)
        if row['anchor_kind'] not in ANCHOR_KINDS:
            return False
        if row['domain'] not in DOMAINS:
            return False
        if not (_nonneg_int(row['sessions']) and _nonneg_int(row['turns'])):
            return False
        if not _opt_pct(row['share_pct']):
            return False
        for rate_key in ('sent_back', 'no_proof', 'took_over'):
            if not _valid_rate_triple(row[rate_key]):
                return False
        slice_sessions += row['sessions']

    if slice_sessions != doc['assigned_sessions']:
        return False
    return True
