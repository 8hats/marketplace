"""Setup v1: exact local observations and a closed, coarse sharing contract.

All counters use the diagnostic's counted sessions and window. Unknown is never zero.
Provider-specific reasoning_output_share, rate_limit_pressure and lines_changed_week
compare within provider only. Active time uses M8: pauses <= 10 minutes count.
Price table v1 uses pinned USD per million [input, output, cache read, cache write];
unpriced models make the cost estimate unavailable, never silently free.
"""
import base64
import csv
import datetime as dt
import html
import json
import math
import ntpath
import os
import platform
import re
import secrets
import shlex
import shutil
import stat
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
from collections import Counter
from concurrent.futures import Future, TimeoutError as FutureTimeout
from pathlib import Path, PureWindowsPath
from urllib.parse import urlsplit

import paseo_author
import registry_loader

# Only the full Checkup ships the optional comparison module.
if Path(__file__).with_stem('quality_changes').is_file():
    from quality_changes import record as _record_quality
else:
    def _record_quality(*args):
        pass

ALLOW = registry_loader.allowlist()
COUNT = ('0', '1–2', '3–5', '6–10', '11–25', '26–50', '51–100', '101–250', '>250')
TOKEN = ('<0.1 M', '0.1–1 M', '1–5 M', '5–20 M', '20–50 M', '>50 M')
USD = ('<20', '20–50', '50–200', '200–1000', '1000–3000', '>3000')
HOURS = ('<1', '1–3', '3–10', '10–30', '>30')
CONTEXT = ('≤200 k', '≤400 k', '≤1 M', '>1 M')
LINES = ('0', '1–50', '51–200', '201–500', '>500')
# No line-change bands were specified; use the fixed count bands for each side.
PERCENT = tuple(str(i) + '–' + str(i + 5) + '%' for i in range(0, 100, 5)) + ('100%',)
SURFACES = ('cli', 'desktop', 'ide', 'sdk/automation', 'web/cloud', 'other')
EFFORT = ('low', 'medium', 'high', 'xhigh', 'max', 'unknown', 'other')
MODES = ('default', 'auto', 'accept-edits', 'plan', 'bypass', 'other')
STOPS = ('end_turn', 'tool_use', 'max_tokens', 'refusal', 'other')
TOKENS = ('input', 'output', 'cache_read', 'cache_write')
REASONS = ('not_in_logs', 'not_supported', 'too_few', 'window_boundary')
FIELDS = ('agent surfaces harness_version telemetry_coverage models model_switch_sessions effort reasoning_output_share '
          'fast_mode_share context_window tokens_per_active_day cache_hit_share api_equivalent_usd_month '
          'active_model_hours_week sessions_per_active_day parallel_sessions_max night_share tool_calls_per_session '
          'tool_failure_share parallel_tool_call_share subagents skills_used mcp_used plugins_enabled hooks '
          'permission_modes sandbox permission_denials_per_day instructions memory_files compactions_per_session '
          'api_errors_per_day rate_limit_pressure stop_reasons lines_changed_week pr_links commit_commands '
          'os_family shell computer').split()
FIELDS_716 = tuple(k for k in FIELDS if k != 'computer')   # the setup block of 7.10–7.16 share files (no computer)
# 7.17: what is installed on this computer, in the exact shape of
# the 8Hats agent kit's `check --json` (its «Computer check JSON», agent-kit PR #39) without its two HEAD
# probes: the diagnostic adds no network traffic, so `reachable` is null for every site (unknown).
COMPUTER_TOOLS = ('git', 'gh', 'glab', 'python3', 'node')
REACHABLE_HOSTS = ('github.com', 'app.8hats.ai', 'app.agentscoworking.com')   # + the connector's host
CONNECTOR_HOST = 'app.agentscoworking.com'
CHOICE_DEFAULTS = {'task_record': 'github', 'connector': True, 'session_block': True, 'weekly_checkup': True,
                   'updates': True, 'team': False, 'paseo': False}     # kit CHOICE_DEFAULTS, format 8hats-onboarding-choices-1
PROBE_SECONDS = 3
# 7.20: does the person's AI assistant see its instructions? The kit's own names
# (the kit's layer_targets): the instruction block and layer markers in <root>/CLAUDE.md and <root>/AGENTS.md, roles
# <root>/agents/8hats-*.md (Claude only), skills <root>/skills/8hats-*/SKILL.md.
KIT_START, KIT_END = '<!-- 8hats-kit:start -->', '<!-- 8hats-kit:end -->'
KIT_MARKER_RE = re.compile(r'<!-- 8hats-(?:kit|layer:([^\s:>]+)):(start|end) -->')
KIT_SKILL_RE = re.compile(r'8hats-[A-Za-z0-9._-]+')
KIT_COMMAND_RE = re.compile(r'<command-name>/8hats-[A-Za-z0-9._-]+</command-name>')
CODEX_INSTRUCTIONS_RE = re.compile(r'^# AGENTS\.md instructions for |<INSTRUCTIONS>|<user_instructions>')
CHAR = ('0', '1–2 000', '2 001–8 000', '8 001–20 000', '20 001–32 768', '> 32 768')
CHAR_BOUNDS = (0, 2000, 8000, 20000, 32768)
LONG_SKILL_CHARS = 20000
MEMORY_INDEX_LINES = 200
KIT_STATES = ('present', 'absent', 'invalid')
ROLE_STATES = ('installed', 'missing', 'unsupported')
HARNESSES = ('claude', 'codex')
DELIVERY_HOST = ('global_file', 'kit_block', 'kit_roles', 'kit_skills', 'long_skills', 'memory_index_long', 'codex_claude_fallback')
DELIVERY_SESSION = ('block_seen', 'skill_loaded', 'compactions')
DELIVERY_FIELDS = DELIVERY_HOST + DELIVERY_SESSION


def price_of(model):
    """[context, input, output, cache_read, cache_write] per 1M tokens: the exact model first, then its family; None when unpriced."""
    name = ALLOW['model_aliases'].get(model, model)
    return ALLOW['models'].get(name) or ALLOW['models'].get(family(name))


def family(name):
    name = ALLOW['model_aliases'].get(name, name)
    for f in sorted(ALLOW['public_model_families'], key=len, reverse=True):
        if name == f or (isinstance(name, str) and name.startswith(f + '-') and
                         re.fullmatch(r'(?:\d{1,2}|codex|sol|astra|terra|luna|neon|carbon|hydrogen|pro|flash|highspeed|preview|turbo|mini|high|medium|low|xhigh|\d{8})(?:-[a-z0-9]+)?', name[len(f) + 1:])):   # 7.10 review: minor versions (claude-opus-5-5)
            return f
    return 'other'


def band(n, labels=COUNT, bounds=(0, 2, 5, 10, 25, 50, 100, 250)):
    return next((label for limit, label in zip(bounds, labels) if n <= limit), labels[-1])


def interval(n, labels, bounds):
    return next((label for limit, label in zip(bounds, labels) if n < limit), labels[-1])


