"""Work potential calculations extracted from flow.py."""
import datetime as dt
import math


def potential_block(pkg):
    """7.8: the numbers behind the memo's monthly estimate and night card, so the account shows the same figure (Q12i/Q12k).
    Money is never in the file: the account computes monthly_minutes × rate / 60 in the browser, as the memo does."""
    wp = pkg.get('work_potential')
    if not isinstance(wp, dict):
        return {}
    return {'work_potential': {k: wp[k] for k in ('version', 'scenario', 'monthly_minutes', 'parts', 'nights')}}


def work_potential(SAMPLING_METHOD, d, state, sessions, items, labels, reliable):
    # Omit the edge dates so each counted night lies entirely within the scan window.
    window = state['window']
    first = dt.date.fromisoformat(window['start_date']) + dt.timedelta(days=1)
    last = dt.date.fromisoformat(window['end_date']) - dt.timedelta(days=2)
    night_count = max(0, (last - first).days + 1)
    observed = set()
    if state.get('local_times'):
        for session in sessions:
            for timestamp, role, _, _ in session['events']:
                if role == 'agent' and (timestamp.hour >= 22 or timestamp.hour < 6):
                    night = timestamp.date() - dt.timedelta(days=int(timestamp.hour < 6))
                    if first <= night <= last:
                        observed.add(night)

    has_night_data = bool(night_count and sessions and state.get('local_times'))
    result = {'observed_nights': len(observed) if has_night_data else None, 'night_count': night_count}
    window_days = days = state['mech']['days']
    if days < 7 and not state.get('request', {}).get('measurement_window'):
        # Preserve the older illustration's exposure basis on the Cabinet wire.
        days = max(1, (dt.date.fromisoformat(window['end_date']) - dt.date.fromisoformat(window['start_date'])).days)
    affected = tasks_count = None
    if reliable:
        own = {item['id']: labels[item['id']] for item in items
               if item['person'] and labels[item['id']]['author'] == 'person'}
        tasks = d.tasks_of(items, own)
        tasks_count = len(tasks)
        affected = sum(any(label['kind'] in ('sent_back', 'took_over') for label in task) for task in tasks)
    # half-up rounding, as JavaScript's Math.round in the memo's calculator and the account
    half_up = lambda x, nd=0: math.floor(x * 10 ** nd + 0.5) / 10 ** nd
    effective_days = days
    sampling = state.get('label_sampling') or {}
    if sampling.get('method') == SAMPLING_METHOD and sampling.get('eligible_n') and items:
        # stratified-day-v1 labels a share of every date: the labelled share of the window stands for its days.
        effective_days = max(1, min(days, math.ceil(days * sampling['labelled_n'] / sampling['eligible_n'])))
    elif state.get('label_starts') is not None and items:
        span = state.get('label_span_seconds')
        if span is None:
            # Older prepared runs kept event times but stripped the text of final agent turns.
            times = []
            for item in items:
                events = sessions[item['session']]['events']
                event = item.get('event')
                timestamp = (events[event][0] if event is not None else
                             next(t for t, role, _, _ in reversed(events) if role == 'agent'))
                times.append(timestamp.timestamp())
            span = max(times) - min(times)
        effective_days = max(1, min(days, math.ceil(span / 86400)))
    monthly_tasks = half_up(affected * (365.25 / 12) / effective_days, 4) if reliable and window_days >= 7 else None
    # Money only for the person's
    # daytime freed; the overnight part counts finished tasks
    # the AI assistant does on its own, no money and no person-hours
    avoid = 50
    corrections = int(half_up(monthly_tasks * 15 * avoid / 100)) if monthly_tasks is not None else None
    active = half_up(min(5, len(observed) * 7 / night_count), 1) if has_night_data else None
    night_tasks = int(half_up((active or 0) * (365.25 / 12 / 7) * 1))
    result.update(version=2, scenario='daytime_freed_and_overnight_tasks', days=days,
                  tasks=tasks_count, affected=affected,
                  monthly_minutes=corrections,   # the person's daytime freed; null when correction rounds were not counted
                  parts={'corrections': {'affected_tasks': affected, 'tasks': tasks_count, 'days': effective_days,
                                        'minutes_each': 15, 'avoid_percent': avoid, 'monthly_minutes': corrections},
                         'overnight': {'active_nights_per_week': active, 'tasks_per_night': 1, 'monthly_tasks': night_tasks}},
                  nights={'observed': result['observed_nights'], 'complete': night_count})
    return result
