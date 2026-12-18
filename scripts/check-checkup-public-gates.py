"""Public-repo CI gates for 8hats-ai-executive-checkup.

Scans every file under plugins/8hats-ai-executive-checkup/ plus the Checkup
entries in .claude-plugin/marketplace.json and root README.md for:
  - Anthropic Directory per-file size limit (<= 256 KiB / 262144 bytes)
  - zero nested CLAUDE.md / AGENTS.md / GEMINI.md under checkup/
  - literal Cyrillic characters (U+0400..U+04FF)
  - Unicode escape obfuscation targeting the U+0400..U+04FF block
  - invalid UTF-8 bytes in any non-binary file

Binary assets (.png, .ico, .jpg, .jpeg, .webp, .woff2, .ttf) are skipped
strictly by extension + magic header; .svg files are scanned as UTF-8 text.
Standard library only (Python 3.9+).
"""

import argparse
import json
import re
import sys
from pathlib import Path

PLUGIN_NAME = "8hats-ai-executive-checkup"
PLUGIN_REL = Path("plugins") / PLUGIN_NAME
MAX_FILE_BYTES = 262144  # 256 KiB Anthropic Directory per-file limit
FORBIDDEN_NESTED_FILENAMES_UPPER = frozenset({"CLAUDE.MD", "AGENTS.MD", "GEMINI.MD"})

CYRILLIC_RE = re.compile(f"[{chr(0x0400)}-{chr(0x04FF)}]")
CYRILLIC_ESCAPE_RE = re.compile(
    r"\\u" + r"04[0-9a-fA-F]{2}"
    r"|\\U" + r"000004[0-9a-fA-F]{2}"
    r"|\\u\{0?4[0-9a-fA-F]{2}\}"
    r"|\\N\{CYRILLIC[^}]*\}"
)

HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
CHECKUP_MENTION_RE = re.compile(
    r"8hats-ai-executive-checkup|executive\s+checkup", re.IGNORECASE
)

BINARY_MAGIC = {
    ".png": (b"\x89PNG\r\n\x1a\n",),
    ".ico": (b"\x00\x00\x01\x00", b"\x00\x00\x02\x00"),
    ".jpg": (b"\xff\xd8\xff",),
    ".jpeg": (b"\xff\xd8\xff",),
    ".woff2": (b"wOF2",),
    ".ttf": (b"\x00\x01\x00\x00", b"true", b"OTTO"),
}


def _has_valid_binary_magic(ext: str, data: bytes) -> bool:
    if ext == ".webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    prefixes = BINARY_MAGIC.get(ext)
    if prefixes is None:
        return False
    return any(data.startswith(prefix) for prefix in prefixes)


def _is_known_binary_ext(ext: str) -> bool:
    return ext in BINARY_MAGIC or ext == ".webp"


def scan_text(label: str, text: str, errors: list, *, line_offset: int = 1) -> None:
    for idx, line in enumerate(text.splitlines(), line_offset):
        m_cyr = CYRILLIC_RE.search(line)
        if m_cyr:
            ch = m_cyr.group(0)
            errors.append(f"{label}:{idx}: Cyrillic character U+{ord(ch):04X} is not allowed")
        m_esc = CYRILLIC_ESCAPE_RE.search(line)
        if m_esc:
            errors.append(
                f"{label}:{idx}: Cyrillic escape sequence {m_esc.group(0)!r} is not allowed"
            )


def _walk_json_strings(obj, path: str, errors: list) -> None:
    if isinstance(obj, str):
        m_cyr = CYRILLIC_RE.search(obj)
        if m_cyr:
            ch = m_cyr.group(0)
            errors.append(f"{path}: Cyrillic character U+{ord(ch):04X} is not allowed")
        m_esc = CYRILLIC_ESCAPE_RE.search(obj)
        if m_esc:
            errors.append(
                f"{path}: Cyrillic escape sequence {m_esc.group(0)!r} is not allowed"
            )
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _walk_json_strings(k, f"{path}.<key:{k!r}>", errors)
            _walk_json_strings(v, f"{path}.{k}", errors)
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            _walk_json_strings(item, f"{path}[{i}]", errors)


