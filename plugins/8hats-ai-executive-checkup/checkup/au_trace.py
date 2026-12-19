"""AU structural adapters. Only local positions and closed states leave the raw reader."""
import json
import re

from au_review import ReviewTrace
import registry_loader

REV = 2
OUTCOMES = frozenset({'result_delivered', 'required_question', 'mixed_required', 'progress', 'other',
                      'optional_offer', 'unknown'})
ANSWERS = frozenset({'approval_only', 'adds_input', 'unknown'})
PERMISSION = re.compile(r"(?:shall i|want me to|may i|should i proceed|ready for me to)"
                        r"[^.!?。！？]{0,90}[.!?。！？]?$", re.I)
OPTIONAL = re.compile(r"(?:if you(?:'d like| want)|optional next step)", re.I)

CODEX_OPS = registry_loader.delegation_ops(
    'codex',
    default=dict(spawn_agent='subagent', send_input='direct', send_message='direct',
                 followup_task='direct', wait_agent='wait', wait='wait'),
)
CLAUDE_OPS = registry_loader.delegation_ops(
    'claude',
    default=dict(Agent='subagent', Task='subagent', SendMessage='direct', TaskOutput='wait'),
)
AGY_OPS = registry_loader.delegation_ops(
    'antigravity',
    default=dict(invoke_subagent='subagent', send_message='direct'),
)
UNSUPPORTED_SENDS = {
    ('gmail', 'send_email'), ('slack', 'send_message'), ('slack', 'post_message'),
    ('rooms', 'ac_message'), ('au-cowork', 'ac_message'), ('au-cowork', 'ac_send_file'), ('zoom', 'send_chat_message'),
}
ASK = registry_loader.ask_user_tools(default={'AskUserQuestion', 'request_user_input', 'request_user_input_async'})


def _unsupported_collaboration(namespace, name):
    if not isinstance(name, str):
        return False
    normalized = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name).lower()
    return ((isinstance(namespace, str) and (namespace, name) in UNSUPPORTED_SENDS)
            or namespace == 'collaboration'
            or 'collaboration' in normalized
            or bool(re.search(r'(?:send|message|prompt|notify|followup|relay|dispatch).*agent'
                              r'|agent.*(?:send|message|prompt|notify|followup|relay|dispatch)', normalized))
            or (namespace == 'paseo' and ('send' in normalized or 'prompt' in normalized)))


def _obj(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def _id(value):
    return value if isinstance(value, str) and value else None


def _work(value):
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, list):
        return any(isinstance(b, dict) and b.get('type') == 'text' and _work(b.get('text')) for b in value)
    return False


