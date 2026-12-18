"""The local short report page for the plugin edition: text, styles and one script, nothing else.

It uses the vendored report kit's own page markup and input check, and replaces each picture slot of the markup: the brand
mark becomes text, the small counting icons become plain shapes, and the decorative illustrations are left out. The page names no image or font file and loads nothing from the network. There is no
share card and no print-to-file step. template.lock lists the kit files this edition ships, so a changed file stops the report.
"""
import hashlib
import html
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
KIT = HERE / 'checkup-report'
LOCK = KIT / 'template.lock'
for folder in (KIT / 'template', KIT):
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))

ICONS = ('s-flag', 's-car', 's-driver', 's-crew')      # small shapes that count or stand for something: kept as plain dots
WORDMARK = '<b class="wordmark">8Hats Lab</b>'
EXTRA_CSS = ('.wordmark{font-weight:900;font-size:22px;letter-spacing:-.01em;color:var(--ink)}'
             '.dot{display:block;width:72%;aspect-ratio:1;margin:auto;border-radius:50%;background:var(--jade)}'
             '.mint rect.car{fill:var(--amber)}'
             '.onep,.tease .two,.back .two{grid-template-columns:1fr}')     # the prompt card's picture column is gone
IMG_RE = re.compile(r'<img data-i="([^"]+)" alt="([^"]*)" class="([^"]*)">')
SVG_CAR = '<image data-i="s-car" '


def lock_text():
    """sha256 and name of every kit file this edition ships, in the lock's own format."""
    paths = list(KIT.rglob('*'))
    if any(p.is_symlink() or not (p.is_dir() or p.is_file()) for p in paths):
        raise RuntimeError('unexpected entry in report template')
    names = sorted(p.relative_to(KIT).as_posix() for p in paths if p.is_file() and p != LOCK)
    return ''.join(f'{hashlib.sha256((KIT / n).read_bytes()).hexdigest()}  {n}\n' for n in names)


def _picture(match):
    name, alt = match.group(1), match.group(2)
    if name == 'logo':
        return WORDMARK
    if name in ICONS:
        return '<span class="dot" aria-hidden="true"></span>'
    return ''                       # a decorative illustration; its alt text described the picture only


def text_only(body):
    """The kit markup with every picture slot replaced. Refuses a slot it does not know, so kit drift cannot ship a picture."""
    body = IMG_RE.sub(_picture, body).replace(SVG_CAR, '<rect class="car" rx="6" ')
    if 'data-i=' in body:
        raise RuntimeError('the report markup has a picture slot this edition does not replace')
    return body


def verify_lock():
    if not LOCK.is_file() or LOCK.is_symlink() or LOCK.read_bytes() != lock_text().encode():
        raise RuntimeError('the report template differs from template.lock')


def short_page(x, slot='', head='', script=''):
    """The kit's short_page interface: x is the input as a dict; slot, head and script are the package's own trusted HTML.
    Returns the page and the parsed figures. Raises data.BadInput."""
    verify_lock()
    import data
    import render
    a = data.parse(x)
    a['share'] = False              # the share card is drawn from pictures: not in this edition
    body = text_only(render.short(a, slot, local=True))
    # The kit stays pinned. Keep the notice inside the existing privacy paragraph.
    anchor = '</p><a href="https://8hats.ai/checkup/how-we-count">'
    if body.count(anchor) != 1:
        raise RuntimeError('expected one methodology link in the report footer')
    body = body.replace(anchor, '<br>© 2026 8Hats Lab Inc. All rights reserved.' + anchor)
    css = (KIT / 'template' / 'reports').with_suffix('.css').read_text(encoding='utf-8')
    js = (KIT / 'template' / 'reports.js').read_text(encoding='utf-8')
    title = html.escape('8Hats AI Executive Checkup · short')
    page = (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" '
            f'content="width=device-width,initial-scale=1"><title>{title}</title>{head}<style>{css}{EXTRA_CSS}</style></head>'
            f'<body>{body}<script>{js}initReport(document)</script>{script}</body></html>')
    return page, a