def scan_plugin_tree(repo_root: Path, errors: list):
    plugin_root = repo_root / PLUGIN_REL
    if not plugin_root.is_dir():
        errors.append(f"{PLUGIN_REL.as_posix()}: plugin directory is missing")
        return 0, 0, 0

    checkup_root = plugin_root / "checkup"
    text_count = 0
    binary_count = 0
    max_file_bytes = 0
    for path in sorted(plugin_root.rglob("*")):
        rel = path.relative_to(repo_root).as_posix()
        try:
            path.relative_to(checkup_root)
            in_checkup = True
        except ValueError:
            in_checkup = False
        if in_checkup and path.name.upper() in FORBIDDEN_NESTED_FILENAMES_UPPER:
            errors.append(
                f"{rel}: nested agent instruction file {path.name!r} is not allowed under {(PLUGIN_REL / 'checkup').as_posix()}"
            )
        if path.is_symlink():
            errors.append(f"{rel}: symbolic links are not allowed under {PLUGIN_REL.as_posix()}")
            continue
        if path.is_dir():
            continue
        if not path.is_file():
            errors.append(f"{rel}: unsupported non-regular file")
            continue

        raw = path.read_bytes()
        size = len(raw)
        if size > max_file_bytes:
            max_file_bytes = size
        if size > MAX_FILE_BYTES:
            errors.append(
                f"{rel}: file size {size} bytes exceeds Anthropic Directory limit of {MAX_FILE_BYTES} bytes (256 KiB)"
            )
        ext = path.suffix.lower()
        if _is_known_binary_ext(ext):
            if _has_valid_binary_magic(ext, raw):
                binary_count += 1
                continue
            errors.append(
                f"{rel}: binary extension {ext!r} does not match expected magic header"
            )
            continue

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            errors.append(f"{rel}: invalid UTF-8 in non-binary file ({exc})")
            continue

        text_count += 1
        scan_text(rel, text, errors)

    if text_count == 0:
        errors.append(f"{PLUGIN_REL.as_posix()}: no text files found")
    return text_count, binary_count, max_file_bytes


def scan_marketplace_entries(repo_root: Path, errors: list) -> int:
    rel = ".claude-plugin/marketplace.json"
    market_path = repo_root / rel
    if not market_path.is_file():
        errors.append(f"{rel}: missing file")
        return 0

    try:
        raw_text = market_path.read_bytes().decode("utf-8")
    except UnicodeDecodeError as exc:
        errors.append(f"{rel}: invalid UTF-8 ({exc})")
        return 0

    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        errors.append(f"{rel}: invalid JSON ({exc})")
        return 0

    plugins = data.get("plugins")
    if not isinstance(plugins, list):
        errors.append(f"{rel}: 'plugins' must be a list")
        return 0

    matched = 0
    for idx, entry in enumerate(plugins):
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        source = entry.get("source")
        is_checkup = name == PLUGIN_NAME or (
            isinstance(source, str) and source.rstrip("/").endswith(PLUGIN_NAME)
        )
        if not is_checkup:
            continue
        matched += 1
        # json.loads decodes JSON unicode escapes into literal U+04xx (caught by
        # CYRILLIC_RE); double-escaped sequences are caught by CYRILLIC_ESCAPE_RE.
        _walk_json_strings(entry, f"{rel}:plugins[{idx}]", errors)

    if matched == 0:
        errors.append(f"{rel}: no {PLUGIN_NAME!r} entry found")
    return matched


def scan_root_readme_entries(repo_root: Path, errors: list) -> int:
    rel = "README.md"
    readme_path = repo_root / rel
    if not readme_path.is_file():
        errors.append(f"{rel}: missing file")
        return 0

    try:
        text = readme_path.read_bytes().decode("utf-8")
    except UnicodeDecodeError as exc:
        errors.append(f"{rel}: invalid UTF-8 ({exc})")
        return 0

    lines = text.splitlines()
    in_section_level = None
    checked_lines = 0
    for lineno, line in enumerate(lines, 1):
        heading = HEADING_RE.match(line)
        if heading:
            level = len(heading.group(1))
            title = heading.group(2)
            if CHECKUP_MENTION_RE.search(title):
                in_section_level = level
            elif in_section_level is not None and level <= in_section_level:
                in_section_level = None

        if in_section_level is not None or CHECKUP_MENTION_RE.search(line):
            checked_lines += 1
            scan_text(rel, line, errors, line_offset=lineno)

    if checked_lines == 0:
        errors.append(f"{rel}: no Checkup entry found")
    return checked_lines


def run_checks(repo_root: Path):
    errors = []
    text_files, binary_files, max_file_bytes = scan_plugin_tree(repo_root, errors)
    market_entries = scan_marketplace_entries(repo_root, errors)
    readme_lines = scan_root_readme_entries(repo_root, errors)
    stats = {
        "text_files": text_files,
        "binary_files": binary_files,
        "max_file_bytes": max_file_bytes,
        "marketplace_entries": market_entries,
        "readme_lines": readme_lines,
    }
    return errors, stats


def main(argv) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory (defaults to parent of scripts/).",
    )
    args = parser.parse_args(argv)

    errors, stats = run_checks(args.repo_root.resolve())
    if errors:
        for err in errors:
            print(f"::error::{err}", file=sys.stderr)
        return 1

    print(
        "PASS Checkup public gates "
        f"(text_files={stats['text_files']}, binary_skipped={stats['binary_files']}, "
        f"max_file_bytes={stats['max_file_bytes']}, "
        f"marketplace_entries={stats['marketplace_entries']}, readme_lines={stats['readme_lines']})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
