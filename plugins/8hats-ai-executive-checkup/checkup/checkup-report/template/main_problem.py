"""The one main problem of a Checkup, chosen from its counts. A port of the Cabinet's main-problem.ts, one to one: the same
thresholds, order and ties (standard CHECKUP-ADVICE-01 and 02). Both run the same shared cases, so change them together."""

# A tie goes to the cause that comes first in the work: what AI knew, what was asked, how it checked, then what came out.
CAUSES = (('wrong_context', 'facts'), ('misunderstood_goal', 'goal'), ('missing_verification', 'check'),
          ('hallucinated_fact', 'sources'), ('wrong_tone_format', 'style'), ('tool_or_env_error', 'setup'))
PATTERN = 2             # one case is never a pattern
MIN_REQUESTS = 20       # below twenty requests a single long one moves the share by more than five points
MIN_TASKS = 5           # «nothing to fix» needs more than a handful of tasks


def often(n, total):
    return n >= PATTERN and 4 * n >= total


def label_state(check, drift):
    """How far the labels of a run can be trusted. The same rule as activity_projection.label_state in the Checkup package
    and labelState in the Cabinet's main-problem.ts."""
    check = check if isinstance(check, dict) else {}
    if check.get('passed') is True:
        return 'less_certain' if drift else 'checked'
    of, labelled, agreed = (check.get(k) for k in ('control_messages', 'labelled', 'agreed'))
    counts = all(type(n) is int and n >= 0 for n in (of, labelled, agreed))
    return 'less_certain' if counts and of and labelled == of and 2 * agreed >= of else 'unusable'


def unusable_labels(a):
    """The caller names the state, or gives the check itself. Without either the labels are taken as checked by the caller."""
    return a.get('label_state') == 'unusable' or 'labelling_check' in a and label_state(a['labelling_check'], None) == 'unusable'


def partly_read(a):
    """Counts of tasks and requests may be wrong wherever the history, the activity, the jobs or the tasks were read in part,
    or only a sample of the messages got labels (ADV-24)."""
    v, tasks = a.get('agent_activity_v2') or {}, a.get('all_tasks_v1') or {}
    read, eligible = a.get('read'), a.get('eligible')
    if a.get('labelled_in_part') is True or read is not None and eligible is not None and read < eligible and not a.get('ex'):
        return True
    return bool(a.get('partial')) or 'partial' in (v.get('activity_coverage'), v.get('jobs_coverage'), tasks.get('coverage'))


def history_missing(a):
    """Part of the history, the activity, the jobs or the tasks was not read. For the words only: a sample of the messages
    alone is not missing history (the Cabinet's v2ReadInPart). The choice of the problem stays partly_read."""
    v, tasks = a.get('agent_activity_v2') or {}, a.get('all_tasks_v1') or {}
    jobs = v.get('jobs') or {}
    only_sample = (jobs.get('jobs_sampled') is True and jobs.get('unresolved_business_claims') == 0
                   and v.get('activity_coverage') != 'partial')
    return bool(a.get('partial') or v.get('activity_coverage') == 'partial'
                or v.get('jobs_coverage') == 'partial' and not only_sample
                or tasks.get('coverage') == 'partial' and (tasks.get('unresolved_claims') or not only_sample))


def sample_note(a):
    """That only a sample of the messages was read, with both counts when the input has them (the Cabinet's words). '' when
    nothing proves that fewer messages were labelled than exist. jobs_sampled is no proof: rejected labels set it too."""
    read, eligible = a.get('read'), a.get('eligible')
    if not a.get('ex') and read is not None and eligible is not None and 0 < read < eligible:
        return f'A sample of {read:,} of {eligible:,} messages in your chats was read.'
    return 'A sample of the messages in your chats was read.' if a.get('labelled_in_part') is True else ''


def sample_only(a):
    """The words may call the counts a sample: one was proven and no history is missing."""
    return bool(sample_note(a)) and not history_missing(a)


