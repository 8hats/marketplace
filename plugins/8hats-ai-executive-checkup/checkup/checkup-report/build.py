#!/usr/bin/env python3
"""Builds one reader's reports from one input file. No model takes part.

  python3 build.py INPUT.json OUTPUT_FOLDER              pages, PDFs, card and post (needs Node.js with Playwright)
  python3 build.py INPUT.json OUTPUT_FOLDER --html-only  pages and post, Python only. The page draws the card itself
  python3 build.py INPUT.json OUTPUT_FOLDER --check      only validate the input
"""
import base64, hashlib, json, os, re, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, HERE + '/template']
sys.dont_write_bytecode = True
MIME = dict(webp='image/webp', svg='image/svg+xml', png='image/png', ttf='font/ttf')
LOCK = HERE + '/template.lock'
LOCKED = ['build.py', 'data.py', 'driver.py', 'shoot.js']


def locked_files():
    out = list(LOCKED)
    for d in ('template', 'template/assets', 'copy'):
        out += [f'{d}/{n}' for n in os.listdir(f'{HERE}/{d}') if os.path.isfile(f'{HERE}/{d}/{n}')]
    return sorted(out)


def lock_text():
    return ''.join(f"{hashlib.sha256(open(f'{HERE}/{n}', 'rb').read()).hexdigest()}  {n}\n" for n in locked_files())


def read(n):
    return open(f'{HERE}/template/{n}', encoding='utf-8').read()


def b64(p):
    return f"data:{MIME[p.rsplit('.', 1)[1]]};base64," + base64.b64encode(open(p, 'rb').read()).decode()


def asset(n):
    return f"{HERE}/template/assets/{n}{'.svg' if n == 'logo' else '.webp'}"


def markup(a, slot='', offer=None):
    """The two pages, the card and the post as text, before pictures are embedded."""
    import render
    return dict(short=render.short(a, slot), detailed='' if a['only_short'] else render.detailed(a, offer), card=render.card(a), post=render.post_text(a) if a['share'] else '')


def pictures_used(m):
    """Names of the pictures the pages and the card need. asset(name) gives the file."""
    return sorted(set(re.findall(r'data-i="([^"]+)"', m['short'] + m['detailed'])) - {'card'} | {'logo'} | ({m['card']['picture']} if m['card'] else set()))


def with_pictures(body, files):
    """For a site that serves pictures as files: puts their addresses into the markup instead of inlining them.
    files maps a name to dict(src=..., attrs=...); attrs is optional, for example srcset, sizes, width and height."""
    def one(k):
        if k[2] == 'card':
            return k[0]
        p = files[k[2]]
        return f'<image href="{p["src"]}"' if k[1] == 'image' else f'<img src="{p["src"]}" {p.get("attrs", "")}'.rstrip()
    return re.sub(r'<(img|image) data-i="([^"]+)"', one, body)


def site_script(m, files):
    """The page script for such a site. It only needs the two pictures the card is drawn from."""
    js = lambda o: json.dumps(o, ensure_ascii=False).replace('<', '\\u003c')
    need = ['logo', m['card']['picture']] if m['card'] else ['logo']
    return f"const IMG={js({n: files[n]['src'] for n in need})},CARD={js(m['card'])};{read('card.js')}{read('reports.js')}initReport(document)"


# Each page has its own style and behaviour: (styles, scripts, the call after them). The Short page adds to the shared script.
KINDS = dict(detailed=(['reports.css'], ['card.js', 'reports.js'], 'initReport(document)'),
             short=(['short.css'], ['card.js', 'reports.js', 'short.js'], 'initReport(document);initShort(document)'))


def page(title, body, card, head='', script='', kind='detailed'):
    """One self-contained file: font, styles, script and only the pictures this page uses."""
    names = sorted(set(re.findall(r'data-i="([^"]+)"', body)) - {'card'} | {'logo'} | ({card['picture']} if card else set()))
    js = lambda o: json.dumps(o, ensure_ascii=False).replace('<', '\\u003c')
    styles, scripts, start = KINDS[kind]
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title>{head}'
            f"<style>@font-face{{font-family:Mulish;src:url({b64(HERE + '/template/assets/Mulish.ttf')});font-weight:200 1000}}{''.join(map(read, styles))}</style></head><body>{body}"
            f"<script>const IMG={js({n: b64(asset(n)) for n in names})},CARD={js(card)};{''.join(map(read, scripts))}{start}</script>{script}</body></html>")


