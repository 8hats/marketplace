"""Checkup Level 1 rework profile telemetry (au-rework-profile-1).

Computes closed-schema rework diagnostics from sessions, classifier units, and
labels matching au-rework-profile-1.schema.json (Draft 2020-12,
additionalProperties: false):
- causes: 6 closed rework_cause enums (wrong_context, wrong_tone_format,
  missing_verification, hallucinated_fact, misunderstood_goal,
  tool_or_env_error) with count and share_pct (0..100 or null).
- loop_depth: task counts and share_pct across d0 (0 rework turns), d1 (1),
  d2 (2), and d3plus (3+).

Also provides compute_rework_diagnostics() for optional local-only extended
diagnostics (matrix, completion_funnel, context_decay, instruction_skill_coverage)
under schema 'au-rework-diagnostics-local-1'.

Stdlib Python 3.9+ only; zero third-party dependencies.
"""
from collections import Counter, defaultdict
import math

from au_domain import classify_domain
from diagnose import REWORK_CAUSES
import registry_loader
import setup_profile

SCHEMA = 'au-rework-profile-1'
LOCAL_DIAGNOSTICS_SCHEMA = 'au-rework-diagnostics-local-1'
REWORK_KINDS = frozenset(('sent_back', 'took_over'))
_ABSENT_REWORK_CAUSES = frozenset(('', 'n/a', 'none'))
VERIFIED_PROOFS = frozenset(('test', 'file', 'link', 'output'))
LOOP_DEPTH_BUCKETS = ('d0', 'd1', 'd2', 'd3plus')
DECAY_BUCKETS = ('early', 'mid', 'late')

_TOP_KEYS = frozenset((
    'schema',
    'total_sent_back',
    'classified_sent_back',
    'unclassified_sent_back',
    'causes',
    'loop_depth',
))
_CAUSE_COUNT_KEYS = frozenset(('count', 'share_pct'))
_DEPTH_BUCKET_KEYS = frozenset(('tasks', 'share_pct'))

HARNESS_SLUGS = frozenset((
    'claude', 'codex', 'antigravity', 'gemini', 'kimi', 'cursor',
    'opencode', 'openclaw', 'hermes', 'grokbot', 'paseo', 'other',
))
_HARNESS_ALIASES = {
    'claude-code': 'claude',
    'claude_code': 'claude',
    'codex-cli': 'codex',
    'gemini-cli': 'gemini',
    'kimi-code': 'kimi',
}
DOMAINS = frozenset(('business', 'engineering', 'mixed', 'unknown'))
WORK_TYPES = frozenset(('code', 'text', 'mixed', 'other', 'unknown'))

_COARSE_MODEL_PREFIXES = (
    ('claude-opus', 'claude-opus'),
    ('claude-sonnet', 'claude-sonnet'),
    ('claude-haiku', 'claude-haiku'),
    ('claude-fable', 'claude-fable'),
    ('claude-mythos', 'claude-mythos'),
    ('claude', 'claude'),
    ('gpt-6', 'gpt-6'),
    ('gpt-5', 'gpt-5'),
    ('gpt-4', 'gpt-4'),
    ('o4', 'o4'),
    ('o3', 'o3'),
    ('o1', 'o1'),
    ('codex', 'codex'),
    ('gemini', 'gemini'),
    ('grok', 'grok'),
    ('kimi', 'kimi'),
    ('k3', 'kimi'),
    ('k2', 'kimi'),
    ('deepseek', 'deepseek'),
    ('minimax', 'minimax'),
    ('qwen', 'qwen'),
    ('llama', 'llama'),
    ('mistral', 'mistral'),
    ('glm', 'glm'),
)
_PRIVATE_MARKERS = frozenset((
    'acme', 'corp', 'internal', 'private', 'custom', 'tenant', 'client',
    'company', 'staging', 'prod', 'sandbox', 'local', 'secret', 'token',
))


def _nonneg_int(val):
    return type(val) is int and val >= 0


def _opt_pct(val):
    if val is None:
        return True
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and 0.0 <= val <= 100.0


def _pct(n, d):
    if d <= 0:
        return None
    return round(min(100.0, max(0.0, n * 100.0 / d)), 1)


def _rate(num, den):
    if den <= 0:
        return None
    return round(num / den, 4)


def _delta(a, b):
    if a is None or b is None:
        return None
    return round(a - b, 4)


def _closed_model_families():
    allow = registry_loader.allowlist()
    fams = set(allow.get('public_model_families') or ())
    fams.update(v for _, v in _COARSE_MODEL_PREFIXES)
    fams.update(('other', 'unknown'))
    return frozenset(fams)