class Trace:
    def __init__(self, provider):
        self.provider = provider
        self.review = ReviewTrace(provider)
        self.calls = {}
        self.returns = {}
        self.peer = {}
        self.asks = {}
        self.ask_returns = {}
        self.by_sender = {}
        self.ambiguous = set()
        self.partial_sends = set()
        self.linked_owner = set()
        self.before_window = False
        self.root_id = None

    def call(self, name, namespace, call_id, args, pos, *, review_id=None):
        if not isinstance(name, str):
            return
        self.review.call(name, namespace, review_id or call_id, args, pos)
        if name.startswith('mcp__'):
            parts = name.split('__')
            if len(parts) == 3 and _unsupported_collaboration(*parts[1:]) and parts[1] != "collaboration":
                (self.partial_sends if parts[1] in ('au-cowork', 'paseo') else self.ambiguous).add(pos)
                return
        if self.provider == 'codex':
            for prefix in ('mcp__collaboration__', 'collaboration.', 'collab_'):
                if name.startswith(prefix):
                    namespace, name = 'collaboration', name[len(prefix):]
                    break
        if name in ASK or name == 'mcp__functions__request_user_input':
            self.asks.setdefault(_id(call_id) or pos, pos)
            return
        if name == 'call_mcp_tool':
            a = _obj(args)
            ns, tname = a.get('ServerName'), a.get('ToolName')
            if _unsupported_collaboration(ns, tname):
                (self.partial_sends if ns in ('au-cowork', 'paseo') else self.ambiguous).add(pos)
                return
        ops = CLAUDE_OPS if self.provider == 'claude' else AGY_OPS if self.provider == 'antigravity' else CODEX_OPS
        op = ops.get(name)
        if not op or self.provider == 'codex' and namespace not in ('', None, 'collaboration'):
            if _unsupported_collaboration(namespace, name):
                (self.partial_sends if namespace in ('au-cowork', 'paseo') else self.ambiguous).add(pos)
            return
        args = _obj(args)
        if op == 'direct' and args.get('type', 'message') not in ('message', 'broadcast'):
            self.ambiguous.add(pos)
            return
        target = next((_id(args.get(k)) for k in ('recipient', 'target', 'id', 'agent_id', 'agentId', 'target_agent_id')
                       if _id(args.get(k))), None)
        if op == 'direct' and not target:
            self.ambiguous.add(pos)
            return
        ident = _id(call_id)
        if not ident:
            self.ambiguous.add(pos)
            return
        item = (op, target, args.get('run_in_background') is True)
        old = self.calls.get(ident)
        if old and old[1:] != item:
            self.ambiguous.update((pos, old[0]))
        self.calls.setdefault(ident, (pos, *item))

    def receipt(self, ident, pos, info, body=None, error=False):
        self.review.receipt(ident, pos, info, body, error)
        if not _id(ident):
            return
        if ident in self.asks:
            if not error:
                self.ask_returns.setdefault(ident, pos)
            return
        info = _obj(info)
        state = info.get('status')
        child = _id(info.get('agentId')) or _id(info.get('agent_id')) or _id(info.get('thread_id')) or _id(info.get('taskId')) or _id(info.get('task_id'))
        failed = error or state in ('failed', 'error', 'denied') or bool(info.get('error'))
        pending = state in ('running', 'pending', 'async', 'queued', 'async_launched') or info.get('isAsync') is True
        done = state in ('completed', 'complete', 'success', 'done')
        returned = _work(info.get('result')) or _work(info.get('output')) or _work(body)
        # Wait replies are keyed by child and carry the completed work, not merely a status string.
        status = state
        completed = frozenset(key for key, value in status.items()
                              if isinstance(value, dict) and _work(value.get('completed'))) if isinstance(status, dict) else frozenset()
        item = (child, failed, pending, done, returned, completed)
        old = self.returns.get(ident)
        if old and old[1:] != item:
            self.ambiguous.update((pos, old[0]))
        self.returns.setdefault(ident, (pos, *item))

    def reply(self, pos, request, sender, body, *, mediated=False):
        request, sender = _id(request), _id(sender)
        if not sender or sender != self.root_id:
            self.review.reply(pos, request, sender, body, mediated=mediated)
        if (request or sender) and (not sender or sender != self.root_id) and _work(body):
            if request:
                self.peer.setdefault(request, set()).add((pos, sender, mediated))
            else:
                self.by_sender.setdefault(sender, set()).add((pos, mediated))

    def feed(self, row, pos, stamp=None):
        kind = row.get('type')
        if self.provider == 'claude':
            self.root_id = self.root_id or _id(row.get('sessionId'))
            msg = _obj(row.get('message'))
            content = msg.get('content')
            for block in content if isinstance(content, list) else ():
                if not isinstance(block, dict):
                    continue
                if kind == 'assistant' and block.get('type') == 'tool_use':
                    self.call(block.get('name'), '', block.get('id'), block.get('input'), pos)
                elif kind == 'user' and block.get('type') == 'tool_result':
                    meta = row.get('toolUseResult')
                    # Keep only typed status and work-payload presence.
                    body = block.get('content')
                    self.receipt(block.get('tool_use_id'), pos, meta, body, block.get('is_error') is True)
            origin = _obj(row.get('origin'))
            if origin.get('kind') in ('agent', 'peer') and (origin.get('handback') is True or bool(origin.get('handbackReportText'))):
                self.reply(pos, origin.get('handbackToolUseId'), origin.get('senderTaskId'),
                           origin.get('handbackReportText') or content, mediated=origin.get('ownerIntervened') is True)
            if row.get('holdsPersonsWords') is True and origin.get('handbackToolUseId'):
                self.linked_owner.add(pos)
        elif self.provider == 'codex':
            p = _obj(row.get('payload'))
            typ = p.get('type')
            if kind == 'response_item' and typ in ('function_call', 'custom_tool_call'):
                self.call(p.get('name'), p.get('namespace'), p.get('call_id'), p.get('arguments'), pos)
            elif kind == 'response_item' and typ in ('function_call_output', 'custom_tool_call_output'):
                self.receipt(p.get('call_id'), pos, p.get('output'))
            elif kind == 'response_item' and typ == 'agent_message' and self.root_id and p.get('recipient') == self.root_id:
                self.reply(pos, p.get('in_reply_to_call_id'), p.get('author'), p.get('content'),
                           mediated=p.get('owner_intervened') is True)
            elif kind == 'event_msg' and typ == 'item_completed':
                item = _obj(p.get('item'))
                if item.get('type') in ('McpToolCall', 'mcp_tool_call'):
                    ident = item.get('id')
                    namespace = item.get('server')
                    tool = item.get('tool')
                    if namespace == 'functions' or namespace == 'collaboration':
                        self.call(tool, namespace, ident, item.get('arguments'), pos)
                        self.receipt(ident, pos, item.get('result'), error=item.get('status') == 'failed')
                    else:
                        self.review.call(tool, namespace, ident, item.get('arguments'), pos)
                        self.review.receipt(ident, pos, item.get('result'), error=item.get('status') == 'failed')
                    if namespace not in ('functions', 'collaboration') and _unsupported_collaboration(namespace, tool):
                        (self.partial_sends if namespace in ('au-cowork', 'paseo') else self.ambiguous).add(pos)
            elif kind == 'event_msg' and typ == 'task_started':
                a = _obj(p.get('turn_attribution'))
                if a.get('parent_turn_id') and a.get('turn_trigger') == 'user':
                    self.linked_owner.add(pos)
        elif self.provider == 'antigravity' and kind == 'PLANNER_RESPONSE':
            step = row.get('step_index', pos)
            for idx, tc in enumerate(row.get('tool_calls') or ()):
                if isinstance(tc, dict):
                    default_id = f'{step}:{idx}'
                    self.call(tc.get('name'), '', default_id, tc.get('args'), pos,
                              review_id=tc.get('id'))
                    if 'result' in tc:
                        self.review.receipt(tc.get('id') or default_id, pos,
                                            {'status': tc.get('status')}, tc['result'])
        elif self.provider == 'antigravity' and kind == 'TOOL_RESULT':
            self.review.receipt(row.get('tool_use_id') or row.get('tool_call_id'), pos, row, row.get('content'))
        elif kind == 'norm.reply':                                   # Kimi (kimi_history)
            for call in row.get('calls') or ():
                self.call(call.get('name'), '', call['id'], call.get('args'), pos)
        elif kind == 'norm.result':
            self.receipt(row.get('call'), pos, {'status': 'failed' if row.get('error') else 'completed'}, None,
                         error=bool(row.get('error')))
        elif self.provider == 'gemini' and kind == 'gemini':
            mid = row.get('id', pos)
            for idx, tc in enumerate(row.get('toolCalls') or ()):
                if isinstance(tc, dict):
                    cid = tc.get('id') or f'{mid}:{idx}'
                    self.call(tc.get('name'), '', cid, tc.get('args'), pos)
                    if 'status' in tc:
                        self.receipt(cid, pos, {'status': tc.get('status')}, tc.get('result'),
                                     error=tc.get('status') in ('error', 'failed'))
                    elif 'result' in tc:
                        self.review.receipt(cid, pos, {}, tc['result'])

    def finish(self, ordered):
        if not ordered:
            return {'rev': REV, 'ordered': False, 'ask': [], 'work': [], 'barriers': [], 'boundary': self.before_window}
        actions = []
        # Unkeyed replies belong to the latest outstanding launch or send to that child.
        attributed = {}
        for sender, replies in self.by_sender.items():
            candidates = sorted((pos, ident) for ident, (pos, op, target, _) in self.calls.items()
                                if (op == 'direct' and target == sender) or
                                (op == 'subagent' and self.returns.get(ident, (None, None))[1] == sender))
            for at, mediated in sorted(replies):
                eligible = [(pos, ident) for pos, ident in candidates if pos <= at and ident not in attributed]
                if eligible:
                    attributed[max(eligible)[1]] = (at, mediated)
        background_runs = []
        for ident, (pos, op, target, background) in self.calls.items():
            receipt = self.returns.get(ident)
            end, child, failed, pending, done, body, _ = receipt or (None, None, False, False, False, False, ())
            if op == 'wait':
                continue
            if failed:
                actions.append([pos, op, 'failed', end])
                continue
            expected = child if op == 'subagent' else target
            replies = {(i, mediated) for i, sender, mediated in self.peer.get(ident, ())
                       if (expected is None or sender is None or sender == expected) and i >= pos}
            if ident in attributed:
                replies.add(attributed[ident])
            if op == 'subagent' and expected:
                replies |= {(r[0], False) for cid, r in self.returns.items()
                            if cid in self.calls and self.calls[cid][1] == 'wait'
                            and (expected in r[-1] or (self.calls[cid][2] == expected and r[4] and r[5]))
                            and r[0] >= pos and not r[2]}
            if (op == 'subagent' and self.provider == 'claude' and not background and not pending
                    and end is not None and end >= pos and body and done):
                replies.add((end, False))
            if op == 'subagent' and (background or pending):
                if replies:
                    background_runs.append([pos, min(i for i, _ in replies)])
                else:
                    background_runs.append([pos, None])
            if replies:
                at, mediated = min(replies, key=lambda r: (r[0], not r[1]))
                actions.append([pos, op, 'mediated' if mediated else 'reply', at])
            elif op == 'subagent' and child and end is not None and end >= pos and not (background or pending):
                # An acknowledgement does not prove collaboration or task completion.
                actions.append([pos, op, 'acknowledged', end])
            else:
                actions.append([pos, op, 'waiting' if pending or op == 'direct' and receipt else 'unresolved', end])
        actions.extend([pos, 'direct', 'ambiguous', None] for pos in self.ambiguous)
        actions.extend([pos, 'direct', 'partial_send', None] for pos in self.partial_sends)
        asks = sorted([[pos, self.ask_returns.get(ident) if ident not in self.returns
                        else max(pos, self.returns[ident][0]) if not self.returns[ident][2] else None]
                       for ident, pos in self.asks.items()], key=lambda a: a[0])
        return {'rev': REV, 'ordered': True, 'ask': asks, 'work': sorted(actions, key=lambda a: a[0]),
                'background': background_runs, 'barriers': sorted(self.linked_owner), 'boundary': self.before_window}