def local_art(body):
    """Display art before any script. Share small repeated decorations through CSS."""
    # Match the site image sizing without changing its shared stylesheet.
    styles = ['.art{display:block;background-size:contain;background-position:center;background-repeat:no-repeat}',
              '.tar .art{position:relative;width:100%;height:100%;filter:drop-shadow(2px 5px 4px rgba(0,0,0,.5))}',
              '.fl .art{width:88%;height:84%;filter:drop-shadow(1px 1px 0 rgba(28,28,26,.28))}',
              '.zero .art{position:absolute;inset:8% 8% 18%;width:84%;height:74%;filter:grayscale(1);opacity:.22}']
    for name in ('s-car', 's-flag'):
        tag = f'<img data-i="{name}" alt="" class="">'
        if tag in body:
            body = body.replace(tag, f'<span aria-hidden="true" class="art {name}"></span>')
            styles.append(f'.art.{name}{{background-image:url({b64(asset(name))})}}')
    names = set(re.findall(r'data-i="([^"]+)"', body)) - {'card'}
    files = {n: dict(src=b64(asset(n))) for n in names}
    return with_pictures(body, files), '<style>' + ''.join(styles) + '</style>'


def short_page(x, slot='', head='', script='', *, local_profile=False, task_summary=None, labelled_in_part=False, **parts):
    """For a package that embeds the kit: x is the input as a dict. slot, head and script are the package's own trusted HTML.
    parts may hold tool (the assistant's name) and the trusted HTML findings_html, about_html and status_html.
    Returns the page and the parsed figures. Raises data.BadInput. Never pass reader text or names in the slots unescaped."""
    import data
    if open(LOCK).read() != lock_text():
        raise RuntimeError('the template differs from template.lock')
    a = data.parse(x)
    if labelled_in_part:
        a['labelled_in_part'] = True      # only a sample of the messages got labels; the input's schema has no field for it
    import render
    if local_profile and not a.get("ex") and x.get('activity') and a.get('daily') and a.get('peak'):
        from driver import short_driver
        partial = x['partial_history']
        scope = dict(tested=x['setup']['status'] == 'tested', complete=not partial)
        agents = a.get('agent_activity_v2', {}).get('activity')
        a['driver'] = short_driver(dict(partial=int(partial), **x['activity']), scope, agents)
    if local_profile and a.get('read') is not None and a['read'] < a['eligible']:
        a['claims'] = None       # counted in a sample of the messages: not a figure for a card or a post
    if task_summary:
        business, total, claims, drift = task_summary
        if all(type(n) is int and n >= 0 for n in (business, total, claims)) and 0 < business <= total and type(drift) is bool:
            a['task_summary'] = task_summary
            # Preserve the approved local legacy estimate only when no new sibling was supplied.
            if 'all_tasks_v1' not in x:
                a.pop('all_tasks_v1', None)
    body, styles = local_art(render.short(a, slot, local=True, **parts))
    return page('8Hats AI Executive Checkup · short', body, render.local_card(a) or render.card(a), head + styles, script, kind='short'), a


def shoot(*args):
    r = subprocess.run(['node', HERE + '/shoot.js', *args], capture_output=True, text=True)
    if r.returncode:
        sys.exit('STOPPED while rendering in the browser:\n' + (r.stdout + r.stderr).strip()[-1500:] + '\nNothing was written.')


def main():
    args = [x for x in sys.argv[1:] if not x.startswith('--')]
    html_only = '--html-only' in sys.argv
    if len(args) != 2 or set(sys.argv[1:]) - set(args) - {'--check', '--html-only'}:
        sys.exit(__doc__)
    if not os.path.exists(LOCK) or open(LOCK).read() != lock_text():
        sys.exit('STOPPED: the template differs from the approved version (template.lock). Restore it with git. Do not edit the template for one report.')
    import data
    try:
        a = data.load(args[0])
    except data.BadInput as e:
        sys.exit(f'STOPPED, input refused: {e}')
    if '--check' in sys.argv:
        return print('Input is valid. Driver type:', a['driver']['title'] if a['driver'] else 'none')
    out = os.path.abspath(args[1])
    if os.path.exists(out) and os.listdir(out):
        sys.exit(f'STOPPED: {out} is not empty. Use a new folder.')
    m, tmp = markup(a), tempfile.mkdtemp(prefix='checkup-report-')
    try:
        for n in ('short',) if a['only_short'] else ('short', 'detailed'):
            open(f'{tmp}/{n}.html', 'w', encoding='utf-8').write(page(f'8Hats AI Executive Checkup · {n}', m[n], m['card'], kind=n))
            if not html_only:
                shoot(f'{tmp}/{n}.html', f'{tmp}/{n}.pdf', *([tmp + '/8Hats-Share.png'] if n == 'short' and m['card'] else []))
        if m['post']:
            open(tmp + '/linkedin-post.txt', 'w', encoding='utf-8').write(m['post'] + '\n')
        os.makedirs(out, exist_ok=True)
        for n in sorted(os.listdir(tmp)):
            shutil.move(f'{tmp}/{n}', f'{out}/{n}')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print('Built in', out, '\nDriver type:', a['driver']['title'] if a['driver'] else 'none', '\nFiles:', ', '.join(sorted(os.listdir(out))))


if __name__ == '__main__':
    main()
