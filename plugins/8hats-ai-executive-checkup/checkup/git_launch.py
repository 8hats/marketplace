"""Private run locations and offline artwork for the full Git checkout."""
import hashlib
import json
import os
from pathlib import Path

IMAGE_SHA256 = '406603678d4b82139fd64f22b2b8e8412476ca8ce3efa4f41ee30118c150f5cd'


def run_folders(args, here):
    if args.cmd != 'next' and (not args.work or not args.out):
        raise SystemExit('Run the exact command printed by next with --work and --out.')
    # Separate checkouts must never resume one another's source or upload decisions.
    key = hashlib.sha256(str(here).encode()).hexdigest()[:16]
    base = Path.home() / '.8hats' / 'checkup' / key
    private = Path.home() / '.8hats'
    for name in ('work', 'out'):
        supplied = getattr(args, name)
        raw = Path(supplied or base / ('checkup-' + name))
        if private in raw.absolute().parents:
            if private.is_symlink():
                raise SystemExit('Choose private --work and --out folders outside linked folders.')
            private.mkdir(mode=0o700, parents=True, exist_ok=True)
            if os.name == 'posix':
                try:
                    private.chmod(0o700)
                    if private.stat().st_mode & 0o7777 != 0o700:
                        raise OSError
                except (OSError, NotImplementedError):
                    raise SystemExit('Cannot secure ~/.8hats. Set permissions to 0700 or choose private --work and --out folders outside it.') from None
        path = raw.resolve()
        git = (p / '.git' for p in (path, *path.parents))
        if here == path or here in path.parents or any(p.is_file() or (p / 'HEAD').is_file() for p in git):
            raise SystemExit('Choose private --work and --out folders outside Git.')
        setattr(args, name, str(path))


def opening(image, text, how, combined=False):
    try:
        valid = not image.is_symlink() and hashlib.sha256(image.read_bytes()).hexdigest() == IMAGE_SHA256
    except OSError:
        valid = False
    if not valid:
        raise SystemExit('The local Pit Lane image is missing or changed. Restore the verified checkout before starting.')
    markdown = f'![8Hats Pit Lane]({image.as_uri()})'
    say = {'kind': 'say', 'text': text, 'how': how + ' Read the DO before composing your first answer.'}
    tail = (
        'Immediately ask the folder confirmation question below in the same turn '
        '(no separate `answer opening sent` command is needed before asking).'
        if combined else
        'Never chain `answer opening sent && next` in one shell command '
        'before the visible opening message has been sent. Only after sending that visible opening message in chat, run: '
    )
    instruction = (
        f'Use the verified local JPG {json.dumps(str(image), ensure_ascii=False)} privately. '
        'Output a visible assistant reply message in chat (normal visible text — never only in thinking/reasoning '
        'and never skipped before a tool call) containing the exact SAY as your first chat message with one large '
        'inline image directly below it in the same message. '
        'In Claude Code or Codex use native inline display with the local file. If the client uses Markdown, '
        f'include this local image in that same answer:\n{markdown}\n'
        'Never paste the path as text. A tool thumbnail does not count. Never download the image or open a window. '
        'If the terminal or client cannot display inline images, send the exact SAY text opening on its own without '
        f'pasting the file path and continue normally. {tail}')
    return say, instruction, markdown
