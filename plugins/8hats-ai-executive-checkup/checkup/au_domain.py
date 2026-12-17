"""Local task intent and aggregate work-mix metrics."""

SCHEMA = 'au-domain-slices-1'
DOMAINS = ('business', 'engineering')
_WORK_DOMAINS = {'text': 'business', 'non_coding': 'business', 'code': 'engineering', 'coding': 'engineering'}
# Typed evidence from the task's own successful actions (setup_profile.target_kind / command_signals).
_EVIDENCE_DOMAINS = {'coding': 'engineering', 'non_coding': 'business', 'mixed': 'mixed'}


def classify_domain(labels, task_kind=None, *, evidence=None):
    """Classify one task from what it produced, never from the words of its brief.

    evidence is the artifact kind of the task's successful actions alone: a confirmed source write or project
    build/test/debug work is engineering, a business deliverable is business (also inside a repository), both are
    mixed, which stays out of the two pure groups. Without such evidence the labelling model's explicit domain
    decides, then the legacy work label (task_kind). Otherwise the task is unknown (None).
    """
    if evidence in _EVIDENCE_DOMAINS:
        return _EVIDENCE_DOMAINS[evidence]
    for label in labels:
        if label.get('domain') in DOMAINS:
            return label['domain']
    return _WORK_DOMAINS.get(task_kind) or next(
        (_WORK_DOMAINS[label['work']] for label in labels if label.get('work') in _WORK_DOMAINS), None)


def _rate(n, d):
    return {'n': n, 'd': d, 'pct': 100 * n / d if d else None}


def compute_slices(tasks):
    """Aggregate labeled tasks and the individual done claims attached to them.

    Each row supplies domain, sent_back (bool or None) and done_proofs (a
    sequence of bools, True when the claim had proof).
    """
    groups = {key: [] for key in DOMAINS}
    all_tasks = list(tasks)
    for task in all_tasks:
        domain = task.get('domain')
        if domain in DOMAINS:
            groups[domain].append(task)

    def summarize(rows, share):
        returns = [row['sent_back'] for row in rows if type(row.get('sent_back')) is bool]
        proofs = [proof for row in rows for proof in row.get('done_proofs', ())]
        return {'tasks': len(rows), 'share_pct': share, 'sent_back': _rate(sum(returns), len(returns)),
                'no_proof': _rate(proofs.count(False), len(proofs))}

    total = len(all_tasks)
    # Confirmed mixed work (both kinds of output) is counted apart from tasks without enough evidence.
    mixed = sum(1 for task in all_tasks if task.get('domain') == 'mixed')
    return {'schema': SCHEMA, 'all': summarize(all_tasks, 100.0 if total else None),
            **{domain: summarize(rows, 100 * len(rows) / total if total else None)
               for domain, rows in groups.items()},
            'mixed_tasks': mixed,
            'unknown_tasks': total - mixed - sum(map(len, groups.values()))}
