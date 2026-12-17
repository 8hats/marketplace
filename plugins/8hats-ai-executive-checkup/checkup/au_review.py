"""Local D06a review signals. Tool payloads are reduced before staging."""
import json
import re

_VENDOR = {
    'claude': 'anthropic', 'anthropic': 'anthropic', 'codex': 'openai', 'openai': 'openai', 'chatgpt': 'openai',
    'gemini': 'google', 'agy': 'google', 'antigravity': 'google', 'google': 'google',
    'deepseek': 'deepseek', 'mistral': 'mistral', 'xai': 'xai', 'grok': 'xai',
}
_COMMAND = re.compile(
    r'(?:^|[;&|\n]\s*)(?:\S*/)?'
    r'(codex\s+exec|claude\s+(?:-p|--print)|gemini|agy|aider|llm|cross-validate|review-launch)(?=\s|$)', re.I)
_REVIEW_CLIS = {'gemini', 'agy', 'aider', 'llm', 'codex', 'claude'}
_INFO_ONLY = re.compile(r'\s+(?:--version|--help|-h|-v|-V|version|help)(?=\s|[;&|]|$)')
_PR = re.compile(r'(?:^|[;&|\n]\s*)(?:\S*/)?gh\s+(?:pr\s+view\b[^\n;&|]*\s--comments\b'
                 r'|api\b[^\n;&|]*/reviews\b)', re.I)
_BOT = re.compile(r'coderabbit|greptile|github[ _-]*action[ _-]*ai[ _-]*reviewer', re.I)
_REVIEW = re.compile(r'\b(?:review(?:er|s)?|audit(?:or)?|verif(?:y|ier|ication)|qa|critique)\b', re.I)
_CONFIRM = re.compile(r'\bcross[-_ ]vendor\s+(?:review|check|verification)\s+(?:by|with)\s+(\w+)', re.I)
_REVIEWER = re.compile(r"""(?:^|\s)--(?:reviewer(?:-provider|-vendor)?|vendor)(?:\s+|=)["']?(\w+)""", re.I)
_MODEL = re.compile(r'(?:^|\s)(?:-m|--model)(?:\s+|=)[\"\']?([\w.:/-]+)', re.I)
_MODEL_VENDORS = {
    'gpt': 'openai', 'o1': 'openai', 'o3': 'openai', 'o4': 'openai', 'claude': 'anthropic',
    'gemini': 'google', 'deepseek': 'deepseek', 'mistral': 'mistral', 'grok': 'xai',
}
_EDIT = {'edit', 'write', 'multiedit', 'apply_patch', 'patch', 'replace', 'write_file',
         'replace_file_content', 'multi_replace_file_content'}
_SHELL = {'bash', 'exec', 'exec_command', 'run_command', 'run_shell_command', 'shell_command'}
_SPAWN = {'claude': {'agent', 'task'}, 'codex': {'spawn_agent'}, 'antigravity': {'invoke_subagent'}}
_FAILED = ('failed', 'error', 'denied', 'cancelled', 'timeout', 'timed_out')
_PENDING = ('running', 'pending', 'async', 'queued', 'async_launched', 'in_progress')


