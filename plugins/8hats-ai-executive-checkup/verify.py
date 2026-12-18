"""Check the local Checkup runtime against its SHA256SUMS before launch."""

import hashlib
import re
import stat
import sys
import unicodedata
from pathlib import Path


def check_entry(path, directory=False):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError("Links and reparse points are not allowed.")
    if directory:
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError("Expected a directory.")
    elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Expected a regular file without hard links.")


def runtime_files(folder):
    check_entry(folder, directory=True)
    names = set()
    for path in folder.iterdir():
        name = path.name
        key = unicodedata.normalize("NFC", name).casefold()
        if (
            key in names
            or key == ".git"
            or name.endswith((" ", "."))
            or re.search(r'[<>:"\\|?*\x00-\x1f\x7f]', name)
            or re.fullmatch(r"con|prn|aux|nul|(?:com|lpt)[0-9¹²³]", key.split(".")[0].rstrip())
        ):
            raise ValueError("The runtime contains ambiguous or unsupported file names.")
        names.add(key)
        if stat.S_ISDIR(path.lstat().st_mode):
            yield from runtime_files(path)
        else:
            check_entry(path)
            yield path


def inventory(runtime):
    # Derive every path from disk. Never open a path supplied by the manifest.
    entries = {}
    for path in runtime_files(runtime):
        name = path.relative_to(runtime).as_posix().encode("utf-8")
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        entries[name] = digest.hexdigest().encode("ascii")
    if not entries:
        raise ValueError("The runtime is empty.")
    return b"".join(entries[name] + b"  " + name + b"\n" for name in sorted(entries))


def verify(root, expected):
    check_entry(root, directory=True)
    manifest = root / "SHA256SUMS"
    check_entry(manifest)
    data = manifest.read_bytes()
    if expected != "--bundled" and hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("The manifest does not match the approved SHA-256.")
    if inventory(root / "checkup") != data:
        raise ValueError("The runtime does not match the complete, sorted SHA256SUMS.")


def main(args):
    if len(args) != 1 or not re.fullmatch(r"[a-f0-9]{64}|--bundled", args[0]):
        print("Usage: verify.py <approved-manifest-sha256> or verify.py --bundled "
              "(trusted installed plugin only)", file=sys.stderr)
        return 2
    try:
        script = Path(__file__).absolute()
        check_entry(script)
        verify(script.parent, args[0])
    except (OSError, RecursionError, UnicodeError):
        print("Verification failed. Could not read the local Checkup files.", file=sys.stderr)
        return 1
    except ValueError as exc:
        print("Verification failed.", exc, file=sys.stderr)
        return 1
    print("Checkup runtime verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
