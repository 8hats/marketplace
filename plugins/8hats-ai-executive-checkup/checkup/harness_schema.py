#!/usr/bin/env python3
"""8Hats One-Shot Smart Harness Schema Probe (8hats-harness-probe).

Read-only, offline, zero-PII structural schema inspector for AI coding harnesses.
Stdlib-only Python 3.9-3.13. Never emits raw chats, code, file paths, project
names, usernames, emails, URLs, or secrets.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fnmatch
import getpass
import json
import os
from pathlib import Path
import platform
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
from typing import Any, Dict, FrozenSet, Iterable, List, Optional, Sequence, Set, Tuple

__version__ = "1.0.0"

MAX_SQLITE_COPY_BYTES = 512 * 1024 * 1024  # 512 MB
MAX_DEPTH = 8
MAX_ARRAY_SAMPLES = 4
MAX_DICT_KEYS = 30
MAX_JSONL_SHAPES = 12
MAX_JSONL_LINES = 8000
MAX_TEXT_READ_BYTES = 8 * 1024 * 1024  # 8 MB per session file sample
MAX_SQLITE_TABLES = 50
MAX_SQLITE_KV_SCAN = 50000
MAX_SQLITE_KV_PREFIXES = 40
MAX_SQLITE_ROWS_PER_GROUP = 3
MAX_SIGNAL_PATHS = 10
MAX_DISCOVERED_FILES = 400
MAX_WALK_DEPTH = 6

SUPPORTED_HARNESSES: Tuple[str, ...] = (
    "cursor",
    "grokbot",
    "opencode",
    "openclaw",
    "hermes",
    "antigravity",
    "gemini",
    "kimi",
    "claude",
    "codex",
)

# Structural directory and filename segments that are safe to preserve in paths.
SAFE_STRUCTURAL_DIRS: Set[str] = {
    "globalStorage",
    "workspaceStorage",
    "agent-transcripts",
    "transcripts",
    "chats",
    "sessions",
    "imported_sessions",
    "agents",
    "main",
    "storage",
    "session",
    "message",
    "part",
    "parts",
    "brain",
    "conversations",
    "projects",
    "logs",
    ".system_generated",
    "tmp",
    "data",
    "history",
    "User",
    "Cursor",
    "Grok Bot",
    "opencode",
    "antigravity",
}

SAFE_STRUCTURAL_FILES: Set[str] = {
    "state.vscdb",
    "opencode.db",
    "state.db",
    "store.db",
    "history.db",
    "sessions.db",
    "updates.jsonl",
    "context.jsonl",
    "wire.jsonl",
    "transcript.jsonl",
    "events.jsonl",
    "messages.jsonl",
    "metadata.json",
    "session.json",
    "index.json",
    "manifest.json",
    "storage.json",
}

# Explicit sensitive filename patterns excluded from sampling even inside known roots or --custom-dir.
SENSITIVE_FILENAME_PATTERNS: Tuple[str, ...] = (
    "auth*",
    "*cred*",
    "*oauth*",
    "*token*",
    "*secret*",
    "*key*",
    "*cookie*",
    "config.*",
    "settings.*",
    "*.env",
    ".env*",
    "*mcp*",
    "opencode.json*",
    "config.toml",
    "*.pem",
    "*.p12",
    "*.pfx",
)

SAFE_EXTENSIONS: Set[str] = {
    ".jsonl",
    ".json",
    ".db",
    ".vscdb",
    ".sqlite",
    ".sqlite3",
    ".log",
    ".txt",
    ".md",
    ".pb",
    ".yaml",
    ".yml",
    ".toml",
}

SQLITE_EXTENSIONS: Set[str] = {".db", ".vscdb", ".sqlite", ".sqlite3"}
JSONL_EXTENSIONS: Set[str] = {".jsonl", ".ndjson"}
JSON_EXTENSIONS: Set[str] = {".json"}

# Keys whose values are deterministically anonymized to id_001, id_002, ...
ID_KEYS: Set[str] = {
    "id",
    "uuid",
    "session_id",
    "sessionid",
    "parent_id",
    "parentid",
    "parentuuid",
    "parent_uuid",
    "parent_session_id",
    "parentsessionid",
    "parent_composer_id",
    "parentcomposerid",
    "parent_bubble_id",
    "parentbubbleid",
    "parent_task_id",
    "parenttaskid",
    "parent_run_id",
    "parentrunid",
    "parent_agent_id",
    "parentagentid",
    "parent_message_id",
    "parentmessageid",
    "parent_turn_id",
    "parentturnid",
    "parent_thread_id",
    "parentthreadid",
    "spawned_session_id",
    "spawnedsessionid",
    "delegated_to",
    "delegatedto",
    "thread_id",
    "threadid",
    "conversation_id",
    "conversationid",
    "composerid",
    "composer_id",
    "bubbleid",
    "bubble_id",
    "agent_id",
    "agentid",
    "task_id",
    "taskid",
    "call_id",
    "callid",
    "tool_call_id",
    "toolcallid",
    "tool_use_id",
    "tooluseid",
    "message_id",
    "messageid",
    "part_id",
    "partid",
    "run_id",
    "runid",
    "subagent_id",
    "subagentid",
    "child_id",
    "childid",
    "child_session_id",
    "childsessionid",
    "root_id",
    "rootid",
    "turn_id",
    "turnid",
    "request_id",
    "requestid",
    "span_id",
    "spanid",
    "trace_id",
    "traceid",
    "workspace_id",
    "workspaceid",
    "project_id",
    "projectid",
    "checkpoint_id",
    "checkpointid",
    "group_id",
    "groupid",
}

ID_LIST_KEYS: Set[str] = {
    "parent_ids",
    "parentids",
    "child_ids",
    "childids",
    "child_session_ids",
    "childsessionids",
    "subagent_ids",
    "subagentids",
    "bubble_ids",
    "bubbleids",
    "composer_ids",
    "composerids",
    "session_ids",
    "sessionids",
    "linked_session_ids",
    "linkedsessionids",
    "tool_call_ids",
    "toolcallids",
}

PARENT_LINK_KEYS: Set[str] = {
    "parent_id",
    "parentid",
    "parentuuid",
    "parent_uuid",
    "parent_session_id",
    "parentsessionid",
    "parent_composer_id",
    "parentcomposerid",
    "parent_bubble_id",
    "parentbubbleid",
    "parent_task_id",
    "parenttaskid",
    "parent_run_id",
    "parentrunid",
    "parent_agent_id",
    "parentagentid",
    "parent_message_id",
    "parentmessageid",
    "parent_turn_id",
    "parentturnid",
    "parent_thread_id",
    "parentthreadid",
    "spawned_session_id",
    "spawnedsessionid",
    "delegated_to",
    "delegatedto",
    "subagentinfo",
    "subagent_info",
    "subagent_id",
    "subagentid",
    "subagent_ids",
    "subagentids",
    "child_id",
    "childid",
    "child_ids",
    "childids",
    "child_session_id",
    "childsessionid",
    "child_session_ids",
    "childsessionids",
    "linked_session_ids",
    "linkedsessionids",
    "subagent_type",
    "subagenttype",
}

SIDECHAIN_KEYS: Set[str] = {
    "issidechain",
    "is_sidechain",
    "sidechain",
    "is_subagent",
    "issubagent",
}

TIMESTAMP_KEYS: Set[str] = {
    "timestamp",
    "ts",
    "time",
    "created_at",
    "createdat",
    "updated_at",
    "updatedat",
    "started_at",
    "startedat",
    "ended_at",
    "endedat",
    "completed_at",
    "completedat",
    "finished_at",
    "finishedat",
    "time_created",
    "timecreated",
    "time_updated",
    "timeupdated",
    "last_updated",
    "lastupdated",
    "last_updated_at",
    "lastupdatedat",
    "start_time",
    "starttime",
    "end_time",
    "endtime",
    "created",
    "updated",
    "sent_at",
    "sentat",
    "date",
    "datetime",
}

# Strict closed per-field vocabularies (P0-1: zero arbitrary free text in enum fields).
ROLE_ENUM_KEYS: FrozenSet[str] = frozenset({"role", "author", "sender"})
STATUS_ENUM_KEYS: FrozenSet[str] = frozenset({"status", "state"})
TYPE_ENUM_KEYS: FrozenSet[str] = frozenset(
    {"type", "kind", "event", "subtype", "bubbletype", "capabilitytype", "format"}
)
STOP_REASON_ENUM_KEYS: FrozenSet[str] = frozenset(
    {"stop_reason", "stopreason", "finish_reason", "finishreason"}
)
SOURCE_MODE_ENUM_KEYS: FrozenSet[str] = frozenset(
    {
        "originator",
        "source",
        "mode",
        "unifiedmode",
        "agent_type",
        "agenttype",
        "subagent_type",
        "subagenttype",
        "entrypoint",
        "thread_source",
        "threadsource",
    }
)
PROVIDER_ENUM_KEYS: FrozenSet[str] = frozenset({"provider", "provider_id", "providerid"})
MODEL_ENUM_KEYS: FrozenSet[str] = frozenset(
    {"model", "model_id", "modelid", "model_name", "modelname"}
)
TOOL_NAME_EXPLICIT_KEYS: FrozenSet[str] = frozenset({"tool_name", "toolname", "tool"})
VERSION_ENUM_KEYS: FrozenSet[str] = frozenset(
    {"version", "schema_version", "schemaversion", "protocol_version", "protocolversion"}
)

ALLOWED_ROLE_VALUES: FrozenSet[str] = frozenset(
    {
        "user",
        "human",
        "assistant",
        "agent",
        "model",
        "system",
        "tool",
        "developer",
        "function",
        "cron",
        "gateway",
        "subagent",
    }
)

ALLOWED_STATUS_VALUES: FrozenSet[str] = frozenset(
    {
        "ok",
        "success",
        "succeeded",
        "completed",
        "complete",
        "done",
        "running",
        "in_progress",
        "pending",
        "queued",
        "failed",
        "failure",
        "error",
        "errored",
        "cancelled",
        "canceled",
        "aborted",
        "interrupted",
        "timeout",
        "timed_out",
        "paused",
        "idle",
        "active",
        "draft",
        "closed",
        "open",
        "skipped",
        "partial",
        "unknown",
    }
)

ALLOWED_TYPE_VALUES: FrozenSet[str] = frozenset(
    {
        "session",
        "session_meta",
        "metadata",
        "message",
        "user_message",
        "assistant_message",
        "turn",
        "turn_context",
        "turn_start",
        "turn_end",
        "turn.prompt",
        "turn.steer",
        "turn.cancel",
        "turnbegin",
        "turnend",
        "stepbegin",
        "stepretry",
        "stepinterrupted",
        "contentpart",
        "statusupdate",
        "compactionbegin",
        "compactionend",
        "approvalrequest",
        "approvalresponse",
        "subagentevent",
        "steerinput",
        "response_item",
        "event_msg",
        "user",
        "assistant",
        "gemini",
        "system",
        "developer",
        "text",
        "output_text",
        "input_text",
        "thinking",
        "reasoning",
        "tool",
        "tool_use",
        "tool_result",
        "tool_call",
        "toolcall",
        "tool-call",
        "tool-invocation",
        "tool_calls",
        "toolresult",
        "toolcallpart",
        "function",
        "function_call",
        "function_call_output",
        "custom_tool_call",
        "custom_tool_call_output",
        "step-start",
        "step-finish",
        "step_start",
        "step_finish",
        "patch",
        "file",
        "image",
        "audio",
        "summary",
        "compaction",
        "model_change",
        "agent_message",
        "token_count",
        "user_input",
        "planner_response",
        "context.append_message",
        "context.append_loop_event",
        "context.apply_compaction",
        "object",
        "string",
        "array",
        "number",
        "integer",
        "boolean",
        "null",
        "json",
        "jsonl",
        "markdown",
        "plain",
        "mcp_tool",
        "subagent",
        "sidechain",
        "progress",
        "error",
        "init",
        "result",
        "stream",
        "delta",
        "ping",
        "heartbeat",
        "checkpoint",
    }
)

ALLOWED_STOP_REASON_VALUES: FrozenSet[str] = frozenset(
    {
        "end_turn",
        "stop",
        "max_tokens",
        "length",
        "tool_use",
        "tool_calls",
        "function_call",
        "content_filter",
        "pause_turn",
        "refusal",
        "cancelled",
        "canceled",
        "interrupted",
        "error",
        "timeout",
        "completed",
        "complete",
        "unknown",
    }
)

ALLOWED_SOURCE_MODE_VALUES: FrozenSet[str] = frozenset(
    {
        "cli",
        "tui",
        "desktop",
        "ide",
        "acp",
        "web",
        "vscode",
        "exec",
        "sdk",
        "cron",
        "gateway",
        "agent",
        "chat",
        "composer",
        "plan",
        "ask",
        "edit",
        "auto",
        "default",
        "normal",
        "background",
        "foreground",
        "interactive",
        "headless",
        "api",
        "mcp",
        "subagent",
        "sidechain",
        "worker",
        "coordinator",
        "explore",
        "research",
        "general",
        "code",
        "review",
        "debug",
        "main",
        "claude_code",
        "codex_cli_rs",
        "codex_exec",
        "codex_vscode",
        "opencode-tui",
        "opencode-acp",
        "cursor",
        "grok",
        "grokbot",
        "hermes",
        "openclaw",
        "antigravity",
        "gemini-cli",
        "kimi-code",
        "paseo",
        "telegram",
        "slack",
        "discord",
        "whatsapp",
        "signal",
        "webhook",
        "schedule",
        "heartbeat",
    }
)

ALLOWED_PROVIDER_VALUES: FrozenSet[str] = frozenset(
    {
        "anthropic",
        "openai",
        "google",
        "xai",
        "minimax",
        "kimi",
        "moonshot",
        "openrouter",
        "bedrock",
        "vertex",
        "azure",
        "deepseek",
        "mistral",
        "cohere",
        "groq",
        "together",
        "fireworks",
        "ollama",
        "lmstudio",
        "vllm",
        "local",
        "other",
        "claude",
        "codex",
        "cursor",
        "grok",
        "grokbot",
        "opencode",
        "openclaw",
        "hermes",
        "antigravity",
        "gemini",
        "paseo",
    }
)

ALLOWED_BUILTIN_TOOLS: FrozenSet[str] = frozenset(
    {
        "bash",
        "shell",
        "shell_command",
        "shell_exec",
        "exec",
        "exec_command",
        "terminal",
        "run_command",
        "run_terminal_cmd",
        "read",
        "read_file",
        "view_file",
        "write",
        "write_file",
        "edit",
        "edit_file",
        "multi_edit",
        "apply_patch",
        "str_replace",
        "patch",
        "grep",
        "glob",
        "find",
        "search",
        "find_by_name",
        "grep_search",
        "list_dir",
        "ls",
        "webfetch",
        "web_fetch",
        "websearch",
        "web_search",
        "search_web",
        "task",
        "agent",
        "subagent",
        "invoke_subagent",
        "todowrite",
        "todo_write",
        "todoread",
        "todo_read",
        "ask_user",
        "ask_user_question",
        "askuserquestion",
        "notebook_edit",
        "notebookedit",
        "create_file",
        "delete_file",
        "move_file",
        "codebase_search",
        "file_search",
        "ripgrep",
        "diff",
        "git",
        "browser",
        "fetch",
        "http",
        "python",
        "node",
        "eval",
        "think",
        "plan",
        "memory",
        "skill",
        "tool_search",
        "toolsearch",
        "send_message",
        "schedule",
    }
)

ALLOWED_SQLITE_COL_TYPES: FrozenSet[str] = frozenset(
    {
        "TEXT",
        "INTEGER",
        "INT",
        "REAL",
        "BLOB",
        "NUMERIC",
        "BOOLEAN",
        "BOOL",
        "VARCHAR",
        "DATETIME",
        "TIMESTAMP",
        "FLOAT",
        "DOUBLE",
        "ANY",
    }
)

# Strict closed-vocabulary public model family matcher (P0-1 r2):
# checks family prefix AND restricts every suffix token to known public variant/version tokens.
RE_PUBLIC_MODEL_HEAD = re.compile(
    r"^(?:claude|gpt|gemini|kimi|moonshot|minimax|grok|o[1-9])$",
    re.IGNORECASE,
)
ALLOWED_MODEL_SUFFIX_TOKENS: FrozenSet[str] = frozenset(
    {
        "sonnet",
        "opus",
        "haiku",
        "fable",
        "mini",
        "nano",
        "pro",
        "flash",
        "lite",
        "turbo",
        "codex",
        "latest",
        "preview",
        "thinking",
        "fast",
        "code",
        "instruct",
        "max",
        "exp",
        "beta",
        "neon",
        "carbon",
        "hydrogen",
        "highspeed",
        "sol",
        "for",
        "coding",
        "vision",
        "realtime",
        "audio",
        "search",
        "deep",
        "research",
        "reasoning",
    }
)
RE_MODEL_SUFFIX_NUM = re.compile(
    r"^(?:\d{1,2}|\d{4}|20\d{6}|4o|[vkm]\d{1,2}|\d{1,3}k)$",
    re.IGNORECASE,
)

# Strict short integer version kept verbatim; short dotted semver mapped to '<semver>' (P2-1 r2).
RE_SHORT_INT_VERSION = re.compile(r"^v?\d{1,3}$", re.IGNORECASE)
RE_SHORT_SEMVER = re.compile(r"^v?\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$", re.IGNORECASE)
RE_FOUR_DIGIT_YEAR = re.compile(r"(?:19|20)\d\d")

ENUM_ALLOWLIST_KEYS: Set[str] = set(
    ROLE_ENUM_KEYS
    | STATUS_ENUM_KEYS
    | TYPE_ENUM_KEYS
    | STOP_REASON_ENUM_KEYS
    | SOURCE_MODE_ENUM_KEYS
    | PROVIDER_ENUM_KEYS
    | MODEL_ENUM_KEYS
    | TOOL_NAME_EXPLICIT_KEYS
    | VERSION_ENUM_KEYS
    | SIDECHAIN_KEYS
)

TOOL_NAME_SIBLING_KEYS: Set[str] = {
    "input",
    "arguments",
    "args",
    "rawargs",
    "parameters",
    "params",
    "tool_use_id",
    "tooluseid",
    "call_id",
    "callid",
    "tool_call_id",
    "toolcallid",
    "function",
    "capabilitytype",
    "tool_input",
    "toolinput",
}

TOOL_NAME_SIBLING_TYPES: Set[str] = {
    "tool_use",
    "tool_call",
    "tool-call",
    "tool-invocation",
    "function_call",
    "function",
    "tool",
    "tool_result",
    "mcp_tool",
}

NUMERIC_METRIC_KEYS: Set[str] = {
    "input_tokens",
    "inputtokens",
    "output_tokens",
    "outputtokens",
    "prompt_tokens",
    "prompttokens",
    "completion_tokens",
    "completiontokens",
    "total_tokens",
    "totaltokens",
    "cached_tokens",
    "cachedtokens",
    "cache_read_input_tokens",
    "cachereadinputtokens",
    "cache_creation_input_tokens",
    "cachecreationinputtokens",
    "cache_read",
    "cacheread",
    "cache_write",
    "cachewrite",
    "reasoning_tokens",
    "reasoningtokens",
    "tokens",
    "tokens_in",
    "tokens_out",
    "token_count",
    "tokencount",
    "count",
    "cost",
    "total_cost",
    "totalcost",
    "cost_usd",
    "costusd",
    "duration",
    "duration_ms",
    "durationms",
    "elapsed_ms",
    "elapsedms",
    "latency_ms",
    "latencyms",
    "turn_count",
    "turncount",
    "message_count",
    "messagecount",
    "step_count",
    "stepcount",
    "num_turns",
    "numturns",
    "index",
    "seq",
    "sequence",
    "depth",
    "bubbletype",
    "capabilitytype",
    "type",
    "status_code",
    "statuscode",
    "exit_code",
    "exitcode",
    "lines_added",
    "lines_removed",
    "version",
    "schema_version",
    "schemaversion",
    "input",
    "output",
    "reasoning",
    "read",
    "write",
}

USAGE_KEYS: Set[str] = {
    "usage",
    "token_usage",
    "tokenusage",
    "tokens",
    "input_tokens",
    "inputtokens",
    "output_tokens",
    "outputtokens",
    "prompt_tokens",
    "prompttokens",
    "completion_tokens",
    "completiontokens",
    "total_tokens",
    "totaltokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    "cached_tokens",
    "tokens_in",
    "tokens_out",
    "tokencount",
    "token_count",
    "cost",
    "cost_usd",
}

TOOL_SIGNAL_KEYS: Set[str] = {
    "tool_calls",
    "toolcalls",
    "tool_call",
    "toolcall",
    "tool_name",
    "toolname",
    "tool_use",
    "tooluse",
    "tool_use_id",
    "tooluseid",
    "tool_call_id",
    "toolcallid",
    "call_id",
    "callid",
    "toolformerdata",
    "function_call",
    "functioncall",
    "capabilitytype",
}

ROLE_KEYS: Set[str] = {
    "role",
    "sender",
    "author",
    "bubbletype",
}

MODEL_SIGNAL_KEYS: Set[str] = {
    "model",
    "model_id",
    "modelid",
    "model_name",
    "modelname",
    "modelinfo",
    "modelconfig",
}

# Regexes
RE_SAFE_TOKEN = re.compile(r"^[a-zA-Z0-9._:/ -]{1,64}$")
RE_SAFE_MODEL_PART = re.compile(r"^[a-zA-Z0-9._-]{1,40}$")
RE_SAFE_DICT_KEY = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]{0,47}$")
RE_SAFE_PREFIX = re.compile(r"^[a-zA-Z][a-zA-Z0-9_.-]{0,40}$")
RE_UUID = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
RE_HEX_ID = re.compile(r"^[0-9a-fA-F]{16,}$")
RE_ISO8601 = re.compile(
    r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$"
)
RE_FILE_EXT_END = re.compile(
    r"\.(?:py|js|ts|tsx|jsx|go|rs|java|c|cpp|h|rb|php|sh|zsh|bash|ps1|md|txt|json|jsonl|yaml|yml|toml|ini|cfg|conf|env|pem|key|crt|db|sqlite|vscdb|csv|pdf|doc|docx|xls|xlsx|zip|tar|gz)$",
    re.IGNORECASE,
)

# Forbidden secret tokens inside allowlisted values.
SECRET_PREFIXES_LOWER: Tuple[str, ...] = (
    "sk-",
    "pk-",
    "pk_live_",
    "pk_test_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "aiza",
    "xox",
    "bearer",
    "eyj",
    "akia",
    "asia",
    "-----begin",
    "secret",
    "password",
    "passwd",
    "private_key",
)

# Self-audit patterns
AUDIT_SECRET_AND_EMAIL_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("openai_or_api_key", re.compile(r"\bsk-[A-Za-z0-9_-]{8,}")),
    ("stripe_or_pk_key", re.compile(r"\bpk_(?:live|test)_[A-Za-z0-9]{8,}")),
    ("google_api_key", re.compile(r"AIza[0-9A-Za-z_-]{10,}")),
    ("github_token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{10,}")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{8,}")),
    ("bearer_token", re.compile(r"\bBearer\s+[A-Za-z0-9._-]{8,}")),
    ("jwt_token", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("pem_header", re.compile(r"-----BEGIN(?:\s+[A-Z0-9]+)*-----")),
    ("email_address", re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")),
)

AUDIT_PATH_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("unix_macos_user_path", re.compile(r"/Users/[A-Za-z0-9._-]+")),
    ("unix_linux_user_path", re.compile(r"/home/[A-Za-z0-9._-]+")),
    ("windows_user_path", re.compile(r"[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+", re.IGNORECASE)),
)

AUDIT_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    AUDIT_SECRET_AND_EMAIL_PATTERNS + AUDIT_PATH_PATTERNS
)

GENERIC_USERNAMES: Set[str] = {
    "user",
    "root",
    "admin",
    "test",
    "home",
    "data",
    "code",
    "info",
    "name",
    "mode",
    "type",
    "role",
    "time",
    "list",
    "json",
    "text",
    "path",
    "file",
    "chat",
    "kimi",
    "codex",
    "claude",
    "cursor",
    "hermes",
    "gemini",
    "runner",
    "worker",
    "agent",
    "local",
    "owner",
    "probe",
    "system",
    "default",
    "ubuntu",
}

INTERESTING_KV_HINTS: Tuple[str, ...] = (
    "composer",
    "bubble",
    "chat",
    "agent",
    "session",
    "message",
    "part",
    "tool",
    "subagent",
    "task",
    "thread",
    "conversation",
    "turn",
    "run",
    "checkpoint",
    "aiservice",
    "prompt",
    "history",
)

SAFE_COMPOSITE_ID_PREFIXES: Set[str] = {
    "composerData",
    "bubbleId",
    "checkpointId",
    "messageRequestContext",
    "codeBlockDiff",
    "agentKv",
    "inlineDiffs",
    "session",
    "msg",
    "message",
    "part",
    "bubble",
    "composer",
    "thread",
    "task",
    "run",
    "call",
    "tool",
    "subagent",
    "turn",
}

# Closed allowlist of legitimate AI-harness JSON/protocol field names (P0-2).
KNOWN_EXACT_SPECIAL_KEYS: FrozenSet[str] = frozenset({"$rewindTo"})

KNOWN_SCHEMA_KEYS: FrozenSet[str] = frozenset(
    ID_KEYS
    | ID_LIST_KEYS
    | PARENT_LINK_KEYS
    | SIDECHAIN_KEYS
    | TIMESTAMP_KEYS
    | ENUM_ALLOWLIST_KEYS
    | TOOL_NAME_SIBLING_KEYS
    | NUMERIC_METRIC_KEYS
    | USAGE_KEYS
    | TOOL_SIGNAL_KEYS
    | ROLE_KEYS
    | MODEL_SIGNAL_KEYS
    | {
        # Content / messages / results
        "content",
        "text",
        "rawtext",
        "raw_text",
        "body",
        "message",
        "messages",
        "prompt",
        "prompts",
        "response",
        "reply",
        "thinking",
        "thought",
        "thoughts",
        "reasoning",
        "summary",
        "title",
        "name",
        "description",
        "label",
        "labels",
        "note",
        "notes",
        "comment",
        "comments",
        "output",
        "result",
        "results",
        "stdout",
        "stderr",
        "return_value",
        "returnvalue",
        "error",
        "errors",
        "warning",
        "warnings",
        "is_error",
        "iserror",
        "is_meta",
        "ismeta",
        "visible",
        "human",
        "typed",
        "has_text",
        "automated",
        "internal",
        "partial",
        # Protocol envelopes / structure
        "payload",
        "data",
        "meta",
        "metadata",
        "info",
        "item",
        "items",
        "part",
        "parts",
        "block",
        "blocks",
        "chunk",
        "chunks",
        "step",
        "steps",
        "turn",
        "turns",
        "event",
        "events",
        "record",
        "records",
        "entry",
        "entries",
        "row",
        "rows",
        "header",
        "headers",
        "detail",
        "details",
        "context",
        "state",
        "status",
        "config",
        "settings",
        "options",
        "flags",
        "extra",
        "extras",
        "attributes",
        "properties",
        "schema",
        "input_schema",
        "parameters",
        "required",
        "additionalproperties",
        "definitions",
        # Workspace / fs / tool param keys (values are always redacted!)
        "path",
        "paths",
        "file",
        "files",
        "filename",
        "file_path",
        "filepath",
        "dir",
        "directory",
        "cwd",
        "workdir",
        "workspace",
        "workspaces",
        "project",
        "projects",
        "repo",
        "repository",
        "branch",
        "commit",
        "diff",
        "diffs",
        "patch",
        "patches",
        "cmd",
        "command",
        "commands",
        "url",
        "uri",
        "host",
        "port",
        "email",
        "user",
        "username",
        "apikey",
        "api_key",
        "token",
        # Cursor / VS Code specific
        "fullconversationheadersonly",
        "allcomposers",
        "codeblockdata",
        "codeblockdiff",
        "inlinediffs",
        "messagerequestcontext",
        "toolformerdata",
        "bubbletype",
        "capabilitytype",
        "unifiedmode",
        "isagentic",
        "agentic",
        "modelinfo",
        "modelconfig",
        "tokencount",
        "conversation",
        "conversations",
        "checkpoints",
        "checkpoint",
        # OpenCode / OpenClaw / Hermes / Kimi / Gemini / Codex / Claude / Antigravity / Paseo
        "entrypoint",
        "origin",
        "originator",
        "thread_source",
        "threadsource",
        "last_token_usage",
        "lasttokenusage",
        "total_token_usage",
        "totaltokenusage",
        "cache",
        "cacheread",
        "cachewrite",
        "cachereadtokens",
        "cachewritetokens",
        "cache_read_tokens",
        "cache_write_tokens",
        "input_other",
        "inputother",
        "input_cache_read",
        "inputcacheread",
        "input_cache_creation",
        "inputcachecreation",
        "cached",
        "user_input",
        "userinput",
        "protocol_version",
        "protocolversion",
        "tool",
        "tools",
        "tool_kind",
        "toolkind",
        "item_type",
        "itemtype",
        "persistence",
        "runtimeinfo",
        "runtime_info",
        "trigger",
        "phase",
        "scope",
        "scope_id",
        "seq_start",
        "retired_by",
        "client_message_id",
        "min_seq",
        "rewind",
        "key",
        "k",
        "value",
        "v",
        "val",
        "module",
        "slug",
        "share",
        "revert",
        "archived",
        "time_archived",
        "time_compacted",
        "worktree",
        "vcs",
        "sandbox",
        "rowid",
    }
)

# Closed allowlists for SQLite tables, columns, and KV key segments (P0-3).
KNOWN_SQLITE_TABLES: FrozenSet[str] = frozenset(
    {
        "cursordiskkv",
        "itemtable",
        "session",
        "sessions",
        "message",
        "messages",
        "part",
        "parts",
        "project",
        "projects",
        "state",
        "metadata",
        "agents",
        "agent",
        "timeline",
        "timeline_rows",
        "timeline_scopes",
        "schema_versions",
        "events",
        "event",
        "turns",
        "turn",
        "runs",
        "run",
        "tasks",
        "task",
        "tools",
        "tool_calls",
        "toolcalls",
        "conversations",
        "conversation",
        "threads",
        "thread",
        "checkpoints",
        "checkpoint",
        "workspaces",
        "workspace",
        "history",
        "prompts",
        "generations",
        "todos",
        "todo",
        "memories",
        "memory",
        "blobs",
        "files",
        "diffs",
        "permissions",
        "settings",
        "config",
        "migrations",
        "schema_migrations",
        "sqlite_sequence",
    }
)

KNOWN_SQLITE_COLUMNS: FrozenSet[str] = KNOWN_SCHEMA_KEYS

KNOWN_KV_PREFIXES: FrozenSet[str] = frozenset(
    {
        "composerdata",
        "bubbleid",
        "checkpointid",
        "messagerequestcontext",
        "codeblockdiff",
        "agentkv",
        "inlinediffs",
        "composer",
        "composerheaders",
        "aiservice",
        "prompts",
        "prompt",
        "generations",
        "workbench",
        "panel",
        "chat",
        "chats",
        "agent",
        "agents",
        "session",
        "sessions",
        "message",
        "messages",
        "part",
        "parts",
        "project",
        "projects",
        "state",
        "metadata",
        "itemtable",
        "cursordiskkv",
        "timeline",
        "events",
        "sqlite_sequence",
        "cursor",
        "history",
        "terminal",
        "editor",
        "view",
        "sidebar",
        "storage",
        "global",
        "workspace",
        "settings",
        "config",
        "profile",
        "model",
        "models",
        "provider",
        "providers",
        "tool",
        "tools",
        "subagent",
        "task",
        "tasks",
        "thread",
        "threads",
        "conversation",
        "conversations",
        "memory",
        "index",
        "cache",
        "memento",
        "mcp",
        "rules",
        "window",
        "layout",
        "theme",
        "debug",
        "git",
        "scm",
        "search",
        "files",
        "explorer",
        "testing",
        "notebook",
        "output",
        "problems",
        "outline",
        "comments",
        "interactive",
    }
)


def _norm_key(key: Optional[str]) -> str:
    return (key or "").strip().lower()


def _is_excluded_sensitive_filename(filename: str) -> bool:
    """Return True if filename matches any auth/credential/config/secret/MCP exclusion pattern."""
    low = filename.strip().lower()
    if not low:
        return True
    for pat in SENSITIVE_FILENAME_PATTERNS:
        if fnmatch.fnmatch(low, pat):
            return True
    return False


def _is_safe_symlink_free_path(path: Path, stop_at: Optional[Path] = None) -> bool:
    """Return True iff path and every component from stop_at downward contains no symlinks."""
    try:
        if path.is_symlink():
            return False
        if stop_at is not None:
            p_parts = path.parts
            s_parts = stop_at.parts
            if len(p_parts) >= len(s_parts) and p_parts[: len(s_parts)] == s_parts:
                cur = stop_at
                if cur.is_symlink():
                    return False
                for part in p_parts[len(s_parts) :]:
                    cur = cur / part
                    if cur.is_symlink():
                        return False
                return True
            if stop_at.is_symlink():
                return False
        return True
    except OSError:
        return False


def _open_readonly_nofollow(path: Path, stop_at: Optional[Path] = None) -> Optional[int]:
    """Open a regular file read-only in binary mode with O_NOFOLLOW when available."""
    if not _is_safe_symlink_free_path(path, stop_at=stop_at):
        return None
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            os.close(fd)
            return None
        return fd
    except OSError:
        try:
            os.close(fd)
        except OSError:
            pass
        return None


def _read_bytes_safe(
    path: Path,
    max_bytes: int = MAX_TEXT_READ_BYTES,
    stop_at: Optional[Path] = None,
) -> Optional[bytes]:
    """Read up to max_bytes from a non-symlink regular file."""
    fd = _open_readonly_nofollow(path, stop_at=stop_at)
    if fd is None:
        return None
    try:
        with os.fdopen(fd, "rb") as fh:
            return fh.read(max_bytes)
    except OSError:
        return None


def _copy_file_safe_nofollow(
    src: Path,
    dst: Path,
    max_bytes: int,
    stop_at: Optional[Path] = None,
) -> bool:
    """Copy a regular non-symlink file to dst, enforcing max_bytes."""
    fd = _open_readonly_nofollow(src, stop_at=stop_at)
    if fd is None:
        return False
    try:
        st = os.fstat(fd)
        if st.st_size > max_bytes:
            os.close(fd)
            return False
        with os.fdopen(fd, "rb") as rf, open(dst, "wb") as wf:
            copied = 0
            while True:
                chunk = rf.read(1024 * 1024)
                if not chunk:
                    break
                copied += len(chunk)
                if copied > max_bytes:
                    return False
                wf.write(chunk)
        return True
    except OSError:
        return False


def parse_timestamp(val: Any, key: Optional[str] = None) -> Optional[Tuple[str, float]]:
    """Parse a timestamp value into (format_name, epoch_seconds) or None."""
    if isinstance(val, bool) or val is None:
        return None
    nk = _norm_key(key)
    is_ts_key = nk in TIMESTAMP_KEYS or nk.endswith("_at") or nk.endswith("timestamp") or nk.endswith("_time")

    if isinstance(val, str):
        s = val.strip()
        if not s or len(s) > 40:
            return None
        if RE_ISO8601.match(s):
            iso = s.replace(" ", "T")
            if iso.endswith("Z"):
                iso = iso[:-1] + "+00:00"
            # Python 3.9/3.10 fromisoformat supports max 6 fractional digits.
            m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d+)(.*)$", iso)
            if m:
                frac = m.group(2)[:6].ljust(6, "0")
                iso = f"{m.group(1)}.{frac}{m.group(3)}"
            try:
                dt = datetime.fromisoformat(iso)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return ("iso8601", dt.timestamp())
            except (ValueError, OverflowError, OSError):
                return None
        if is_ts_key and s.isdigit():
            try:
                num = int(s)
            except (ValueError, OverflowError):
                return None
            return parse_timestamp(num, key=key)
        return None

    if isinstance(val, (int, float)):
        try:
            v = float(val)
        except (OverflowError, ValueError, TypeError):
            return None
        if v != v or v == float("inf") or v == float("-inf"):
            return None
        # 16-digit epoch microseconds (2001..2286)
        if 1_000_000_000_000_000 <= v <= 9_999_999_999_999_999:
            return ("epoch_us", v / 1_000_000.0)
        # 13-digit epoch milliseconds (2001..2286)
        if 1_000_000_000_000 <= v <= 9_999_999_999_999:
            return ("epoch_ms", v / 1_000.0)
        # 10-digit epoch seconds (only on timestamp-like keys to avoid false positives)
        if is_ts_key and 1_000_000_000 <= v <= 9_999_999_999:
            return ("epoch_s", v)
    return None


def is_public_model_id(val: str) -> bool:
    """Return True iff val strictly matches a closed-vocabulary public model family (P0-1 r2)."""
    s = val.strip()
    if not s or len(s) > 48 or not s.isascii():
        return False
    if ":" in s or "/" in s or "\\" in s or "_" in s or " " in s:
        return False
    low = s.lower()
    if low.startswith("ft"):
        return False
    if any(p in low for p in SECRET_PREFIXES_LOWER):
        return False
    if RE_FILE_EXT_END.search(s):
        return False
    parts = re.split(r"[-.]", low)
    if not parts or not RE_PUBLIC_MODEL_HEAD.fullmatch(parts[0]):
        return False
    if len(parts) == 1:
        return bool(re.fullmatch(r"o[1-9]", parts[0]))
    return all(
        p in ALLOWED_MODEL_SUFFIX_TOKENS or bool(RE_MODEL_SUFFIX_NUM.fullmatch(p))
        for p in parts[1:]
    )


def redact_version_token(val: str) -> Any:
    """Keep short integer versions verbatim, map short dotted forms to '<semver>', else skeleton (P2-1 r2)."""
    s = val.strip()
    if not s or len(s) > 16 or not s.isascii():
        return {"_t": "str", "len": len(val)}
    if RE_FOUR_DIGIT_YEAR.search(s):
        return {"_t": "str", "len": len(val)}
    if RE_SHORT_INT_VERSION.fullmatch(s):
        return s
    if RE_SHORT_SEMVER.fullmatch(s):
        return "<semver>"
    return {"_t": "str", "len": len(val)}


def is_safe_version_token(val: str) -> bool:
    """Return True iff val is a short integer version safe to emit verbatim."""
    s = val.strip()
    if not s or len(s) > 16 or not s.isascii():
        return False
    if RE_FOUR_DIGIT_YEAR.search(s):
        return False
    return bool(RE_SHORT_INT_VERSION.fullmatch(s))


def is_mcp_tool_name(val: str) -> bool:
    low = val.strip().lower()
    return (
        low.startswith("mcp__")
        or low.startswith("mcp:")
        or low.startswith("mcp.")
        or low.startswith("mcp/")
        or low.startswith("mcp_")
    )


def _sanitize_sqlite_col_type(raw_type: Any) -> str:
    if not isinstance(raw_type, str):
        return "ANY"
    tok = raw_type.strip().upper()
    if not tok:
        return "ANY"
    # Strip optional length like VARCHAR(255)
    base = tok.split("(", 1)[0].strip()
    if base in ALLOWED_SQLITE_COL_TYPES:
        return base
    return "ANY"


class IdAnonymizer:
    """Per-harness deterministic ID anonymizer preserving parent->child graphs."""

    def __init__(self) -> None:
        self._map: Dict[str, str] = {}
        self._counter = 0

    def anonymize(self, raw: Any) -> Any:
        if raw is None or isinstance(raw, bool):
            return raw
        s = str(raw).strip()
        if not s:
            return {"_t": "str", "len": 0}
        # Support Cursor-style composite keys like "bubbleId:<uuid1>:<uuid2>"
        if ":" in s:
            parts = s.split(":")
            head = parts[0]
            if head in SAFE_COMPOSITE_ID_PREFIXES:
                mapped_rest = [self._get_or_create(p) for p in parts[1:] if p]
                if mapped_rest:
                    return ":".join([head] + mapped_rest)
        return self._get_or_create(s)

    def _get_or_create(self, s: str) -> str:
        existing = self._map.get(s)
        if existing is not None:
            return existing
        self._counter += 1
        token = f"id_{self._counter:03d}"
        self._map[s] = token
        return token


class PathAnonymizer:
    """Anonymizes all dynamic directory names and filenames under known root labels."""

    def __init__(self) -> None:
        self._seg_maps: Dict[str, Dict[str, str]] = {}

    def _anon_segment(self, category: str, raw: str) -> str:
        table = self._seg_maps.setdefault(category, {})
        if raw not in table:
            table[raw] = f"{category}_{len(table) + 1:02d}"
        return table[raw]

    def anonymize_rel(self, root_label: str, rel_path: Path, is_file: bool = True) -> str:
        parts = list(rel_path.parts)
        if not parts:
            return root_label
        out: List[str] = [root_label]
        dir_parts = parts[:-1] if is_file else parts
        prev_structural = ""
        for seg in dir_parts:
            if seg in SAFE_STRUCTURAL_DIRS:
                out.append(seg)
                prev_structural = seg
            else:
                if prev_structural == "workspaceStorage":
                    cat = "workspace"
                elif prev_structural == "projects":
                    cat = "project"
                elif prev_structural == "agents":
                    cat = "agent"
                elif prev_structural == "brain" or prev_structural == "conversations":
                    cat = "conv"
                elif prev_structural == "sessions":
                    cat = "session_dir"
                elif prev_structural == "chats":
                    cat = "chat"
                else:
                    cat = "dir"
                out.append(self._anon_segment(cat, seg))
                prev_structural = ""
        if is_file:
            fname = parts[-1]
            if fname in SAFE_STRUCTURAL_FILES:
                out.append(fname)
            else:
                ext = Path(fname).suffix.lower()
                safe_ext = ext if ext in SAFE_EXTENSIONS else ".bin"
                cat = "session" if safe_ext in (JSONL_EXTENSIONS | JSON_EXTENSIONS) else "file"
                out.append(self._anon_segment(cat, fname) + safe_ext)
        return "/".join(out)


class SignalTracker:
    """Tracks Tier-1 / Tier-2 readiness signals and exact schema paths."""

    def __init__(self) -> None:
        self.timestamp_formats: Set[str] = set()
        self.timestamp_paths: List[str] = []
        self.role_paths: List[str] = []
        self.observed_roles: Set[str] = set()
        self.model_paths: List[str] = []
        self.observed_models: Set[str] = set()
        self.tool_paths: List[str] = []
        self.observed_tools: Set[str] = set()
        self.usage_paths: List[str] = []
        self.parent_child_paths: List[str] = []
        self.schema_parent_fields: List[str] = []
        self.has_structured_records: bool = False

    def _add_path(self, bucket: List[str], path: str) -> None:
        if path and path not in bucket and len(bucket) < MAX_SIGNAL_PATHS:
            bucket.append(path)

    def record_timestamp(self, path: str, fmt: str) -> None:
        self.timestamp_formats.add(fmt)
        self._add_path(self.timestamp_paths, path)

    def record_role(self, path: str, val: Optional[str] = None) -> None:
        self._add_path(self.role_paths, path)
        if val:
            if len(self.observed_roles) < 20:
                self.observed_roles.add(val)

    def record_model(self, path: str, val: Optional[str] = None) -> None:
        self._add_path(self.model_paths, path)
        if val:
            if len(self.observed_models) < 20:
                self.observed_models.add(val)

    def record_tool(self, path: str, val: Optional[str] = None) -> None:
        self._add_path(self.tool_paths, path)
        if val:
            if len(self.observed_tools) < 30:
                self.observed_tools.add(val)

    def record_usage(self, path: str) -> None:
        self._add_path(self.usage_paths, path)

    def record_parent_child(self, path: str) -> None:
        # Ignore JSON Schema parameter definitions (e.g. tools[].input_schema.properties.subagent_type)
        low = path.lower()
        if ".properties." in low or ".input_schema." in low or ".parameters." in low:
            return
        self._add_path(self.parent_child_paths, path)

    def record_schema_parent_field(self, path: str) -> None:
        self._add_path(self.schema_parent_fields, path)

    def to_summary(self, storage_found: bool) -> Dict[str, Any]:
        has_ts = bool(self.timestamp_paths)
        has_roles = bool(self.role_paths)
        has_model = bool(self.model_paths)
        has_tools = bool(self.tool_paths)
        has_usage = bool(self.usage_paths)
        has_pc = bool(self.parent_child_paths)

        if not storage_found:
            readiness = "not_found"
        elif has_ts and has_roles and has_pc and (has_tools or has_model or has_usage):
            readiness = "tier2_candidate"
        elif has_ts and (has_roles or has_tools or has_model):
            readiness = "tier1_candidate"
        else:
            readiness = "storage_found_needs_schema_review"

        return {
            "readiness": readiness,
            "has_timestamps": has_ts,
            "timestamp_formats": sorted(self.timestamp_formats),
            "timestamp_paths": list(self.timestamp_paths),
            "has_role_split": has_roles,
            "observed_roles": sorted(self.observed_roles),
            "role_paths": list(self.role_paths),
            "has_model_id": has_model,
            "observed_models": sorted(self.observed_models),
            "model_paths": list(self.model_paths),
            "has_tool_calls": has_tools,
            "observed_tools": sorted(self.observed_tools),
            "tool_paths": list(self.tool_paths),
            "has_token_usage": has_usage,
            "usage_paths": list(self.usage_paths),
            "has_parent_child_links": has_pc,
            "parent_child_paths": list(self.parent_child_paths),
            "schema_parent_fields": list(self.schema_parent_fields),
        }


class RedactionContext:
    """State carried through recursive redaction for a harness / session."""

    def __init__(
        self,
        id_anon: IdAnonymizer,
        signals: SignalTracker,
        min_ts: Optional[float] = None,
    ) -> None:
        self.id_anon = id_anon
        self.signals = signals
        self.min_ts = min_ts
        self._dyn_key_map: Dict[str, str] = {}
        self._enum_map: Dict[str, str] = {}
        self._tool_map: Dict[str, str] = {}
        self._mcp_tool_map: Dict[str, str] = {}
        self._model_map: Dict[str, str] = {}
        self._table_map: Dict[str, str] = {}
        self._col_map: Dict[str, str] = {}

    def anon_enum(self, raw: str) -> str:
        key = raw.strip()
        if key not in self._enum_map:
            self._enum_map[key] = f"<enum_{len(self._enum_map) + 1:02d}>"
        return self._enum_map[key]

    def anon_tool(self, raw: str) -> str:
        key = raw.strip()
        if key not in self._tool_map:
            self._tool_map[key] = f"<tool_{len(self._tool_map) + 1:02d}>"
        return self._tool_map[key]

    def anon_mcp_tool(self, raw: str) -> str:
        key = raw.strip()
        if key not in self._mcp_tool_map:
            self._mcp_tool_map[key] = f"<mcp_tool_{len(self._mcp_tool_map) + 1:02d}>"
        return self._mcp_tool_map[key]

    def anon_model(self, raw: str) -> str:
        key = raw.strip()
        if key not in self._model_map:
            self._model_map[key] = f"<model_{len(self._model_map) + 1:02d}>"
        return self._model_map[key]

    def sanitize_table_name(self, raw_table: str) -> str:
        if raw_table.lower() in KNOWN_SQLITE_TABLES and RE_SAFE_DICT_KEY.match(raw_table):
            return raw_table
        if raw_table not in self._table_map:
            self._table_map[raw_table] = f"table_{len(self._table_map) + 1:02d}"
        return self._table_map[raw_table]

    def sanitize_column_name(self, raw_col: str) -> Tuple[str, bool]:
        if raw_col.lower() in KNOWN_SQLITE_COLUMNS and RE_SAFE_DICT_KEY.match(raw_col):
            return (raw_col, False)
        if raw_col not in self._col_map:
            self._col_map[raw_col] = f"col_{len(self._col_map) + 1:02d}"
        return (self._col_map[raw_col], True)

    def sanitize_dict_key(self, raw_key: str) -> Tuple[str, bool]:
        """Return (safe_key, is_dynamic) using the closed KNOWN_SCHEMA_KEYS allowlist."""
        if RE_UUID.match(raw_key) or RE_HEX_ID.match(raw_key):
            return (f"<key:{self.id_anon.anonymize(raw_key)}>", True)
        if ":" in raw_key:
            head = raw_key.split(":", 1)[0]
            if head in SAFE_COMPOSITE_ID_PREFIXES:
                return (str(self.id_anon.anonymize(raw_key)), True)
        if raw_key in KNOWN_EXACT_SPECIAL_KEYS:
            return (raw_key, False)
        if (
            raw_key.lower() in KNOWN_SCHEMA_KEYS
            and RE_SAFE_DICT_KEY.match(raw_key)
            and not any(p in raw_key.lower() for p in SECRET_PREFIXES_LOWER)
        ):
            return (raw_key, False)
        if raw_key not in self._dyn_key_map:
            self._dyn_key_map[raw_key] = f"<dynamic_key_{len(self._dyn_key_map) + 1:02d}>"
        return (self._dyn_key_map[raw_key], True)


def collect_min_timestamp(obj: Any, key: Optional[str] = None, depth: int = 0) -> Optional[float]:
    """Find the earliest valid timestamp in a nested structure for relative deltas."""
    if depth > MAX_DEPTH:
        return None
    best: Optional[float] = None

    def _upd(candidate: Optional[float]) -> None:
        nonlocal best
        if candidate is not None and (best is None or candidate < best):
            best = candidate

    if isinstance(obj, dict):
        for k, v in obj.items():
            ks = str(k)
            parsed = parse_timestamp(v, key=ks)
            if parsed is not None:
                _upd(parsed[1])
            elif isinstance(v, (dict, list)):
                _upd(collect_min_timestamp(v, key=ks, depth=depth + 1))
    elif isinstance(obj, list):
        for item in obj[:200]:
            _upd(collect_min_timestamp(item, key=key, depth=depth + 1))
    else:
        parsed = parse_timestamp(obj, key=key)
        if parsed is not None:
            _upd(parsed[1])
    return best


def shape_signature(val: Any, depth: int = 0) -> Any:
    """Compute a structural fingerprint for shape deduplication."""
    if depth > 6:
        return "<deep>"
    if val is None:
        return None
    if isinstance(val, bool):
        return "bool"
    if isinstance(val, (int, float)):
        return "num"
    if isinstance(val, str):
        if val.startswith("<ts:"):
            parts = val.split(":")
            return f"<ts:{parts[1]}>" if len(parts) > 1 else "<ts>"
        if val.startswith("id_"):
            return "<id>"
        if val in ("<int>", "<float>", "<max_depth>"):
            return val
        return f"enum:{val}"
    if isinstance(val, list):
        return ("list", tuple(shape_signature(x, depth + 1) for x in val[:4]))
    if isinstance(val, dict):
        if val.get("_t") in ("str", "blob"):
            return val["_t"]
        if val.get("_t") == "list":
            return ("list_summary", tuple(shape_signature(x, depth + 1) for x in val.get("samples", [])[:4]))
        items = []
        for k in sorted(val.keys()):
            if k.startswith("_truncated") or k.startswith("_omitted"):
                continue
            sk = "<dyn>" if k.startswith("<dynamic_key_") or k.startswith("<key:") else k
            items.append((sk, shape_signature(val[k], depth + 1)))
        return tuple(items)
    return type(val).__name__


def _is_tool_name_context(siblings: Optional[Dict[str, Any]]) -> bool:
    if not siblings:
        return False
    lower_keys = {_norm_key(str(k)) for k in siblings.keys()}
    if lower_keys & TOOL_NAME_SIBLING_KEYS:
        return True
    for tk in ("type", "kind", "event", "subtype"):
        tv = siblings.get(tk)
        if isinstance(tv, str) and tv.strip().lower() in TOOL_NAME_SIBLING_TYPES:
            return True
    return False


def _is_explicit_tool_context(siblings: Optional[Dict[str, Any]]) -> bool:
    """Return True if siblings explicitly denote a tool/function call record."""
    if not siblings:
        return False
    lower_keys = {_norm_key(str(k)) for k in siblings.keys()}
    if lower_keys & {"tool_use_id", "tooluseid", "call_id", "callid", "tool_call_id", "toolcallid", "capabilitytype", "tool_input", "toolinput", "rawargs"}:
        return True
    for tk in ("type", "kind", "event", "subtype"):
        tv = siblings.get(tk)
        if isinstance(tv, str) and tv.strip().lower() in TOOL_NAME_SIBLING_TYPES:
            return True
    return False


def _redact_closed_string_field(
    val: str,
    nk: str,
    ctx: Optional[RedactionContext],
    path: str,
    siblings: Optional[Dict[str, Any]],
) -> Any:
    """Apply strict closed-vocabulary redaction to allowlisted metadata/enum keys (P0-1)."""
    token = val.strip()
    if not token:
        return {"_t": "str", "len": len(val)}
    low = token.lower()

    # 1. role / author / sender
    if nk in ROLE_ENUM_KEYS:
        if low in ALLOWED_ROLE_VALUES:
            if ctx is not None:
                ctx.signals.record_role(path, low)
            return low
        mapped = ctx.anon_enum(token) if ctx is not None else "<enum_01>"
        if ctx is not None and nk == "role":
            ctx.signals.record_role(path, None)
        return mapped

    # 2. status / state
    if nk in STATUS_ENUM_KEYS:
        if low in ALLOWED_STATUS_VALUES:
            return low
        return ctx.anon_enum(token) if ctx is not None else "<enum_01>"

    # 3. type / kind / event / subtype / bubbleType / capabilityType / format
    if nk in TYPE_ENUM_KEYS:
        if low in ALLOWED_TYPE_VALUES:
            if ctx is not None:
                if low in TOOL_NAME_SIBLING_TYPES:
                    ctx.signals.record_tool(path, token)
                if "subagent" in low or "sidechain" in low:
                    ctx.signals.record_parent_child(path)
            return token
        return ctx.anon_enum(token) if ctx is not None else "<enum_01>"

    # 4. stop_reason / finish_reason
    if nk in STOP_REASON_ENUM_KEYS:
        if low in ALLOWED_STOP_REASON_VALUES:
            return low
        return ctx.anon_enum(token) if ctx is not None else "<enum_01>"

    # 5. originator / source / mode / unifiedMode / agent_type / subagent_type
    if nk in SOURCE_MODE_ENUM_KEYS:
        if low in ALLOWED_SOURCE_MODE_VALUES:
            if ctx is not None and (
                nk in ("subagent_type", "subagenttype") or "subagent" in low or "sidechain" in low
            ):
                ctx.signals.record_parent_child(path)
            return token
        if ctx is not None and nk in ("subagent_type", "subagenttype"):
            ctx.signals.record_parent_child(path)
        return ctx.anon_enum(token) if ctx is not None else "<enum_01>"

    # 6. provider / provider_id / providerId
    if nk in PROVIDER_ENUM_KEYS:
        if low in ALLOWED_PROVIDER_VALUES:
            return low
        return ctx.anon_enum(token) if ctx is not None else "<enum_01>"

    # 7. model / model_id / modelId / model_name
    if nk in MODEL_ENUM_KEYS:
        if is_public_model_id(token):
            if ctx is not None:
                ctx.signals.record_model(path, token)
            return token
        mapped_m = ctx.anon_model(token) if ctx is not None else "<model_01>"
        if ctx is not None:
            ctx.signals.record_model(path, mapped_m)
        return mapped_m

    # 8. tool_name / toolName / tool / name (in tool-use context ONLY)
    if nk in TOOL_NAME_EXPLICIT_KEYS or (nk == "name" and _is_tool_name_context(siblings)):
        if is_mcp_tool_name(token):
            mapped_mcp = ctx.anon_mcp_tool(token) if ctx is not None else "<mcp_tool_01>"
            if ctx is not None:
                ctx.signals.record_tool(path, mapped_mcp)
            return mapped_mcp
        if low in ALLOWED_BUILTIN_TOOLS:
            if ctx is not None:
                ctx.signals.record_tool(path, token)
            return token
        if nk in TOOL_NAME_EXPLICIT_KEYS or _is_explicit_tool_context(siblings):
            mapped_t = ctx.anon_tool(token) if ctx is not None else "<tool_01>"
            if ctx is not None:
                ctx.signals.record_tool(path, mapped_t)
            return mapped_t
        return {"_t": "str", "len": len(val)}

    # 9. version / schema_version / protocol_version (short ints verbatim, short dotted -> <semver>, never phone/dates)
    if nk in VERSION_ENUM_KEYS:
        return redact_version_token(val)

    # Everything else: pure length skeleton.
    return {"_t": "str", "len": len(val)}


def redact_value(
    val: Any,
    key: Optional[str] = None,
    ctx: Optional[RedactionContext] = None,
    path: str = "$",
    siblings: Optional[Dict[str, Any]] = None,
    depth: int = 0,
) -> Any:
    """Recursively redact any JSON value to a zero-PII structural schema skeleton."""
    if depth > MAX_DEPTH:
        return "<max_depth>"
    if val is None:
        return None
    if isinstance(val, bool):
        nk = _norm_key(key)
        if ctx is not None and nk in SIDECHAIN_KEYS and val is True:
            ctx.signals.record_parent_child(path)
        return val

    nk = _norm_key(key)

    # Check timestamps first (for both strings and epoch ints/floats)
    ts_parsed = parse_timestamp(val, key=key)
    if ts_parsed is not None:
        fmt, epoch_s = ts_parsed
        base = ctx.min_ts if (ctx is not None and ctx.min_ts is not None) else epoch_s
        delta = epoch_s - base
        sign = "+" if delta >= 0 else "-"
        if ctx is not None:
            ctx.signals.record_timestamp(path, fmt)
        return f"<ts:{fmt}:{sign}{abs(delta):.1f}s>"

    # ID-like keys
    if nk in ID_KEYS and isinstance(val, (str, int)):
        if isinstance(val, str) and not val.strip():
            return {"_t": "str", "len": 0}
        if ctx is not None:
            if nk in PARENT_LINK_KEYS:
                ctx.signals.record_parent_child(path)
            if nk in ("tool_call_id", "toolcallid", "tool_use_id", "tooluseid", "call_id", "callid"):
                ctx.signals.record_tool(path)
            return ctx.id_anon.anonymize(val)
        return "id_000"

    # Numeric values
    if isinstance(val, (int, float)):
        if ctx is not None:
            if nk in USAGE_KEYS:
                ctx.signals.record_usage(path)
            if nk == "bubbletype":
                ctx.signals.record_role(path, f"bubbleType:{val}")
            if nk == "type" and val in (1, 2) and "bubbleid" in path.lower():
                ctx.signals.record_role(path, f"bubble.type:{val}")
            if nk == "capabilitytype":
                ctx.signals.record_tool(path, f"capabilityType:{val}")
        if nk in NUMERIC_METRIC_KEYS:
            if isinstance(val, int) and -1000 <= val <= 10_000_000:
                return val
            if isinstance(val, float) and -1000.0 <= val <= 10_000_000.0:
                return round(val, 6)
        return "<int>" if isinstance(val, int) else "<float>"

    # Strings
    if isinstance(val, str):
        # Record signals for keys even if value is redacted.
        if ctx is not None:
            if nk in PARENT_LINK_KEYS and val.strip():
                ctx.signals.record_parent_child(path)
            if nk in TOOL_SIGNAL_KEYS and val.strip():
                ctx.signals.record_tool(path)

        return _redact_closed_string_field(val, nk, ctx, path, siblings)

    # Bytes / blobs
    if isinstance(val, (bytes, bytearray)):
        return {"_t": "blob", "len": len(val)}

    # Lists
    if isinstance(val, list):
        total = len(val)
        if total == 0:
            return []
        is_id_list = nk in ID_LIST_KEYS
        if ctx is not None and nk in PARENT_LINK_KEYS and total > 0:
            ctx.signals.record_parent_child(path)
        if ctx is not None and nk in ("tool_calls", "toolcalls") and total > 0:
            ctx.signals.record_tool(path)

        seen_sigs: Set[Any] = set()
        samples: List[Any] = []
        # Scan up to 100 items to capture distinct shapes and signals.
        for item in val[:100]:
            if is_id_list and isinstance(item, (str, int)) and not isinstance(item, bool):
                red = ctx.id_anon.anonymize(item) if ctx is not None else "id_000"
            else:
                red = redact_value(item, key=None, ctx=ctx, path=f"{path}[]", siblings=None, depth=depth + 1)
            sig = shape_signature(red)
            if sig not in seen_sigs:
                seen_sigs.add(sig)
                if len(samples) < MAX_ARRAY_SAMPLES:
                    samples.append(red)
        if total <= MAX_ARRAY_SAMPLES and len(samples) == total:
            return samples
        return {
            "_t": "list",
            "len": total,
            "distinct_shapes": len(seen_sigs),
            "samples": samples,
        }

    # Dicts
    if isinstance(val, dict):
        if ctx is not None:
            ctx.signals.has_structured_records = True
            if nk in USAGE_KEYS and val:
                ctx.signals.record_usage(path)
            if nk in TOOL_SIGNAL_KEYS and val:
                ctx.signals.record_tool(path)
            if nk in MODEL_SIGNAL_KEYS and val:
                ctx.signals.record_model(path)
            if nk in PARENT_LINK_KEYS and val:
                ctx.signals.record_parent_child(path)

        out: Dict[str, Any] = {}
        dyn_count = 0
        omitted_dyn = 0
        truncated_keys = 0
        kept_keys = 0

        for raw_k, sub_v in val.items():
            raw_ks = str(raw_k)
            sub_nk = _norm_key(raw_ks)

            if ctx is not None:
                safe_k, is_dyn = ctx.sanitize_dict_key(raw_ks)
            else:
                is_known = raw_ks in KNOWN_EXACT_SPECIAL_KEYS or (
                    raw_ks.lower() in KNOWN_SCHEMA_KEYS
                    and RE_SAFE_DICT_KEY.match(raw_ks)
                    and not any(p in raw_ks.lower() for p in SECRET_PREFIXES_LOWER)
                )
                safe_k = raw_ks if is_known else "<dynamic_key_01>"
                is_dyn = not is_known

            if ctx is not None and sub_nk in PARENT_LINK_KEYS and not is_dyn:
                ctx.signals.record_schema_parent_field(f"{path}.{safe_k}")

            if is_dyn:
                dyn_count += 1
                if dyn_count > 3:
                    omitted_dyn += 1
                    continue
            else:
                kept_keys += 1
                if kept_keys > MAX_DICT_KEYS:
                    truncated_keys += 1
                    continue

            sub_path = f"{path}.{safe_k}"
            out[safe_k] = redact_value(
                sub_v,
                key=raw_ks if not is_dyn else None,
                ctx=ctx,
                path=sub_path,
                siblings=val,
                depth=depth + 1,
            )

        if omitted_dyn:
            out["_omitted_dynamic_keys"] = omitted_dyn
        if truncated_keys:
            out["_truncated_keys"] = truncated_keys
        return out

    return {"_t": type(val).__name__}


def sanitize_kv_key_pattern(raw_key: str) -> str:
    """Convert a SQLite KV key into a safe, closed-vocabulary anonymized prefix pattern (P0-3)."""
    if not raw_key:
        return "<empty>"
    if ":" in raw_key:
        parts = raw_key.split(":")
        head = parts[0]
        if head.lower() in KNOWN_KV_PREFIXES:
            suffix = ":".join(["<id>"] * (len(parts) - 1))
            return f"{head}:{suffix}"
        return "<other_colon_key>"
    if "/" in raw_key or "\\" in raw_key or "@" in raw_key or "://" in raw_key:
        return "<path_or_uri_key>"
    if "." in raw_key:
        segs = raw_key.split(".")
        if segs[0].lower() not in KNOWN_KV_PREFIXES:
            return "<other_dot_key>"
        safe_segs: List[str] = [segs[0]]
        for seg in segs[1:3]:
            if seg.lower() in KNOWN_KV_PREFIXES:
                safe_segs.append(seg)
            else:
                safe_segs.append("<id>")
        suffix = ".<...>" if len(segs) > 3 else ""
        return ".".join(safe_segs) + suffix
    if raw_key.lower() in KNOWN_KV_PREFIXES:
        return raw_key
    return "<other_key>"


def _is_interesting_kv_pattern(pattern: str) -> bool:
    low = pattern.lower()
    return any(h in low for h in INTERESTING_KV_HINTS)


def _try_parse_json(raw: Any) -> Tuple[bool, Any]:
    """Attempt to parse a JSON string or UTF-8 JSON bytes."""
    if isinstance(raw, (bytes, bytearray)):
        if len(raw) > 2 * 1024 * 1024:
            return (False, None)
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            return (False, None)
    elif isinstance(raw, str):
        if len(raw) > 2 * 1024 * 1024:
            return (False, None)
        text = raw
    else:
        return (False, None)
    stripped = text.strip()
    if not stripped or stripped[0] not in "{[":
        return (False, None)
    try:
        return (True, json.loads(stripped))
    except (ValueError, json.JSONDecodeError, RecursionError, OverflowError, TypeError):
        return (False, None)


def _record_richness_score(obj: Any) -> int:
    """Heuristic richness score to pick the most informative sample records."""
    if not isinstance(obj, dict):
        return 0
    score = min(len(obj), 10)
    txt = json.dumps(list(obj.keys())).lower()
    for hint, weight in (
        ("parent", 8),
        ("subagent", 8),
        ("sidechain", 8),
        ("tool", 6),
        ("usage", 5),
        ("token", 4),
        ("model", 4),
        ("bubble", 5),
        ("composer", 5),
        ("role", 3),
    ):
        if hint in txt:
            score += weight
    return score


def inspect_jsonl_file(
    path: Path,
    anon_path: str,
    id_anon: IdAnonymizer,
    signals: SignalTracker,
    stop_at: Optional[Path] = None,
) -> Dict[str, Any]:
    """Inspect a JSONL file and compress it into deduplicated redacted record shapes."""
    raw_bytes = _read_bytes_safe(path, MAX_TEXT_READ_BYTES, stop_at=stop_at)
    if raw_bytes is None:
        return {"path": anon_path, "format": "jsonl", "error": "unreadable_or_symlink"}
    try:
        size_bytes = path.lstat().st_size
    except OSError:
        size_bytes = len(raw_bytes)

    text = raw_bytes.decode("utf-8", errors="replace")
    lines = text.splitlines()
    truncated_file = size_bytes > MAX_TEXT_READ_BYTES or len(lines) > MAX_JSONL_LINES
    parsed_records: List[Any] = []
    parse_errors = 0

    for line in lines[:MAX_JSONL_LINES]:
        s = line.strip()
        if not s:
            continue
        try:
            parsed_records.append(json.loads(s))
        except (ValueError, json.JSONDecodeError, RecursionError, OverflowError, TypeError):
            parse_errors += 1

    # Pass 1: find earliest timestamp across parsed records
    min_ts: Optional[float] = None
    for rec in parsed_records:
        try:
            cand = collect_min_timestamp(rec)
        except (OverflowError, RecursionError, ValueError, TypeError):
            continue
        if cand is not None and (min_ts is None or cand < min_ts):
            min_ts = cand

    ctx = RedactionContext(id_anon=id_anon, signals=signals, min_ts=min_ts)
    shape_buckets: Dict[Any, Dict[str, Any]] = {}

    for rec in parsed_records:
        try:
            red = redact_value(rec, key=None, ctx=ctx, path="$", siblings=None, depth=0)
            sig = shape_signature(red)
            richness = _record_richness_score(rec)
        except (OverflowError, RecursionError, ValueError, TypeError):
            parse_errors += 1
            continue
        bucket = shape_buckets.get(sig)
        if bucket is None:
            shape_buckets[sig] = {"count": 1, "richness": richness, "sample": red}
        else:
            bucket["count"] += 1
            if richness > bucket["richness"]:
                bucket["richness"] = richness
                bucket["sample"] = red

    # Sort shapes by richness + count, keep top MAX_JSONL_SHAPES
    ordered = sorted(
        shape_buckets.values(),
        key=lambda b: (-b["richness"], -b["count"]),
    )
    return {
        "path": anon_path,
        "format": "jsonl",
        "size_bytes": size_bytes,
        "lines_sampled": len(parsed_records),
        "parse_errors": parse_errors,
        "truncated": truncated_file,
        "distinct_shapes_total": len(shape_buckets),
        "shapes": [{"count": b["count"], "sample": b["sample"]} for b in ordered[:MAX_JSONL_SHAPES]],
    }


def inspect_json_file(
    path: Path,
    anon_path: str,
    id_anon: IdAnonymizer,
    signals: SignalTracker,
    stop_at: Optional[Path] = None,
) -> Dict[str, Any]:
    """Inspect a JSON file and return its redacted structural blueprint."""
    raw_bytes = _read_bytes_safe(path, MAX_TEXT_READ_BYTES, stop_at=stop_at)
    if raw_bytes is None:
        return {"path": anon_path, "format": "json", "error": "unreadable_or_symlink"}
    try:
        size_bytes = path.lstat().st_size
    except OSError:
        size_bytes = len(raw_bytes)
    if size_bytes > MAX_TEXT_READ_BYTES:
        return {
            "path": anon_path,
            "format": "json",
            "size_bytes": size_bytes,
            "truncated": True,
            "note": "file_exceeds_sample_cap",
        }
    try:
        data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
    except (ValueError, json.JSONDecodeError, RecursionError, OverflowError, TypeError):
        return {
            "path": anon_path,
            "format": "json",
            "size_bytes": size_bytes,
            "error": "invalid_json",
        }
    try:
        min_ts = collect_min_timestamp(data)
        ctx = RedactionContext(id_anon=id_anon, signals=signals, min_ts=min_ts)
        redacted = redact_value(data, key=None, ctx=ctx, path="$", siblings=None, depth=0)
    except (OverflowError, RecursionError, ValueError, TypeError):
        return {
            "path": anon_path,
            "format": "json",
            "size_bytes": size_bytes,
            "error": "unparseable_structure",
        }
    return {
        "path": anon_path,
        "format": "json",
        "size_bytes": size_bytes,
        "top_type": type(data).__name__,
        "schema": redacted,
    }


def _quote_sql_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def inspect_sqlite_db(
    path: Path,
    anon_path: str,
    id_anon: IdAnonymizer,
    signals: SignalTracker,
    max_rows_per_table: int = MAX_SQLITE_ROWS_PER_GROUP,
    stop_at: Optional[Path] = None,
) -> Dict[str, Any]:
    """Safely inspect a SQLite DB via temp copy (<=512MB) or direct ro+immutable."""
    if not _is_safe_symlink_free_path(path, stop_at=stop_at):
        return {"path": anon_path, "format": "sqlite", "error": "symlink_refused"}
    try:
        st = path.lstat()
    except OSError:
        return {"path": anon_path, "format": "sqlite", "error": "unreadable"}
    if not stat.S_ISREG(st.st_mode):
        return {"path": anon_path, "format": "sqlite", "error": "not_regular_file"}

    size_bytes = st.st_size
    result: Dict[str, Any] = {
        "path": anon_path,
        "format": "sqlite",
        "size_bytes": size_bytes,
        "read_mode": "",
        "tables": [],
    }

    with tempfile.TemporaryDirectory(prefix="8hats-probe-") as tmpdir:
        tmp_path = Path(tmpdir)
        wal_src = Path(str(path) + "-wal")
        shm_src = Path(str(path) + "-shm")
        total_copy_size = size_bytes
        include_wal = False
        include_shm = False

        if wal_src.exists() and _is_safe_symlink_free_path(wal_src, stop_at=stop_at):
            try:
                wst = wal_src.lstat()
                if stat.S_ISREG(wst.st_mode):
                    total_copy_size += wst.st_size
                    include_wal = True
            except OSError:
                pass
        if shm_src.exists() and _is_safe_symlink_free_path(shm_src, stop_at=stop_at):
            try:
                sst = shm_src.lstat()
                if stat.S_ISREG(sst.st_mode):
                    total_copy_size += sst.st_size
                    include_shm = True
            except OSError:
                pass

        conn: Optional[sqlite3.Connection] = None
        try:
            if total_copy_size <= MAX_SQLITE_COPY_BYTES:
                dst_db = tmp_path / "copy.db"
                ok = _copy_file_safe_nofollow(path, dst_db, MAX_SQLITE_COPY_BYTES, stop_at=stop_at)
                if not ok:
                    result["error"] = "copy_failed_or_symlink"
                    return result
                if include_wal:
                    _copy_file_safe_nofollow(wal_src, Path(str(dst_db) + "-wal"), MAX_SQLITE_COPY_BYTES, stop_at=stop_at)
                if include_shm:
                    _copy_file_safe_nofollow(shm_src, Path(str(dst_db) + "-shm"), MAX_SQLITE_COPY_BYTES, stop_at=stop_at)
                uri = dst_db.resolve().as_uri() + "?mode=ro"
                result["read_mode"] = "temp_copy_ro"
                conn = sqlite3.connect(uri, uri=True, timeout=5.0)
                try:
                    conn.execute("SELECT name FROM sqlite_master LIMIT 1").fetchall()
                except sqlite3.OperationalError:
                    # WAL-mode temp copy may need shm index creation on the disposable copy.
                    conn.close()
                    conn = sqlite3.connect(str(dst_db), timeout=5.0)
                    conn.execute("PRAGMA query_only = ON")
                    result["read_mode"] = "temp_copy_query_only"
            else:
                uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
                result["read_mode"] = "direct_ro_immutable"
                conn = sqlite3.connect(uri, uri=True, timeout=5.0)

            cur = conn.cursor()
            cur.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            table_names = [row[0] for row in cur.fetchall() if isinstance(row[0], str)]
            result["table_count"] = len(table_names)

            db_ctx = RedactionContext(id_anon=id_anon, signals=signals)

            for tname in table_names[:MAX_SQLITE_TABLES]:
                if tname.startswith("sqlite_"):
                    continue
                safe_tname = db_ctx.sanitize_table_name(tname)
                qt = _quote_sql_ident(tname)
                try:
                    cur.execute(f"PRAGMA table_info({qt})")
                    cols_raw = cur.fetchall()
                except sqlite3.DatabaseError:
                    continue

                col_ctx = RedactionContext(id_anon=id_anon, signals=signals)
                columns: List[Dict[str, Any]] = []
                col_map: Dict[str, Tuple[str, bool]] = {}
                raw_col_names: List[str] = []
                for c in cols_raw:
                    raw_cname = c[1] if isinstance(c[1], str) else ""
                    safe_cname, is_anon_col = col_ctx.sanitize_column_name(raw_cname)
                    col_map[raw_cname] = (safe_cname, is_anon_col)
                    raw_col_names.append(raw_cname)
                    columns.append(
                        {
                            "name": safe_cname,
                            "type": _sanitize_sqlite_col_type(c[2]),
                            "pk": bool(c[5]),
                        }
                    )
                try:
                    cur.execute(f"SELECT COUNT(*) FROM {qt}")
                    row_count = int(cur.fetchone()[0])
                except sqlite3.DatabaseError:
                    row_count = -1

                tinfo: Dict[str, Any] = {
                    "name": safe_tname,
                    "row_count": row_count,
                    "columns": columns,
                }

                # Check if KV table (2 columns like key/value)
                lower_cols = [c.lower() for c in raw_col_names]
                is_kv = len(raw_col_names) == 2 and lower_cols[0] in ("key", "k") and lower_cols[1] in ("value", "v", "val")
                if is_kv:
                    tinfo["kind"] = "kv_table"
                    tinfo.update(
                        _inspect_sqlite_kv_table(
                            cur, qt, raw_col_names[0], raw_col_names[1], safe_tname, id_anon, signals, max_rows_per_table
                        )
                    )
                else:
                    tinfo["kind"] = "relational_table"
                    tinfo["sample_rows"] = _inspect_sqlite_relational_table(
                        cur, qt, raw_col_names, col_map, safe_tname, id_anon, signals, max_rows_per_table
                    )

                result["tables"].append(tinfo)

        except sqlite3.DatabaseError as exc:
            result["error"] = f"sqlite_error:{type(exc).__name__}"
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.DatabaseError:
                    pass

    return result


def _inspect_sqlite_kv_table(
    cur: sqlite3.Cursor,
    qt: str,
    key_col: str,
    val_col: str,
    safe_tname: str,
    id_anon: IdAnonymizer,
    signals: SignalTracker,
    max_rows_per_prefix: int,
) -> Dict[str, Any]:
    qk = _quote_sql_ident(key_col)
    qv = _quote_sql_ident(val_col)
    prefix_counts: Dict[str, int] = {}
    candidate_keys_by_prefix: Dict[str, List[str]] = {}

    try:
        cur.execute(f"SELECT {qk} FROM {qt} LIMIT {MAX_SQLITE_KV_SCAN}")
        for (raw_k,) in cur.fetchall():
            if not isinstance(raw_k, str):
                continue
            pat = sanitize_kv_key_pattern(raw_k)
            prefix_counts[pat] = prefix_counts.get(pat, 0) + 1
            if _is_interesting_kv_pattern(pat) or len(candidate_keys_by_prefix) < 12:
                bucket = candidate_keys_by_prefix.setdefault(pat, [])
                if len(bucket) < 25:
                    bucket.append(raw_k)
    except sqlite3.DatabaseError:
        return {"key_prefixes": {}, "sample_entries": []}

    sorted_prefixes = sorted(
        prefix_counts.items(),
        key=lambda kv: (0 if _is_interesting_kv_pattern(kv[0]) else 1, -kv[1], kv[0]),
    )
    prefix_inventory = dict(sorted_prefixes[:MAX_SQLITE_KV_PREFIXES])

    # Pick interesting prefixes (up to 10) to sample rows from.
    selected_prefixes = [p for p, _ in sorted_prefixes if _is_interesting_kv_pattern(p)][:10]
    if not selected_prefixes:
        selected_prefixes = [p for p, _ in sorted_prefixes[:5]]

    # First collect parsed values to compute a shared min_ts across sampled rows.
    raw_samples: List[Tuple[str, str, Any, bool]] = []
    min_ts: Optional[float] = None
    for pat in selected_prefixes:
        keys = candidate_keys_by_prefix.get(pat, [])
        scored: List[Tuple[int, str, Any, bool]] = []
        for rk in keys:
            try:
                cur.execute(f"SELECT {qv} FROM {qt} WHERE {qk} = ? LIMIT 1", (rk,))
                row = cur.fetchone()
            except sqlite3.DatabaseError:
                continue
            if not row:
                continue
            raw_v = row[0]
            ok_json, parsed = _try_parse_json(raw_v)
            score = _record_richness_score(parsed) if ok_json else 0
            # Prefer rows that mention subagent/bubble/tool/parent
            if ok_json and isinstance(parsed, dict):
                try:
                    cand_ts = collect_min_timestamp(parsed)
                except (OverflowError, RecursionError, ValueError, TypeError):
                    cand_ts = None
                if cand_ts is not None and (min_ts is None or cand_ts < min_ts):
                    min_ts = cand_ts
            scored.append((score, rk, parsed if ok_json else raw_v, ok_json))
        scored.sort(key=lambda item: -item[0])
        for _, rk, val_obj, is_json in scored[:max_rows_per_prefix]:
            raw_samples.append((pat, rk, val_obj, is_json))

    ctx = RedactionContext(id_anon=id_anon, signals=signals, min_ts=min_ts)
    sample_entries: List[Dict[str, Any]] = []
    for pat, rk, val_obj, is_json in raw_samples:
        anon_key = str(id_anon.anonymize(rk)) if ":" in rk else pat
        base_path = f"{safe_tname}[{pat}]"
        try:
            if is_json:
                red_val = redact_value(val_obj, key=None, ctx=ctx, path=base_path, siblings=None, depth=0)
            elif isinstance(val_obj, (bytes, bytearray)):
                red_val = {"_t": "blob", "len": len(val_obj)}
            elif isinstance(val_obj, str):
                red_val = {"_t": "str", "len": len(val_obj)}
            else:
                red_val = redact_value(val_obj, key=None, ctx=ctx, path=base_path, siblings=None, depth=0)
        except (OverflowError, RecursionError, ValueError, TypeError):
            continue
        sample_entries.append(
            {
                "key_pattern": pat,
                "key_anon": anon_key,
                "value_is_json": is_json,
                "value": red_val,
            }
        )

    return {
        "key_prefixes": prefix_inventory,
        "sample_entries": sample_entries,
    }


def _inspect_sqlite_relational_table(
    cur: sqlite3.Cursor,
    qt: str,
    raw_col_names: List[str],
    col_map: Dict[str, Tuple[str, bool]],
    safe_tname: str,
    id_anon: IdAnonymizer,
    signals: SignalTracker,
    max_rows: int,
) -> List[Dict[str, Any]]:
    # Record schema-level parent fields even if table is empty (using sanitized column names).
    for col in raw_col_names:
        safe_col, is_anon_col = col_map.get(col, ("col_00", True))
        if not is_anon_col and _norm_key(col) in PARENT_LINK_KEYS:
            signals.record_schema_parent_field(f"{safe_tname}.{safe_col}")

    cols_sql = ", ".join(_quote_sql_ident(c) for c in raw_col_names)
    rows: List[Tuple[Any, ...]] = []
    seen_row_keys: Set[int] = set()

    # Prefer rows with non-null parent/subagent column first so Tier-2 links are always surfaced.
    parent_cols = [c for c in raw_col_names if _norm_key(c) in PARENT_LINK_KEYS]
    for pcol in parent_cols[:2]:
        qp = _quote_sql_ident(pcol)
        try:
            cur.execute(f"SELECT rowid, {cols_sql} FROM {qt} WHERE {qp} IS NOT NULL AND {qp} != '' ORDER BY rowid DESC LIMIT ?", (max_rows,))
            for r in cur.fetchall():
                if r[0] not in seen_row_keys:
                    seen_row_keys.add(r[0])
                    rows.append(r[1:])
        except sqlite3.DatabaseError:
            pass

    # Fill remaining slots with most recent rows.
    remaining = max(max_rows * 2, 4) - len(rows)
    if remaining > 0:
        try:
            cur.execute(f"SELECT rowid, {cols_sql} FROM {qt} ORDER BY rowid DESC LIMIT ?", (remaining,))
            for r in cur.fetchall():
                if r[0] not in seen_row_keys:
                    seen_row_keys.add(r[0])
                    rows.append(r[1:])
        except sqlite3.DatabaseError:
            try:
                cur.execute(f"SELECT {cols_sql} FROM {qt} LIMIT ?", (remaining,))
                rows.extend(cur.fetchall())
            except sqlite3.DatabaseError:
                return []

    rows = rows[: max(max_rows, 3)]
    if not rows:
        return []

    # Prepare row dicts with parsed embedded JSON columns.
    prepared_rows: List[Dict[str, Any]] = []
    min_ts: Optional[float] = None
    for row in rows:
        row_dict: Dict[str, Any] = {}
        for col, val in zip(raw_col_names, row):
            ok_json, parsed = _try_parse_json(val)
            cell = parsed if ok_json else val
            row_dict[col] = cell
            try:
                cand = collect_min_timestamp(cell, key=col)
            except (OverflowError, RecursionError, ValueError, TypeError):
                cand = None
            if cand is not None and (min_ts is None or cand < min_ts):
                min_ts = cand
        prepared_rows.append(row_dict)

    ctx = RedactionContext(id_anon=id_anon, signals=signals, min_ts=min_ts)
    redacted_rows: List[Dict[str, Any]] = []
    for row_dict in prepared_rows:
        out_row: Dict[str, Any] = {}
        try:
            for col, cell in row_dict.items():
                safe_col, is_anon_col = col_map.get(col, ("col_00", True))
                out_row[safe_col] = redact_value(
                    cell,
                    key=col if not is_anon_col else None,
                    ctx=ctx,
                    path=f"{safe_tname}.{safe_col}",
                    siblings=row_dict,
                    depth=0,
                )
        except (OverflowError, RecursionError, ValueError, TypeError):
            continue
        redacted_rows.append(out_row)
    return redacted_rows


def get_harness_probe_specs(
    home: Path,
    env: Dict[str, str],
    os_name: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Return cross-OS known session/DB sublocations and env-var lists for all supported harnesses."""
    sys_name = os_name or platform.system()
    xdg_config = Path(env["XDG_CONFIG_HOME"]) if env.get("XDG_CONFIG_HOME") else home / ".config"
    xdg_data = Path(env["XDG_DATA_HOME"]) if env.get("XDG_DATA_HOME") else home / ".local" / "share"
    appdata = Path(env["APPDATA"]) if env.get("APPDATA") else home / "AppData" / "Roaming"
    localappdata = Path(env["LOCALAPPDATA"]) if env.get("LOCALAPPDATA") else home / "AppData" / "Local"

    # Build OS-appropriate candidate roots (strictly known session/DB sublocations, P1-2)
    cursor_roots: List[Tuple[str, Path]] = []
    if sys_name == "Darwin":
        cu = home / "Library" / "Application Support" / "Cursor" / "User"
        cursor_roots.append(("<cursor_user>/globalStorage", cu / "globalStorage"))
        cursor_roots.append(("<cursor_user>/workspaceStorage", cu / "workspaceStorage"))
    elif sys_name == "Windows":
        cu = appdata / "Cursor" / "User"
        cursor_roots.append(("<cursor_user>/globalStorage", cu / "globalStorage"))
        cursor_roots.append(("<cursor_user>/workspaceStorage", cu / "workspaceStorage"))
    else:
        cu = xdg_config / "Cursor" / "User"
        cursor_roots.append(("<cursor_user>/globalStorage", cu / "globalStorage"))
        cursor_roots.append(("<cursor_user>/workspaceStorage", cu / "workspaceStorage"))
        if xdg_config != home / ".config":
            cu_def = home / ".config" / "Cursor" / "User"
            cursor_roots.append(("<cursor_user_default>/globalStorage", cu_def / "globalStorage"))
            cursor_roots.append(("<cursor_user_default>/workspaceStorage", cu_def / "workspaceStorage"))
    cursor_roots.append(("<cursor_projects>", home / ".cursor" / "projects"))
    cursor_roots.append(("<cursor_chats>", home / ".cursor" / "chats"))

    grok_roots: List[Tuple[str, Path]] = [
        ("<grokbot_transcripts>", home / ".grok-bot" / "agent-transcripts"),
        ("<grok_sessions>", home / ".grok" / "sessions"),
    ]
    if env.get("GROK_HOME"):
        gh = Path(env["GROK_HOME"])
        grok_roots.append(("<grok_home_sessions>", gh / "sessions"))
        grok_roots.append(("<grok_home_transcripts>", gh / "agent-transcripts"))
    if sys_name == "Darwin":
        ga = home / "Library" / "Application Support" / "Grok Bot"
        grok_roots.append(("<grokbot_app>/agent-transcripts", ga / "agent-transcripts"))
        grok_roots.append(("<grokbot_app>/sessions", ga / "sessions"))
    elif sys_name == "Windows":
        ga = appdata / "Grok Bot"
        grok_roots.append(("<grokbot_app>/agent-transcripts", ga / "agent-transcripts"))
        grok_roots.append(("<grokbot_app>/sessions", ga / "sessions"))
    else:
        gc = xdg_config / "Grok Bot"
        gd = xdg_data / "Grok Bot"
        grok_roots.append(("<grokbot_config>/agent-transcripts", gc / "agent-transcripts"))
        grok_roots.append(("<grokbot_config>/sessions", gc / "sessions"))
        grok_roots.append(("<grokbot_data>/agent-transcripts", gd / "agent-transcripts"))
        grok_roots.append(("<grokbot_data>/sessions", gd / "sessions"))

    opencode_roots: List[Tuple[str, Path]] = []
    if env.get("OPENCODE_DB"):
        opencode_roots.append(("<opencode_db_env>", Path(env["OPENCODE_DB"])))
    if env.get("OPENCODE_DATA"):
        od_env = Path(env["OPENCODE_DATA"])
        opencode_roots.append(("<opencode_data_env>", od_env / "opencode.db"))
        opencode_roots.append(("<opencode_data_env>/storage", od_env / "storage"))
    if sys_name == "Windows":
        od = localappdata / "opencode"
        opencode_roots.append(("<opencode_data>", od / "opencode.db"))
        opencode_roots.append(("<opencode_data>/storage", od / "storage"))
    elif sys_name == "Darwin":
        oa = home / "Library" / "Application Support" / "opencode"
        od = xdg_data / "opencode"
        opencode_roots.append(("<opencode_app>", oa / "opencode.db"))
        opencode_roots.append(("<opencode_app>/storage", oa / "storage"))
        opencode_roots.append(("<opencode_data>", od / "opencode.db"))
        opencode_roots.append(("<opencode_data>/storage", od / "storage"))
    else:
        od = xdg_data / "opencode"
        opencode_roots.append(("<opencode_data>", od / "opencode.db"))
        opencode_roots.append(("<opencode_data>/storage", od / "storage"))
        if xdg_data != home / ".local" / "share":
            od_def = home / ".local" / "share" / "opencode"
            opencode_roots.append(("<opencode_data_default>", od_def / "opencode.db"))
            opencode_roots.append(("<opencode_data_default>/storage", od_def / "storage"))

    openclaw_roots: List[Tuple[str, Path]] = [
        ("<openclaw_home>", home / ".openclaw" / "agents"),
    ]
    if env.get("OPENCLAW_HOME"):
        openclaw_roots.append(("<openclaw_env_home>", Path(env["OPENCLAW_HOME"]) / "agents"))
    if env.get("OPENCLAW_STATE_DIR"):
        osd = Path(env["OPENCLAW_STATE_DIR"])
        openclaw_roots.append(("<openclaw_state>/agents", osd / "agents"))
        openclaw_roots.append(("<openclaw_state>/sessions", osd / "sessions"))

    hermes_roots: List[Tuple[str, Path]] = [
        ("<hermes_home>", home / ".hermes" / "state.db"),
        ("<hermes_home>/sessions", home / ".hermes" / "sessions"),
    ]
    if env.get("HERMES_HOME"):
        hh = Path(env["HERMES_HOME"])
        hermes_roots.append(("<hermes_env_home>", hh / "state.db"))
        hermes_roots.append(("<hermes_env_home>/sessions", hh / "sessions"))

    antigravity_roots: List[Tuple[str, Path]] = [
        ("<antigravity_home>/brain", home / ".gemini" / "antigravity" / "brain"),
        ("<antigravity_home>/conversations", home / ".gemini" / "antigravity" / "conversations"),
        ("<antigravity_cli_brain>", home / ".gemini" / "antigravity-cli" / "brain"),
    ]
    if env.get("ANTIGRAVITY_HOME"):
        ah = Path(env["ANTIGRAVITY_HOME"])
        antigravity_roots.append(("<antigravity_env>/brain", ah / "brain"))
        antigravity_roots.append(("<antigravity_env>/conversations", ah / "conversations"))

    # Aligned with readers/gemini.py & registry/harnesses/gemini.yaml (P2-7)
    gemini_roots: List[Tuple[str, Path]] = [
        ("<gemini_tmp>", home / ".gemini" / "tmp"),
    ]
    if env.get("GEMINI_HOME"):
        gemini_roots.append(("<gemini_env_tmp>", Path(env["GEMINI_HOME"]) / "tmp"))
    if env.get("GEMINI_CLI_HOME"):
        gemini_roots.append(("<gemini_cli_env_tmp>", Path(env["GEMINI_CLI_HOME"]) / "tmp"))

    # Aligned with readers/kimi.py, kimi_history.py & registry/harnesses/kimi.yaml (P2-7)
    kimi_roots: List[Tuple[str, Path]] = [
        ("<kimi_code_sessions>", home / ".kimi-code" / "sessions"),
        ("<kimi_sessions>", home / ".kimi" / "sessions"),
        ("<kimi_imported_sessions>", home / ".kimi" / "imported_sessions"),
    ]
    if env.get("KIMI_CODE_HOME"):
        kimi_roots.append(("<kimi_code_env_sessions>", Path(env["KIMI_CODE_HOME"]) / "sessions"))
    if env.get("KIMI_SHARE_DIR"):
        ks = Path(env["KIMI_SHARE_DIR"])
        kimi_roots.append(("<kimi_env_share>/sessions", ks / "sessions"))
        kimi_roots.append(("<kimi_env_share>/imported_sessions", ks / "imported_sessions"))
    if env.get("KIMI_HOME"):
        kh = Path(env["KIMI_HOME"])
        kimi_roots.append(("<kimi_env_home>/sessions", kh / "sessions"))
        kimi_roots.append(("<kimi_env_home>/imported_sessions", kh / "imported_sessions"))

    claude_roots: List[Tuple[str, Path]] = [
        ("<claude_projects>", home / ".claude" / "projects"),
    ]
    if env.get("CLAUDE_CONFIG_DIR"):
        claude_roots.append(("<claude_env_projects>", Path(env["CLAUDE_CONFIG_DIR"]) / "projects"))

    codex_roots: List[Tuple[str, Path]] = [
        ("<codex_sessions>", home / ".codex" / "sessions"),
    ]
    if env.get("CODEX_HOME"):
        codex_roots.append(("<codex_env_sessions>", Path(env["CODEX_HOME"]) / "sessions"))

    return {
        "cursor": {
            "display": "Cursor",
            "env_vars": ["APPDATA", "XDG_CONFIG_HOME"],
            "roots": cursor_roots,
            "os_locations": {
                "macOS": ["~/Library/Application Support/Cursor/User/globalStorage/", "~/Library/Application Support/Cursor/User/workspaceStorage/", "~/.cursor/projects/*/agent-transcripts/", "~/.cursor/chats/"],
                "Linux": ["~/.config/Cursor/User/globalStorage/", "~/.config/Cursor/User/workspaceStorage/", "~/.cursor/projects/*/agent-transcripts/", "~/.cursor/chats/"],
                "Windows": ["%APPDATA%/Cursor/User/globalStorage/", "%APPDATA%/Cursor/User/workspaceStorage/", "~/.cursor/projects/*/agent-transcripts/", "~/.cursor/chats/"],
            },
        },
        "grokbot": {
            "display": "Grok Bot / Grok Build",
            "env_vars": ["GROK_HOME"],
            "roots": grok_roots,
            "os_locations": {
                "macOS": ["~/.grok-bot/agent-transcripts/", "~/.grok/sessions/", "~/Library/Application Support/Grok Bot/agent-transcripts/"],
                "Linux": ["~/.grok-bot/agent-transcripts/", "~/.grok/sessions/", "~/.config/Grok Bot/agent-transcripts/", "~/.local/share/Grok Bot/agent-transcripts/"],
                "Windows": ["~/.grok-bot/agent-transcripts/", "~/.grok/sessions/", "%APPDATA%/Grok Bot/agent-transcripts/"],
            },
        },
        "opencode": {
            "display": "OpenCode",
            "env_vars": ["XDG_DATA_HOME", "OPENCODE_DATA", "OPENCODE_DB"],
            "roots": opencode_roots,
            "os_locations": {
                "macOS": ["~/Library/Application Support/opencode/opencode.db", "~/.local/share/opencode/opencode.db", "~/.local/share/opencode/storage/"],
                "Linux": ["~/.local/share/opencode/opencode.db", "~/.local/share/opencode/storage/"],
                "Windows": ["%LOCALAPPDATA%/opencode/opencode.db", "%LOCALAPPDATA%/opencode/storage/"],
            },
        },
        "openclaw": {
            "display": "OpenClaw",
            "env_vars": ["OPENCLAW_HOME", "OPENCLAW_STATE_DIR"],
            "roots": openclaw_roots,
            "os_locations": {
                "all": ["~/.openclaw/agents/*/sessions/"],
            },
        },
        "hermes": {
            "display": "Hermes",
            "env_vars": ["HERMES_HOME"],
            "roots": hermes_roots,
            "os_locations": {
                "all": ["~/.hermes/state.db", "~/.hermes/sessions/"],
            },
        },
        "antigravity": {
            "display": "Antigravity",
            "env_vars": ["ANTIGRAVITY_HOME"],
            "roots": antigravity_roots,
            "os_locations": {
                "all": ["~/.gemini/antigravity/brain/", "~/.gemini/antigravity/conversations/", "~/.gemini/antigravity-cli/brain/"],
            },
        },
        "gemini": {
            "display": "Gemini CLI",
            "env_vars": ["GEMINI_HOME", "GEMINI_CLI_HOME"],
            "roots": gemini_roots,
            "os_locations": {
                "all": ["~/.gemini/tmp/"],
            },
        },
        "kimi": {
            "display": "Kimi Code",
            "env_vars": ["KIMI_CODE_HOME", "KIMI_SHARE_DIR", "KIMI_HOME"],
            "roots": kimi_roots,
            "os_locations": {
                "all": ["~/.kimi-code/sessions/", "~/.kimi/sessions/", "~/.kimi/imported_sessions/"],
            },
        },
        "claude": {
            "display": "Claude Code (baseline)",
            "env_vars": ["CLAUDE_CONFIG_DIR"],
            "roots": claude_roots,
            "os_locations": {
                "all": ["~/.claude/projects/"],
            },
        },
        "codex": {
            "display": "Codex (baseline)",
            "env_vars": ["CODEX_HOME"],
            "roots": codex_roots,
            "os_locations": {
                "all": ["~/.codex/sessions/"],
            },
        },
    }