def _norm_harness(raw):
    if not isinstance(raw, str) or not raw.strip():
        return 'other'
    slug = raw.strip().lower()
    slug = _HARNESS_ALIASES.get(slug, slug)
    return slug if slug in HARNESS_SLUGS else 'other'


def _norm_model_family(raw):
    if not isinstance(raw, str) or not raw.strip():
        return 'unknown'
    tok = raw.strip().lower()
    if any(ch in tok for ch in ('/', '\\', '@', ' ', '\t', '\n')):
        return 'other'
    parts = [p for p in tok.replace('_', '-').replace(':', '-').split('-') if p]
    if any(p in _PRIVATE_MARKERS for p in parts):
        return 'other'
    exact = setup_profile.family(tok)
    if exact and exact != 'other':
        return exact
    for prefix, fam in _COARSE_MODEL_PREFIXES:
        if tok == prefix or tok.startswith(prefix + '-') or tok.startswith(prefix + '.'):
            return fam
    return 'other'


def _session_model_family(session):
    explicit = session.get('model_family')
    if isinstance(explicit, str) and explicit.strip():
        fam = _norm_model_family(explicit)
        if fam != 'unknown':
            return fam
    direct = session.get('model')
    if isinstance(direct, str) and direct.strip():
        return _norm_model_family(direct)
    turns = (session.get('setup_counter') or {}).get('turns') or ()
    counts = Counter()
    for row in turns:
        if isinstance(row, dict) and isinstance(row.get('model'), str) and row['model'].strip():
            counts[row['model'].strip()] += 1
    if counts:
        dominant = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        return _norm_model_family(dominant)
    return 'unknown'


def _session_has_instruction_file(session):
    for key in ('has_instruction_file', 'has_instructions'):
        if isinstance(session.get(key), bool):
            return session[key]
    if session.get('instruction_files'):
        return True
    counter = session.get('setup_counter') or {}
    delivery = counter.get('delivery') or {}
    if delivery.get('instructions_recorded') is True or delivery.get('kit_block_seen') is True:
        return True
    meta = counter.get('meta') or {}
    if meta.get('instructions') or meta.get('instruction_files'):
        return True
    return False


def _session_has_loaded_skill(session):
    for key in ('has_loaded_skill', 'has_skill'):
        if isinstance(session.get(key), bool):
            return session[key]
    skills = session.get('skills')
    if isinstance(skills, dict) and any(v for v in skills.values()):
        return True
    if isinstance(skills, (list, tuple, set)) and len(skills) > 0:
        return True
    counter = session.get('setup_counter') or {}
    c_skills = counter.get('skills')
    if isinstance(c_skills, dict) and any(v for v in c_skills.values()):
        return True
    delivery = counter.get('delivery') or {}
    if delivery.get('kit_skill_loaded') is True:
        return True
    return False


def _session_error_events(session):
    flagged_turns = set()
    raw = session.get('turn_errors')
    if isinstance(raw, (list, tuple, set)):
        for x in raw:
            if type(x) is int and x >= 1:
                flagged_turns.add(x)
    return flagged_turns


def _task_work_type(task_labels):
    works = {lab.get('work') for lab in task_labels if isinstance(lab, dict) and lab.get('work') in ('code', 'text', 'other')}
    if not works:
        return 'unknown'
    if 'code' in works and 'text' in works:
        return 'mixed'
    if 'code' in works:
        return 'code'
    if 'text' in works:
        return 'text'
    return 'other'


def _task_domain(task_labels, task_work_type):
    inferred = classify_domain(task_labels, task_kind=task_work_type if task_work_type in ('code', 'text') else None)
    if inferred in DOMAINS:
        return inferred
    return 'unknown'


def _decay_bucket(turn_index_1based):
    if turn_index_1based <= 5:
        return 'early'
    if turn_index_1based <= 15:
        return 'mid'
    return 'late'


def _norm_rework_cause(raw):
    """Return canonical rework_cause or None when absent/inapplicable (None, '', 'n/a', 'none')."""
    if raw is None or not isinstance(raw, str):
        return None
    val = raw.strip()
    if val.lower() in _ABSENT_REWORK_CAUSES:
        return None
    return val if val in REWORK_CAUSES else None


def _depth_bucket(rework_turns):
    if rework_turns <= 0:
        return 'd0'
    if rework_turns == 1:
        return 'd1'
    if rework_turns == 2:
        return 'd2'
    return 'd3plus'