def _object(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def _body(value):
    if isinstance(value, str):
        if value.startswith('Chunk ID:'):
            parts = re.split(r'(?m)^(?:Final output|Output):[ \t]*', value, maxsplit=1)
            value = parts[1] if len(parts) == 2 else ''
        if not value.strip() or re.fullmatch(
            r'\s*(?:review(?:er)?\s+)?(?:launched|queued|started|pending)(?:[: ][^\n]*)?\s*', value, re.I
        ):
            return False
        try:
            parsed = json.loads(value)
        except ValueError:
            return True
        return _body(parsed) if not isinstance(parsed, str) else bool(parsed.strip())
    if isinstance(value, list):
        return any(map(_body, value))
    if isinstance(value, dict):
        return any(_body(value.get(key)) for key in
                   ('text', 'content', 'output', 'result', 'comments', 'reviews', 'body', 'completed'))
    return False


def _reviewer(args):
    meta = _object(args.get('cross_vendor_review'))
    value = meta.get('reviewer_provider') or args.get('reviewer_provider') or args.get('provider')
    return _VENDOR.get(str(value).casefold())


def _weight(provider, name, namespace, args):
    vendor = _VENDOR.get(provider)
    tool = name.casefold()
    server = str(namespace or '').casefold()
    if tool.startswith('mcp__'):
        _, server, tool = (tool.split('__', 2) + [''])[:3]
    if tool == 'call_mcp_tool':
        server, tool = str(args.get('ServerName', '')).casefold(), str(args.get('ToolName', '')).casefold()
    command = str(args.get('command') or args.get('CommandLine') or args.get('cmd') or '').lstrip()
    match = _COMMAND.search(command) if tool in _SHELL else None
    cli = match[1].split()[0].casefold() if match else None
    if cli in _REVIEW_CLIS and _INFO_ONLY.match(command, match.end()):
        match = None
        cli = None
    reviewer = _VENDOR.get(server) or _VENDOR.get(cli)
    if match and not reviewer:
        declared = _REVIEWER.search(command)
        reviewer = _VENDOR.get(declared[1].casefold()) if declared else None
    if match and not reviewer:
        model = _MODEL.search(command)
        if model:
            family = re.split(r'[-.:/]', model[1].casefold(), maxsplit=1)[0]
            reviewer = _VENDOR.get(family) or _MODEL_VENDORS.get(family)
    explicit = match or tool == 'cross_vendor_review' or args.get('cross_vendor_review')
    if reviewer and vendor and vendor != reviewer:
        return 1.0
    if explicit:
        reviewer = reviewer or _reviewer(args)
        confirmation = _CONFIRM.search(command)
        reviewer = reviewer or (_VENDOR.get(confirmation[1].casefold()) if confirmation else None)
        if vendor and reviewer and vendor != reviewer:
            return 1.0
    if ((tool in _SHELL and (_PR.search(command) or _BOT.search(command.split(maxsplit=1)[0] if command else '')))
            or (_BOT.search(server + ' ' + tool) and re.search(r'get|list|read|comment|review', tool))
            or ('github' in server and re.search(r'(?:get|list|read).*reviews?', tool))):
        return 0.8
    if tool in _SPAWN.get(provider, ()):
        review_keys = {'role', 'typename', 'subagent_type', 'agent_type', 'prompt', 'task', 'description'}
        if any(key.casefold() in review_keys and _REVIEW.search(str(value)) for key, value in args.items()):
            return 0.5
    return 0.0


class ReviewTrace:
    """Pair normalized calls and receipts, preserving order within a message slot."""

    def __init__(self, provider):
        self.provider = provider
        self.calls = {}
        self.children = {}
        self.signals = []

    def call(self, name, namespace, ident, args, slot):
        if not isinstance(name, str):
            return
        self.signals.append((slot, 'tool', slot, 0))
        tool = name.rsplit('__', 1)[-1].rsplit('.', 1)[-1].casefold()
        args = _object(args)
        command = str(args.get('command') or args.get('CommandLine') or args.get('cmd') or '')
        if tool in _EDIT or (tool in _SHELL and re.match(r'\s*(?:\S*/)?(?:apply_patch|patch)\b', command)):
            self.signals.append((slot, 'edit', slot, 0))
        if isinstance(ident, str) and ident:
            weight = _weight(self.provider, name, namespace, args)
            self.calls.setdefault(ident, (slot, weight, args.get('run_in_background') is True, tool))

    def receipt(self, ident, slot, info, body=None, error=False):
        if not isinstance(ident, str) or ident not in self.calls:
            return
        meta = _object(info)
        state = meta.get('status')
        if (error or state in _FAILED or meta.get('error') or meta.get('isError')
                or meta.get('exit_code', 0) != 0
                or (isinstance(info, str) and re.search(r'\bexited with code [1-9]', info, re.I))):
            return
        start, weight, background, tool = self.calls[ident]
        if isinstance(state, dict) and tool in ('wait', 'wait_agent', 'taskoutput'):
            for child, outcome in state.items():
                if _body(_object(outcome).get('completed')) and child in self.children:
                    self.complete(self.children[child], slot)
        child = next((meta[k] for k in ('agentId', 'agent_id', 'thread_id', 'taskId', 'task_id')
                      if isinstance(meta.get(k), str) and meta[k]), None)
        if weight == 0.5 and child:
            self.children[child] = ident
        if state in _PENDING or meta.get('isAsync') or meta.get('timed_out'):
            return
        payload = _body(body) or _body(info)
        if payload and not weight and tool == 'cross_vendor_review':
            confirmation = _CONFIRM.search(body if isinstance(body, str) else str(info))
            reviewer = _reviewer(meta) or (_VENDOR.get(confirmation[1].casefold()) if confirmation else None)
            author = _VENDOR.get(self.provider)
            if author and reviewer and author != reviewer:
                self.calls[ident] = (start, 1.0, background, tool)
        if weight == 0.5 and (background or child or self.provider == 'codex') and not (
            state in ('completed', 'complete', 'success', 'done') or _body(meta.get('result')) or _body(meta.get('output'))
        ):
            # Spawn acknowledgements can contain a child ID and a nickname.
            if isinstance(info, str) and not meta and not background and re.match(
                r'\s*(?:review|findings|audit|verdict|qa)\b', info, re.I
            ):
                self.complete(ident, slot)
            return
        if payload:
            self.complete(ident, slot)

    def complete(self, ident, slot):
        if ident in self.calls:
            start, weight, _, _ = self.calls[ident]
            if weight and start <= slot:
                self.signals.append((slot, 'review', start, weight))
                del self.calls[ident]

    def reply(self, slot, request, sender, body, *, mediated=False):
        if not mediated and _body(body):
            ident = request or self.children.get(sender)
            if isinstance(ident, str) and self.calls.get(ident, (None, 0))[1] == 0.5:
                self.complete(ident, slot)


def task_signal(events):
    """Reduce ordered (kind, weight) pairs for one task."""
    covered = fixed = returned = review_in_turn = handed_over = False
    weight = 0.0
    for kind, value in events:
        if kind in ('human', 'return'):
            review_in_turn = handed_over = False
            returned |= kind == 'return'
        elif kind == 'tool':
            covered = True
        elif kind == 'handover':
            handed_over = True
        elif kind == 'review' and not handed_over:
            weight = max(weight, value)
            review_in_turn = True
        elif kind == 'edit' and review_in_turn and not handed_over:
            fixed = True
    return covered, weight, fixed and not returned, returned


def summarize(tasks):
    """Return task counts and weighted coverage when tool activity was observed."""
    covered = fixed = returned = 0
    tiers = {0.5: 0, 0.8: 0, 1.0: 0}
    for observed, weight, internal_fix, human_return in tasks:
        covered += observed
        if observed and weight:
            tiers[weight] += 1
        fixed += internal_fix
        returned += human_return
    return dict(covered_tasks=covered, tier1_tasks=tiers[1.0], tier2_tasks=tiers[0.8],
                tier3_tasks=tiers[0.5], weighted_coverage_R=(
                    sum(weight * count for weight, count in tiers.items()) / covered if covered else None),
                internal_fix_tasks_I=fixed, human_return_tasks_U=returned)