def _walk_safe_files(
    root: Path,
    max_depth: int = MAX_WALK_DEPTH,
    max_files: int = MAX_DISCOVERED_FILES,
    stop_at: Optional[Path] = None,
) -> Tuple[List[Path], int]:
    """Walk root without following symlinks at any component; returns (regular_files, skipped_symlinks)."""
    found: List[Path] = []
    skipped_symlinks = 0

    if not _is_safe_symlink_free_path(root, stop_at=stop_at):
        return ([], 1)
    if not root.exists():
        return ([], 0)
    if root.is_file():
        return ([root], 0)

    stack: List[Tuple[Path, int]] = [(root, 0)]
    while stack and len(found) < max_files:
        cur, depth = stack.pop()
        if depth > max_depth:
            continue
        if not _is_safe_symlink_free_path(cur, stop_at=stop_at):
            skipped_symlinks += 1
            continue
        try:
            with os.scandir(cur) as it:
                entries = sorted(it, key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            try:
                ep = Path(entry.path)
                if entry.is_symlink() or not _is_safe_symlink_free_path(ep, stop_at=stop_at):
                    skipped_symlinks += 1
                    continue
                if entry.is_dir(follow_symlinks=False):
                    # Skip noisy cache/node_modules/blob dirs
                    if entry.name in (".git", "node_modules", "Cache", "Code Cache", "GPUCache", "CachedData", "Crashpad"):
                        continue
                    stack.append((ep, depth + 1))
                elif entry.is_file(follow_symlinks=False):
                    found.append(ep)
                    if len(found) >= max_files:
                        break
            except OSError:
                continue
    return (found, skipped_symlinks)


def _quick_session_priority(path: Path, stop_at: Optional[Path] = None) -> Tuple[int, float, int]:
    """Score a JSON/JSONL file for recency + informativeness."""
    try:
        st = path.lstat()
        mtime = st.st_mtime
        size = st.st_size
    except OSError:
        return (0, 0.0, 0)
    non_empty = 1 if size > 10 else 0
    bonus = 0
    if size > 0:
        head = _read_bytes_safe(path, 16384, stop_at=stop_at)
        if head:
            low = head.lower()
            for kw in (b"parent", b"subagent", b"sidechain", b"tool_use", b"tool_call", b"usage", b"tokens", b"model"):
                if kw in low:
                    bonus += 1
    return (non_empty + (1 if bonus >= 2 else 0), mtime, min(size, 1_000_000))


_ENV_BOUNDARY_VARS: Tuple[str, ...] = (
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "GROK_HOME",
    "OPENCODE_DATA",
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "HERMES_HOME",
    "ANTIGRAVITY_HOME",
    "GEMINI_HOME",
    "GEMINI_CLI_HOME",
    "KIMI_SHARE_DIR",
    "KIMI_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
)


def _symlink_boundary_for_root(
    root_path: Path,
    home: Optional[Path],
    env: Optional[Dict[str, str]] = None,
) -> Path:
    """Return the highest matching lexical boundary (home or configured env base) above root_path (P2-3 r2)."""
    r_parts = root_path.parts
    candidates: List[Path] = []
    if home is not None:
        candidates.append(home)
    if env:
        for var in _ENV_BOUNDARY_VARS:
            raw = env.get(var)
            if raw:
                candidates.append(Path(raw))
    best: Optional[Path] = None
    for cand in candidates:
        c_parts = cand.parts
        if len(r_parts) >= len(c_parts) and r_parts[: len(c_parts)] == c_parts:
            if best is None or len(c_parts) < len(best.parts):
                best = cand
    return best if best is not None else root_path


def probe_harness(
    harness_name: str,
    roots: Sequence[Tuple[str, Path]],
    env_vars: Sequence[str],
    env: Dict[str, str],
    max_sessions: int,
    home: Optional[Path] = None,
) -> Dict[str, Any]:
    """Probe a single harness safely and return its redacted schema report."""
    id_anon = IdAnonymizer()
    path_anon = PathAnonymizer()
    signals = SignalTracker()

    env_presence = {k: bool(env.get(k)) for k in env_vars}
    storage_found = False
    skipped_symlinks = 0
    seen_real_roots: Set[str] = set()
    detected_roots: List[str] = []

    sqlite_files: List[Tuple[str, Path, Path]] = []
    jsonl_files: List[Tuple[str, Path, Path]] = []
    json_files: List[Tuple[str, Path, Path]] = []
    other_ext_counts: Dict[str, int] = {}

    for root_label, root_path in roots:
        boundary = _symlink_boundary_for_root(root_path, home, env)
        if not _is_safe_symlink_free_path(root_path, stop_at=boundary):
            skipped_symlinks += 1
            continue
        if not root_path.exists():
            continue
        try:
            canon = str(root_path.resolve())
        except OSError:
            continue
        if canon in seen_real_roots:
            continue
        seen_real_roots.add(canon)
        storage_found = True
        detected_roots.append(root_label)

        files, sym_count = _walk_safe_files(root_path, stop_at=boundary)
        skipped_symlinks += sym_count

        for fpath in files:
            if not _is_safe_symlink_free_path(fpath, stop_at=boundary):
                skipped_symlinks += 1
                continue
            # Explicitly skip auth/credential/oauth/token/secret/key/cookie/config/settings/env/mcp files (P1-2)
            if _is_excluded_sensitive_filename(fpath.name):
                continue
            ext = fpath.suffix.lower()
            # Skip SQLite WAL/SHM sidecars as standalone files (handled with main DB)
            if fpath.name.endswith("-wal") or fpath.name.endswith("-shm") or fpath.name.endswith("-journal"):
                continue
            try:
                rel = fpath.relative_to(root_path) if root_path.is_dir() else Path(fpath.name)
            except ValueError:
                rel = Path(fpath.name)
            anon_p = path_anon.anonymize_rel(root_label, rel, is_file=True)

            if ext in SQLITE_EXTENSIONS:
                sqlite_files.append((anon_p, fpath, boundary))
            elif ext in JSONL_EXTENSIONS:
                jsonl_files.append((anon_p, fpath, boundary))
            elif ext in JSON_EXTENSIONS:
                json_files.append((anon_p, fpath, boundary))
            else:
                safe_ext = ext if ext in SAFE_EXTENSIONS else ".other"
                other_ext_counts[safe_ext] = other_ext_counts.get(safe_ext, 0) + 1

    # Prioritize SQLite DBs: globalStorage first, then most recently modified.
    sqlite_files.sort(
        key=lambda item: (
            0 if "globalStorage" in item[0] or item[1].name in ("state.db", "opencode.db") else 1,
            -(item[1].lstat().st_mtime if item[1].exists() and not item[1].is_symlink() else 0.0),
        )
    )
    sampled_sqlite: List[Dict[str, Any]] = []
    for anon_p, fpath, boundary in sqlite_files[: max(max_sessions + 1, 4)]:
        sampled_sqlite.append(
            inspect_sqlite_db(fpath, anon_p, id_anon, signals, max_rows_per_table=max_sessions, stop_at=boundary)
        )

    # Prioritize JSONL and JSON session files
    jsonl_files.sort(key=lambda item: _quick_session_priority(item[1], stop_at=item[2]), reverse=True)
    sampled_jsonl: List[Dict[str, Any]] = []
    for anon_p, fpath, boundary in jsonl_files[:max_sessions]:
        sampled_jsonl.append(inspect_jsonl_file(fpath, anon_p, id_anon, signals, stop_at=boundary))

    json_files.sort(key=lambda item: _quick_session_priority(item[1], stop_at=item[2]), reverse=True)
    sampled_json: List[Dict[str, Any]] = []
    for anon_p, fpath, boundary in json_files[: max(max_sessions, 3)]:
        sampled_json.append(inspect_json_file(fpath, anon_p, id_anon, signals, stop_at=boundary))

    readiness = signals.to_summary(storage_found=storage_found)

    return {
        "harness": harness_name,
        "detected": storage_found,
        "env_vars_present": env_presence,
        "detected_roots": detected_roots,
        "inventory": {
            "sqlite_dbs_found": len(sqlite_files),
            "jsonl_files_found": len(jsonl_files),
            "json_files_found": len(json_files),
            "other_file_extensions": other_ext_counts,
            "skipped_symlinks": skipped_symlinks,
        },
        "readiness_summary": readiness,
        "sqlite_schemas": sampled_sqlite,
        "jsonl_schemas": sampled_jsonl,
        "json_schemas": sampled_json,
    }


def _collect_forbidden_literals(home: Path, env: Dict[str, str]) -> Tuple[List[str], List[str]]:
    """Return (exact_forbidden_substrings, username_candidates) for self-audit."""
    exact: Set[str] = set()
    for candidate in (
        str(home),
        env.get("HOME", ""),
        env.get("USERPROFILE", ""),
    ):
        c = candidate.strip()
        if len(c) >= 4:
            exact.add(c)
            exact.add(c.replace("\\", "/"))
            exact.add(c.replace("\\", "\\\\"))

    users: Set[str] = set()
    try:
        u = getpass.getuser()
        if u and len(u) >= 3:
            users.add(u)
    except Exception:
        pass
    for k in ("USER", "USERNAME"):
        u = (env.get(k) or "").strip()
        if u and len(u) >= 3:
            users.add(u)
    # Also extract basename of HOME if it looks like a username
    hname = home.name.strip()
    if hname and len(hname) >= 3 and hname not in ("tmp", "home", "Users", "root"):
        users.add(hname)
    return (sorted(exact), sorted(users))


# Fixed report-envelope JSON keys excluded from username false-positives (P2-5).
FIXED_REPORT_ENVELOPE_KEYS: FrozenSet[str] = frozenset(
    {
        "schema_version",
        "meta",
        "probe_version",
        "runner_version",
        "os",
        "arch",
        "python",
        "window_days",
        "max_sessions_per_harness",
        "paths_anonymized",
        "network_calls",
        "read_only",
        "summary",
        "harnesses_checked",
        "pass",
        "empty",
        "not_found",
        "error",
        "harnesses",
        "harness",
        "detected",
        "env_vars_present",
        "detected_roots",
        "inventory",
        "sqlite_dbs_found",
        "jsonl_files_found",
        "json_files_found",
        "other_file_extensions",
        "skipped_symlinks",
        "readiness_summary",
        "readiness",
        "has_timestamps",
        "timestamp_formats",
        "timestamp_paths",
        "has_role_split",
        "observed_roles",
        "role_paths",
        "has_model_id",
        "observed_models",
        "model_paths",
        "has_tool_calls",
        "observed_tools",
        "tool_paths",
        "has_token_usage",
        "usage_paths",
        "has_parent_child_links",
        "parent_child_paths",
        "schema_parent_fields",
        "sqlite_schemas",
        "jsonl_schemas",
        "json_schemas",
        "path",
        "format",
        "size_bytes",
        "read_mode",
        "table_count",
        "tables",
        "name",
        "row_count",
        "columns",
        "type",
        "pk",
        "kind",
        "key_prefixes",
        "sample_entries",
        "key_pattern",
        "key_anon",
        "value_is_json",
        "value",
        "sample_rows",
        "lines_sampled",
        "parse_errors",
        "truncated",
        "distinct_shapes_total",
        "shapes",
        "count",
        "sample",
        "top_type",
        "schema",
        "note",
        "_t",
        "len",
        "distinct_shapes",
        "samples",
        "_omitted_dynamic_keys",
        "_truncated_keys",
        # Runner report keys
        "registry_status",
        "tier",
        "capabilities",
        "history_reader",
        "subagent_projection",
        "tool_trace",
        "neighbor_discovery",
        "sources_discovered",
        "sessions_available",
        "sessions_tested",
        "sessions_parsed",
        "parse_error_types",
        "total_events",
        "person_turns",
        "agent_turns",
        "tool_calls",
        "tool_categories",
        "models_seen",
        "interactive_sessions",
        "automation_sessions",
        "health_partial",
        "timestamp_coverage",
        "verdict",
        "discovered_paths",
    }
    | set(SUPPORTED_HARNESSES)
    | {"paseo"}
)

FIXED_CLOSED_VOCAB_VALUES: FrozenSet[str] = frozenset(
    ALLOWED_ROLE_VALUES
    | ALLOWED_STATUS_VALUES
    | ALLOWED_TYPE_VALUES
    | ALLOWED_STOP_REASON_VALUES
    | ALLOWED_SOURCE_MODE_VALUES
    | ALLOWED_PROVIDER_VALUES
    | ALLOWED_BUILTIN_TOOLS
    | {t.lower() for t in ALLOWED_SQLITE_COL_TYPES}
    | KNOWN_SQLITE_TABLES
    | KNOWN_SQLITE_COLUMNS
    | KNOWN_KV_PREFIXES
    | set(SUPPORTED_HARNESSES)
    | {
        "paseo",
        "tier1_candidate",
        "tier2_candidate",
        "not_found",
        "storage_found_needs_schema_review",
        "temp_copy_ro",
        "temp_copy_query_only",
        "direct_ro_immutable",
        "kv_table",
        "relational_table",
        "iso8601",
        "epoch_s",
        "epoch_ms",
        "epoch_us",
        "pass",
        "empty",
        "tier 1",
        "tier 2",
        "shell",
        "read",
        "edit/write",
        "search",
        "web",
        "plan/todo",
        "ask_user",
        "ask-user",
        "notebook",
        "tool-search",
        "dict",
        "list",
        "str",
        "blob",
        "sqlite",
        "jsonl",
        "json",
        "8hats-harness-probe/1",
        "8hats-local-reader-test/1",
    }
)

RE_PLACEHOLDER_TOKEN = re.compile(r"^<[a-z0-9_.:+-]+>$", re.IGNORECASE)
RE_SCHEMA_SIGNAL_PATH_SEG = re.compile(r"[^a-zA-Z0-9_]+")
FIXED_PATH_METADATA_KEYS: FrozenSet[str] = frozenset(
    {
        "schema_version",
        "probe_version",
        "runner_version",
        "os",
        "arch",
        "python",
        "detected_roots",
        "timestamp_paths",
        "role_paths",
        "model_paths",
        "tool_paths",
        "usage_paths",
        "parent_child_paths",
        "schema_parent_fields",
        "other_file_extensions",
    }
)


def _is_fixed_placeholder_or_vocab(val: str) -> bool:
    s = val.strip()
    if not s:
        return True
    if RE_PLACEHOLDER_TOKEN.fullmatch(s):
        return True
    if s.lower() in FIXED_CLOSED_VOCAB_VALUES:
        return True
    # Composite placeholders like "composerData:id_001", "bubbleId:<id>:<id>", "table_01", "col_01", "custom_01"
    if re.fullmatch(r"(?:id|table|col|custom|dir|workspace|project|agent|conv|session|session_dir|chat|file)_\d+(?:\.[a-z0-9]+)?", s, re.IGNORECASE):
        return True
    if ":" in s:
        parts = s.split(":")
        if parts[0].lower() in KNOWN_KV_PREFIXES and all(
            p == "<id>" or re.fullmatch(r"id_\d+", p) for p in parts[1:]
        ):
            return True
    if "." in s and all(
        seg.lower() in KNOWN_KV_PREFIXES or seg in ("<id>", "<...>") for seg in s.split(".")
    ):
        return True
    return False


def _collect_auditable_json_strings(obj: Any, parent_key: Optional[str] = None) -> List[str]:
    """Collect user-derived data values (and non-fixed keys) from parsed JSON for username auditing (P2-5)."""
    out: List[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            ks = str(k)
            kl = ks.lower()
            # Audit dict keys ONLY if they are not fixed report envelope keys, known schema keys, or placeholders.
            if (
                kl not in FIXED_REPORT_ENVELOPE_KEYS
                and kl not in KNOWN_SCHEMA_KEYS
                and ks not in KNOWN_EXACT_SPECIAL_KEYS
                and not _is_fixed_placeholder_or_vocab(ks)
                and not ks.startswith("<dynamic_key_")
                and not ks.startswith("<key:")
                and parent_key not in ("env_vars_present", "other_file_extensions", "key_prefixes", "tool_categories")
            ):
                out.append(ks)
            if kl in FIXED_PATH_METADATA_KEYS:
                continue
            out.extend(_collect_auditable_json_strings(v, parent_key=kl))
    elif isinstance(obj, list):
        for item in obj:
            out.extend(_collect_auditable_json_strings(item, parent_key=parent_key))
    elif isinstance(obj, str):
        if parent_key in ("path", "key_pattern", "key_anon"):
            # Anonymized structural paths/patterns only contain structural words; audit non-structural segments.
            for seg in re.split(r"[/\\:]", obj):
                if not seg:
                    continue
                if seg in SAFE_STRUCTURAL_DIRS or seg in SAFE_STRUCTURAL_FILES or _is_fixed_placeholder_or_vocab(seg):
                    continue
                if seg.startswith("<") and seg.endswith(">"):
                    continue
                out.append(seg)
        elif not _is_fixed_placeholder_or_vocab(obj):
            out.append(obj)
    return out


def audit_output_text(
    text: str,
    home: Optional[Path] = None,
    env: Optional[Dict[str, str]] = None,
    *,
    skip_path_checks: bool = False,
    check_username: bool = True,
) -> List[str]:
    """Audit serialized output text for PII/secret leaks. Returns list of violation labels."""
    violations: List[str] = []
    eff_env = env if env is not None else dict(os.environ)
    eff_home = home if home is not None else Path.home()

    # Always check secrets, emails, and non-ASCII 0400-052F even when skip_path_checks=True (P2-4).
    for label, pattern in AUDIT_SECRET_AND_EMAIL_PATTERNS:
        if pattern.search(text):
            violations.append(f"pattern:{label}")

    if any(0x0400 <= ord(ch) <= 0x052F for ch in text):
        violations.append("pattern:non_ascii_block_0400_052f")

    if skip_path_checks:
        return violations

    for label, pattern in AUDIT_PATH_PATTERNS:
        if pattern.search(text):
            violations.append(f"pattern:{label}")

    exact_paths, usernames = _collect_forbidden_literals(eff_home, eff_env)
    text_lower = text.lower()
    for p in exact_paths:
        if p.lower() in text_lower:
            violations.append("literal:home_path")
            break

    if not check_username:
        return violations

    # For JSON payloads, walk ONLY data values (not fixed schema keys/labels) so usernames like
    # "model" or "tool" never false-positive against report schema keys (P2-5).
    audit_targets: List[str]
    stripped = text.lstrip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except (ValueError, json.JSONDecodeError, RecursionError):
            audit_targets = [text]
        else:
            audit_targets = _collect_auditable_json_strings(parsed)
    else:
        audit_targets = [text]

    if not audit_targets:
        return violations

    combined_targets = "\n".join(audit_targets)
    combined_lower = combined_targets.lower()

    for u in usernames:
        ul = u.lower()
        wb = re.compile(
            r"(?:^|[\s/\\\"':=<>()\[\]{},])" + re.escape(u) + r"(?:$|[\s/\\\"':=<>()\[\]{},])",
            re.IGNORECASE,
        )
        if wb.search(combined_targets):
            if ul not in GENERIC_USERNAMES:
                violations.append("literal:username_token")
                break
        if len(u) >= 4 and ul not in GENERIC_USERNAMES and ul in combined_lower:
            violations.append("literal:username_substring")
            break

    return violations


def format_summary_text(report: Dict[str, Any]) -> str:
    """Render a compact, human-readable zero-PII text summary."""
    meta = report["meta"]
    lines: List[str] = [
        "========================================================================",
        "8Hats Harness Schema Probe Summary",
        "========================================================================",
        f"Probe Version : {meta['probe_version']}",
        f"Platform      : {meta['os']} ({meta['arch']}) | Python {meta['python']}",
        f"Privacy Guard : Redaction ACTIVE | Network Calls: 0 | Raw Content: 0 bytes",
        "",
        f"{'HARNESS':<14} {'FOUND':<6} {'READINESS':<34} {'DBS':>3} {'JSONL':>5} {'JSON':>4}  SIGNALS",
        "-" * 92,
    ]

    for hname, hdata in report["harnesses"].items():
        rs = hdata["readiness_summary"]
        inv = hdata["inventory"]
        sig_flags = []
        if rs["has_timestamps"]:
            sig_flags.append("ts")
        if rs["has_role_split"]:
            sig_flags.append("role")
        if rs["has_model_id"]:
            sig_flags.append("model")
        if rs["has_tool_calls"]:
            sig_flags.append("tools")
        if rs["has_token_usage"]:
            sig_flags.append("usage")
        if rs["has_parent_child_links"]:
            sig_flags.append("parent->child")
        sig_str = ",".join(sig_flags) if sig_flags else "-"
        found_str = "yes" if hdata["detected"] else "no"
        lines.append(
            f"{hname:<14} {found_str:<6} {rs['readiness']:<34} "
            f"{inv['sqlite_dbs_found']:>3} {inv['jsonl_files_found']:>5} {inv['json_files_found']:>4}  {sig_str}"
        )

    detected_list = [(k, v) for k, v in report["harnesses"].items() if v["detected"]]
    if detected_list:
        lines.append("")
        lines.append("Detected Harness Details:")
        lines.append("-" * 72)
        for hname, hdata in detected_list:
            rs = hdata["readiness_summary"]
            inv = hdata["inventory"]
            lines.append(f"[{hname}] readiness={rs['readiness']}")
            lines.append(f"  roots       : {', '.join(hdata['detected_roots']) or '-'}")
            env_set = [k for k, v in hdata["env_vars_present"].items() if v]
            if env_set:
                lines.append(f"  env present : {', '.join(env_set)}")
            if rs["timestamp_formats"]:
                lines.append(f"  timestamps  : {', '.join(rs['timestamp_formats'])}")
            if rs["observed_roles"]:
                lines.append(f"  roles       : {', '.join(rs['observed_roles'])}")
            if rs["observed_models"]:
                lines.append(f"  models      : {', '.join(rs['observed_models'])}")
            if rs["observed_tools"]:
                lines.append(f"  tools       : {', '.join(rs['observed_tools'][:12])}")
            if rs["parent_child_paths"]:
                lines.append(f"  parent links: {', '.join(rs['parent_child_paths'][:5])}")
            if hdata["sqlite_schemas"]:
                db_desc = []
                for db in hdata["sqlite_schemas"]:
                    tnames = [t["name"] for t in db.get("tables", [])[:6]]
                    db_desc.append(f"{db['path']} ({db.get('read_mode', 'ro')}: {', '.join(tnames)})")
                lines.append(f"  sqlite      : {'; '.join(db_desc)}")
            if inv["skipped_symlinks"]:
                lines.append(f"  symlinks    : {inv['skipped_symlinks']} skipped")
    else:
        lines.append("")
        lines.append("No supported harness storage directories were detected in standard locations.")
        lines.append("Tip: use --custom-dir <harness>=<path> to inspect a custom directory.")

    lines.append("")
    lines.append("Next step: inspect harness-schema-check.json locally before sharing.")
    return "\n".join(lines) + "\n"


def format_list_output(specs: Dict[str, Dict[str, Any]]) -> str:
    """Format the --list output without touching the filesystem."""
    lines = [
        f"8Hats Harness Schema Probe v{__version__} - Supported Harnesses",
        "-" * 68,
    ]
    for hname in SUPPORTED_HARNESSES:
        spec = specs[hname]
        lines.append(f"{hname:<13} ({spec['display']})")
        if spec["env_vars"]:
            lines.append(f"  Env vars : {', '.join(spec['env_vars'])}")
        for os_key, locs in spec["os_locations"].items():
            lines.append(f"  {os_key:<8} : {', '.join(locs)}")
    return "\n".join(lines) + "\n"


def run_probe(
    selected_harnesses: Optional[Sequence[str]] = None,
    custom_dirs: Optional[Sequence[Tuple[str, Path]]] = None,
    max_sessions: int = 3,
    home: Optional[Path] = None,
    env: Optional[Dict[str, str]] = None,
    os_name: Optional[str] = None,
) -> Dict[str, Any]:
    """Run the full schema probe and return the structured report dict."""
    eff_home = home if home is not None else Path.home()
    eff_env = env if env is not None else dict(os.environ)
    eff_os = os_name or platform.system()
    specs = get_harness_probe_specs(eff_home, eff_env, os_name=eff_os)

    custom_map: Dict[str, List[Tuple[str, Path]]] = {}
    if custom_dirs:
        for idx, (hname, cpath) in enumerate(custom_dirs, start=1):
            norm_h = hname.strip().lower()
            if not re.match(r"^[a-z0-9_-]{1,32}$", norm_h):
                raise ValueError(f"Invalid custom harness name: {hname!r}")
            custom_map.setdefault(norm_h, []).append((f"<custom_dir_{idx:02d}>", cpath))

    target_harnesses: List[str] = []
    if selected_harnesses:
        for h in selected_harnesses:
            nh = h.strip().lower()
            if nh and nh not in target_harnesses:
                if nh not in specs and nh not in custom_map:
                    raise ValueError(
                        f"Unknown harness '{nh}'. Supported: {', '.join(SUPPORTED_HARNESSES)}"
                    )
                target_harnesses.append(nh)
    else:
        target_harnesses = list(SUPPORTED_HARNESSES)
        for ch in custom_map:
            if ch not in target_harnesses:
                target_harnesses.append(ch)

    harnesses_out: Dict[str, Any] = {}
    for hname in target_harnesses:
        spec = specs.get(hname, {"roots": [], "env_vars": []})
        roots = list(spec["roots"]) + custom_map.get(hname, [])
        harnesses_out[hname] = probe_harness(
            harness_name=hname,
            roots=roots,
            env_vars=spec["env_vars"],
            env=eff_env,
            max_sessions=max(1, max_sessions),
            home=eff_home,
        )

    return {
        "schema_version": "8hats-harness-probe/1",
        "meta": {
            "probe_version": __version__,
            "os": eff_os,
            "arch": platform.machine() or "unknown",
            "python": f"{sys.version_info.major}.{sys.version_info.minor}",
            "max_sessions_per_harness": max(1, max_sessions),
            "network_calls": 0,
            "read_only": True,
        },
        "harnesses": harnesses_out,
    }


def _parse_custom_dir_arg(raw: str) -> Tuple[str, Path]:
    if "=" not in raw:
        raise argparse.ArgumentTypeError("Expected <harness>=<path> format for --custom-dir")
    hname, pstr = raw.split("=", 1)
    hname = hname.strip().lower()
    pstr = pstr.strip()
    if not hname or not pstr:
        raise argparse.ArgumentTypeError("Both harness and path must be non-empty in --custom-dir")
    return (hname, Path(os.path.expanduser(pstr)))


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="harness_schema.py",
        description=(
            "One-shot, read-only, offline, zero-PII structural schema probe for AI coding harnesses."
        ),
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("."),
        help="Output directory for harness-schema-check.json and harness-schema-check.txt (default: current directory).",
    )
    parser.add_argument(
        "--harness",
        action="append",
        default=[],
        help="Comma-separated harness filter (e.g. --harness cursor,grokbot). Can be repeated.",
    )
    parser.add_argument(
        "--custom-dir",
        action="append",
        default=[],
        type=_parse_custom_dir_arg,
        help="Add a custom directory to probe as <harness>=<path>. Can be repeated.",
    )
    parser.add_argument(
        "--max-sessions",
        type=int,
        default=3,
        help="Maximum informative recent sessions to sample per harness (default: 3).",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List supported harnesses and default OS probe locations without reading any files.",
    )
    parser.add_argument(
        "--stdout-summary",
        action="store_true",
        help="Print the human-readable summary to stdout in addition to writing output files.",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"8hats-harness-probe {__version__}",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    env = dict(os.environ)
    home = Path(os.path.expanduser("~"))

    if args.list:
        specs = get_harness_probe_specs(home, env)
        sys.stdout.write(format_list_output(specs))
        return 0

    selected: List[str] = []
    for item in args.harness:
        for part in item.split(","):
            if part.strip():
                selected.append(part.strip().lower())

    try:
        report = run_probe(
            selected_harnesses=selected or None,
            custom_dirs=args.custom_dir or None,
            max_sessions=args.max_sessions,
            home=home,
            env=env,
        )
    except ValueError as exc:
        sys.stderr.write(f"Error: {exc}\n")
        return 1
    except Exception as exc:
        sys.stderr.write(f"Error: {type(exc).__name__}\n")
        return 1

    try:
        json_text = json.dumps(report, indent=2, ensure_ascii=True, sort_keys=False) + "\n"
        summary_text = format_summary_text(report)
    except Exception as exc:
        sys.stderr.write(f"Error: {type(exc).__name__}\n")
        return 1

    # Mandatory built-in self-audit gate BEFORE writing any output files.
    # Username audit runs on structured JSON data values (not fixed TXT prose/schema keys, P2-5).
    json_violations = audit_output_text(json_text, home=home, env=env)
    txt_violations = audit_output_text(summary_text, home=home, env=env, check_username=False)
    all_violations = sorted(set(json_violations + txt_violations))
    if all_violations:
        sys.stderr.write(
            "PRIVACY SELF-AUDIT FAILED: refusing to write output files. "
            f"Violations detected: {', '.join(all_violations)}\n"
        )
        return 2

    out_dir: Path = args.out_dir
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        json_path = out_dir / "harness-schema-check.json"
        txt_path = out_dir / "harness-schema-check.txt"
        json_path.write_text(json_text, encoding="utf-8")
        txt_path.write_text(summary_text, encoding="utf-8")
    except Exception as exc:
        sys.stderr.write(f"Error: {type(exc).__name__}\n")
        return 1

    if args.stdout_summary:
        sys.stdout.write(summary_text)
    else:
        detected = [k for k, v in report["harnesses"].items() if v["detected"]]
        sys.stdout.write(
            f"Probe complete. Detected {len(detected)} harness(es): "
            f"{', '.join(detected) if detected else 'none'}.\n"
            f"Privacy self-audit: PASSED (0 violations).\n"
            f"Wrote: {json_path}\n"
            f"Wrote: {txt_path}\n"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