def pct(n):
    return PERCENT[min(20, max(0, int(round(n * 100, 8) // 5)))]


def shares(counts, denominator, allowed, limit=None):
    """Rare units are pooled before forming bands; the denominator never changes."""
    pooled = Counter()
    for key, value in counts.items():
        pooled[key if key in allowed and value >= 3 else 'other'] += value
    if limit:
        top = [k for k, _ in pooled.most_common() if k != 'other'][:limit]
        pooled = Counter({**{k: pooled[k] for k in top}, 'other': sum(v for k, v in pooled.items() if k not in top)})
    return {k: pct(v / denominator) for k, v in sorted(pooled.items()) if v}


def numeric(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0


def _safe_int(val):
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    try:
        return int(val)
    except (ValueError, TypeError, OverflowError):
        return 0


CLAUDE_TIERS = ('ultra', 'max_20x', 'max_5x', 'max', 'pro', 'team', 'enterprise', 'api', 'free', 'other', 'unknown')
CODEX_TIERS = ('plus', 'pro', 'team', 'enterprise', 'api', 'free', 'other', 'unknown')
LOCAL_TELEMETRY_FIELDS = ('subscription_usage', 'extended_telemetry', 'binding')


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _enum_text(value):
    return value.strip().lower() if isinstance(value, str) else ''


def _optional_bool(value):
    return value if isinstance(value, bool) else None


def _codex_subscription(rate_limits):
    plan = _enum_text(rate_limits.get('plan_type'))
    credits = _mapping(rate_limits.get('credits'))
    return {'tier': plan if plan in CODEX_TIERS else ('other' if plan else 'unknown'),
            'has_credits': _optional_bool(credits.get('has_credits')),
            'unlimited': _optional_bool(credits.get('unlimited'))}


def detect_subscription_tiers(home, codex_rate_limits):
    """Read only Claude's allowlisted account metadata and the supplied Codex snapshot."""
    account = {}
    config = Path(home) / '.claude.json'
    cap = 5 * 1024 * 1024
    try:
        info = config.lstat()
        if stat.S_ISREG(info.st_mode) and info.st_size <= cap:
            flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
            flags |= getattr(os, 'O_NONBLOCK', 0)
            with os.fdopen(os.open(config, flags), 'rb') as source:
                if stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                    raw = source.read(cap + 1)
                    if len(raw) <= cap:
                        account = _mapping(_mapping(json.loads(raw)).get('oauthAccount'))
    except (OSError, ValueError, RecursionError):
        pass

    plan, org, org_limit, user_limit, billing = (
        _enum_text(account.get(key)) for key in
        ('planDisplayName', 'organizationType', 'organizationRateLimitTier', 'userRateLimitTier', 'billingType'))
    limits = (org_limit, user_limit)
    # Match whole words or underscore-delimited tier names in provider metadata.
    def has(word, *values):
        return any(re.search(r'(?<![a-z0-9])' + word + r'(?![a-z0-9])', value) for value in values)

    api = has('api', billing) or has('console', billing)
    rules = (
        ('ultra', plan == 'ultra' or has('ultra', *limits)),
        ('max_20x', has('max_20x', *limits) or plan == 'max 20x'),
        ('max_5x', has('max_5x', *limits) or plan == 'max 5x'),
        ('max', org == 'claude_max' or has('max', plan, *limits)),
        ('pro', has('pro', plan, *limits)),
        ('team', has('team', org, plan)),
        ('enterprise', has('enterprise', org, plan)),
        ('api', api),
        ('free', has('free', plan)),
    )
    tier = next((name for name, matches in rules if matches), 'other' if any((plan, org, *limits, billing)) else 'unknown')
    subscribed = tier in CLAUDE_TIERS[:7] or billing in ('subscription', 'stripe_subscription', 'stripe')
    return {'claude': {'tier': tier, 'billing_kind': 'api' if api else 'subscription' if subscribed else 'unknown',
                       'has_extra_usage_enabled': _optional_bool(account.get('hasExtraUsageEnabled'))},
            'codex': _codex_subscription(_mapping(codex_rate_limits))}


def _week_start(timestamp):
    day = timestamp.astimezone(dt.timezone.utc).date()
    return dt.datetime.combine(day - dt.timedelta(days=day.weekday()), dt.time(), dt.timezone.utc).timestamp()


def numeric_percent(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _record_peak(peaks, key, percent):
    peaks[key] = max(peaks.get(key, 0.0), min(100.0, max(0.0, float(percent))))


def _codex_windows(rate_limits, timestamp, weekly, short):
    for name in ('primary', 'secondary'):
        limit = _mapping(rate_limits.get(name))
        minutes, percent, reset = (limit.get(key) for key in ('window_minutes', 'used_percent', 'resets_at'))
        if not numeric(minutes) or not numeric_percent(percent) or not minutes:
            continue
        if minutes >= 7200:
            key = reset if numeric(reset) and reset else _week_start(timestamp) + 7 * 86400
            _record_peak(weekly, key, percent)
        elif minutes <= 360:
            seconds = minutes * 60
            key = reset if numeric(reset) and reset else (math.floor(timestamp.timestamp() / seconds) + 1) * seconds
            _record_peak(short, key, percent)


# Every pattern here must run in linear time on any input: each position has one way to match (no two alternatives or
# adjacent quantifiers that can take the same characters), and tokens left open run to the end instead of being retried
# from each later position. A Codex call line with a backslash-heavy template literal once hung prepare for good.
TEST_COMMAND = re.compile(
    r'(?:^|[;&|\n])\s*(?:'
    r'(?:python[\d.]*\s+(?:-[a-zA-Z]+\s+|-[WX]\s+[^\s;&|-][^\s;&|]*\s+)*-m\s+)?(?:pytest|unittest)|'
    r'(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|'
    r'(?:go|cargo|dotnet|uv)\s+test|uv\s+run\s+pytest|make\s+test|'
    r'(?:npx\s+)?(?:vitest|jest)|(?:\./)?gradlew\s+test)(?=\s|$)'
)


CHECK_COMMAND = re.compile(
    r'^\s*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|lint|check|typecheck)|'
    r'(?:make|cargo|go|dotnet)\s+(?:build|lint|check)|'
    r'(?:npx\s+|pnpm\s+exec\s+)?(?:tsc|eslint|vite\s+build)|'
    r'(?:uv\s+run\s+)?ruff\s+check)(?=\s|$)'
)


def verification_command(command):
    # A successful receipt can only attest to an unconditional check.
    command = re.sub(r'^\s*cd\s+[^&;|\n]+&&\s*', '', command, count=1)
    return (not re.search(r'[;&|\n]', command)
            and bool(TEST_COMMAND.match(command) or CHECK_COMMAND.match(command)))


GIT_COMMIT_COMMAND = re.compile(r'(?:^|[;&|\n])\s*git\s+commit(?:\s|$)')
# Codex JavaScript is scanned token by token: comments and string literals (also unterminated ones, to the end) are
# consumed whole, so a call written inside them is never found. Only a call in live code counts.
CODEX_EXEC_SCAN = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?(?:\*/|\Z)|"(?:\\[\s\S]|[^"\\\n])*(?:"|\Z|(?=\n))|'(?:\\[\s\S]|[^'\\\n])*(?:'|\Z|(?=\n))|"""
    r"""\x60(?:\\[\s\S]|[^\x60\\])*(?:\x60|\Z)|(?P<call>\btools\s*\.\s*exec_command\s*\(\s*(?=\{))""")


CODEX_JS_TOKEN = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?(?:\*/|\Z)|"(?:\\[\s\S]|[^"\\])*(?:"|\Z)|'(?:\\[\s\S]|[^'\\])*(?:'|\Z)|"""
    r"""\x60(?:\\[\s\S]|[^\x60\\])*(?:\x60|\Z)|(?P<patch>\btools\s*\.\s*apply_patch\s*\()"""
)


_JS_STRING = re.compile(r"""("|'|\x60)(?:\\[\s\S]|(?!\1)[^\\])*\1""")    # a backslash only starts an escape
_JS_KEY = re.compile(r"""\s*(?:(?P<name>[A-Za-z_$][\w$]*)|(?P<quoted>"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'))\s*:\s*""")
COMPUTED = object()    # a field whose value is not one plain string literal


def _js_string(token):
    """The value of one JavaScript string token, or COMPUTED for an interpolating template or a bad escape."""
    quote, body = token[0], token[1:-1]
    if quote == '`' and '${' in body:
        return COMPUTED
    if quote == '"':
        try:
            return json.loads(token)
        except ValueError:
            return COMPUTED
    return body


def _js_skip_value(source, i):
    """Index just after the value starting at source[i] (strings and nested brackets skipped); None if unbalanced."""
    depth = 0
    while i < len(source):
        char = source[i]
        if char in '"\'\x60':
            string = _JS_STRING.match(source, i)
            if not string:
                return None
            i = string.end()
            continue
        if char in '([{':
            depth += 1
        elif char in ')]}':
            if depth == 0:
                return i
            depth -= 1
        elif char == ',' and depth == 0:
            return i
        i += 1
    return None


def _js_fields(source, start):
    """Top-level fields of the object literal at source[start] ('{'), in any order: {key: str or COMPUTED}.

    A repeated key, a spread or anything unreadable makes the whole object None (its fields cannot be trusted).
    """
    read = _js_object(source, start)
    return None if read is None else read[0]


def _js_object(source, start):
    """(fields, index just after the closing brace) of the object literal at source[start], or None (see _js_fields)."""
    fields, i = {}, start + 1
    while True:
        while i < len(source) and source[i] in ' \t\r\n,':
            i += 1
        if i >= len(source):
            return None
        if source[i] == '}':
            return fields, i + 1
        key = _JS_KEY.match(source, i)
        if not key:
            return None
        name = key['name'] or _js_string(key['quoted'])
        if name is COMPUTED or name in fields:
            return None
        i = key.end()
        end = _js_skip_value(source, i)
        if end is None:
            return None
        value = source[i:end].strip()
        token = _JS_STRING.match(value)
        fields[name] = _js_string(value) if token and token.end() == len(value) else COMPUTED
        i = end


UNKNOWN_FOLDER = object()
CODEX_EXEC_CALLS = 64    # tools.exec_command calls read per Codex exec call


def _ambiguous_js(source):
    """True when a template literal interpolates (`${`): a nested literal inside it can end the scan's idea of the
    string early and expose words as live code. Such source gives no evidence at all."""
    return any(match.group(0).startswith('\x60') and '${' in match.group(0) for match in CODEX_EXEC_SCAN.finditer(source))


def _shell_command_entries(name, args):
    """(command, own folder) per shell command of one call. The folder is None when the command has none of its own
    (the call's folder applies) and UNKNOWN_FOLDER when it has one that cannot be read."""
    if isinstance(args, dict):
        command = args.get('command', args.get('cmd', args.get('CommandLine', '')))
        if isinstance(command, str):
            yield command, None
    elif name == 'exec' and isinstance(args, str) and not _ambiguous_js(args):
        # Codex sends JavaScript source. Read literal fields of each tools.exec_command({...}) without evaluating it,
        # in any key order. A nested call keeps its own workdir: the session folder never stands in for it.
        # Reading stays one pass over the line: a call inside an object already read is not read again, an unreadable
        # object ends the reading (it runs to the end of the line), and at most CODEX_EXEC_CALLS calls are read. The calls
        # skipped this way give no evidence.
        calls, read_to = 0, 0
        for match in CODEX_EXEC_SCAN.finditer(args):
            if not match['call'] or match.start() < read_to:
                continue
            calls += 1
            if calls > CODEX_EXEC_CALLS:
                return
            read = _js_object(args, match.end())
            if read is None:
                return
            fields, read_to = read
            if not isinstance(fields.get('cmd'), str):
                continue
            workdir = fields.get('workdir')
            yield fields['cmd'], (UNKNOWN_FOLDER if workdir is COMPUTED else workdir)


def _shell_commands(name, args):
    for command, _ in _shell_command_entries(name, args):
        yield command


# Typed file writes: Claude Code, Gemini CLI and Antigravity (edit_file, replace_file_content, write_to_file).
WRITE_TOOLS = ('Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'replace', 'write_file', 'edit_file',
               'replace_file_content', 'multi_replace_file_content', 'write_to_file')
SOURCE_SUFFIXES = frozenset('.py .ts .tsx .js .jsx .go .rs .sql .java .c .cpp .h .cs .rb .php .swift .kt .sh .ipynb'.split())
DOCUMENT_SUFFIXES = frozenset('.md .mdx .txt .docx .pptx .xlsx .csv .pdf .eml'.split())


def artifact_kind(path):
    suffix = Path(path).suffix.casefold()
    if suffix in SOURCE_SUFFIXES:
        return 'coding'
    if suffix in DOCUMENT_SUFFIXES:
        return 'non_coding'
    return 'unknown'


# Coding vs executive evidence (forge-agnostic). Prompt vocabulary is never evidence: only successful typed writes,
# project commands and the local tree around the call's recorded working folder. Results reduce to the closed
# artifact enum before anything leaves the counter.
VCS_MARKERS = ('.git', '.hg', '.svn', '.jj', '.bzr')
PROJECT_MANIFESTS = frozenset((
    'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle',
    'build.gradle.kts', 'settings.gradle', 'Gemfile', 'composer.json', 'Package.swift', 'CMakeLists.txt', 'deno.json',
    'tsconfig.json', 'mix.exs', 'pubspec.yaml', 'build.sbt', 'stack.yaml', 'dune-project', 'Pipfile', 'poetry.lock'))
BUILD_FILES = PROJECT_MANIFESTS | frozenset((
    'Dockerfile', 'Containerfile', 'Makefile', 'Jenkinsfile', 'docker-compose.yml', 'docker-compose.yaml',
    'compose.yml', 'compose.yaml', '.gitlab-ci.yml', 'Taskfile.yml', 'justfile', 'vite.config.ts', 'vite.config.js',
    'next.config.js', 'next.config.mjs', 'webpack.config.js', 'babel.config.js', 'jest.config.js', 'vitest.config.ts'))
CI_FOLDERS = ('.github/workflows/', '.circleci/', '.buildkite/', '.gitlab/ci/')
CODE_SUFFIXES = SOURCE_SUFFIXES - {'.ipynb'} | frozenset(
    '.mjs .cjs .vue .svelte .scala .kts .dart .ex .exs .zig .hs .lua .m .mm .ps1 .tf'.split())
WEB_SUFFIXES = frozenset('.html .htm .css .scss .sass .less'.split())
BUSINESS_SUFFIXES = DOCUMENT_SUFFIXES | frozenset('.doc .xls .ppt .odt .ods .odp .rtf .tsv .key .pages .numbers'.split())
# Files that accompany software and say nothing about a business deliverable.
SOFTWARE_DOCS = frozenset(('readme', 'changelog', 'contributing', 'license', 'notice', 'agents', 'claude', 'security',
                           'code_of_conduct'))
MCP_DOCUMENT_WRITES = frozenset((
    'create_document', 'edit_document', 'batch_update_document', 'create_file', 'update_file', 'create_draft',
    'draft_email', 'update_draft', 'create_presentation', 'create_spreadsheet', 'append_values', 'update_values'))
PROJECT_COMMAND = re.compile(
    r'^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|dev|start|serve|lint|check|typecheck|preview)|'
    r'(?:npx\s+|pnpm\s+exec\s+)?(?:tsc|eslint|vite|next\s+(?:dev|build|start)|webpack|turbo\s+run)|'
    r'cargo\s+(?:build|run|check|clippy|bench)|go\s+(?:build|run|vet|generate)|'
    r'(?:make|cmake|ninja|bazel|gradle|\./gradlew|mvn|ant)|dotnet\s+(?:build|run|watch)|'
    r'(?:python[\d.]*\s+-m\s+(?:pdb|build|mypy|pylint))|(?:uv\s+run\s+)?(?:ruff|mypy|pylint|flake8)|'
    r'node\s+--inspect|docker\s+(?:build|compose\s+(?:up|build))|swift\s+build|flutter\s+(?:run|build))(?=\s|$)')
SCAFFOLD_COMMAND = re.compile(
    r'^(?:(?:npm|pnpm|yarn|bun)\s+(?:create|init)\b|npx\s+create-|cargo\s+(?:new|init)\b|go\s+mod\s+init\b|'
    r'uv\s+init\b|poetry\s+(?:new|init)\b|rails\s+new\b|django-admin\s+startproject\b|dotnet\s+new\b|'
    r'flutter\s+create\b)')
# Conservative shell reading. A successful call proves its commands ran and succeeded only when its line is plain simple
# commands joined by && alone. Anything else (comments, ; || | & redirections, subshells, here-docs, substitutions,
# escapes, operators inside quotes) gives no evidence at all: the result is unknown, never engineering.
# Any $-expansion (an operand such as "$@" after `set --`) and the builtins that end the shell or
# change its arguments (exit, return, set, exec) give no evidence either.
_UNSAFE_SHELL = re.compile(r'[#;|<>()`{}\\\r\n$]')
_FLOW_BUILTINS = frozenset(('exit', 'return', 'set', 'exec'))
_QUOTED = re.compile(r""""[^"]*"|'[^']*'""")


def _simple_commands(line):
    """The simple commands of one && chain as word lists, or None when the line is anything else."""
    if not isinstance(line, str) or not line.strip() or _UNSAFE_SHELL.search(line):
        return None
    if any('&' in quoted for quoted in _QUOTED.findall(line)):
        return None
    try:
        lexer = shlex.shlex(line, posix=True, punctuation_chars='&')
        lexer.whitespace_split = True
        lexer.commenters = ''
        tokens = list(lexer)
    except ValueError:
        return None
    commands, words = [], []
    for token in tokens:
        if set(token) == {'&'}:
            if token != '&&' or not words:
                return None    # a lone & backgrounds a command; &&& and empty links are not plain chains
            commands.append(words)
            words = []
        else:
            words.append(token)
    if not words:
        return None
    commands.append(words)
    if any(command[0] in _FLOW_BUILTINS or (command[0] in ('builtin', 'command') and _FLOW_BUILTINS & set(command[1:2]))
           for command in commands):
        return None
    return commands


# git modes whose success needs a repository at the folder (each verified to exit 128 or 129 outside one).
_GIT_REPO_MODES = frozenset((
    'status', 'add', 'commit', 'log', 'show', 'branch', 'tag', 'stash', 'worktree', 'blame', 'checkout', 'switch',
    'restore', 'reset', 'merge', 'rebase', 'fetch', 'pull', 'push', 'rev-parse', 'diff'))
_REV_PARSE_REPO = frozenset((
    '--show-toplevel', '--git-dir', '--absolute-git-dir', '--git-common-dir', '--is-inside-work-tree',
    '--is-inside-git-dir', '--is-bare-repository', '--show-prefix', '--show-cdup', '--abbrev-ref', '--verify',
    '--short', '-q', '--quiet', '--symbolic', '--symbolic-full-name'))
_HELP = frozenset(('-h', '--help', '--version', 'help'))


def _git_repository(words):
    """The folder argument (None for the current one) when this git command's success needs a repository there;
    False when it does not."""
    if words[:1] != ['git']:
        return False
    rest, gitdir = words[1:], None
    if rest[:1] == ['-C']:
        if len(rest) < 2:
            return False
        gitdir, rest = rest[1], rest[2:]
    if not rest or rest[0] not in _GIT_REPO_MODES:
        return False
    mode, args = rest[0], rest[1:]
    # Standard input, an end-of-options marker and help never tie success to a repository.
    if '-' in args or '--' in args or _HELP & set(args) or any(a.startswith('--no-index') for a in args):
        return False
    operands = [a for a in args if not a.startswith('-')]
    if mode == 'diff' and len(operands) > 1:
        return False    # outside a repository `git diff a b` compares two files and succeeds
    if mode == 'rev-parse' and not all(a.split('=', 1)[0] in _REV_PARSE_REPO for a in args if a.startswith('-')):
        return False    # --local-env-vars, --sq-quote, --parseopt and the like work anywhere
    return gitdir


ANCESTOR_LIMIT = 16
_CONTEXT_CACHE = {}
# Folders the search never reaches, like GIT_CEILING_DIRECTORIES (the home folder is always one).
CEILINGS = ()


def _absolute(path, base):
    """Join a recorded path to a recorded folder lexically. Never consults the process's own working folder."""
    if isinstance(path, os.PathLike):
        path = os.fspath(path)
    if not isinstance(path, str) or not path or path.startswith(('~', '$')) or '\x00' in path:
        return None
    candidate = Path(path)
    if not candidate.is_absolute():
        if not isinstance(base, str) or not base or not Path(base).is_absolute():
            return None
        candidate = Path(base) / candidate
    return Path(os.path.normpath(str(candidate)))


def _untrusted_link(path):
    """A link that the person (or anyone but the system) could have planted is not followed."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISLNK(st.st_mode):
        return False
    return os.name == 'nt' or st.st_uid != 0


def project_context(folder):
    """(vcs, project) for a recorded folder: True, False or None (cannot tell). Bounded and link-safe."""
    folder = _absolute(folder, None)
    if folder is None:
        return None, None
    key = str(folder)
    if key in _CONTEXT_CACHE:
        return _CONTEXT_CACHE[key]
    result = None, None
    chain = [folder, *folder.parents]
    # Every component on the way down must be real (or a system link), and the folder must still exist.
    if all(_untrusted_link(part) is False for part in reversed(chain[:-1])) and folder.is_dir():
        try:
            home = Path.home()
        except (KeyError, RuntimeError):
            home = None
        vcs = project = False
        for ancestor in chain[:ANCESTOR_LIMIT]:
            if ancestor == home or ancestor in CEILINGS or ancestor.parent == ancestor:
                break
            for name in VCS_MARKERS:
                marker = ancestor / name
                try:
                    st = os.lstat(marker)
                except OSError:
                    continue
                if stat.S_ISDIR(st.st_mode):
                    vcs = True
                elif name == '.git' and stat.S_ISREG(st.st_mode):
                    try:
                        with open(marker, 'rb') as handle:
                            vcs = vcs or handle.read(8) == b'gitdir: '
                    except OSError:
                        pass
            for name in PROJECT_MANIFESTS:
                try:
                    project = project or stat.S_ISREG(os.lstat(ancestor / name).st_mode)
                except OSError:
                    continue
            if vcs and project:
                break
        result = vcs, project
    _CONTEXT_CACHE[key] = result
    return result


def _within(path, folders):
    return any(path == folder or folder in path.parents for folder in folders)


def target_kind(path, base, vcs_folders=()):
    """Classify one successfully written file from its recorded location and the tree around it."""
    path = _absolute(path, base)
    if path is None:
        return 'unknown'
    name, suffix = path.name, path.suffix.casefold()
    text = path.as_posix()
    if name in BUILD_FILES or any(part in text for part in CI_FOLDERS):
        return 'coding'
    if suffix in BUSINESS_SUFFIXES:
        return 'unknown' if path.stem.casefold() in SOFTWARE_DOCS else 'non_coding'
    if suffix not in CODE_SUFFIXES | WEB_SUFFIXES | {'.ipynb'}:
        return 'unknown'
    vcs, project = project_context(path.parent)
    vcs = vcs or _within(path, vcs_folders)
    if suffix in CODE_SUFFIXES:
        # Source in a repository or a project tree is software; a loose script (CSV analysis in a scratch folder) is not.
        return 'coding' if vcs or project else 'unknown'
    if suffix == '.ipynb':
        return 'coding' if project else 'unknown'
    # Markup: maintained site components are software, a standalone mockup is a business deliverable.
    if project:
        return 'coding'
    return 'non_coding' if vcs is False and project is False else 'unknown'


def _str_or_none(path):
    return str(path) if path is not None else None


def _command_steps(line, base):
    """(words, folder) per simple command of a plain && chain, following `cd <folder>`; None for any other line."""
    commands = _simple_commands(line)
    if commands is None:
        return None
    folder, steps = base, []
    for words in commands:
        if words[0] == 'cd':
            if len(words) != 2:
                return None
            target = _absolute(words[1], folder)
            folder = str(target) if target is not None else None
        else:
            steps.append((words, folder))
    return steps


def command_signals(commands, base=None):
    """(kind, vcs folders) for one successful shell call: 'coding' for project build, debug or scaffold work.

    commands are command lines, or (command line, recorded folder) pairs when each carries its own folder. Only plain
    && chains count (see _simple_commands); every other line gives no evidence.
    """
    kind, vcs_folders = 'unknown', []
    for entry in commands:
        line, folder = entry if isinstance(entry, tuple) else (entry, base)
        for words, folder in _command_steps(line, folder) or ():
            command = ' '.join(words)
            gitdir = _git_repository(words)
            if gitdir is not False:
                target = _absolute(gitdir, folder) if gitdir is not None else _absolute(folder, None)
                if target is not None:
                    vcs_folders.append(target)
            elif SCAFFOLD_COMMAND.match(command):
                kind = 'coding'
            elif PROJECT_COMMAND.match(command) and any(project_context(folder)):
                kind = 'coding'
    return kind, vcs_folders


def ran_tests(line):
    """A successful call shows a test ran and passed only when a test is one of the simple commands of a plain chain."""
    return any(TEST_COMMAND.match(' '.join(words)) for words, _ in _command_steps(line, None) or ())


def _structural_tool_class(name, category, args):
    name = name if isinstance(name, str) else ''
    if name in ('Task', 'Agent', 'spawn_agent', 'collab_spawn_agent'):
        return 'subagent', 'ops'
    if name.startswith('mcp__') or name == 'call_mcp_tool':
        operation = name.rsplit('__', 1)[-1]
        return 'mcp', 'writing' if operation in ('create_document', 'edit_document', 'batch_update_document') else 'ops'
    if (category in ('edit/write', 'notebook') or name in WRITE_TOOLS
            or (name == 'exec' and isinstance(args, str) and not _ambiguous_js(args)
                and any(token['patch'] for token in CODEX_JS_TOKEN.finditer(args)))):
        return 'edit', 'coding'
    if category in ('search', 'web'):
        return 'search', 'research'
    if category == 'read':
        return 'read', 'research'
    if category == 'shell' or name in ('run_command', 'run_shell_command'):
        language = 'coding' if any(TEST_COMMAND.search(cmd) for cmd in _shell_commands(name, args)) else 'ops'
        return 'bash', language
    return 'other', 'unknown'


class SessionCounter:
    """Fed in the parser's single read pass. IDs and arguments remain ephemeral."""
    def __init__(self, provider):
        self.provider = provider
        self.turns, self.calls, self.results = {}, {}, {}
        self.quality_marks, self.quality_version = [], None
        self.meta, self.misc = {}, Counter()
        self.skills, self.mcp = Counter(), Counter()
        self.rate, self.cost, self.added, self.removed = None, None, None, None
        self.plugins = None
        self.weekly_peaks, self.short_peaks = {}, {}
        self.subscription = None
        self.turn = 0
        self.context = {}
        # provider-minutes-1: the model each in-window activity record names itself or through its own turn, keyed by
        # the record's instant (microseconds). In memory only; prepare keeps vendor codes (provider_minutes.stage).
        self.model_at = {}
        self.turn_model = None          # Codex: the model of the turn in progress, set by its turn_context only
        self.seq = 0
        self.sub_ids = set()
        self.stamp = None
        self.structural_calls = []
        self.benchmark_first = None
        self.benchmark_actions = {}
        self.benchmark_human = set()
        self.benchmark_lookback = set()
        self.benchmark_since = None
        self.root_id = None
        self.benchmark_usage = {}
        self.structural_ignored = []
        self.structural_edit_targets = {}
        self.structural_call_index = {}
        # Recorded working folder and literal commands per call: read in finish, never returned.
        self.structural_folders = {}
        self.structural_commands = {}
        self.structural_document_writes = set()
        self.structural_tests = set()
        self.verification_calls = set()
        self.receipt_times = {}
        self.structural_tokens = [0, 0, 0, 0]
        self.structural_token_total = 0
        self.structural_usage_seen = None
        self.structural_aborted = None
        self.tool_messages = []
        self.tool_message = None
        self.seen_in_window = False
        self.measurement = None
        self.pre_window = False
        self.baselines = {}
        self.boundary_fields = set()
        # 7.20 delivery evidence (R9): only what the session record itself shows, in-window records only
        # skill_calls_recorded: the record shows that skill use is logged at all (any Skill tool_use or typed slash
        # command, Claude only); without it a missing kit-skill load is not evidence of «not loaded».
        self.delivery = {'instructions_recorded': False, 'kit_block_seen': False, 'kit_skill_loaded': False,
                         'skill_calls_recorded': False}

    def _instruction_text(self, text):
        """A logged instruction text: recorded, and seen when it holds the kit's start marker."""
        if not (isinstance(text, str) and text.strip()):
            return                                  # a path without logged text is no evidence
        self.delivery['instructions_recorded'] = True
        if KIT_START in text:
            self.delivery['kit_block_seen'] = True

    def feed(self, d, timestamp, in_window):
        p = (d.get('payload') or {}) if self.provider == 'codex' else d
        typ = d.get('type')
        if timestamp is not None and not d.get('isSidechain'):
            stamp = timestamp.timestamp()
            self.benchmark_first = stamp if self.benchmark_first is None else min(self.benchmark_first, stamp)
        if self.provider == 'codex' and typ == 'session_meta':
            self.meta.update(p)
            self.root_id = p.get('id')
            self.quality_version = p.get('cli_version')
            self.turn_model = None
        elif self.provider == 'claude' and not self.root_id:
            self.root_id = d.get('sessionId')
        origin = d.get('origin')
        explicit_human = (
            (typ == 'user' and isinstance(origin, dict) and origin.get('kind') == 'human')
            or (typ == 'event_msg' and p.get('type') == 'user_message' and p.get('author') == 'human')
            or (typ == 'USER_INPUT' and d.get('source') == 'USER_EXPLICIT')
            or (typ == 'norm.input' and d.get('human') is True))
        # Provider exclusions come first (the readers drop them); then the Paseo join, then the provider's person mark;
        # a conflict between the two is unknown (paseo_author.resolve). Codex turns are joined in read_codex.
        sender = paseo_author.resolve(paseo_author.author(d, self.provider), explicit_human) if self.provider == 'claude' else None
        if sender == 'person':
            from diagnose import person_text, text_of
            if not person_text(text_of((d.get('message') or {}).get('content'))):
                sender = None       # a relay or automated text stays excluded even with a typed Paseo id
        if sender is not None:
            explicit_human = sender == 'person'
        if timestamp is not None and self.benchmark_since is not None and not in_window:
            offset = (self.benchmark_since - timestamp).total_seconds()
            if 0 <= offset < 1800:
                # Codex builds its lookback in diagnose.read_codex, after the per-turn Paseo join.
                is_person = (typ in ('USER_INPUT', 'norm.input') or typ == 'user' and not d.get('isMeta') and not d.get('isSidechain'))
                if is_person:
                    from diagnose import person_text, text_of

                    content = p.get('message') if self.provider == 'codex' else (d.get('message') or {}).get('content', d.get('content'))
                    if sender != 'agent' and person_text(text_of(content)):
                        self.benchmark_lookback.add((timestamp.timestamp(), 'person' if explicit_human else 'unknown'))
        if self.provider == 'codex':
            # The turn's own model, also from a turn_context logged before the window starts; a new turn whose context is
            # not logged yet proves no model (provider-minutes-1). Only two equal, present turn ids prove the same turn: a
            # turn start without an id (or after a context without one) clears the model, so it is unknown, never carried.
            if typ == 'turn_context':
                self.turn_model = (p.get('turn_id'), p.get('model'))
            elif (typ == 'event_msg' and p.get('type') in ('task_started', 'turn_started') and self.turn_model
                    and (p.get('turn_id') is None or p.get('turn_id') != self.turn_model[0])):
                self.turn_model = None
        cumulative = [('totalCostUSD', 'cost'), ('totalLinesAdded', 'added'), ('totalLinesRemoved', 'removed')]
        if not in_window:
            if self.measurement is None and not self.seen_in_window and timestamp is not None:
                self.pre_window = True
                for key, attr in cumulative:
                    if numeric(d.get(key)):
                        self.baselines[attr] = d[key]
            return
        self.seen_in_window = True
        self.seq += 1
        self.stamp = timestamp
        if explicit_human and timestamp is not None:
            self.benchmark_human.add(timestamp.timestamp())
        if self.provider == 'claude':
            self.meta.update({k: d[k] for k in ('entrypoint', 'version', 'cwd') if k in d})
            m = d.get('message') or {}
            if typ == 'assistant' and not d.get('isSidechain'):
                self.model_mark(timestamp, m.get('model'))
                _record_quality(self.quality_marks, timestamp, d.get('version'), m.get('model'),
                                d.get('effort', d.get('perTurnEffort', m.get('effort'))))
                key = m.get('id') or d.get('uuid') or str(self.seq)
                row = self.turns.setdefault(key, {'time': timestamp.isoformat(), 'tools': []})
                if m.get('content'):
                    self.benchmark_actions.setdefault(key, timestamp.timestamp())
                if isinstance(m.get('usage'), dict):
                    components = [max(0, int(n)) for n in _token_components(m['usage'], 'claude')]
                    first = dt.datetime.fromisoformat(row['time']).timestamp()
                    self.benchmark_usage[key] = (first, sum(components), components[1], components[2])
                for k, v in {'model': m.get('model'), 'usage': m.get('usage'), 'effort': d.get('effort', d.get('perTurnEffort', m.get('effort'))),
                             'stop': m.get('stop_reason'), 'mode': d.get('permissionMode'), 'sandbox': d.get('sandboxed'),
                             'network': d.get('network_access'), 'hook_count': d.get('hookCount'), 'hook_errors': d.get('hookErrors')}.items():
                    if v is not None:
                        if k == 'usage':
                            row.setdefault(k, {}).update(v)
                        else:
                            row[k] = v
                for b in m.get('content') or []:
                    if isinstance(b, dict) and b.get('type') == 'tool_use':
                        self.call(b.get('id') or str(self.seq), b.get('name', ''), b.get('input') or {}, row)
            if typ == 'user':
                content = m.get('content')
                for b in (content if isinstance(content, list) else []):
                    if isinstance(b, dict) and b.get('type') == 'tool_result' and b.get('tool_use_id'):
                        self.record_receipt(b['tool_use_id'], bool(b.get('is_error', False)))
                typed = content if isinstance(content, str) else ' '.join(
                    b.get('text', '') for b in content or [] if isinstance(b, dict) and isinstance(b.get('text'), str))
                if KIT_COMMAND_RE.search(typed):          # 7.20: a typed /8hats-… command loads that kit skill (direct evidence);
                    self.delivery['kit_skill_loaded'] = True   # another slash command (/clear) says nothing about skill logging
                    self.delivery['skill_calls_recorded'] = True
            attachment = d.get('attachment')
            if typ == 'attachment' and isinstance(attachment, dict) and attachment.get('type') == 'instructions':
                # 7.20 (R9): Claude Code logs the instruction files it injected, each file's whole text in files[].content
                for f in attachment.get('files') or []:
                    if isinstance(f, dict):
                        self._instruction_text(f.get('content'))
            rate = _mapping(d.get('rate_limit_info'))
            if numeric_percent(rate.get('utilization')):
                use = min(rate['utilization'], 1) * 100
                self.rate = max(self.rate or 0, use)
                if self.measurement is None:
                    _record_peak(self.weekly_peaks, _week_start(timestamp), use)
            if d.get('isSidechain'):
                self.misc['sub'] = 1
            for key, attr in [('totalCostUSD', 'cost'), ('totalLinesAdded', 'added'), ('totalLinesRemoved', 'removed')]:
                if numeric(d.get(key)):
                    # An observed event does not establish the lifetime counter's starting value.
                    baseline = (None if self.measurement else
                                self.baselines.get(attr, None if self.pre_window else 0))
                    if baseline is None or d[key] < baseline:
                        self.boundary_fields.add(attr)
                        setattr(self, attr, None)
                    elif attr not in self.boundary_fields:
                        setattr(self, attr, d[key] - baseline)
            if typ == 'pr-link':
                self.misc['pr'] += 1
            if typ == 'system' and ('compact' in str(d.get('subtype', ''))):
                self.misc['compact'] += 1
            if typ in ('error', 'retry') or d.get('subtype') in ('api_error', 'retry'):
                self.misc['errors'] += 1
                if typ == 'retry' or d.get('subtype') == 'retry':
                    self.misc['retries'] += 1
            if typ == 'system' and d.get('subtype') == 'turn_aborted':
                self.structural_aborted = (self.structural_aborted or 0) + 1
            if d.get('permissionDecision') == 'deny':
                self.misc['denials'] += 1
        elif self.provider == 'antigravity':
            if isinstance(d.get('source'), str) and d['source']:
                self.meta.setdefault('source', d['source'])
            if typ == 'PLANNER_RESPONSE':
                self.model_mark(timestamp, d.get('model'))
                key = str(d.get('step_index') if d.get('step_index') is not None else self.seq)
                row = self.turns.setdefault(key, {'time': timestamp.isoformat() if timestamp else '', 'tools': []})
                if timestamp is not None and (d.get('content') or d.get('tool_calls') or d.get('toolCalls')):
                    self.benchmark_actions.setdefault(key, timestamp.timestamp())
                model = d.get('model')
                if isinstance(model, str) and model:
                    row['model'] = model
                if any(d.get(k) is not None for k in ('input_tokens', 'output_tokens', 'cache_read_tokens')):
                    row['usage'] = {
                        'input_tokens': _safe_int(d.get('input_tokens')),
                        'output_tokens': _safe_int(d.get('output_tokens')),
                        'cache_read_input_tokens': _safe_int(d.get('cache_read_tokens')),
                    }
                    self.record_benchmark_usage(key, row)
                tool_calls = d.get('tool_calls')
                if isinstance(tool_calls, list):
                    for tc in tool_calls:
                        if isinstance(tc, dict):
                            tc_name = tc.get('name') if isinstance(tc.get('name'), str) else ''
                            tc_args = tc.get('args') if isinstance(tc.get('args'), dict) else {}
                            call_id = f"{key}:{len(row['tools'])}"
                            self.call(call_id, tc_name, tc_args, row)
                            if tc.get('status') in ('success', 'error', 'failed'):
                                self.record_receipt(call_id, tc['status'] != 'success')
            elif typ == 'ERROR_MESSAGE':
                self.misc['errors'] += 1
        elif isinstance(typ, str) and typ.startswith('norm.'):
            self._normalised(d, typ, timestamp)
        elif self.provider == 'gemini':
            if typ == 'gemini':
                self.model_mark(timestamp, d.get('model'))
                raw_id = d.get('id')
                key = raw_id if isinstance(raw_id, str) and raw_id else str(self.seq)
                row = self.turns.setdefault(key, {'time': timestamp.isoformat() if timestamp else '', 'tools': []})
                if timestamp is not None and (d.get('content') or d.get('tool_calls') or d.get('toolCalls')):
                    self.benchmark_actions.setdefault(key, timestamp.timestamp())
                model = d.get('model')
                if isinstance(model, str) and model:
                    row['model'] = model
                toks = d.get('tokens')
                if isinstance(toks, dict):
                    row['usage'] = {
                        'input_tokens': _safe_int(toks.get('input')),
                        'output_tokens': _safe_int(toks.get('output')) + _safe_int(toks.get('thoughts')),
                        'cache_read_input_tokens': _safe_int(toks.get('cached')),
                    }
                    self.record_benchmark_usage(key, row, toks.get('total'))
                tool_calls = d.get('toolCalls')
                if isinstance(tool_calls, list):
                    for tc in tool_calls:
                        if isinstance(tc, dict):
                            tc_id = tc.get('id')
                            call_id = tc_id if isinstance(tc_id, str) and tc_id else f"{key}:{len(row['tools'])}"
                            tc_name = tc.get('name') if isinstance(tc.get('name'), str) else ''
                            tc_args = tc.get('args') if isinstance(tc.get('args'), dict) else {}
                            self.call(call_id, tc_name, tc_args, row)
                            if 'status' in tc:
                                self.results[call_id] = tc.get('status') in ('error', 'failed')
                                if tc.get('status') in ('success', 'completed'):
                                    self.record_receipt(call_id, False)
            elif typ == 'error':
                self.misc['errors'] += 1
        else:
            kind = p.get('type')
            if typ == 'turn_context':
                key = p.get('turn_id')
                if key is not None:
                    self.turn = key
                self.context = p
                # Context describes a turn, not a separate assistant message.
            if typ == 'event_msg' and kind in ('task_started', 'turn_started', 'user_message'):
                self.turn = p.get('turn_id', self.seq)
            key = str(p.get('turn_id', self.turn))
            if (typ == 'turn_context' or kind in ('task_started', 'turn_started', 'user_message',
                    'agent_message', 'function_call_output', 'custom_tool_call_output', 'message')):
                self.tool_message = None
            assistant = (typ == 'event_msg' and kind in ('token_count', 'agent_message')) or (typ == 'response_item' and
                        (kind in ('function_call', 'custom_tool_call') or p.get('role') == 'assistant'))
            if assistant:
                rec_turn = p.get('turn_id')
                proven_model = (self.turn_model[1]
                                if self.turn_model and (rec_turn is None or self.turn_model[0] == rec_turn)
                                else None)
                self.model_mark(timestamp, proven_model)
                _record_quality(self.quality_marks, timestamp, self.quality_version, proven_model,
                                self.context.get('effort') if proven_model else None)
                row = self.turns.setdefault(key, {'time': timestamp.isoformat(), 'tools': []})
                row.update({k: v for k, v in {'model': self.context.get('model'), 'effort': self.context.get('effort'),
                            'mode': self.context.get('approval_policy'), 'sandbox_policy': self.context.get('sandbox_policy')}.items() if v is not None})
                if kind == 'token_count':
                    info = p.get('info') or {}
                    usage = info.get('last_token_usage')
                    cumulative = info.get('total_token_usage')
                    if isinstance(usage, dict) and (cumulative is None or cumulative != self.structural_usage_seen):
                        self.structural_usage_seen = cumulative
                        components = [max(0, int(value)) for value in _token_components(usage, 'codex')]
                        self.structural_tokens = [a + b for a, b in zip(self.structural_tokens, components)]
                        total = usage.get('total_tokens')
                        self.structural_token_total += int(total) if numeric(total) else sum(components)
                        self.benchmark_usage[self.seq] = (timestamp.timestamp(),
                            int(total) if numeric(total) else sum(components), components[1], components[2])
                    if isinstance(usage, dict):
                        row['usage'] = usage  # last snapshot per turn wins
                    rate_limits = _mapping(p.get('rate_limits'))
                    if rate_limits and self.measurement is None:
                        _codex_windows(rate_limits, timestamp, self.weekly_peaks, self.short_peaks)
                        snapshot = _codex_subscription(rate_limits)
                        if self.subscription is None or timestamp.timestamp() >= self.subscription[0]:
                            self.subscription = (timestamp.timestamp(), snapshot)
                    for limit in rate_limits.values():
                        if isinstance(limit, dict) and numeric(limit.get('used_percent')):
                            self.rate = max(self.rate or 0, limit['used_percent'])
                if kind in ('function_call', 'custom_tool_call'):
                    args = p.get('arguments', p.get('input', {}))
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except ValueError:
                            if p.get('name') not in ('exec', 'apply_patch'):
                                args = {}
                    if self.tool_message is None:
                        self.tool_message = {'tools': []}
                        self.tool_messages.append(self.tool_message)
                    call_key = p.get('call_id') or str(self.seq)
                    if call_key not in self.calls:
                        self.tool_message['tools'].append(p.get('name', ''))
                    self.call(call_key, p.get('name', ''), args, row)
            if typ == 'response_item' and kind == 'message' and p.get('role') in ('developer', 'user'):
                # 7.20 (R9): only the AGENTS.md instructions message Codex injected shows the standing instructions were
                # recorded («# AGENTS.md instructions for …», <INSTRUCTIONS>, older <user_instructions>). A developer
                # message alone (permissions, sandbox, …) says nothing about them and does not count.
                for b in p.get('content') or []:
                    text = b.get('text') if isinstance(b, dict) else None
                    if isinstance(text, str) and CODEX_INSTRUCTIONS_RE.search(text):
                        self._instruction_text(text)
            if typ == 'response_item' and kind in ('function_call_output', 'custom_tool_call_output'):
                output = p.get('output')
                if isinstance(output, list):
                    # Newer Codex sends the output as content items; read their text the same way.
                    output = '\n'.join(item.get('text', '') for item in output
                                       if isinstance(item, dict) and isinstance(item.get('text'), str))
                text = output if isinstance(output, str) else None
                if isinstance(output, str):
                    try:
                        output = json.loads(output)
                    except ValueError:
                        match = re.search(r'(?:exit(?:ed with)? code|Process exited with code)\s*(?::\s*)?(-?\d+)', output, re.I)
                        output = {'exit_code': int(match.group(1))} if match else {}
                if isinstance(output, dict) and isinstance(output.get('exit_code'), int):
                    self.record_receipt(p.get('call_id'), output['exit_code'] != 0,
                                        executed=output['exit_code'] not in (126, 127))
                elif text is not None and re.fullmatch(r'Success(?:\.\s[\s\S]*)?', text.strip()):
                    # apply_patch receipt: "Success" or "Success. Updated the following files: …".
                    self.record_receipt(p.get('call_id'), False)
            if kind in ('context_compacted', 'compaction') or typ == 'compacted':
                self.misc['compact'] += 1
            if kind in ('error', 'retry', 'api_error'):
                self.misc['errors'] += 1
                if kind == 'retry':
                    self.misc['retries'] += 1
            if typ == 'event_msg' and kind in ('task_started', 'turn_started', 'task_complete', 'turn_aborted'):
                self.structural_aborted = (self.structural_aborted or 0) + (kind == 'turn_aborted')
            if kind in ('approval_rejected', 'permission_denied'):
                self.misc['denials'] += 1
            if kind == 'collab_agent_spawn_begin':
                self.sub_ids.add(p.get('call_id') or str(self.seq))

    def _normalised(self, d, typ, timestamp):
        """Kimi (kimi_history) and Paseo-timeline records, already reduced to one stream: reply, result, retry,
        interrupt, compaction. Ids and arguments stay ephemeral, as for the other providers."""
        if typ == 'norm.reply':
            self.model_mark(timestamp, d.get('model'))     # Kimi and Paseo timelines record none: unknown
            key = d.get('id') or str(self.seq)
            row = self.turns.setdefault(key, {'time': timestamp.isoformat() if timestamp else '', 'tools': []})
            if timestamp is not None and (d.get('content') or d.get('calls')):
                self.benchmark_actions.setdefault(key, timestamp.timestamp())
            model = d.get('model')
            if isinstance(model, str) and model:
                row['model'] = model
            if isinstance(d.get('usage'), dict):
                row['usage'] = dict(d['usage'])
                if timestamp is not None:
                    self.record_benchmark_usage(key, row)
            for call in d.get('calls') or ():
                self.call(call['id'], call.get('name') or '', call.get('args') or {}, row)
                if call.get('status') in ('completed', 'failed', 'error', 'canceled', 'cancelled'):
                    self.record_receipt(call['id'], call['status'] != 'completed')
        elif typ == 'norm.result':
            self.record_receipt(d['call'], bool(d.get('error')))
        elif typ == 'norm.retry':
            self.misc['errors'] += 1
            self.misc['retries'] += 1
        elif typ == 'norm.interrupt':
            self.structural_aborted = (self.structural_aborted or 0) + 1
        elif typ == 'norm.compaction':
            self.misc['compact'] += 1

    def model_mark(self, timestamp, model):
        if timestamp is not None:
            self.model_at.setdefault(round(timestamp.timestamp() * 1_000_000), []).append(
                model if isinstance(model, str) else None)

    def record_benchmark_usage(self, key, row, total=None):
        components = tuple(max(0, int(n)) for n in _token_components(row['usage'], self.provider))
        stamp = dt.datetime.fromisoformat(row['time']).timestamp()
        self.benchmark_usage[key] = (stamp, int(total) if numeric(total) else sum(components),
                                     components[1], components[2])

    def record_receipt(self, key, error, *, executed=False):
        self.results[key] = error
        if self.stamp is not None and (not error or executed):
            self.receipt_times.setdefault(key, self.stamp.timestamp())

    def call(self, key, name, args, row):
        if key in self.calls:
            return
        category = ALLOW['tool_map'].get(name)
        if category is None and self.provider:
            h_entry = registry_loader.harness(self.provider)
            if isinstance(h_entry, dict):
                category = ((h_entry.get('telemetry') or {}).get('tool_map') or {}).get(name)
        if category is None:
            category = 'other'
        self.calls[key] = category
        if self.stamp is not None:
            self.structural_call_index[key] = len(self.structural_calls)
            kind, _ = _structural_tool_class(name, category, args)
            self.structural_calls.append((self.stamp.timestamp(), (kind, 'unknown')))
        session_folder = self.context.get('cwd') if isinstance(self.context, dict) else None
        session_folder = session_folder if isinstance(session_folder, str) else self.meta.get('cwd')
        recorded = next((args[k] for k in ('workdir', 'cwd', 'Cwd') if isinstance(args, dict) and k in args), None)
        folder = _absolute(recorded, session_folder) if isinstance(recorded, str) else _absolute(session_folder, None)
        self.structural_folders[key] = str(folder) if folder is not None else None
        if category == 'shell':
            commands = [(command, self.structural_folders[key] if own is None else
                         None if own is UNKNOWN_FOLDER else _str_or_none(_absolute(own, self.structural_folders[key])))
                        for command, own in _shell_command_entries(name, args)]
            if commands:
                self.structural_commands[key] = commands
        if name.startswith('mcp__') and name.rsplit('__', 1)[-1] in MCP_DOCUMENT_WRITES:
            self.structural_document_writes.add(key)
        if name in WRITE_TOOLS and isinstance(args, dict):
            path = (args.get('file_path') or args.get('notebook_path') or args.get('path') or args.get('Path')
                    or args.get('TargetFile'))
            if isinstance(path, str) and path:
                self.structural_edit_targets[key] = [path]
        if name in ('apply_patch', 'exec') and isinstance(args, str):
            paths = re.findall(r'^\*\*\* (?:Add|Update|Delete|Move to) File: (.+)$', args, re.M)
            if paths:
                self.structural_edit_targets[key] = paths
        # A test run is coding evidence only when the call's success proves the test itself ran and passed.
        if any(ran_tests(cmd) for cmd in _shell_commands(name, args)):
            self.structural_tests.add(key)
        if category == 'shell' and any(verification_command(cmd) for cmd in _shell_commands(name, args)):
            self.verification_calls.add(key)
        row['tools'].append(category)
        if name in ('Agent', 'Task', 'spawn_agent'):
            self.sub_ids.add(key)
        if name == 'Skill' and isinstance(args, dict) and isinstance(args.get('skill'), str):
            self.skills[args['skill']] += 1
            if self.provider == 'claude':
                self.delivery['skill_calls_recorded'] = True
                if KIT_SKILL_RE.fullmatch(args['skill'].lstrip('/')):    # 7.20: a kit skill (no plugin prefix)
                    self.delivery['kit_skill_loaded'] = True
        # 7.20 (R9 review): Codex logs have no explicit skill-load event. A SKILL.md path in tool arguments is not
        # load evidence (an echo or a failed read carries the same path), so Codex skill_loaded stays null + not_in_logs.
        if name.startswith('mcp__'):
            parts = name.split('__')
            if len(parts) >= 3:
                self.mcp[name if any(c.isspace() for c in name) else parts[1]] += 1
        elif name == 'call_mcp_tool' and isinstance(args, dict) and isinstance(args.get('ServerName'), str) and args['ServerName']:
            self.mcp[args['ServerName']] += 1
        if category == 'shell':
            for command in _shell_commands(name, args):
                if GIT_COMMIT_COMMAND.search(command):
                    self.misc['commit'] += 1
                if TEST_COMMAND.search(command):
                    self.misc['test'] += 1

    def finish(self):
        self.misc['sub'] = max(self.misc.get('sub', 0), len(self.sub_ids))
        matched, failed = Counter(), Counter()
        for key, error in self.results.items():
            if key in self.calls:
                matched[self.calls[key]] += 1
                failed[self.calls[key]] += int(error)
        # Only successful typed edits establish that a file was touched.
        touched = {path for key, paths in self.structural_edit_targets.items()
                   if self.results.get(key) is False for path in paths}
        # Repository evidence observed at the time: folders where a repository-only command succeeded.
        signals = {key: command_signals(commands)
                   for key, commands in self.structural_commands.items() if self.results.get(key) is False}
        vcs_folders = [folder for _, folders in signals.values() for folder in folders]
        for key in (self.structural_edit_targets.keys() | self.structural_tests | signals.keys()
                    | self.structural_document_writes):
            if self.results.get(key) is not False:
                continue
            i = self.structural_call_index.get(key)
            if i is None:
                continue
            stamp, (kind, _) = self.structural_calls[i]
            folder = self.structural_folders.get(key)
            kinds = {target_kind(path, folder, vcs_folders)
                     for path in self.structural_edit_targets.get(key, ())} - {'unknown'}
            if key in self.structural_tests or signals.get(key, ('unknown',))[0] == 'coding':
                kinds.add('coding')
            if key in self.structural_document_writes:
                kinds.add('non_coding')
            self.structural_calls[i] = (stamp, (kind, 'mixed' if len(kinds) > 1 else next(iter(kinds), 'unknown')))
        check_evidence = []
        for key in self.structural_edit_targets.keys() | self.verification_calls:
            index = self.structural_call_index.get(key)
            receipt = self.receipt_times.get(key)
            if index is None or receipt is None:
                continue
            start = self.structural_calls[index][0]
            if receipt < start:
                continue
            if self.results.get(key) is False and any(
                    artifact_kind(path) == 'coding' for path in self.structural_edit_targets.get(key, ())):
                check_evidence.append((start, receipt, 'code_edit'))
            if key in self.verification_calls:
                check_evidence.append((start, receipt, 'check'))
        return {'quality_marks': self.quality_marks, 'provider': self.provider, 'meta': self.meta, 'turns': list(self.turns.values()), 'tools': dict(Counter(self.calls.values())),
                'matched': dict(matched), 'failed': dict(failed), 'skills': dict(self.skills), 'mcp': dict(self.mcp),
                'misc': dict(self.misc), 'rate': self.rate, 'cost': self.cost, 'added': self.added, 'removed': self.removed,
                'plugins': self.plugins, 'tool_messages': self.tool_messages if self.provider == 'codex' else list(self.turns.values()),
                'boundary_fields': sorted(self.boundary_fields), 'delivery': dict(self.delivery),
                'weekly_peaks': self.weekly_peaks, 'short_peaks': self.short_peaks,
                'subscription': self.subscription,
                'check_evidence': sorted(check_evidence),
                'structural_calls': self.structural_calls, 'structural_ignored': self.structural_ignored, 'structural_tokens': self.structural_tokens,
                'structural_token_total': self.structural_token_total, 'structural_aborted': self.structural_aborted,
                'structural_files_touched': len(touched) if touched else None,
                'benchmark_first': self.benchmark_first, 'benchmark_usage': list(self.benchmark_usage.values()),
                'benchmark_human': sorted(self.benchmark_human),
                'model_at': self.model_at,
                'benchmark_missing_usage': sorted(stamp for key, stamp in self.benchmark_actions.items()
                                                  if key not in self.benchmark_usage)}


def _probe(cmd, keep_output=False, *, full_output=False, strict=False, env=None):
    """Run a short local probe. Capture output only when requested, never for the gh token.
    Strict callers distinguish missing permissions from other process failures."""
    try:
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, timeout=PROBE_SECONDS,
                           stdout=subprocess.PIPE if keep_output else subprocess.DEVNULL,
                           stderr=subprocess.STDOUT if keep_output else subprocess.DEVNULL,
                           env=env if env is not None else dict(os.environ, GH_HOST='github.com', GH_PROMPT_DISABLED='1', NO_COLOR='1'),
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except PermissionError:
        if strict:
            raise
        return None, ''
    except (OSError, subprocess.SubprocessError, ValueError):
        return None, ''
    out = r.stdout.decode('utf-8', 'replace') if keep_output and r.stdout else ''
    return r.returncode, out if full_output else out[:200]


def _which(name):
    return shutil.which(name)


def _version(text, major_only=False):
    """The kit's parse_version (the first M.m[.p] in the text) cut to major.minor, or major for Node.js; None otherwise."""
    m = re.search(r'(\d+)\.(\d+)(?:\.(\d+))?', text or '')
    if not m:
        return None
    major, minor = int(m.group(1)), int(m.group(2))
    if major > 999 or minor > 999:
        return None
    return str(major) if major_only else f'{major}.{minor}'


def computer_check():
    """Port of agent-kit computer_check without the HEAD probes. Only yes/no and version numbers are kept: no
    executable paths, user names, proxy addresses, tokens or raw probe output. Each probe has a 3-second limit."""
    system = platform.system()
    os_name = 'windows' if system.lower().startswith('win') else 'macos' if system == 'Darwin' else 'linux'
    machine = platform.machine().lower()
    # macOS without the Command Line Tools: /usr/bin/git and /usr/bin/python3 are stubs that open an install dialog.
    clt = os_name != 'macos' or _probe(['xcode-select', '-p'])[0] == 0
    tools, executables = {}, {}
    for name in COMPUTER_TOOLS:
        exe = _which(name)
        if not clt and name == 'git':
            exe = None                                     # no Command Line Tools: git is not there; never run the stub
        if not clt and name == 'python3' and exe and Path(exe).parent == Path('/usr/bin'):
            exe = None
        version = None
        if exe is None and name == 'python3':              # the kit: PATH python3, else the interpreter running this
            exe = sys.executable or None
            if exe:
                version = f'{sys.version_info[0]}.{sys.version_info[1]}'
        elif exe:
            code, out = _probe([exe, '--version'], keep_output=True)
            version = _version(out, name == 'node') if code == 0 else None
        executables[name] = exe
        tools[name] = {'present': bool(exe), 'version': version}
    signed_in = bool(executables['gh']) and _probe([executables['gh'], 'auth', 'token', '--hostname', 'github.com'])[0] == 0
    try:
        proxy = bool(urllib.request.getproxies().get('https'))
    except Exception:                                      # a broken system proxy setting is not a configured proxy
        proxy = False
    reachable = {host: None for host in REACHABLE_HOSTS}
    return {'os': os_name, 'arch': 'arm64' if machine in ('arm64', 'aarch64') else 'x64', 'tools': tools,
            'github_signed_in': signed_in, 'claude_code': bool(_which('claude')), 'codex': bool(_which('codex')),
            'https_proxy': proxy, 'reachable': reachable, 'suggested_defaults': suggested_defaults(signed_in, proxy, reachable)}


# 7.24: the minimal machine/agent binding of the free Checkup. A closed block of
# enums, numbers and the one-way machine fingerprint.
# Never a host name, user name, path, serial number, raw machine id, MAC/IP address, time zone or the device token.
BINDING_SCHEMA = 'checkup-binding-2'
BINDING_RUNNERS = ('paseo', 'claude', 'codex', 'claude-codex', 'other')
BINDING_ASSISTANTS = (('claude_code', 'claude'), ('codex', 'codex'))
_BINDING_CODEX_ENV = ('CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_MANAGED_BY_NPM',
                      'CODEX_MANAGED_BY_BUN', 'CODEX_MANAGED_BY_PNPM')     # = flow.CODEX_ENV
_MAJOR = re.compile(r'[0-9]{1,3}')


def device_file():
    """~/.8hats/device.json: the one key of this device, shared by the Checkup and Base,
    or EIGHTHATS_DEVICE_FILE (tests). No older file is read."""
    env = os.environ.get('EIGHTHATS_DEVICE_FILE')
    return Path(env).expanduser() if env else Path.home() / '.8hats' / 'device.json'


def read_device():
    """The device.json object when it is a regular file of this account, private (0600) on POSIX; else None."""
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
    try:
        fd = os.open(str(device_file()), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        if os.name == 'posix' and (st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077):
            return None
        chunks, total = [], 0
        while total < 65536:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
    except OSError:
        return None
    finally:
        os.close(fd)
    try:
        doc = json.loads(b''.join(chunks).decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        return None
    return doc if isinstance(doc, dict) else None


def _device_folder():
    folder = device_file().parent
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name == 'posix':
        st = os.lstat(str(folder))
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
            raise OSError('unsafe device folder')
        os.chmod(str(folder), 0o700)
    return folder


def _device_temp(doc):
    folder = _device_folder()
    tmp = folder / f'.device.{secrets.token_hex(8)}.tmp'
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0), 0o600)
    try:
        os.write(fd, json.dumps(doc).encode('utf-8'))
        os.fsync(fd)
    finally:
        os.close(fd)
    return tmp


def write_device(doc):
    """Write device.json atomically: folder 0700, file 0600, temp file + rename."""
    tmp = _device_temp(doc)
    try:
        os.replace(str(tmp), str(device_file()))
    finally:
        try:
            os.unlink(str(tmp))
        except OSError:
            pass


def _os_major(os_name):
    try:
        if os_name == 'macos':
            major = (platform.mac_ver()[0] or '').split('.')[0]
        elif os_name == 'windows':
            major = '11' if sys.getwindowsversion().build >= 22000 else platform.release()
        else:
            return None                            # the Linux distribution is not read
    except Exception:
        return None
    return major if isinstance(major, str) and _MAJOR.fullmatch(major) else None


def _assistant(cli):
    exe = _which(cli)
    if not exe:
        return {'present': False, 'major': None}
    code, out = _probe([exe, '--version'], keep_output=True)
    match = re.search(r'[0-9]+', out or '') if code == 0 else None
    major = match.group(0) if match and _MAJOR.fullmatch(match.group(0)) else None
    return {'present': True, 'major': major}


def binding_runner(agent=None, env=None):
    """The program that ran this Checkup; the same rule as the device metadata, 'other' instead of null."""
    env = os.environ if env is None else env
    claude, codex = env.get('CLAUDECODE') == '1', any(env.get(k) for k in _BINDING_CODEX_ENV)
    if env.get('PASEO_AGENT_ID'):
        return 'paseo'
    if claude and codex:
        return 'claude-codex'
    if claude or codex:
        return 'claude' if claude else 'codex'
    return {'claude': 'claude', 'claude-code': 'claude', 'codex': 'codex'}.get(agent, 'other')


def checkup_binding(agent=None):
    """The binding block (checkup-binding-2). machine_fingerprint is the one-way machine code made with the account
    salt 8Hats gave at the first sign-in (device.json); before any sign-in, or when this computer gives no machine id,
    it is null. The OS machine id and the user name never leave the computer."""
    import device_key
    doc = read_device()
    stored = doc.get('machine_fingerprint') if isinstance(doc, dict) else None
    fresh = device_key.machine_fingerprint(doc.get('account_salt')) if isinstance(doc, dict) else None
    system = platform.system()
    os_name = 'windows' if system.lower().startswith('win') else 'macos' if system == 'Darwin' else 'linux'
    return {'schema': BINDING_SCHEMA,
            'machine_fingerprint': fresh if fresh is not None and fresh == stored else None,   # a copied file gives null
            'os': os_name, 'os_major': _os_major(os_name),
            'arch': 'arm64' if platform.machine().lower() in ('arm64', 'aarch64') else 'x64',
            'assistants': {key: _assistant(cli) for key, cli in BINDING_ASSISTANTS},
            'runner': binding_runner(agent)}


def valid_binding(doc):
    """Closed schema checkup-binding-2: exact keys, enums, a 64-hex fingerprint or null; nothing else."""
    keys = {'schema', 'machine_fingerprint', 'os', 'os_major', 'arch', 'assistants', 'runner'}
    if type(doc) is not dict or doc.keys() != keys or doc['schema'] != BINDING_SCHEMA:
        return False
    major = lambda v: v is None or (type(v) is str and _MAJOR.fullmatch(v) is not None)
    fp = doc['machine_fingerprint']
    assistants = doc['assistants']
    return ((fp is None or (type(fp) is str and re.fullmatch(r'[0-9a-f]{64}', fp) is not None))
            and doc['os'] in ('linux', 'macos', 'windows') and major(doc['os_major'])
            and (doc['os'] != 'linux' or doc['os_major'] is None)            # null on Linux
            and doc['arch'] in ('x64', 'arm64') and doc['runner'] in BINDING_RUNNERS
            and type(assistants) is dict and assistants.keys() == {key for key, _ in BINDING_ASSISTANTS}
            and all(type(row) is dict and row.keys() == {'present', 'major'} and type(row['present']) is bool
                    and major(row['major']) and (row['present'] or row['major'] is None)
                    for row in assistants.values()))


def suggested_defaults(signed_in, proxy, reachable):
    """The kit's rule: task_record github when GitHub CLI is signed in, else local; connector off when an HTTPS proxy is
    configured or the connector's host (app.agentscoworking.com) is unreachable (false). Unknown (null) does not turn it off."""
    return dict(CHOICE_DEFAULTS, task_record='github' if signed_in else 'local',
                connector=proxy is not True and reachable.get(CONNECTOR_HOST) is not False)


ENV_REASONS = ('not_supported', 'probe_failed', 'access_denied', 'not_in_logs')
AI_TOOLS = ('cursor', 'vscode', 'claude_desktop', 'chatgpt_desktop', 'gemini_cli', 'windsurf')
GIT_HOSTS = ('github', 'gitlab_com', 'gitlab_self_hosted', 'bitbucket', 'other', 'none')
MANAGERS = ('homebrew', 'winget', 'apt', 'dnf', 'other')
WINDOWS_ENV = ('wsl', 'script_policy_restricted')


def _observation(read, *args):
    try:
        return {'value': read(*args), 'reason': None}
    except PermissionError:
        return {'value': None, 'reason': 'access_denied'}
    except (OSError, ValueError):
        return {'value': None, 'reason': 'probe_failed'}


def _walk_observation(read, *args):
    """Return on time even if a filesystem call is still blocked in the worker."""
    deadline = time.monotonic() + PROBE_SECONDS
    result = Future()

    def run():
        try:
            result.set_result(_observation(read, *args, deadline))
        except Exception as error:
            result.set_exception(error)

    # The history probe must see the same folder exclusions as the foreground scan.
    from contextvars import copy_context
    threading.Thread(target=copy_context().run, args=(run,), daemon=True).start()
    try:
        return result.result(timeout=max(0, deadline - time.monotonic()))
    except FutureTimeout:
        return {'value': None, 'reason': 'probe_failed'}


def _yes_no(found):
    return 'yes' if found else 'no'


def _environment_command(*cmd, strict=True, allow_empty=False, env=None):
    code, output = _probe(list(cmd), keep_output=True, full_output=True, strict=strict, env=env)
    if allow_empty and code == 1 and not output:
        return ''
    if code != 0:
        raise OSError
    return output


def _admin_rights(system, deadline=None):
    if system == 'Windows':
        rows = list(csv.reader(_environment_command('whoami.exe', '/groups', '/fo', 'csv', '/nh').splitlines()))
        sids = {row[2] for row in rows if len(row) > 2 and re.fullmatch(r'S-1-(?:\d+-)*\d+', row[2])}
        if not sids:
            raise OSError
        return _yes_no('S-1-5-32-544' in sids)
    import grp
    groups = {'admin'} if system == 'Darwin' else {'sudo', 'wheel', 'admin'}
    memberships = set(os.getgroups()) | {os.getegid()}
    memberships_found = grp.getgrall()
    if deadline is not None:
        _check_deadline(deadline)
    return _yes_no(any(g.gr_name in groups and g.gr_gid in memberships for g in memberships_found))


def _registry_children(reg, key):
    count, _, _ = reg.QueryInfoKey(key)
    return [reg.EnumKey(key, i) for i in range(count)]


def _windows_enrolled():
    import winreg as reg
    try:
        with reg.OpenKey(reg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Enrollments',
                         access=reg.KEY_READ | reg.KEY_WOW64_64KEY) as root:
            for child in _registry_children(reg, root):
                try:
                    entry = reg.OpenKey(root, child)
                except FileNotFoundError:
                    continue
                with entry:
                    try:
                        state, _ = reg.QueryValueEx(entry, 'EnrollmentState')
                    except FileNotFoundError:
                        continue
                    if state != 1:
                        continue
                    # Active provider-backed entries and enrollment types 6 and 13 indicate management.
                    for name in ('ProviderID', 'EnrollmentType'):
                        try:
                            value, _ = reg.QueryValueEx(entry, name)
                        except FileNotFoundError:
                            continue
                        if name == 'ProviderID' and isinstance(value, str) and value.strip():
                            return True
                        if name == 'EnrollmentType' and value in (6, 13):
                            return True
    except FileNotFoundError:
        pass
    return False


def _managed_device(system):
    if system == 'Windows':
        joined = {}
        try:
            output = _environment_command('dsregcmd.exe', '/status', strict=False)
            joined = dict(re.findall(r'^\s*(AzureAdJoined|DomainJoined|EnterpriseJoined)\s*:\s*(YES|NO)\s*$',
                                     output, re.M))
        except OSError:
            pass
        if 'YES' in joined.values():
            return 'yes'
        try:
            enrolled = _windows_enrolled()
        except PermissionError:
            if len(joined) == 3:
                raise
            raise OSError from None
        if enrolled:
            return 'yes'
        if len(joined) == 3:
            return 'no'
    elif system == 'Darwin':
        output = _environment_command('/usr/bin/profiles', 'status', '-type', 'enrollment', strict=False)
        states = re.findall(r'^\s*(?:Enrolled via DEP|MDM enrollment):\s*(Yes|No)\b', output, re.M | re.I)
        if any(state.lower() == 'yes' for state in states):
            return 'yes'
        if len(states) == 2:
            return 'no'
    else:
        paths = [Path('/etc/sssd/sssd.conf'), *Path('/etc/sssd/conf.d').glob('*.conf'), Path('/etc/realmd.conf')]
        for path in paths:
            try:
                if re.search(r'^\s*(?:\[domain/[^\]]+\]|domains\s*=\s*\S+|'
                             r'(?:fully-qualified-names|automatic-id-mapping|manage-system)\s*=\s*\S+)',
                             path.read_text(encoding='utf-8', errors='replace'), re.M):
                    return 'yes'
            except (FileNotFoundError, PermissionError):
                continue
    raise OSError


def _exists(path):
    try:
        path.stat()
        return True
    except (FileNotFoundError, NotADirectoryError):
        return False


def _other_ai_tools(system, home):
    commands = ('cursor', 'code', 'claude-desktop', 'chatgpt-desktop', 'gemini', 'windsurf')
    found = {key: bool(shutil.which(command)) for key, command in zip(AI_TOOLS, commands)}
    if system == 'Darwin':
        names = ('Cursor', 'Visual Studio Code', 'Claude', 'ChatGPT', None, 'Windsurf')
        roots = (Path('/Applications'), home / 'Applications')
        for key, name in zip(AI_TOOLS, names):
            if name and not found[key]:
                found[key] = any(_exists(root / (name + '.app')) for root in roots)
    elif system == 'Windows':
        local = Path(os.environ.get('LOCALAPPDATA') or home / 'AppData' / 'Local')
        roots = (local / 'Programs', Path(os.environ.get('ProgramFiles') or r'C:\Program Files'),
                 Path(os.environ.get('ProgramFiles(x86)') or r'C:\Program Files (x86)'))
        for key, name in {'cursor': 'Cursor/Cursor.exe', 'vscode': 'Microsoft VS Code/Code.exe',
                          'claude_desktop': 'Claude/Claude.exe', 'chatgpt_desktop': 'ChatGPT/ChatGPT.exe',
                          'windsurf': 'Windsurf/Windsurf.exe'}.items():
            found[key] = found[key] or any(_exists(root / name) for root in roots)
        for key, name in {'claude_desktop': 'Claude', 'chatgpt_desktop': 'ChatGPT'}.items():
            found[key] = found[key] or _exists(local / ('AnthropicClaude' if name == 'Claude' else 'ChatGPT') / (name + '.exe'))
        if not all(found[key] for key in ('claude_desktop', 'chatgpt_desktop')):
            # Packaged desktop installs are registered for this user, including Store installs.
            packages = local / 'Packages'
            try:
                for entry in packages.iterdir():
                    name = entry.name.lower()
                    if name.startswith(('anthropic.claude_', 'anthropicpbc.claude_')):
                        found['claude_desktop'] = True
                    elif name.startswith('openai.chatgpt-desktop_'):
                        found['chatgpt_desktop'] = True
            except FileNotFoundError:
                pass
    elif system == 'Linux':
        launchers = {
            'cursor': ('cursor', 'co.anysphere.cursor'),
            'vscode': ('code', 'code_code', 'com.visualstudio.code'),
            'claude_desktop': ('claude', 'claude-desktop', 'claude-desktop_claude-desktop', 'com.anthropic.claude'),
            'chatgpt_desktop': ('chatgpt', 'chatgpt-desktop', 'chatgpt-desktop_chatgpt-desktop', 'com.openai.chatgpt'),
            'gemini_cli': ('gemini', 'gemini-cli', 'gemini-cli_gemini-cli'),
            'windsurf': ('windsurf', 'windsurf_windsurf', 'com.codeium.windsurf'),
        }
        roots = (home / '.local/share/applications', Path('/usr/share/applications'),
                 Path('/var/lib/flatpak/exports/share/applications'), Path('/var/lib/snapd/desktop/applications'))
        names = set()
        for root in roots:
            try:
                names.update(entry.name.lower() for entry in root.iterdir())
            except FileNotFoundError:
                continue
        for key, candidates in launchers.items():
            found[key] = found[key] or any(name + '.desktop' in names for name in candidates)
    return found


def _other_assistant_logs(home, provider, deadline):
    def fail(error):
        if not isinstance(error, FileNotFoundError):
            raise error

    config = delivery_roots(home)
    roots = ((config['claude'] / 'projects',) if provider == 'codex' else
             (config['codex'] / 'sessions', config['codex'] / 'archived_sessions'))
    import history_sources
    if history_sources.CURRENT.get() is not None:
        roots = history_sources.selected('claude' if provider == 'codex' else 'codex')
    count = 0
    for root in roots:
        _check_deadline(deadline)
        for folder, dirs, files in os.walk(root, onerror=fail):
            _check_deadline(deadline)
            dirs[:] = [] if root.name == 'archived_sessions' else [
                d for d in dirs if d != 'subagents' and not history_sources.excluded(os.path.join(folder, d))]
            count += sum(name.endswith('.jsonl') for name in files)
            _check_deadline(deadline)
        _check_deadline(deadline)
    return {'present': bool(count), 'sessions': band(count)}


def _package_managers(system):
    selection = {'homebrew': ('brew',), 'winget': ('winget',), 'apt': ('apt',), 'dnf': ('dnf',),
                 'other': ('yum', 'pacman', 'zypper', 'apk', 'nix', 'choco', 'scoop', 'port')}
    found = {key: any(shutil.which(command) for command in commands) for key, commands in selection.items()}
    if system == 'Darwin' and not found['homebrew']:
        found['homebrew'] = any(_exists(Path(path)) for path in ('/opt/homebrew/bin/brew', '/usr/local/bin/brew'))
    return found


def _windows_env():
    import winreg as reg
    try:
        with reg.OpenKey(reg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Lxss') as root:
            wsl = any(re.fullmatch(r'\{[0-9a-f-]{36}\}', child, re.I) for child in _registry_children(reg, root))
    except FileNotFoundError:
        wsl = False
    policy = _environment_command('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy').strip().lower()
    if policy not in ('restricted', 'allsigned', 'remotesigned', 'unrestricted', 'bypass', 'undefined'):
        raise OSError
    return {'wsl': wsl, 'script_policy_restricted': policy in ('restricted', 'allsigned', 'remotesigned')}


def _remote_session(system):
    # A remote session means SSH, a container or a cloud machine; screen sharing is not detected.
    if any(os.environ.get(key) for key in (
            'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'container', 'KUBERNETES_SERVICE_HOST',
            'CODESPACES', 'AWS_EXECUTION_ENV', 'GOOGLE_CLOUD_SHELL')):
        return 'yes'
    if system == 'Linux' and any(_exists(Path(path)) for path in ('/.dockerenv', '/run/.containerenv')):
        return 'yes'
    if system == 'Windows':
        from ctypes import windll
        return _yes_no(windll.user32.GetSystemMetrics(0x1000) or
                       os.environ.get('SESSIONNAME', '').upper().startswith('RDP-'))
    return 'no'


def _git_host(url):
    try:
        if '://' in url:
            host = urlsplit(url).hostname
        else:
            match = re.match(r'^(?:[^/@:]+@)?(\[[^\]]+\]|[^/:]+):', url)
            host = match[1] if match and not re.match(r'^[a-z]:[\\/]', url, re.I) else None
    except ValueError:
        host = None
    host = (host or '').lower().rstrip('.')
    if host in ('github.com', 'ssh.github.com'):
        return 'github'
    if host in ('gitlab.com', 'altssh.gitlab.com'):
        return 'gitlab_com'
    if host in ('bitbucket.org', 'altssh.bitbucket.org'):
        return 'bitbucket'
    if 'gitlab' in host.split('.'):
        return 'gitlab_self_hosted'
    return 'other'


class _ExcludedPath(OSError):
    pass


def _check_deadline(deadline):
    if time.monotonic() >= deadline:
        raise TimeoutError


def _windows_drive_type(root):
    from ctypes import windll
    return windll.kernel32.GetDriveTypeW(root)


def _excluded_path(path, system, home):
    if system == 'Windows':
        path = PureWindowsPath(ntpath.normpath(path))
        if not path.is_absolute() or path.drive.startswith('\\'):
            return True
        for name in ('OneDrive', 'OneDriveCommercial', 'OneDriveConsumer'):
            root = os.environ.get(name)
            if root and path.is_relative_to(PureWindowsPath(root)):
                return True
        for profile in (home, os.environ.get('USERPROFILE') or Path.home()):
            profile = PureWindowsPath(profile)
            if path.is_relative_to(profile):
                parts = path.relative_to(profile).parts
                if parts and parts[0].casefold().startswith('onedrive'):
                    return True
        try:
            return _windows_drive_type(path.anchor) not in (3, 6)  # DRIVE_FIXED, DRIVE_RAMDISK
        except (OSError, ImportError, AttributeError, ValueError):
            return True
    if system == 'Darwin':
        roots = [Path('/Volumes'), *(base / name for base in (home, Path.home()) for name in (
            'Documents', 'Desktop', 'Downloads', 'Library/Mobile Documents',
            'Library/CloudStorage', 'Pictures', 'Movies', 'Music'))]
        # Default macOS filesystems are case-insensitive.
        parts = tuple(part.casefold() for part in path.parts)
        if parts[:4] == ('/', 'system', 'volumes', 'data'):
            parts = ('/', *parts[4:])
        return any(parts[:len(root.parts)] == tuple(part.casefold() for part in root.parts) for root in roots)
    if system == 'Linux':
        parts = path.parts
        return (parts[:2] in (('/', 'mnt'), ('/', 'media'), ('/', 'net'))
                or parts[:3] == ('/', 'run', 'media')
                or (parts[:3] == ('/', 'run', 'user') and parts[4:5] == ('gvfs',)))
    return False


def _local_path(path, system, home, deadline):
    """Resolve links one component at a time, checking the target before following it."""
    for _ in range(40):
        _check_deadline(deadline)
        normalize = ntpath.normpath if system == 'Windows' else os.path.normpath
        path = Path(normalize(path))
        if system != 'Windows' and path.anchor == '//':
            path = Path('/', *path.parts[1:])
        if _excluded_path(path, system, home):
            raise _ExcludedPath
        current = Path(path.anchor)
        for index, part in enumerate(path.parts[1:], 2):
            _check_deadline(deadline)
            current /= part
            info = current.lstat()
            is_reparse = getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            if is_reparse and getattr(info, 'st_reparse_tag', None) not in (
                    0xA000000C, 0xA0000003):  # IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT
                raise _ExcludedPath
            if not (stat.S_ISLNK(info.st_mode) or is_reparse):
                continue
            try:
                target = current.readlink()
            except (ValueError, OSError) as error:
                raise _ExcludedPath from error
            if system == 'Windows' and target.drive.startswith('\\\\?\\') and target.drive[5:] == ':':
                # Windows link targets can spell local drives with the Win32 extended path prefix.
                target = Path(str(target)[4:])
            path = (current.parent / target).joinpath(*path.parts[index:])
            break
        else:
            _check_deadline(deadline)
            return path
    raise OSError


def _repository_markers(folders, system, home, deadline):
    markers = {}
    for folder in dict.fromkeys(folders):
        try:
            local = _local_path(Path(folder), system, home, deadline)
            if not stat.S_ISDIR(local.stat().st_mode):
                continue
            markers[folder] = None
            for parent in (local, *local.parents):
                _check_deadline(deadline)
                marker = parent / '.git'
                try:
                    marker = _local_path(marker, system, home, deadline)
                    mode = marker.lstat().st_mode
                    if stat.S_ISDIR(mode):
                        # An empty .git directory is not a repository marker.
                        _local_path(marker / 'HEAD', system, home, deadline)
                    elif not stat.S_ISREG(mode):
                        continue
                except (FileNotFoundError, NotADirectoryError):
                    continue
                try:
                    _repository_config_dir(marker, system, home, deadline)
                except TimeoutError:
                    raise
                except OSError:
                    continue
                markers[folder] = marker
                break
        except (FileNotFoundError, NotADirectoryError, _ExcludedPath):
            markers.pop(folder, None)
        _check_deadline(deadline)
    _check_deadline(deadline)
    if not markers:
        raise OSError
    return markers


def _repository_config_dir(marker, system, home, deadline):
    def local(path):
        return _local_path(path, system, home, deadline)

    gitdir = marker
    if stat.S_ISREG(marker.stat().st_mode):
        line = marker.read_text(encoding='utf-8', errors='surrogateescape').strip()
        prefix, sep, target = line.partition(':')
        if prefix != 'gitdir' or not sep or not target.strip():
            raise OSError
        gitdir = local(marker.parent / target.strip())
    try:
        common = local(gitdir / 'commondir')
    except FileNotFoundError:
        common = None
    if common is not None:
        if not stat.S_ISREG(common.stat().st_mode):
            raise OSError
        target = common.read_text(encoding='utf-8', errors='surrogateescape').strip()
        if not target:
            raise OSError
        gitdir = local(gitdir / target)
    return gitdir


def _git_config(marker, system, home, deadline):
    try:
        gitdir = _repository_config_dir(marker, system, home, deadline)
    except (FileNotFoundError, NotADirectoryError) as error:
        raise _ExcludedPath from error
    config = _local_path(gitdir / 'config', system, home, deadline)
    if not stat.S_ISREG(config.stat().st_mode):
        raise OSError
    return config


def _git_hosts(system, repo_markers, home, deadline):
    found = dict.fromkeys(GIT_HOSTS, False)
    clt = None
    # Git tracing and command configuration from the environment must never see these addresses.
    git_env = {key: value for key, value in os.environ.items() if not key.upper().startswith('GIT_')}
    configs = set()
    for marker in repo_markers:
        _check_deadline(deadline)
        try:
            configs.add(_git_config(marker, system, home, deadline))
        except _ExcludedPath:
            continue
    _check_deadline(deadline)
    if not configs:
        # No usable repository gives not_in_logs. The "none" category means a repository has no remote.
        return None
    for config in configs:
        _check_deadline(deadline)
        if clt is None:
            clt = system != 'Darwin' or _probe(['xcode-select', '-p'])[0] == 0
        if not clt:
            raise OSError
        _check_deadline(deadline)
        output = _environment_command('git', 'config', '--file', str(config), '--no-includes',
                                      '--null', '--get-regexp', r'^remote\..*\.url$', allow_empty=True, env=git_env)
        _check_deadline(deadline)
        if not output:
            found['none'] = True
        for record in output.split('\0'):
            if record:
                _, _, url = record.partition('\n')
                if url:
                    found[_git_host(url)] = True
    return found


def _project_readings(folders, system, home, deadline):
    markers = _repository_markers(folders, system, home, deadline)
    known = [markers[folder] for folder in folders if folder in markers]
    projects = {'count': band(len(set(folders))),
                'in_repository_share': pct(sum(marker is not None for marker in known) / len(known))}
    return projects, {marker for marker in markers.values() if marker is not None}


def environment_check(home, provider, sessions, *, bounded=False):
    """Keep only fixed categories and bands. Working folders and probe output are transient."""
    system = platform.system()
    missing = {'value': None, 'reason': 'not_in_logs'}
    cwd = [s.get('setup_counter', {}).get('meta', {}).get('cwd') for s in sessions]
    path_type = PureWindowsPath if system == 'Windows' else Path
    folders = [path_type(path) for path in cwd
               if isinstance(path, str) and '\0' not in path and path_type(path).is_absolute()]
    hosts = projects = missing
    if folders:
        readings = _walk_observation(_project_readings, folders, system, home)
        if readings['value'] is None:
            hosts = projects = readings
        else:
            value, markers = readings['value']
            git_reading = _walk_observation(_git_hosts, system, markers, home)
            # No usable repository gives not_in_logs.
            if git_reading['value'] is not None or git_reading['reason'] is not None:
                hosts = git_reading
            projects = {'value': value, 'reason': None}
    return {
        'admin_rights': _walk_observation(_admin_rights, system),
        'managed_device': _observation(_managed_device, system),
        'other_ai_tools': _observation(_other_ai_tools, system, home),
        'other_assistant_logs': _walk_observation(_other_assistant_logs, home, provider) if sessions and not bounded else missing,
        'git_hosts': hosts,
        'projects': projects,
        'package_managers': _observation(_package_managers, system),
        'windows_env': _observation(_windows_env) if system == 'Windows' else {'value': None, 'reason': 'not_supported'},
        'remote_session': _observation(_remote_session, system),
    }


# checkup-kimi-1 (contract D3): Kimi values reach the upload only after Cabinet confirms consumer deployment (on since
# the Cabinet is live, 17.12). Off: a run with Kimi or Paseo-timeline sessions keeps its report local and offers no upload
# (steps._after_report, flow share-check).
KIMI_UPLOAD = True
OPENCODE_UPLOAD = False
WIRE_PROVIDERS = ('claude', 'codex', 'antigravity', 'gemini') + (
    ('kimi',) if KIMI_UPLOAD else ()) + (('opencode',) if OPENCODE_UPLOAD else ())


def wire_profile(pkg):
    profile = pkg['setup']
    population = profile.get('population', {})
    if population.get('provider') != 'opencode' or OPENCODE_UPLOAD:
        return profile
    # Cabinet has no 'other' population. Use a measured supported setup if
    # available, otherwise the default empty scan, as for Paseo-only history.
    rows = pkg.get('providers', {})
    supported = [rows[p] for p in WIRE_PROVIDERS if rows.get(p, {}).get('setup')]
    if supported:
        return max(supported, key=lambda row: row['sessions'])['setup']
    empty = build_profile([], pkg['window'], 'claude', population['sdk_included'])
    empty['values'].update(agent='other', delivery=None)
    return empty


def delivery_roots(home, environ=None):
    """The harness roots: $CLAUDE_CONFIG_DIR else ~/.claude; $CODEX_HOME else ~/.codex;
    $ANTIGRAVITY_HOME else ~/.gemini/antigravity-cli; $GEMINI_HOME else ~/.gemini; $KIMI_CODE_HOME else ~/.kimi-code
    (the legacy Kimi CLI store, $KIMI_SHARE_DIR else ~/.kimi, is read by kimi_history) (read locally, never shared)."""
    environ = os.environ if environ is None else environ
    home = Path(home)
    claude = environ.get('CLAUDE_CONFIG_DIR')
    codex = environ.get('CODEX_HOME')
    antigravity = environ.get('ANTIGRAVITY_HOME')
    gemini = environ.get('GEMINI_HOME')
    kimi = environ.get('KIMI_CODE_HOME')
    return {'claude': Path(claude).expanduser() if claude else home / '.claude',
            'codex': Path(codex).expanduser() if codex else home / '.codex',
            'antigravity': Path(antigravity).expanduser() if antigravity else home / '.gemini' / 'antigravity-cli',
            'gemini': Path(gemini).expanduser() if gemini else home / '.gemini',
            'opencode': Path(environ.get('OPENCODE_DATA_DIR') or environ.get('OPENCODE_DATA') or
                             Path(environ.get('XDG_DATA_HOME') or home / '.local/share') / 'opencode'),
            'kimi': Path(kimi).expanduser() if kimi else home / '.kimi-code'}


def char_band(n):
    return band(n, CHAR, CHAR_BOUNDS)


def kit_block_state(text):
    """(state, characters of the kit block or None). Invalid: an unpaired, duplicated, nested or crossing marker.
    A layer block may sit inside the kit block or outside it; a kit block inside anything, or a layer inside a layer, is nested."""
    stack, kit_pairs, layer_ids, span = [], 0, set(), None
    for match in KIT_MARKER_RE.finditer(text):
        layer, edge = match.group(1), match.group(2)
        family = 'layer:' + layer if layer else 'kit'
        if edge == 'start':
            if family == 'kit' and (stack or kit_pairs):
                return 'invalid', None
            if layer and (layer in layer_ids or any(f != 'kit' for f, _ in stack)):
                return 'invalid', None
            if layer:
                layer_ids.add(layer)
            stack.append((family, match.start()))
        else:
            if not stack or stack[-1][0] != family:
                return 'invalid', None
            _, begin = stack.pop()
            if family == 'kit':
                kit_pairs += 1
                span = match.end() - begin
    if stack:
        return 'invalid', None
    return ('present', span) if kit_pairs else ('absent', None)


def _read_text(path):
    return Path(path).read_text(encoding='utf-8', errors='replace')


def _skill_entries(harness, root, home, deadline):
    """Skill entry files (SKILL.md) by the fixed patterns, one per real folder (a linked folder counts once)."""
    folders = [root / 'skills']
    if harness == 'codex':
        folders += [root / 'skills' / '.system', Path(home) / '.agents' / 'skills']
    else:
        installed = root / 'plugins' / 'installed_plugins.json'
        if installed.is_file():
            data = json.loads(_read_text(installed))
            settings_file = root / 'settings.json'
            settings = json.loads(_read_text(settings_file)) if settings_file.is_file() else {}
            enabled = settings.get('enabledPlugins', {}) if isinstance(settings, dict) else {}
            entries = data.get('plugins') if isinstance(data, dict) else None
            for name, rows in (entries.items() if isinstance(entries, dict) else ()):
                if not (isinstance(enabled, dict) and enabled.get(name) is True):   # missing entry = not enabled
                    continue
                for row in (rows if isinstance(rows, list) else [rows]):
                    path = row.get('installPath') if isinstance(row, dict) else None
                    if isinstance(path, str) and path and '.trash' not in Path(path).parts:
                        folders.append(Path(path) / 'skills')
    seen, out = set(), []
    for folder in folders:
        _check_deadline(deadline)
        if not folder.is_dir():
            continue
        for entry in sorted(folder.iterdir()):
            _check_deadline(deadline)
            skill = entry / 'SKILL.md'
            if not skill.is_file():
                continue
            real = os.path.realpath(entry)
            if real in seen:
                continue
            seen.add(real)
            out.append((folder == root / 'skills' and KIT_SKILL_RE.fullmatch(entry.name) is not None, skill))
    return out


def _claude_memory_folders(root):
    """(the memory folders of Claude projects that the person lets us read, whether any project was left out)"""
    import history_sources
    projects = root / 'projects'
    if history_sources.CURRENT.get() is not None:
        real = Path(os.path.realpath(projects))
        # Not on the confirmed list, nor any folder in it: not even its names are listed.
        if history_sources.excluded(projects) or not any(
                real == chosen or real in chosen.parents or chosen in real.parents for chosen in history_sources.selected('claude')):
            return [], projects.is_dir()
    folders, left_out = [], False
    for project in sorted(projects.glob('*')):
        memory = project / 'memory'
        # A link can lead out of the folders the person chose, so none is followed.
        if history_sources.link(project) or history_sources.link(memory):
            left_out = True
        elif history_sources.may_read(project, 'claude') and not history_sources.excluded(memory):
            folders.append(memory)
        else:
            left_out = True
    return folders, left_out


def _harness_delivery(harness, root, home, deadline):
    """The host snapshot of one harness: exact local values, each {value, reason}; banded only on export."""
    rows = {}
    instruction = root / ('CLAUDE.md' if harness == 'claude' else 'AGENTS.md')

    def global_file(deadline=None):
        if not instruction.is_file():
            return {'present': False, 'chars': 0}
        return {'present': True, 'chars': len(_read_text(instruction))}

    def kit_block(deadline=None):
        if not instruction.is_file():
            return {'state': 'absent', 'chars': None}
        state, chars = kit_block_state(_read_text(instruction))
        return {'state': state, 'chars': chars}

    def kit_roles(deadline=None):
        agents = root / 'agents'
        return 'installed' if agents.is_dir() and any(f.is_file() for f in agents.glob('8hats-*.md')) else 'missing'

    skills = _observation(_skill_entries, harness, root, home, deadline)

    def skill_count(long_only):
        if skills['value'] is None:
            return skills
        if not long_only:
            return {'value': sum(1 for kit, _ in skills['value'] if kit), 'reason': None}

        def count(deadline=deadline):
            total = 0
            for _, path in skills['value']:
                _check_deadline(deadline)
                total += len(_read_text(path)) > LONG_SKILL_CHARS
            return total
        return _observation(count)

    def memory_index_long(deadline=None):
        import history_sources
        folders, left_out = _claude_memory_folders(root)
        for index in (folder / 'MEMORY.md' for folder in folders):
            _check_deadline(deadline)
            if not index.is_file():
                continue
            if history_sources.link(index) or not history_sources.may_read(index, 'claude'):
                left_out = True
            elif len(_read_text(index).splitlines()) > MEMORY_INDEX_LINES:
                return 'yes'
        if left_out:
            raise ValueError('a folder is left out')      # probe_failed: «no» would speak for what we did not read
        return 'no'

    def codex_claude_fallback(deadline=None):
        config = root / 'config.toml'
        if not config.is_file():
            return 'no'
        text = _read_text(config)
        try:
            import tomllib
            names = tomllib.loads(text).get('project_doc_fallback_filenames')
        except ImportError:                       # Python before 3.11: the one top-level key, read by pattern
            match = re.search(r'(?m)^\s*project_doc_fallback_filenames\s*=\s*\[([^\]]*)\]', text)
            names = re.findall(r'["\']([^"\']*)["\']', match.group(1)) if match else None
            if match is None and re.search(r'(?m)^\s*project_doc_fallback_filenames\s*=', text):
                raise ValueError('project_doc_fallback_filenames is not a closed array')   # broken TOML: probe_failed, as tomllib
        # an unreadable config.toml raises ValueError (tomllib.TOMLDecodeError): probe_failed, never a guessed «no»
        return 'yes' if isinstance(names, list) and 'CLAUDE.md' in names else 'no'

    rows['global_file'] = _observation(global_file)
    rows['kit_block'] = _observation(kit_block)
    rows['kit_roles'] = _observation(kit_roles) if harness == 'claude' else {'value': 'unsupported', 'reason': None}
    rows['kit_skills'] = skill_count(False)
    rows['long_skills'] = skill_count(True)
    rows['memory_index_long'] = (_observation(memory_index_long, deadline) if harness == 'claude'
                                 else {'value': None, 'reason': 'not_supported'})
    rows['codex_claude_fallback'] = (_observation(codex_claude_fallback) if harness == 'codex'
                                     else {'value': None, 'reason': 'not_supported'})
    return rows


def delivery_check(home, provider, sessions, compactions=None, environ=None):
    """7.20 setup.delivery (R9): per harness, what is installed (host snapshot) and what the counted sessions of the
    harness this run reads show reached the model (session evidence). Never inferred from configuration or silence:
    no evidence is null with a reason. compactions: the profile's own compactions_per_session {value, reason}."""
    roots = delivery_roots(home, environ)
    out = {}
    for harness in HARNESSES:
        snapshot = _walk_observation(lambda h, r, deadline: _harness_delivery(h, r, home, deadline), harness, roots[harness])
        host = snapshot['value'] if snapshot['value'] is not None else {k: dict(snapshot) for k in DELIVERY_HOST}
        missing = {'value': None, 'reason': 'not_in_logs'}
        evidence = {k: dict(missing) for k in DELIVERY_SESSION}
        if harness == provider:
            rows = [s['setup_counter'].get('delivery') or {} for s in sessions if 'setup_counter' in s]
            recorded = sum(bool(r.get('instructions_recorded')) for r in rows)
            if recorded:
                evidence['block_seen'] = {'value': sum(bool(r.get('instructions_recorded') and r.get('kit_block_seen')) for r in rows),
                                          'reason': None}
            # skill_loaded: Claude only, and only when the counted sessions show skill use is recorded at all.
            # Codex logs have no skill-load event: always null + not_in_logs.
            if harness == 'claude' and any(r.get('skill_calls_recorded') for r in rows):
                evidence['skill_loaded'] = {'value': sum(bool(r.get('kit_skill_loaded')) for r in rows), 'reason': None}
            if isinstance(compactions, dict) and compactions.get('value') is not None:
                evidence['compactions'] = {'value': compactions['value'], 'reason': None}
        out[harness] = dict(host, **evidence)
    return out


def host_snapshot(home, provider):
    root = delivery_roots(home)[provider]
    instruction = root / {'claude': 'CLAUDE.md', 'codex': 'AGENTS.md', 'antigravity': 'GEMINI.md', 'gemini': 'GEMINI.md',
                          'kimi': 'AGENTS.md'}.get(provider, 'AGENTS.md')
    result = {'os_family': {'Linux': 'linux', 'Darwin': 'macos', 'Windows': 'windows'}.get(platform.system()),
              'shell': {'bash': 'bash', 'zsh': 'zsh', 'pwsh': 'powershell', 'powershell': 'powershell', 'cmd': 'cmd'}.get(
                  Path(os.environ.get('SHELL', os.environ.get('COMSPEC', ''))).stem, 'other')}
    try:
        result['instructions'] = {'present': instruction.is_file(), 'lines': len(instruction.read_text(encoding='utf-8').splitlines()) if instruction.is_file() else 0}
    except (OSError, UnicodeError):
        result['instructions'] = None
    # Claude's project auto-memory folders, not arbitrary project markdown files.
    if provider == 'claude':
        import history_sources
        try:
            folders, left_out = _claude_memory_folders(root)
            count = 0
            for top in folders:
                for folder, dirs, files in os.walk(top):
                    # Names only, and not even those behind a link or in a folder the person left out.
                    closed = {name for name in (*dirs, *files) if (name in dirs or name.endswith('.md')) and (
                        history_sources.link(os.path.join(folder, name)) or history_sources.excluded(os.path.join(folder, name)))}
                    left_out = left_out or bool(closed)
                    dirs[:] = [name for name in dirs if name not in closed]
                    count += sum(name.endswith('.md') and name not in closed and os.path.isfile(os.path.join(folder, name)) for name in files)
            result['memory_files'] = None if left_out else count
        except OSError:
            result['memory_files'] = None
    else:
        result['memory_files'] = None
    if provider == 'claude':
        try:
            # List directories to confirm absence without masking unreadable
            # paths or mistaking dangling links for missing entries.
            children = {entry.name for entry in root.iterdir()}
            plugins = root / 'plugins'
            entries = {}
            if 'plugins' in children and any(entry.name == 'installed_plugins.json' for entry in plugins.iterdir()):
                installed = json.loads((plugins / 'installed_plugins.json').read_text(encoding='utf-8'))
                entries = installed.get('plugins') if isinstance(installed, dict) else None
            settings = json.loads((root / 'settings.json').read_text(encoding='utf-8')) if 'settings.json' in children else {}
            enabled = settings.get('enabledPlugins', {}) if isinstance(settings, dict) else None
            if isinstance(entries, dict) and isinstance(enabled, dict):
                # 7.24: a count only; plugin names are never kept.
                result['plugins_enabled'] = sum(1 for name in entries if enabled.get(name, True))
        except (OSError, ValueError):
            pass
    # 7.24: the free Checkup takes no computer inventory; the binding block carries the basic facts.
    return result


def _token_components(usage, provider):
    cached = usage.get('cache_read_input_tokens', usage.get('cached_input_tokens', 0))
    cache_read = cached if numeric(cached) else 0
    values = tuple(usage.get(key) for key in ('input_tokens', 'output_tokens', 'cache_creation_input_tokens'))
    inputs, outputs, cache_write = (value if numeric(value) else 0 for value in values)
    if provider == 'codex':
        inputs = max(0, inputs - cache_read)
    return inputs, outputs, cache_read, cache_write


def _cost_boundary(rows):
    return any('cost' in row.get('boundary_fields', ()) for row in rows)


def _monthly_api_equivalent(rows, provider, days):
    if _cost_boundary(rows):
        return None
    costs = [row.get('cost') for row in rows]
    if costs and all(numeric(cost) for cost in costs):
        return sum(costs) * 30 / days
    turns = [turn for row in rows for turn in row['turns'] if turn.get('model') != '<synthetic>']
    total = 0.0
    for turn in turns:
        price = price_of(turn.get('model'))
        if not price or not isinstance(turn.get('usage'), dict) or not turn['usage']:
            return None
        total += sum(tokens * rate for tokens, rate in zip(_token_components(turn['usage'], provider), price[1:]))
    return total * 30 / days / 1e6 if turns else None


def _subscription_usage(sessions, home, days, *, as_of=None):
    rows_by_provider = {
        provider: [s['setup_counter'] for s in sessions if s.get('provider') == provider and 'setup_counter' in s]
        for provider in ('claude', 'codex')
    }
    tiers = detect_subscription_tiers(home, None)
    snapshots = [r['subscription'] for r in rows_by_provider['codex'] if r.get('subscription')]
    if snapshots:
        tiers['codex'] = max(snapshots, key=lambda entry: entry[0])[1]
    result = {'schema': 'au-sub-usage-1'}
    as_of = as_of or dt.datetime.now(dt.timezone.utc)
    week = 7 * 86400
    for provider, rows in rows_by_provider.items():
        weekly, short = {}, {}
        for row in rows:
            for key, peaks in (('weekly_peaks', weekly), ('short_peaks', short)):
                for reset, use in row.get(key, {}).items():
                    _record_peak(peaks, reset, use)
        observed = sorted(weekly)
        peaks = [round(weekly[key], 1) for key in observed[-9:]]
        stamps = sorted(event[0].timestamp() for session in sessions if session.get('provider') == provider
                        for event in session['events'])
        from bisect import bisect_left

        completed = []
        for key in observed:
            end = key + week if provider == 'claude' else key
            i = bisect_left(stamps, end - week)
            if end <= as_of.timestamp() and i < len(stamps) and stamps[i] < end:
                completed.append((end, weekly[key]))
        last_four = completed[-4:]
        eligible = (len(last_four) == 4 and
                    all(b[0] - a[0] == week for a, b in zip(last_four, last_four[1:])))
        recent = peaks[-4:]
        average = statistics.mean(recent) if recent else None
        cost = _monthly_api_equivalent(rows, provider, days)
        result[provider] = {
            **tiers[provider],
            'weekly_peaks_pct': peaks,
            'weeks_observed': len(peaks),
            'completed_pool_median_pct': round(statistics.median(value for _, value in last_four), 1) if eligible else None,
            'median_weekly_pct': round(statistics.median(peaks), 1) if peaks else None,
            'avg_last_30d_pct': round(average, 1) if average is not None else None,
            'peak_pct': max(peaks, default=None),
            'headroom_pct': round(max(0.0, 100.0 - round(average, 1)), 1) if average is not None else None,
            'rate_limit_hits': sum(use >= 95 for use in (*weekly.values(), *short.values())),
            'api_equiv_monthly_usd': round(cost, 2) if cost is not None else None,
        }
    return result


def hourly_activity(sessions, tz):
    hours = [0] * 24
    for session in sessions:
        for timestamp, role, *_ in session['events']:
            if role == 'person':
                hours[timestamp.astimezone(tz).hour if tz is not None else timestamp.hour] += 1
    return hours


def _percent(numerator, denominator):
    return round(100 * numerator / denominator, 1) if denominator else None


def _median_p90(values):
    if not values:
        return None, None
    return round(statistics.median(values), 1), round(float(sorted(values)[math.ceil(.9 * len(values)) - 1]), 1)


def _parallel_activity(sessions):
    from measurement_window import concurrency

    roots = []
    for session in sessions:
        ignored = set(session.get('setup_counter', {}).get('structural_ignored', ()))
        roots.append([(stamp.timestamp(), role) for pos, (stamp, role, *_) in enumerate(session['events'])
                      if role == 'agent' and pos not in ignored])
    return concurrency(roots, None, overnight_known=False)['parallel_share_pct']


def cursor_rules_present(sessions, home):
    rows = [session['setup_counter'] for session in sessions if 'setup_counter' in session]
    count, _ = _instruction_counts(home, rows, names=('.cursorrules',))
    return count > 0


def _instruction_counts(home, rows, *, names=('CLAUDE.md', 'AGENTS.md')):
    home = Path(home).absolute()
    roots = delivery_roots(home)
    candidates = {home / name for name in names}
    if 'CLAUDE.md' in names:
        candidates.add(roots['claude'] / 'CLAUDE.md')
    if 'AGENTS.md' in names:
        candidates.add(roots['codex'] / 'AGENTS.md')
    for row in rows:
        cwd = row.get('meta', {}).get('cwd')
        if isinstance(cwd, str) and Path(cwd).is_absolute():
            candidates.update(Path(cwd) / name for name in names)
    deadline = time.monotonic() + 0.5
    system = platform.system()
    files = {}
    for candidate in sorted(candidates):
        try:
            path = _local_path(candidate.absolute(), system, home, deadline)
            size = path.stat()
            if stat.S_ISREG(size.st_mode):
                files[path] = size.st_size
        except TimeoutError:
            break
        except (OSError, ValueError, _ExcludedPath):
            continue
    total = sum(files.values())
    bucket = 'none' if not files else 'small_<2kb' if total < 2048 else 'medium_2_10kb' if total <= 10240 else 'large_>10kb'
    return len(files), bucket


def _extended_telemetry(sessions, home, days, tz, profiles):
    rows = [s['setup_counter'] for s in sessions if 'setup_counter' in s]
    turns = [(r['provider'], t) for r in rows for t in r['turns'] if t.get('model') != '<synthetic>']
    tokens = Counter()
    for provider, turn in turns:
        if isinstance(turn.get('usage'), dict):
            tokens.update(dict(zip(TOKENS, _token_components(turn['usage'], provider))))
    tool_median, tool_p90 = _median_p90([len(turn['tools']) for _, turn in turns])
    duration_median, duration_p90 = _median_p90([
        (s['events'][-1][0] - s['events'][0][0]).total_seconds() / 60 for s in sessions if s['events']
    ])
    misc = Counter()
    for row in rows:
        misc.update(row['misc'])
    instruction_count, bucket = _instruction_counts(home, rows)
    hook_counts = {}
    for provider, turn in turns:
        count = turn.get('hook_count')
        if type(count) is int and count >= 0:
            hook_counts[provider] = max(hook_counts.get(provider, 0), count)
    plugin_count = 0
    for profile in profiles:
        values = profile.get('values', {})
        if type(values.get('plugins_enabled')) is int:
            plugin_count += values['plugins_enabled']
    return {
        'schema': 'au-ext-telemetry-1',
        'cache_read_share_pct': _percent(tokens['cache_read'], tokens['input'] + tokens['cache_read'] + tokens['cache_write']),
        'compact_events_per_week': round(misc['compact'] * 7 / days, 1) if rows else None,
        'permission_denies_per_week': round(misc['denials'] * 7 / days, 1) if rows else None,
        'error_retry_rate_pct': _percent(misc['retries'], misc['errors']),
        'subagent_session_share_pct': _percent(sum(bool(r['misc'].get('sub')) for r in rows), len(rows)),
        'parallel_time_share_pct': _parallel_activity(sessions),
        'tool_calls_per_turn_median': tool_median,
        'tool_calls_per_turn_p90': tool_p90,
        'session_duration_min_median': duration_median,
        'session_duration_min_p90': duration_p90,
        'hourly_activity_buckets': hourly_activity(sessions, tz),
        'instruction_files_present': instruction_count,
        'instruction_bytes_bucket': bucket,
        'addon_counts': {
            'skills': len({name for r in rows for name in r['skills']}),
            'mcp_servers': len({name for r in rows for name in r['mcp']}),
            'plugins': plugin_count,
            'hooks': sum(hook_counts.values()),
        },
        'test_run_session_share_pct': _percent(sum(bool(r['misc'].get('test')) for r in rows), len(rows)),
        'git_commit_session_share_pct': _percent(sum(bool(r['misc'].get('commit')) for r in rows), len(rows)),
    }


def local_telemetry(sessions, home, days, tz, profiles=(), *, bounded=False, as_of=None):
    """Produce only enums, counts and aggregates from the counted history."""
    days = max(1, days)
    result = {} if bounded else {'subscription_usage': _subscription_usage(sessions, home, days, as_of=as_of)}
    result['extended_telemetry'] = _extended_telemetry(sessions, home, days, tz, profiles)
    return result


def build_profile(sessions, window, provider, sdk_included=False, home=None, tz=None,
                  active_minutes=None, active_days=None, *, bounded=False):
    """Exact local values. No paths, message text or call IDs are retained by counters."""
    days = max(1, (dt.date.fromisoformat(window['end_date']) - dt.date.fromisoformat(window['start_date'])).days)
    rows = [s['setup_counter'] for s in sessions if 'setup_counter' in s]
    # Claude writes «<synthetic>» turns (no model call, zero tokens); they are not a model the person used
    turns = [t for r in rows for t in r['turns'] if t.get('model') != '<synthetic>']
    n, nt = len(sessions), len(turns)
    values = {k: None for k in FIELDS}
    reasons = {k: 'not_in_logs' for k in FIELDS}
    reasons['computer'] = 'not_supported'
    if provider in ('codex', 'antigravity', 'gemini', 'kimi', 'opencode', 'other'):
        reasons.update({k: 'not_supported' for k in ('fast_mode_share', 'lines_changed_week', 'skills_used', 'memory_files', 'plugins_enabled')})
    def put(k, value, reason='not_in_logs'):
        values[k] = value
        if value is None:
            reasons[k] = reason
        else:
            reasons.pop(k, None)
    put('agent', {'claude': 'claude-code', 'codex': 'codex', 'antigravity': 'antigravity', 'gemini': 'gemini-cli',
                  'opencode': 'opencode', 'kimi': 'kimi-code'}.get(provider, 'other'))
    host = host_snapshot(home, provider) if home is not None else {}
    for k, v in host.items():
        put(k, v, 'not_supported')
    # 7.24: the free Checkup runs no environment probes; export_profile sends every row as not_supported.
    values['environment'] = None
    if active_days is None:
        active_days = len({e[0].astimezone(tz).date() for s in sessions for e in s['events'] if e[1] == 'person'})
    if n:
        put('sessions_per_active_day', n / active_days if active_days else None, 'too_few')
        spans = sorted([(s['events'][0][0], 1) for s in sessions if s['events']] + [(s['events'][-1][0], -1) for s in sessions if s['events']], key=lambda x: (x[0], -x[1]))
        current = peak = 0
        for _, delta in spans:
            current += delta
            peak = max(peak, current)
        put('parallel_sessions_max', peak)
        if active_minutes is None:
            active_minutes = 0
            for s in sessions:
                times = [e[0] for e in s['events'] if e[1] == 'agent']
                active_minutes += sum((b-a).total_seconds()/60 for a, b in zip(times, times[1:]) if 0 <= (b-a).total_seconds() <= 600)
        put('active_model_hours_week', active_minutes / 60 * 7 / days)
    if rows:
        surfaces, versions = Counter(), []
        model_sessions = 0
        for r in rows:
            meta = r['meta']
            source = meta.get('entrypoint', meta.get('source', meta.get('originator', '')))
            source = str(source).lower()
            surface = 'sdk/automation' if any(x in source for x in ('sdk', 'exec', 'automation')) else 'desktop' if 'desktop' in source else 'ide' if any(x in source for x in ('vscode', 'ide', 'cursor')) else 'web/cloud' if any(x in source for x in ('web', 'cloud')) else 'cli' if any(x in source for x in ('cli', 'terminal', 'tui')) else 'other'
            surfaces[surface] += 1
            version = meta.get('version', meta.get('cli_version', ''))
            match = re.match(r'^([0-9]+)\.([0-9]+)(?:\.([0-9]+))?', str(version))
            from au_share import _opaque
            if match and not _opaque(match.group(0)):
                versions.append((tuple(int(x or 0) for x in match.groups()), match.group(0)))
            model_sessions += len({family(t['model']) for t in r['turns'] if t.get('model')}) >= 2
        put('surfaces', dict(surfaces))
        if versions:
            put('harness_version', max(versions)[1])
        put('telemetry_coverage', sum(bool(any(t.get('model') for t in r['turns']) and any(t.get('usage') for t in r['turns']) and r['matched']) for r in rows) / n if n else None)
        put('model_switch_sessions', model_sessions / n if n else None)
        for field, src, den in [('models', 'model', nt), ('effort', 'effort', nt), ('permission_modes', 'mode', nt), ('stop_reasons', 'stop', nt)]:
            counts = Counter(t[src] for t in turns if isinstance(t.get(src), str))
            if counts:
                if field == 'effort':
                    counts['unknown'] += nt - sum(counts.values())
                if field != 'effort':
                    counts['other'] += nt - sum(counts.values())
                if field == 'models':      # 7.24: model families only, never exact model ids
                    families = Counter()
                    for key, amount in counts.items():
                        families[family(key)] += amount
                    counts = families
                put(field, dict(counts))
        put('night_share', sum(1 for t in turns if (dt.datetime.fromisoformat(t['time']).astimezone(tz).hour >= 22 or dt.datetime.fromisoformat(t['time']).astimezone(tz).hour < 6)) / nt if nt else None, 'too_few')
        usages = [t['usage'] for t in turns if isinstance(t.get('usage'), dict)]
        totals = Counter()
        if usages:
            for u in usages:
                totals.update(dict(zip(TOKENS, _token_components(u, provider))))
            put('tokens_per_active_day', {k: v / active_days for k, v in totals.items()} if active_days else None, 'too_few')
            denominator = totals['input'] + totals['cache_read'] + totals['cache_write']
            put('cache_hit_share', totals['cache_read'] / denominator if denominator else None, 'too_few')
        if provider == 'codex':
            both = [u for u in usages if numeric(u.get('reasoning_output_tokens')) and numeric(u.get('output_tokens'))]
            output = sum(u['output_tokens'] for u in both)
            put('reasoning_output_share', sum(u['reasoning_output_tokens'] for u in both) / output if output else None, 'too_few' if both else 'not_in_logs')
        else:
            speeds = [t['usage'].get('speed') for t in turns if isinstance(t.get('usage'), dict) and 'speed' in t['usage']]
            if speeds:
                put('fast_mode_share', sum(x == 'fast' for x in speeds) / nt)
        contexts = [r['meta'].get('context_window') for r in rows]
        if provider == 'claude':
            contexts = [(price_of(t.get('model')) or [None])[0] for t in turns]
        contexts = [x for x in contexts if numeric(x)]
        if contexts:
            put('context_window', max(contexts))
        cost = _monthly_api_equivalent(rows, provider, days)
        put('api_equivalent_usd_month', cost, 'window_boundary' if _cost_boundary(rows) else 'not_in_logs')
        tools, matched, failed, skills, mcp, misc = (Counter() for _ in range(6))
        skill_sessions, mcp_sessions = Counter(), Counter()
        for r in rows:
            for counter, key in zip((tools, matched, failed, skills, mcp, misc), ('tools', 'matched', 'failed', 'skills', 'mcp', 'misc')):
                counter.update(r[key])
            skill_sessions.update(r['skills'].keys()); mcp_sessions.update(r['mcp'].keys())
        tool_support = Counter()
        mcp_category_support = Counter()
        for r in rows:
            tool_support.update(r['tools'].keys())
            mcp_category_support.update({ALLOW['mcp_servers'].get(name, 'other') for name in r['mcp']})
        if tools:
            put('tool_calls_per_session', {k: v / n for k, v in tools.items()})
            with_tools = [t for r in rows for t in r.get('tool_messages', r['turns']) if t['tools']]
            put('parallel_tool_call_share', sum(len(t['tools']) > 1 for t in with_tools) / len(with_tools))
        if matched:
            put('tool_failure_share', {k: {'matched': v, 'failed': failed[k]} for k, v in matched.items()})
        if nt:
            put('subagents', {'sessions': sum(bool(r['misc'].get('sub')) for r in rows), 'calls': misc['sub']})
        # 7.24: names stay in memory for counting only; the profile keeps counts.
        if skills:
            put('skills_used', {'count': len(skills), 'custom_count': sum(name not in ALLOW['skills'] for name in skills),
                                'sessions_using': sum(bool(r['skills']) for r in rows)})
        if mcp:
            put('mcp_used', {'count': len(mcp), 'sessions_using': sum(bool(r['mcp']) for r in rows)})
        hooks = [t for t in turns if 'hook_count' in t or 'hook_errors' in t]
        if hooks:
            put('hooks', {'configured': max((t.get('hook_count') or 0) for t in hooks), 'error_share': sum(bool(t.get('hook_errors')) for t in hooks) / nt})
        sandboxed, network = [], []
        for t in turns:
            if 'sandbox' in t:
                sandboxed.append(bool(t['sandbox']))
            policy = t.get('sandbox_policy')
            if isinstance(policy, dict):
                sandboxed.append(policy.get('type') not in ('danger-full-access', 'external-sandbox'))
                if isinstance(policy.get('network_access'), bool):
                    network.append(policy['network_access'])
            if isinstance(t.get('network'), bool):
                network.append(t['network'])
        if sandboxed and network:
            put('sandbox', {'sandboxed_share': sum(sandboxed) / len(sandboxed), 'network': 'mixed' if len(set(network)) > 1 else 'yes' if network[0] else 'no'})
        # A missing event kind cannot prove there were no errors/denials/compactions.
        for field, key, denominator in [('permission_denials_per_day', 'denials', active_days), ('compactions_per_session', 'compact', n), ('api_errors_per_day', 'errors', active_days)]:
            if misc[key]:
                put(field, misc[key] / denominator if denominator else None, 'too_few')
        rates = [r['rate'] for r in rows if r['rate'] is not None]
        if rates:
            put('rate_limit_pressure', sum(x >= 80 for x in rates) / len(rates))
        if provider == 'claude' and all(r['added'] is not None and r['removed'] is not None for r in rows):
            put('lines_changed_week', {'added': sum(r['added'] for r in rows) * 7 / days, 'removed': sum(r['removed'] for r in rows) * 7 / days})
        if any(set(r.get('boundary_fields', [])) & {'added', 'removed'} for r in rows):
            put('lines_changed_week', None, 'window_boundary')
        if misc['pr']:
            put('pr_links', misc['pr'])
        if tools.get('shell'):
            put('commit_commands', misc['commit'])
    if home is not None:     # 7.20 (R9): after the compactions, which it reuses
        put('delivery', delivery_check(Path(home), provider, sessions,
                                       {'value': values.get('compactions_per_session'), 'reason': reasons.get('compactions_per_session')}))
    return {'population': {'provider': provider, 'window_days': days, 'sdk_included': bool(sdk_included)},
            'allowlist_version': ALLOW['version'], 'price_table_version': ALLOW['price_table_version'],
            'values': values, 'reasons': reasons, 'denominators': {'sessions': n, 'turns': nt,
                'tool_sessions': dict(tool_support) if rows else {},
                'mcp_category_sessions': dict(mcp_category_support) if rows else {}},
            'certainty': {k: ('host snapshot' if k in ('plugins_enabled', 'instructions', 'memory_files', 'os_family', 'shell', 'computer') else
                               'estimate' if k in ('context_window', 'api_equivalent_usd_month', 'active_model_hours_week') else 'observed use') for k in FIELDS},
            'notes': {'active_model_hours_week': 'Estimate: M8 active-minute rule; pauses ≤ 10 minutes count.',
                      'rate_limit_pressure': 'Observed use; compare within provider only.',
                      'reasoning_output_share': 'Observed use; compare within provider only.',
                      'lines_changed_week': 'Observed use; compare within provider only. Fixed count bands for each side.'}}


SUPPORTED_PACKAGE_TARGETS = frozenset({
    ('linux', 'paseo'),
    ('macos', 'claude-codex'),
    ('macos', 'paseo'),
    ('windows', 'claude-codex'),
    ('windows', 'paseo'),
})


def _package_target(os_val, shell_val):
    supported = (os_val, shell_val) in SUPPORTED_PACKAGE_TARGETS
    reason = (None if supported else 'unknown_os' if os_val is None else
              'unknown_shell' if shell_val is None else 'unsupported_os_shell_pair')
    return {'os': os_val, 'shell': shell_val, 'supported': supported, 'reason': reason}


def export_profile(profile):
    out = {k: profile[k] for k in ('population', 'allowlist_version', 'price_table_version')}
    den = profile['denominators']; n, nt = den['sessions'], den['turns']
    for k in FIELDS:
        v = profile['values'].get(k)
        if v is None:
            out[k] = {'value': None, 'reason': profile['reasons'].get(k, 'not_in_logs')}
            continue
        if k in ('surfaces', 'effort', 'permission_modes', 'stop_reasons', 'models'):
            allowed = {'surfaces': SURFACES, 'effort': EFFORT, 'permission_modes': MODES, 'stop_reasons': STOPS, 'models': ALLOW['public_model_families']}[k]
            counts = Counter()
            for key, amount in v.items():
                if k == 'models':
                    key = family(key)
                if k == 'permission_modes':
                    key = {'acceptEdits': 'accept-edits', 'bypassPermissions': 'bypass', 'never': 'bypass', 'on-request': 'default', 'on-failure': 'auto', 'untrusted': 'default'}.get(key, key)
                counts[key] += amount
            if k == 'models':
                has_other = any(key not in allowed or amount < 3 for key, amount in counts.items())
                named_n = sum(1 for key, amount in counts.items() if key in allowed and amount >= 3)
                model_limit = 11 if (has_other or named_n > 12) else 12
                v = shares(counts, nt, allowed, model_limit)
            else:
                v = shares(counts, n if k == 'surfaces' else nt, allowed, None)
            if k == 'models':
                v = [{'family': key, 'share': value} for key, value in v.items()]
        elif k == 'harness_version':
            match = re.match(r'^(\d+)\.(\d+)', v)
            v = '.'.join(match.groups())
        elif k in ('telemetry_coverage', 'model_switch_sessions', 'reasoning_output_share', 'fast_mode_share', 'cache_hit_share', 'night_share', 'parallel_tool_call_share', 'rate_limit_pressure'):
            v = pct(v)
        elif k == 'context_window':
            v = band(v, CONTEXT, (200000, 400000, 1000000))
        elif k == 'tokens_per_active_day':
            v = {key: interval(value, TOKEN, (100000, 1000000, 5000000, 20000000, 50000000)) for key, value in v.items()}
        elif k == 'api_equivalent_usd_month':
            v = interval(v, USD, (20, 50, 200, 1000, 3000))
        elif k == 'active_model_hours_week':
            v = interval(v, HOURS, (1, 3, 10, 30.000000001))
        elif k == 'tool_calls_per_session':
            # Count pooling uses sessions containing the category, not raw calls.
            # Counts are already category totals; rare session support supplied below.
            pooled = Counter()
            for key, value in v.items():
                pooled[key if den.get('tool_sessions', {}).get(key, 0) >= 3 else 'other'] += value
            v = {key: band(value) for key, value in pooled.items()}
        elif k == 'tool_failure_share':
            pooled = {}
            for key, value in v.items():
                target = key if value['matched'] >= 3 else 'other'
                row = pooled.setdefault(target, {'matched': 0, 'failed': 0})
                for a in row:
                    row[a] += value[a]
            v = {key: pct(value['failed'] / value['matched']) for key, value in pooled.items()}
        elif k == 'subagents':
            v = {'sessions_share': pct(v['sessions'] / n), 'calls_per_using_session': band(v['calls'] / v['sessions']) if v['sessions'] else '0'}
        elif k in ('skills_used', 'mcp_used'):
            # 7.24: no names; public_names stays as an empty list for the share-4 schema.
            value = {'count': band(v['count']), 'public_names': []}
            if k == 'skills_used':
                value['custom_count'] = band(v['custom_count'])
            else:
                categories = Counter(den.get('mcp_category_sessions', {}))
                value['categories'] = shares(categories, n, ALLOW['mcp_categories'])
            v = value
        elif k == 'plugins_enabled':
            v = {'count': band(v), 'public_names': []}      # 7.24: a count only
        elif k == 'hooks':
            v = {'configured': band(v['configured']), 'error_share': pct(v['error_share'])}
        elif k == 'sandbox':
            v = dict(v, sandboxed_share=pct(v['sandboxed_share']))
        elif k == 'instructions':
            v = {'present': 'yes' if v['present'] else 'no', 'length': band(v['lines'], LINES, (0, 50, 200, 500))}
        elif k == 'lines_changed_week':
            v = {a: band(b) for a, b in v.items()}
        elif k == 'computer':
            v = export_computer(v)
            if v is None:
                out[k] = {'value': None, 'reason': 'not_supported'}
                continue
        elif k not in ('agent', 'os_family', 'shell'):
            v = band(v)
        out[k] = {'value': v, 'reason': None}
    computer = out['computer']['value'] or {}
    choices = computer.get('suggested_defaults', {})
    shell_val = None
    if os.environ.get('PASEO_AGENT_ID') or choices.get('paseo') is True:
        shell_val = 'paseo'
    elif computer.get('claude_code') or computer.get('codex') or out['agent']['value'] in ('claude-code', 'codex'):
        shell_val = 'claude-codex'
    # 7.24: without the computer check the OS comes from the host snapshot (the same platform.system reading).
    os_val = computer.get('os') or profile['values'].get('os_family')
    out['package_target'] = _package_target(os_val, shell_val)
    environment = profile['values'].get('environment')
    out['environment'] = {}
    for key, check in ENV_SCHEMA.items():
        if not isinstance(environment, dict):     # 7.24: not probed in the free Checkup
            out['environment'][key] = {'value': None, 'reason': 'not_supported'}
            continue
        row = environment.get(key)
        out['environment'][key] = row if check(row) else {'value': None, 'reason': 'probe_failed'}
    out['delivery'] = export_delivery(profile['values'].get('delivery'))
    return out


def _export_delivery_row(key, row):
    """Bands for the exact local counts and sizes; anything off-shape becomes probe_failed in export_delivery."""
    if not isinstance(row, dict) or set(row) != {'value', 'reason'} or row['value'] is None:
        return row
    v = row['value']
    try:
        if key == 'global_file':
            v = {'present': v['present'], 'chars': char_band(v['chars'])}
        elif key == 'kit_block':
            v = {'state': v['state'], 'chars': None if v['chars'] is None else char_band(v['chars'])}
        elif key in ('kit_skills', 'long_skills', 'block_seen', 'skill_loaded', 'compactions'):
            if not numeric(v):
                return None
            v = band(v)
    except (KeyError, TypeError):
        return None
    return {'value': v, 'reason': None}


def export_delivery(delivery):
    """The shared setup.delivery: both harnesses, every field a closed {value, reason}; no names, paths or text."""
    delivery = delivery if isinstance(delivery, dict) else {}
    out = {}
    for harness in HARNESSES:
        rows = delivery.get(harness) if isinstance(delivery.get(harness), dict) else {}
        out[harness] = {}
        for key, check in DELIVERY_SCHEMA.items():
            if (harness, key) in DELIVERY_FIXED:      # what a harness cannot have is a fact, not a reading
                out[harness][key] = dict(DELIVERY_FIXED[harness, key])
                continue
            row = _export_delivery_row(key, rows.get(key))
            out[harness][key] = row if check(row) else {'value': None, 'reason': 'probe_failed'}
    return out


def export_computer(v):
    """A clean copy with the kit's keys only; anything off-shape makes the whole block unknown rather than guessed."""
    try:
        out = {'os': v['os'], 'arch': v['arch'],
               'tools': {t: {'present': v['tools'][t]['present'], 'version': v['tools'][t]['version']} for t in COMPUTER_TOOLS},
               **{k: v[k] for k in ('github_signed_in', 'claude_code', 'codex', 'https_proxy')},
               'reachable': {h: v['reachable'][h] for h in REACHABLE_HOSTS},
               'suggested_defaults': {c: v['suggested_defaults'][c] for c in CHOICE_DEFAULTS}}
    except (KeyError, TypeError):
        return None
    return out if _computer(out) else None


def _enum(*choices):
    return lambda v: isinstance(v, str) and v in choices


def _object(schema):
    return lambda v: isinstance(v, dict) and set(v) == set(schema) and all(check(v[k]) for k, check in schema.items())


def _map(keys, values):
    return lambda v: isinstance(v, dict) and bool(v) and set(v) <= set(keys) and all(values(x) for x in v.values())


P = _enum(*PERCENT); C = _enum(*COUNT)
SCHEMA = {k: C for k in FIELDS}
SCHEMA.update(agent=_enum('claude-code', 'codex', 'antigravity', 'gemini-cli', *(('opencode',) if OPENCODE_UPLOAD else ()), *(('kimi-code',) if KIMI_UPLOAD else ()), 'other'), surfaces=_map(SURFACES, P),
    harness_version=lambda v: isinstance(v, str) and bool(re.fullmatch(r'\d{1,4}\.\d{1,4}', v)),
    effort=_map(EFFORT, P), permission_modes=_map(MODES, P), stop_reasons=_map(STOPS, P),
    context_window=_enum(*CONTEXT), tokens_per_active_day=_object({k: _enum(*TOKEN) for k in TOKENS}),
    api_equivalent_usd_month=_enum(*USD), active_model_hours_week=_enum(*HOURS),
    tool_calls_per_session=_map(ALLOW['tool_categories'], C), tool_failure_share=_map(ALLOW['tool_categories'], P),
    subagents=_object({'sessions_share': P, 'calls_per_using_session': C}),
    skills_used=_object({'count': C, 'public_names': lambda v: _names(v, ALLOW['skills']), 'custom_count': C}),
    mcp_used=_object({'count': C, 'public_names': lambda v: _names(v, ALLOW['mcp_servers']), 'categories': _map(ALLOW['mcp_categories'], P)}),
    plugins_enabled=_object({'count': C, 'public_names': lambda v: _names(v, ALLOW['plugins'])}),
    hooks=_object({'configured': C, 'error_share': P}),
    sandbox=_object({'sandboxed_share': P, 'network': _enum('yes', 'no', 'mixed')}),
    instructions=_object({'present': _enum('yes', 'no'), 'length': _enum(*LINES)}),
    lines_changed_week=_object({'added': C, 'removed': C}), os_family=_enum('linux', 'macos', 'windows'),
    shell=_enum('bash', 'zsh', 'powershell', 'cmd', 'other'))
for _k in ('telemetry_coverage', 'model_switch_sessions', 'reasoning_output_share', 'fast_mode_share', 'cache_hit_share', 'night_share', 'parallel_tool_call_share', 'rate_limit_pressure'):
    SCHEMA[_k] = P


def _names(v, allowed):
    return isinstance(v, list) and all(isinstance(x, str) and x in allowed for x in v) and len(v) == len(set(v))


def _models(v):
    return isinstance(v, list) and 1 <= len(v) <= 12 and all(_object({'family': _enum(*ALLOW['public_model_families'], 'other'), 'share': P})(x) for x in v) and len({x['family'] for x in v}) == len(v)


SCHEMA['models'] = _models


def _bool(v):
    return isinstance(v, bool)


def _computer(v):
    """Closed 7.17 schema: the kit's keys only, strict booleans, versions major.minor (Node.js major) or null."""
    tool = lambda pattern: _object({'present': _bool, 'version': lambda x: x is None or (isinstance(x, str) and bool(re.fullmatch(pattern, x)))})
    tools = {t: tool(r'[0-9]{1,3}' if t == 'node' else r'[0-9]{1,3}\.[0-9]{1,3}') for t in COMPUTER_TOOLS}
    absent_has_no_version = lambda t: isinstance(t, dict) and (t.get('present') is True or t.get('version') is None)
    defaults = dict({c: _bool for c in CHOICE_DEFAULTS}, task_record=_enum('github', 'local'))
    return (_object({'os': _enum('windows', 'macos', 'linux'), 'arch': _enum('x64', 'arm64'), 'tools': _object(tools),
                     'github_signed_in': _bool, 'claude_code': _bool, 'codex': _bool, 'https_proxy': _bool,
                     'reachable': _object({h: lambda x: x is None or isinstance(x, bool) for h in REACHABLE_HOSTS}),
                     'suggested_defaults': _object(defaults)})(v)
            and all(absent_has_no_version(v['tools'][t]) for t in COMPUTER_TOOLS))


SCHEMA['computer'] = _computer


def _valid_package_target(v):
    return (_object({
        'os': lambda x: x is None or _enum('linux', 'macos', 'windows')(x),
        'shell': lambda x: x is None or _enum('paseo', 'claude-codex')(x),
        'supported': _bool,
        'reason': lambda x: x is None or _enum('unknown_os', 'unknown_shell', 'unsupported_os_shell_pair')(x),
    })(v) and v == _package_target(v['os'], v['shell']))


SCHEMA['package_target'] = _valid_package_target


def _env_row(check):
    def valid(row):
        if not isinstance(row, dict) or set(row) != {'value', 'reason'}:
            return False
        if row['value'] is None:
            return row['reason'] in ENV_REASONS
        return row['reason'] is None and check(row['value'])
    return valid


def _bools(keys):
    return _object(dict.fromkeys(keys, _bool))


ENV_SCHEMA = {
    'admin_rights': _env_row(_enum('yes', 'no')),
    'managed_device': _env_row(_enum('yes', 'no')),
    'other_ai_tools': _env_row(_bools(AI_TOOLS)),
    'other_assistant_logs': _env_row(_object({'present': _bool, 'sessions': _enum(*COUNT)})),
    'git_hosts': _env_row(_bools(GIT_HOSTS)),
    'projects': _env_row(_object({'count': _enum(*COUNT), 'in_repository_share': _enum(*PERCENT)})),
    'package_managers': _env_row(_bools(MANAGERS)),
    'windows_env': _env_row(_bools(WINDOWS_ENV)),
    'remote_session': _env_row(_enum('yes', 'no')),
}

_CHAR = _enum(*CHAR)
DELIVERY_SCHEMA = {   # 7.20: the same closed reasons as the environment rows (not_supported, probe_failed, access_denied, not_in_logs)
    'global_file': _env_row(lambda v: _object({'present': _bool, 'chars': _CHAR})(v) and (v['present'] or v['chars'] == '0')),
    'kit_block': _env_row(lambda v: _object({'state': _enum(*KIT_STATES), 'chars': lambda x: x is None or _CHAR(x)})(v)
                          and (v['state'] == 'present') == (v['chars'] is not None)),
    'kit_roles': _env_row(_enum(*ROLE_STATES)),
    'kit_skills': _env_row(C),
    'long_skills': _env_row(C),
    'memory_index_long': _env_row(_enum('yes', 'no')),
    'codex_claude_fallback': _env_row(_enum('yes', 'no')),
    'block_seen': _env_row(C),
    'skill_loaded': _env_row(C),
    'compactions': _env_row(C),
}
_NOT_SUPPORTED = {'value': None, 'reason': 'not_supported'}
# Fields one harness cannot have: Claude has no Codex fallback setting, Codex no auto-memory index, and the kit ships no Codex roles.
DELIVERY_FIXED = {('claude', 'codex_claude_fallback'): _NOT_SUPPORTED, ('codex', 'memory_index_long'): _NOT_SUPPORTED,
                  ('codex', 'kit_roles'): {'value': 'unsupported', 'reason': None}}


def DELIVERY_BLOCK(v):
    return (_object({h: _object(DELIVERY_SCHEMA) for h in HARNESSES})(v)
            and all(v[h][k] == row for (h, k), row in DELIVERY_FIXED.items())
            and v['claude']['kit_roles']['value'] != 'unsupported')


def validate_setup(obj, computer=True, environment=True, delivery=True):
    """Complete, closed schema including null/reason coupling; never accepts arbitrary strings.
    computer=False is the setup block of 7.10–7.16 share files, where a computer key is unexpected;
    environment=False the 7.17–7.18 block; delivery=False the 7.19 block (setup.delivery is 7.20's)."""
    errors = []
    fields = FIELDS if computer else FIELDS_716
    keys = set(fields) | {'population', 'allowlist_version', 'price_table_version'}
    if environment:
        keys.add('environment')
    if delivery:
        keys.add('delivery')
    if not isinstance(obj, dict):
        return ['setup: expected an object']
    for key in sorted(keys - set(obj)):
        errors.append('missing setup.' + key)
    # Previously generated shares have no package target.
    if 'package_target' in obj:
        keys.add('package_target')
        if not SCHEMA['package_target'](obj['package_target']):
            errors.append('setup.package_target: value not allowed')
    for key in sorted(set(obj) - keys):
        errors.append('unexpected key setup.' + key)
    for key, version in [('allowlist_version', ALLOW['version']), ('price_table_version', ALLOW['price_table_version'])]:
        if obj.get(key) != version:
            errors.append('setup.' + key + ': value not allowed')
    population = obj.get('population')
    if not _object({'provider': _enum(*WIRE_PROVIDERS), 'window_days': lambda v: isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 3660,
                    'sdk_included': lambda v: isinstance(v, bool)})(population):
        errors.append('setup.population: value not allowed')
    for key, check in SCHEMA.items():
        if key not in obj or key not in fields:
            continue
        row = obj[key]
        if not isinstance(row, dict) or set(row) != {'value', 'reason'}:
            errors.append('setup.' + key + ': expected value and reason')
        elif row['value'] is None:
            if not (_enum('not_supported') if key == 'computer' else _enum(*REASONS))(row['reason']):   # 7.17: the snapshot could not run
                errors.append('setup.' + key + ': null needs a reason')
        elif row['reason'] is not None or not check(row['value']):
            errors.append('setup.' + key + ': value not allowed')
    if environment and 'environment' in obj and not _object(ENV_SCHEMA)(obj['environment']):
        errors.append('setup.environment: value not allowed')
    if delivery and 'delivery' in obj and not DELIVERY_BLOCK(obj['delivery']):
        errors.append('setup.delivery: value not allowed')
    return errors


LABELS = {'agent': 'AI assistant', 'surfaces': 'Where you run it', 'harness_version': 'Version', 'telemetry_coverage': 'Sessions with usage data',
          'models': 'Models', 'model_switch_sessions': 'Sessions that switched model', 'effort': 'Reasoning effort',
          'reasoning_output_share': 'Reasoning share of output', 'fast_mode_share': 'Fast mode', 'context_window': 'Context window',
          'tokens_per_active_day': 'Tokens per active day', 'cache_hit_share': 'Cache hits', 'api_equivalent_usd_month': 'API-equivalent cost per month (USD)',
          'active_model_hours_week': 'AI assistant working hours per week (pauses ≤ 10 minutes count)', 'sessions_per_active_day': 'Sessions per active day',
          'parallel_sessions_max': 'Most sessions at once', 'night_share': 'Work at night (10 pm–6 am)', 'tool_calls_per_session': 'Tool calls per session',
          'tool_failure_share': 'Tool calls that failed', 'parallel_tool_call_share': 'Tool calls made in parallel', 'subagents': 'Subagents',
          'skills_used': 'Skills used', 'mcp_used': 'Connectors (MCP) used', 'plugins_enabled': 'Plugins enabled', 'hooks': 'Hooks',
          'permission_modes': 'Permission modes', 'sandbox': 'Sandbox', 'permission_denials_per_day': 'Permission denials per day',
          'instructions': 'Standing instructions', 'memory_files': 'Memory files', 'compactions_per_session': 'Context compactions per session',
          'api_errors_per_day': 'API errors per day', 'rate_limit_pressure': 'Rate limits hit', 'stop_reasons': 'Why turns ended',
          'lines_changed_week': 'Lines changed per week', 'pr_links': 'Pull request links', 'commit_commands': 'Commits', 'os_family': 'Operating system',
          'shell': 'Shell', 'computer': 'This computer'}
SHARE_KEYS = {'telemetry_coverage', 'fast_mode_share', 'cache_hit_share', 'night_share', 'tool_failure_share', 'parallel_tool_call_share',
              'reasoning_output_share', 'model_switch_sessions', 'rate_limit_pressure'}


def _fmt(key, value):
    """A person-readable value: shares as percents, numbers rounded, maps and lists as short phrases."""
    def num(v, share=False):
        if isinstance(v, bool):
            return 'yes' if v else 'no'
        if isinstance(v, (int, float)):
            if share and 0 <= v <= 1:
                return f'{round(v * 100)}%'
            return f'{v:,.0f}' if abs(v) >= 100 or float(v).is_integer() else f'{v:,.1f}'
        return str(v)
    if isinstance(value, list):
        return ', '.join(f"{x.get('family') or x.get('name') or '?'} {num(x.get('share'), True)}".strip() if isinstance(x, dict) else num(x)
                         for x in value)
    if isinstance(value, dict):
        parts = []
        for k, v in value.items():
            if v in (None, [], {}):
                continue
            label = str(k).replace('_', ' ')
            parts.append(f'{label} {_fmt(k, v) if isinstance(v, (dict, list)) else num(v, key in SHARE_KEYS or "share" in str(k) or key == "surfaces")}')
        return '; '.join(parts) or '—'
    return num(value, key in SHARE_KEYS)


TOOL_LABELS = {'git': 'Git', 'gh': 'GitHub CLI', 'glab': 'GitLab CLI', 'python3': 'Python', 'node': 'Node.js'}


def _fmt_computer(v):
    """«This computer» in plain words (7.17)."""
    found = [TOOL_LABELS[t] + (' ' + v['tools'][t]['version'] if v['tools'][t]['version'] else '') for t in COMPUTER_TOOLS if v['tools'][t]['present']]
    missing = [TOOL_LABELS[t] for t in COMPUTER_TOOLS if not v['tools'][t]['present']]
    yn = lambda b: 'yes' if b else 'no'
    parts = [{'macos': 'macOS', 'linux': 'Linux', 'windows': 'Windows'}[v['os']] + ' ' + v['arch'],
             ', '.join(found) or 'none of Git, GitHub CLI, GitLab CLI, Python, Node.js']
    if missing:
        parts.append('not found: ' + ', '.join(missing))
    parts += ['Claude Code ' + yn(v['claude_code']) + ', Codex ' + yn(v['codex']),
              'GitHub CLI signed in ' + yn(v['github_signed_in']), 'HTTPS proxy ' + yn(v['https_proxy'])]
    return '; '.join(parts)


ENV_LABELS = {
    'admin_rights': 'Member of administrators', 'managed_device': 'Managed computer',
    'other_ai_tools': 'Other AI apps', 'other_assistant_logs': 'Other AI assistant session files',
    'git_hosts': 'Git remote host types', 'projects': 'Project folders',
    'package_managers': 'Software installers', 'windows_env': 'Windows settings',
    'remote_session': 'Remote session',
    'cursor': 'Cursor', 'vscode': 'Visual Studio Code', 'claude_desktop': 'Claude desktop',
    'chatgpt_desktop': 'ChatGPT desktop', 'gemini_cli': 'Gemini CLI', 'windsurf': 'Windsurf',
    'github': 'GitHub', 'gitlab_com': 'GitLab.com', 'gitlab_self_hosted': 'Self-hosted GitLab',
    'bitbucket': 'Bitbucket', 'other': 'Other', 'none': 'No remote',
    'homebrew': 'Homebrew', 'winget': 'WinGet', 'apt': 'APT', 'dnf': 'DNF',
    'wsl': 'Windows Subsystem for Linux', 'script_policy_restricted': 'Downloaded unsigned scripts restricted',
    'present': 'Present', 'sessions': 'Sessions', 'count': 'Count',
    'in_repository_share': 'Sessions in a repository',
}
ENV_REASON_LABELS = {
    'not_supported': 'Unavailable on this operating system', 'not_in_logs': 'Unavailable in the session records',
    'probe_failed': 'Could not check', 'access_denied': 'Access denied',
}


def _environment_html(environment):
    rows = []
    # 7.24: the free Checkup runs no environment probes; an all-empty block shows no rows rather than "Unavailable".
    if not any(isinstance(row, dict) and row.get('value') is not None for row in environment.values()):
        return rows
    for key, check in ENV_SCHEMA.items():
        row = environment.get(key)
        if not check(row):
            continue
        value = row['value']
        if value is None:
            text = ENV_REASON_LABELS[row['reason']]
        elif isinstance(value, dict):
            text = ', '.join(ENV_LABELS[k] + ' ' + (_yes_no(v) if isinstance(v, bool) else v)
                             for k, v in value.items())
        else:
            text = value
        rows.append('<tr><td>' + html.escape(ENV_LABELS[key]) + '</td><td>' + html.escape(text) + '</td></tr>')
    return rows


DELIVERY_LABELS = {
    'global_file': 'Standing instructions file', 'kit_block': '8Hats kit block in it', 'kit_roles': '8Hats kit roles',
    'kit_skills': '8Hats kit skills installed', 'long_skills': 'Skills over 20,000 characters',
    'memory_index_long': 'Memory index over 200 lines', 'codex_claude_fallback': 'Also reads CLAUDE.md',
    'block_seen': 'Sessions where the kit block reached the AI assistant', 'skill_loaded': 'Sessions that loaded a kit skill',
    'compactions': 'Context compactions per session',
}
HARNESS_LABELS = {'claude': 'Claude Code', 'codex': 'Codex'}


def _delivery_text(key, value):
    if isinstance(value, dict) and key == 'global_file':
        return ('present, ' + value['chars'] + ' characters') if value['present'] else 'not present'
    if isinstance(value, dict) and key == 'kit_block':
        return value['state'] + (', ' + value['chars'] + ' characters' if value['chars'] else '')
    return value


def _delivery_html(delivery, coarse):
    """7.20: the delivery rows, always in their shared (banded) form."""
    shared = delivery if coarse else export_delivery(delivery)
    if not DELIVERY_BLOCK(shared):
        return []
    rows = []
    for harness in HARNESSES:
        for key in DELIVERY_FIELDS:
            row = shared[harness][key]
            if row == _NOT_SUPPORTED:
                continue
            text = ENV_REASON_LABELS[row['reason']] if row['value'] is None else _delivery_text(key, row['value'])
            rows.append('<tr><td>' + html.escape(HARNESS_LABELS[harness] + ': ' + DELIVERY_LABELS[key]) + '</td><td>'
                        + html.escape(text) + '</td></tr>')
    return rows


def setup_html(profile, coarse=False):
    """«Your setup»: only the fields the logs support, in plain words; the rest listed in one line."""
    if not profile:
        return ''
    rows, missing = [], []
    for key in FIELDS:
        row = profile.get(key, {}) if coarse else {'value': profile.get('values', {}).get(key), 'reason': profile.get('reasons', {}).get(key)}
        label = LABELS.get(key, key.replace('_', ' ').capitalize())
        value = row.get('value')
        if value is None:
            missing.append(label)
            continue
        tag = '' if coarse else {'host snapshot': ' (read from this computer)', 'estimate': ' (estimate)'}.get(profile.get('certainty', {}).get(key), '')
        if key in ('reasoning_output_share', 'rate_limit_pressure', 'lines_changed_week'):
            tag += ' (compare within provider)'   # Q14c, both views
        text = _fmt_computer(value) if key == 'computer' and _computer(export_computer(value) or {}) else _fmt(key, value)
        rows.append('<tr><td>' + html.escape(label + tag) + '</td><td>' + html.escape(text) + '</td></tr>')
    source = profile if coarse else profile.get('values', {})
    rows.extend(_environment_html(source.get('environment') or {}))
    if source.get('delivery') is not None:
        rows.extend(_delivery_html(source['delivery'], coarse))
    note = ('Coarse shared values; read-only.' if coarse else
            'These setup readings come from your counted sessions and local checks. The names of your own skills, projects and repositories '
            'stay on this computer. A file you choose to share holds counts, bands and fixed categories.')
    tail = ('<p class="setup-missing">Not in your logs: ' + html.escape(', '.join(missing)) + '.</p>') if missing else ''
    if True:     # Q14c: provider-specific fields compare only within one provider (both views)
        tail += '<p class="setup-missing">Reasoning share of output, rate limits hit and lines changed per week: compare within provider only.</p>'
    return ('<section class="setup"><h2>Your setup</h2><p>' + html.escape(note) + '</p><table>' + ''.join(rows) + '</table>' + tail + '</section>')