def compute_rework_profile(sessions, items, labels):
    """Compute the canonical closed-schema au-rework-profile-1 share aggregate."""
    sessions = list(sessions or ())
    items = list(items or ())
    labels = dict(labels or {})

    items_by_session = defaultdict(list)
    for item in items:
        if not isinstance(item, dict):
            continue
        si = item.get('session')
        if type(si) is int and 0 <= si < len(sessions):
            items_by_session[si].append(item)

    cause_counts = {c: 0 for c in REWORK_CAUSES}
    total_sent_back = 0
    classified_sent_back = 0
    unclassified_sent_back = 0
    depth_counts = {b: 0 for b in LOOP_DEPTH_BUCKETS}

    for si in range(len(sessions)):
        sess = sessions[si]
        if not isinstance(sess, dict):
            continue
        session_tasks = []
        cur_task = None

        for item in items_by_session.get(si, ()):
            if not item.get('person'):
                continue
            lab = labels.get(item.get('id'))
            if not isinstance(lab, dict):
                continue
            if lab.get('author', 'person') != 'person':
                continue

            kind = lab.get('kind')
            if cur_task is None or kind == 'new_task':
                cur_task = {'rework_turns': 0}
                session_tasks.append(cur_task)

            if kind in REWORK_KINDS:
                total_sent_back += 1
                cur_task['rework_turns'] += 1
                cause = _norm_rework_cause(lab.get('rework_cause'))
                if cause is not None:
                    cause_counts[cause] += 1
                    classified_sent_back += 1
                else:
                    unclassified_sent_back += 1

        for task in session_tasks:
            depth_counts[_depth_bucket(task['rework_turns'])] += 1

    causes_out = {
        c: {
            'count': cause_counts[c],
            'share_pct': _pct(cause_counts[c], classified_sent_back),
        }
        for c in REWORK_CAUSES
    }

    total_tasks = sum(depth_counts.values())
    loop_depth_out = {
        b: {
            'tasks': depth_counts[b],
            'share_pct': _pct(depth_counts[b], total_tasks),
        }
        for b in LOOP_DEPTH_BUCKETS
    }

    return {
        'schema': SCHEMA,
        'total_sent_back': total_sent_back,
        'classified_sent_back': classified_sent_back,
        'unclassified_sent_back': unclassified_sent_back,
        'causes': causes_out,
        'loop_depth': loop_depth_out,
    }