def problem(kind, n=None, total=None, own=0, tied=False, all_kinds=False):
    return dict(id=kind, reading=None if total is None else dict(n=n, total=total), own=own, tied=tied, all_kinds=all_kinds)


def taken_over(a):
    """(tasks the person took over, tasks in the work streams), or None without work streams."""
    rows = (a.get('au_work_slices') or {}).get('slices')
    return tuple(sum(row['took_over'][key] or 0 for row in rows) for key in ('n', 'd')) if rows else None


def finished_alone(a, tasks):
    """Tasks the person finished alone. The rows of the work streams count only when together they cover every task."""
    n, d = taken_over(a) or (0, 0)
    return n if d == tasks else 0


def rework_problem(a):
    back, profile = (a.get('sb') or {}).get('all'), a.get('au_rework_profile')
    if not back or not profile or not often(back['n'], back['d']):
        return None
    n, total = back['n'], back['d']
    kinds = total != a.get('biz')
    own = finished_alone(a, total)
    if own >= PATTERN and 2 * own >= n:
        return problem('rewrites', n, total, own=own, all_kinds=kinds)
    found = [profile['causes'][key]['count'] for key, _ in CAUSES]
    most = max(found)
    if most < PATTERN:
        return problem('mixed', n, total, all_kinds=kinds)
    return problem(CAUSES[found.index(most)][1], n, total, tied=found.count(most) > 1, all_kinds=kinds)


def unfinished_problem(a):
    """Tasks AI never reported finished; none when a completion belongs to no task."""
    tasks = a.get('all_tasks_v1')
    if not tasks or tasks['unresolved_claims']:
        return None
    total = tasks['checked_tasks']
    n = total - tasks['claimed_tasks']
    return problem('finish', n, total, all_kinds=total != a.get('biz')) if often(n, total) else None


def task_problem(a):
    """Both count tasks: the larger share leads. A tie goes to the work that already came back."""
    if partly_read(a):
        return None
    back, left = rework_problem(a), unfinished_problem(a)
    if not back or not left:
        return back or left
    b, u = back['reading'], left['reading']
    return left if u['n'] * b['total'] > b['n'] * u['total'] else back


def proof_problem(a, least):
    """Messages found without evidence are a fact also when only part of the history was read."""
    claims, proof = a.get('claims'), a.get('proof')
    if not claims or proof is None or not least <= proof <= claims:
        return None
    return problem('proof', proof, claims)


def stops_problem(a):
    requests = (a.get('pause') or {}).get(30)
    if not requests or partly_read(a) or requests['starts'] < MIN_REQUESTS or 5 * requests['long'] >= requests['starts']:
        return None
    return problem('stops', requests['long'], requests['starts'])


def evidence_clear(a):
    """«Done» messages were read for every kind of work the person has. A gap in engineering work names no problem, but it is
    no «nothing» either."""
    claims, proof, engineering = a.get('claims'), a.get('proof'), a.get('engineering_done')
    business = a.get('biz') == 0 or claims is not None and proof is not None and proof <= claims
    return business and (not a.get('eng') or engineering is not None and engineering['no_proof'] < PATTERN)


def nothing_found(a):
    """«Nothing to fix» only when every reading a problem can come from is there and was read in full."""
    back, tasks = (a.get('sb') or {}).get('all'), a.get('all_tasks_v1')
    measured = (back and a.get('au_rework_profile') and tasks and not tasks['unresolved_claims'] and evidence_clear(a)
                and (a.get('pause') or {}).get(30) and not partly_read(a))
    return problem('nothing' if measured and back['d'] >= MIN_TASKS else 'unknown')


def main_problem(a):
    if unusable_labels(a):
        return problem('unknown')
    return task_problem(a) or proof_problem(a, PATTERN) or stops_problem(a) or proof_problem(a, 1) or nothing_found(a)