def compute_rework_diagnostics(sessions, items, labels):
    """Compute extended local-only rework diagnostics (matrix, funnel, decay, coverage).

    This output is strictly local-only and must not be merged into the closed
    au-rework-profile-1 share payload.
    """
    sessions = list(sessions or ())
    items = list(items or ())
    labels = dict(labels or {})

    items_by_session = defaultdict(list)
    for item in items:
        if not isinstance(item, dict):
            continue
        si = item.get('session')
        if type(si) is int and 0 <= si < len(sessions):
            items_by_session[si].append(item)

    decay_stats = {
        b: {'turns': 0, 'labelled_turns': 0, 'rework_turns': 0, 'error_turns': 0, 'retry_turns': 0}
        for b in DECAY_BUCKETS
    }
    matrix_acc = defaultdict(lambda: {
        'sessions': set(),
        'tasks': 0,
        'rework_tasks': 0,
        'done_claims': 0,
        'no_proof_claims': 0,
    })

    funnel_started = 0
    funnel_claimed_done = 0
    funnel_verified = 0
    funnel_accepted_clean = 0

    total_sessions = len(sessions)
    with_instr_sessions = 0
    with_skill_sessions = 0
    with_either_sessions = 0
    cov_tasks = {'covered': [0, 0], 'uncovered': [0, 0]}
    instr_tasks = {'yes': [0, 0], 'no': [0, 0]}
    skill_tasks = {'yes': [0, 0], 'no': [0, 0]}

    for si, sess in enumerate(sessions):
        if not isinstance(sess, dict):
            continue
        harness = _norm_harness(sess.get('provider') or sess.get('harness'))
        model_family = _session_model_family(sess)
        has_instr = _session_has_instruction_file(sess)
        has_skill = _session_has_loaded_skill(sess)
        covered = has_instr or has_skill

        if has_instr:
            with_instr_sessions += 1
        if has_skill:
            with_skill_sessions += 1
        if covered:
            with_either_sessions += 1

        sess_items = items_by_session.get(si, ())
        err_turn_indices = _session_error_events(sess)
        session_tasks = []
        cur_task = None
        person_turn_idx = 0
        prev_was_rework = False

        for item in sess_items:
            uid = item.get('id')
            lab = labels.get(uid)
            is_person_item = bool(item.get('person'))

            if not is_person_item:
                if isinstance(lab, dict) and lab.get('claims_done') is True and cur_task is not None:
                    cur_task['claims'].append(lab.get('proof', 'none'))
                continue

            if isinstance(lab, dict) and lab.get('author', 'person') != 'person':
                continue

            person_turn_idx += 1
            bucket = _decay_bucket(person_turn_idx)
            decay_stats[bucket]['turns'] += 1
            is_err_turn = person_turn_idx in err_turn_indices

            if not isinstance(lab, dict):
                if is_err_turn:
                    decay_stats[bucket]['error_turns'] += 1
                prev_was_rework = False
                continue

            decay_stats[bucket]['labelled_turns'] += 1
            kind = lab.get('kind')
            if cur_task is None or kind == 'new_task':
                prev_was_rework = False
                cur_task = {'labels': [], 'claims': []}
                session_tasks.append(cur_task)

            cur_task['labels'].append(lab)
            if lab.get('claims_done') is True:
                cur_task['claims'].append(lab.get('proof', 'none'))

            if kind in REWORK_KINDS:
                cause = _norm_rework_cause(lab.get('rework_cause'))
                decay_stats[bucket]['rework_turns'] += 1
                if prev_was_rework or sum(1 for x in cur_task['labels'][:-1] if x.get('kind') in REWORK_KINDS) > 0:
                    decay_stats[bucket]['retry_turns'] += 1
                if cause == 'tool_or_env_error' or is_err_turn:
                    decay_stats[bucket]['error_turns'] += 1
                prev_was_rework = True
            else:
                if is_err_turn:
                    decay_stats[bucket]['error_turns'] += 1
                prev_was_rework = False

        if not session_tasks:
            cell = matrix_acc[(harness, model_family, 'unknown', 'unknown')]
            cell['sessions'].add(si)
            continue

        for task in session_tasks:
            t_labels = task['labels']
            t_claims = task['claims']
            t_work = _task_work_type(t_labels)
            t_domain = _task_domain(t_labels, t_work)

            has_rework = any(x.get('kind') in REWORK_KINDS for x in t_labels)
            has_accept = any(x.get('kind') == 'accept' for x in t_labels)
            claimed_done = len(t_claims) > 0
            verified = any(p in VERIFIED_PROOFS for p in t_claims)
            no_proof_cnt = sum(1 for p in t_claims if p == 'none')

            funnel_started += 1
            if claimed_done:
                funnel_claimed_done += 1
                if verified:
                    funnel_verified += 1
                    if has_accept and not has_rework:
                        funnel_accepted_clean += 1

            cell = matrix_acc[(harness, model_family, t_domain, t_work)]
            cell['sessions'].add(si)
            cell['tasks'] += 1
            if has_rework:
                cell['rework_tasks'] += 1
            cell['done_claims'] += len(t_claims)
            cell['no_proof_claims'] += no_proof_cnt

            cov_key = 'covered' if covered else 'uncovered'
            cov_tasks[cov_key][1] += 1
            cov_tasks[cov_key][0] += int(has_rework)

            i_key = 'yes' if has_instr else 'no'
            instr_tasks[i_key][1] += 1
            instr_tasks[i_key][0] += int(has_rework)

            s_key = 'yes' if has_skill else 'no'
            skill_tasks[s_key][1] += 1
            skill_tasks[s_key][0] += int(has_rework)

    matrix_rows = []
    for key in sorted(matrix_acc.keys()):
        harness, model_family, domain, work_type = key
        c = matrix_acc[key]
        matrix_rows.append({
            'harness': harness,
            'model_family': model_family,
            'domain': domain,
            'work_type': work_type,
            'sessions': len(c['sessions']),
            'tasks': c['tasks'],
            'rework_tasks': c['rework_tasks'],
            'rework_rate': _rate(c['rework_tasks'], c['tasks']),
            'done_claims': c['done_claims'],
            'no_proof_claims': c['no_proof_claims'],
            'no_proof_rate': _rate(c['no_proof_claims'], c['done_claims']),
        })

    completion_funnel = {
        'started': funnel_started,
        'agent_claimed_done': funnel_claimed_done,
        'verified_with_proof': funnel_verified,
        'accepted_without_rework': funnel_accepted_clean,
        'rates': {
            'claimed_done_of_started': _rate(funnel_claimed_done, funnel_started),
            'verified_of_claimed': _rate(funnel_verified, funnel_claimed_done),
            'accepted_clean_of_verified': _rate(funnel_accepted_clean, funnel_verified),
            'accepted_clean_of_started': _rate(funnel_accepted_clean, funnel_started),
        },
    }

    decay_out = {}
    for b in DECAY_BUCKETS:
        st = decay_stats[b]
        denom_err = st['turns'] if st['turns'] > 0 else st['labelled_turns']
        decay_out[b] = {
            'turns': st['turns'],
            'labelled_turns': st['labelled_turns'],
            'rework_turns': st['rework_turns'],
            'rework_rate': _rate(st['rework_turns'], st['labelled_turns']),
            'error_turns': st['error_turns'],
            'error_rate': _rate(st['error_turns'], denom_err),
            'retry_turns': st['retry_turns'],
            'retry_rate': _rate(st['retry_turns'], st['labelled_turns']),
        }
    decay_out['late_minus_early_rework_delta'] = _delta(
        decay_out['late']['rework_rate'],
        decay_out['early']['rework_rate'],
    )

    cov_rw = _rate(cov_tasks['covered'][0], cov_tasks['covered'][1])
    uncov_rw = _rate(cov_tasks['uncovered'][0], cov_tasks['uncovered'][1])
    instr_rw = _rate(instr_tasks['yes'][0], instr_tasks['yes'][1])
    no_instr_rw = _rate(instr_tasks['no'][0], instr_tasks['no'][1])
    skill_rw = _rate(skill_tasks['yes'][0], skill_tasks['yes'][1])
    no_skill_rw = _rate(skill_tasks['no'][0], skill_tasks['no'][1])

    return {
        'schema': LOCAL_DIAGNOSTICS_SCHEMA,
        'profile': compute_rework_profile(sessions, items, labels),
        'matrix': matrix_rows,
        'completion_funnel': completion_funnel,
        'context_decay': decay_out,
        'instruction_skill_coverage': {
            'total_sessions': total_sessions,
            'with_instruction_file': with_instr_sessions,
            'with_loaded_skill': with_skill_sessions,
            'with_either': with_either_sessions,
            'without_either': total_sessions - with_either_sessions,
            'instruction_file_share': _rate(with_instr_sessions, total_sessions),
            'loaded_skill_share': _rate(with_skill_sessions, total_sessions),
            'covered_share': _rate(with_either_sessions, total_sessions),
            'covered_rework_rate': cov_rw,
            'uncovered_rework_rate': uncov_rw,
            'rework_rate_delta': _delta(cov_rw, uncov_rw),
            'instruction_rework_rate': instr_rw,
            'no_instruction_rework_rate': no_instr_rw,
            'instruction_rework_delta': _delta(instr_rw, no_instr_rw),
            'skill_rework_rate': skill_rw,
            'no_skill_rework_rate': no_skill_rw,
            'skill_rework_delta': _delta(skill_rw, no_skill_rw),
        },
    }


def valid_profile(doc):
    """Strictly validate an au-rework-profile-1 document against the canonical schema."""
    if not isinstance(doc, dict) or set(doc.keys()) != _TOP_KEYS:
        return False
    if doc['schema'] != SCHEMA:
        return False
    for key in ('total_sent_back', 'classified_sent_back', 'unclassified_sent_back'):
        if not _nonneg_int(doc[key]):
            return False
    if doc['classified_sent_back'] + doc['unclassified_sent_back'] != doc['total_sent_back']:
        return False

    causes = doc['causes']
    if not isinstance(causes, dict) or set(causes.keys()) != set(REWORK_CAUSES):
        return False
    classified_sum = 0
    for cause in REWORK_CAUSES:
        entry = causes[cause]
        if not isinstance(entry, dict) or set(entry.keys()) != _CAUSE_COUNT_KEYS:
            return False
        if not _nonneg_int(entry['count']) or not _opt_pct(entry['share_pct']):
            return False
        classified_sum += entry['count']
    if classified_sum != doc['classified_sent_back']:
        return False

    loop_depth = doc['loop_depth']
    if not isinstance(loop_depth, dict) or set(loop_depth.keys()) != set(LOOP_DEPTH_BUCKETS):
        return False
    for bucket in LOOP_DEPTH_BUCKETS:
        entry = loop_depth[bucket]
        if not isinstance(entry, dict) or set(entry.keys()) != _DEPTH_BUCKET_KEYS:
            return False
        if not _nonneg_int(entry['tasks']) or not _opt_pct(entry['share_pct']):
            return False

    return True
