#!/usr/bin/env python3
"""Creative Engine Short Report renderer (producer-backed, light tones, 8Hats Lab design system)."""
from __future__ import annotations

import argparse
from base64 import b64encode
from html import escape as esc, unescape
import importlib
import json
from pathlib import Path
import re
import sys
from typing import Any
import unicodedata
from urllib.parse import urlsplit


# Monotonic 1 -> 5 mechanical flow order (left-to-right on desktop, top-to-bottom on mobile, cards 1-5)
FLOW_ORDER = ('short_brief', 'trifles', 'finished', 'ahead', 'talks')

# Engine part mapping: (SVG UPPER LABEL, Card title case label)
PARTS = {
    'short_brief': ('INTAKE', 'Intake'),
    'trifles': ('FILTER', 'Filter'),
    'finished': ('TIMING BELT', 'Timing belt'),
    'ahead': ('FLYWHEEL', 'Flywheel'),
    'talks': ('DRIVE SHAFT', 'Drive shaft'),
}


def _safe_results_url(url: Any) -> str | None:
    """Allow only clean http/https URLs with a valid host/port; reject non-str, whitespace, and C0/C1 control chars."""
    if not isinstance(url, str) or not url:
        return None
    if any(ch.isspace() or unicodedata.category(ch) == 'Cc' for ch in url):
        return None
    try:
        parsed = urlsplit(url)
        _ = parsed.port
    except ValueError:
        return None
    if parsed.scheme not in ('http', 'https') or not parsed.netloc or not parsed.hostname:
        return None
    return url


def _valid_handoff_paths(raw: Any) -> tuple[str, str, str] | None:
    """Return a 3-tuple of non-blank path strings, or None if invalid."""
    if isinstance(raw, (list, tuple)) and len(raw) == 3 and all(isinstance(p, str) and p.strip() for p in raw):
        return tuple(raw)
    return None


def _format_hero_headline(headline: str, lead: str | None, lead_title: str | None) -> str:
    """Link the flagged sign label inside the hero headline to its reading card anchor."""
    escaped = esc(headline)
    if not lead or not lead_title:
        return escaped
    quoted = f'“{esc(lead_title)}”'
    if quoted in escaped:
        return escaped.replace(quoted, f'<a class="hero-jump" href="#sign-{lead}">{quoted}</a>', 1)
    return escaped


def _extract_sign_fields(card_html: str, row: dict[str, Any]) -> dict[str, Any]:
    """Extract canonical rendered strings directly from au_report._row output (zero copy drift)."""
    kind = re.search(r'data-history="([^"]+)"', card_html).group(1)
    measured = kind in ('point', 'range')
    partial = 'class="dial partial"' in card_html

    m_read = re.search(r'<span class="history">.*?<b>(.*?)</b></span>', card_html, re.S)
    reading = unescape(m_read.group(1)) if m_read else ('Not measured' if not measured else '')

    m_badge = re.search(r'<span class="lv-tag">(.*?)</span>', card_html, re.S)
    badge = unescape(m_badge.group(1)) if m_badge else ''

    m_base = re.search(r'<p class="m-base">(.*?)</p>', card_html, re.S)
    caption = unescape(m_base.group(1)) if m_base else ''

    m_note = re.search(r'<p class="m-note">(.*?)</p>', card_html, re.S)
    sparse_note = unescape(m_note.group(1)) if m_note else ''

    m_dial = re.search(r'data-read="([^"]*)"', card_html)
    if m_dial:
        dial_read = unescape(m_dial.group(1))
    elif kind == 'fact' and row.get('metric') == 'reminders':
        dial_read = 'Can’t tell'
    else:
        dial_read = '—'

    m_you = re.search(r'<span class="you">.*?You <b>(.*?)</b></span>', card_html, re.S)
    self_text = unescape(m_you.group(1)) if m_you else ''

    return {
        'kind': kind,
        'measured': measured,
        'partial': partial,
        'reading': reading,
        'badge': badge,
        'caption': caption,
        'sparse_note': sparse_note,
        'dial_read': dial_read,
        'self_text': self_text,
    }


def _dial_symbol(
    key: str,
    row: dict[str, Any],
    info: dict[str, Any],
    flagged: bool,
    au_report,
    *,
    rating: Any = None,
    uncertain: bool = False,
) -> str:
    """Render a crisp 200x200 1-5 gauge symbol dynamically driven by canonical sign data."""
    kind = info['kind']
    partial = info['partial']
    dial_read = info['dial_read']

    bezel_cls = 'bezel-flag' if flagged else 'bezel'
    face_cls = 'face-flag' if flagged else 'face'
    face_r = 86 if flagged else 88

    marks: list[str] = []
    if kind == 'range':
        lo = au_report._pos(au_report._score(row['lo']))
        hi = au_report._pos(au_report._score(row['hi']))
        span = max(hi - lo, 2)
        marks.append(
            f'<path class="rangeband" data-at="{lo:g}" data-span="{hi - lo:g}" pathLength="100" '
            f'stroke-dasharray="{span:g} 200" stroke-dashoffset="{-lo:g}" d="{au_report.ARC}"/>'
        )
        for at in (lo, hi):
            marks.append(
                f'<line class="rangecap" x1="100" y1="22" x2="100" y2="38" transform="{au_report._turn(at)}"/>'
            )
        if row.get('metric') == 'closed_solo' and au_report._valid_score(row.get('point')):
            obs = au_report._pos(au_report._score(row['point']))
            marks.append(
                f'<circle class="mark-observed" data-at="{obs:g}" cx="100" cy="30" r="6" '
                f'transform="{au_report._turn(obs)}"/>'
            )
        hub_cls = 'hub-open'

    if kind in ('point', 'range') and au_report._rating(rating):
        start = au_report._pos(rating)
        if kind == 'point' and not uncertain:
            target = au_report._pos(au_report._score(row['point']))
            d_lo, d_hi = min(start, target), max(start, target)
            d_span = max(d_hi - d_lo, 2)
            marks.append(
                f'<path class="drop" pathLength="100" stroke-dasharray="{d_span:g} 200" '
                f'stroke-dashoffset="{-d_lo:g}" d="{au_report.ARC}"/>'
            )
            marks.append(
                f'<line class="plumb" x1="100" y1="36" x2="100" y2="45" transform="{au_report._turn(start)}"/>'
            )
        marks.append(
            f'<rect class="square" data-at="{start:g}" x="94" y="24" width="12" height="12" '
            f'transform="{au_report._turn(start)}"/>'
        )

    if kind == 'point':
        at = au_report._pos(au_report._score(row['point']))
        rot = au_report._turn(at)
        if partial:
            mark_cls = 'mark-hollow-flag' if flagged else 'mark-hollow'
            needle_cls = 'needle-hollow-flag' if flagged else 'needle-hollow'
            marks.append(f'<circle class="{mark_cls}" data-at="{at:g}" cx="100" cy="30" r="6.5" transform="{rot}"/>')
            marks.append(f'<path class="{needle_cls}" d="M100 66L106 100 100 114 94 100Z" transform="{rot}"/>')
            hub_cls = 'hub-open'
        elif flagged:
            marks.append(f'<circle class="mark-flag" data-at="{at:g}" cx="100" cy="30" r="7" transform="{rot}"/>')
            marks.append(f'<path class="needle-flag" d="M100 58L106 100 100 114 94 100Z" transform="{rot}"/>')
            hub_cls = 'hub'
        else:
            marks.append(f'<circle class="mark" data-at="{at:g}" cx="100" cy="30" r="6.5" transform="{rot}"/>')
            marks.append(f'<path class="needle" d="M100 58L106 100 100 114 94 100Z" transform="{rot}"/>')
            hub_cls = 'hub'
    elif kind != 'range':
        hub_cls = 'hub-open'

    if kind == 'range':
        read_cls, read_y = 'read read-range', 176
    elif len(dial_read) >= 6:
        read_cls, read_y = 'read read-text', 175
    else:
        read_cls, read_y = 'read', 174

    return (
        f'  <symbol id="g-{key}" viewBox="0 0 200 200">\n'
        f'    <circle class="{bezel_cls}" cx="100" cy="100" r="97"/>'
        f'<circle class="{face_cls}" cx="100" cy="100" r="{face_r}"/>\n'
        f'    <use href="#scale" width="200" height="200"/>\n'
        f'    {"".join(marks)}\n'
        f'    <circle class="{hub_cls}" cx="100" cy="100" r="7"/>\n'
        f'    <text class="{read_cls}" x="100" y="{read_y}">{esc(dial_read)}</text>\n'
        f'  </symbol>'
    )


def _tall_reading_lines(info: dict[str, Any]) -> list[str]:
    """Concise 1-2 line status text beside each gauge in the vertical engine SVG."""
    kind = info['kind']
    reading = info['reading']
    if kind == 'point':
        return [f'Partly measured {reading}' if info['partial'] else f'Measured {reading}']
    if kind == 'range':
        return [f'{reading},', 'no single estimate']
    if kind == 'fact' and reading == 'Can’t tell':
        return ['Can’t tell yet']
    return [reading if len(reading) <= 22 else 'Not measurable']


def _engine_aria_label(signs_data: list[dict[str, Any]], lead: str | None, vertical: bool = False) -> str:
    """Dynamic accessible description of the engine diagram reflecting actual run data."""
    orient = ', drawn vertically' if vertical else ''
    by_key = {s['key']: s for s in signs_data}
    segs = []
    for k in FLOW_ORDER:
        s = by_key[k]
        part_name = PARTS[k][1]
        desc = f'{s["number"]}. {part_name}: {s["title"]}, {s["reading"]}'
        if s['partial']:
            desc += ', partly measured'
        if k == lead:
            desc += ', marked look here first'
        segs.append(desc + '.')
    return (
        f'Line drawing of an engine{orient}. Five parts each carry a gauge for one sign, scale 1 to 5. '
        + ' '.join(segs)
        + ' A jade square in a dashed frame inside the engine block stands for your AI agents; '
        'an amber figure at the steering wheel stands for you.'
    )


def _wide_engine_svg(signs_data: list[dict[str, Any]], lead: str | None) -> str:
    """Horizontal 5-part engine SVG for desktop (>1000px) with dynamic flagged halo & pill on any part."""
    by_key = {s['key']: s for s in signs_data}

    def pill(cx: int, y: int) -> str:
        x = cx - 58
        return (
            f'<rect class="e-flag" x="{x}" y="{y}" width="116" height="26" rx="13"/>'
            f'<text class="e-flag-t" x="{cx}" y="{y + 13.5:g}">Look here first</text>'
        )

    def halo(cx: int, cy: int, r: int, key: str) -> str:
        return f'<circle class="e-halo" data-flagged="{key}" cx="{cx}" cy="{cy}" r="{r}"/>' if key == lead else ''

    aria = esc(_engine_aria_label(signs_data, lead, vertical=False))
    vb_top = 20 if lead == 'short_brief' else 36
    vb_h = 542 - vb_top
    return f'''    <svg class="engine engine-wide" viewBox="0 {vb_top} 1150 {vb_h}" role="img" aria-label="{aria}">
      <!-- you, at the wheel -->
      <path class="e-dash" d="M944 154L712 166"/>
      <circle class="e-human" cx="980" cy="56" r="15"/>
      <rect class="e-human" x="955" y="76" width="50" height="34" rx="13"/>
      <circle class="e-wheel" cx="980" cy="152" r="34"/>
      <path class="e-wheel" d="M946 152h68M980 152v34"/>
      <circle class="e-pin" cx="980" cy="152" r="5"/>
      <text class="e-who" x="934" y="84" text-anchor="end">You, at the wheel</text>

      <!-- head, plugs, block -->
      <path class="e-fill" d="M388 140v-24h26v24M468 140v-24h26v24M548 140v-24h26v24M628 140v-24h26v24"/>
      <path class="e-thin" d="M395 124h12M475 124h12M555 124h12M635 124h12"/>
      <rect class="e-fill" x="350" y="140" width="360" height="52" rx="6"/>
      <path class="e-thin" d="M366 166h328"/>
      <rect class="e-block" x="330" y="192" width="400" height="266" rx="10"/>
      <circle class="e-solid" cx="346" cy="208" r="4"/><circle class="e-solid" cx="714" cy="208" r="4"/><circle class="e-solid" cx="346" cy="442" r="4"/><circle class="e-solid" cx="714" cy="442" r="4"/>

      <!-- 1 intake: air box, snout, pipe to the head -->
      <path class="e-fill" d="M42 122L10 104v92l32-18z"/>
      <rect class="e-fill" x="238" y="150" width="112" height="28"/>
      <path class="e-thin" d="M262 150v28M326 150v28"/>
      <rect class="e-soft" x="40" y="62" width="200" height="176" rx="26"/>
      {halo(140, 150, 80, 'short_brief')}
      <a href="#sign-short_brief" aria-label="1. Intake — {esc(by_key['short_brief']['title'])}"><use href="#g-short_brief" x="65" y="75" width="150" height="150"/></a>
      <circle class="e-pin" cx="78" cy="88" r="14"/><text class="e-pin-t" x="78" y="88">1</text>
      {pill(140, 26) if lead == 'short_brief' else ''}
      <text class="e-part" x="140" y="260">{PARTS['short_brief'][0]}</text>
      <text class="e-name" x="140" y="282">{esc(by_key['short_brief']['title'])}</text>

      <!-- 2 filter canister -->
      <rect class="e-fill" x="278" y="360" width="52" height="28"/>
      <rect class="e-soft" x="116" y="302" width="164" height="144" rx="24"/>
      {halo(198, 374, 71, 'trifles')}
      <a href="#sign-trifles" aria-label="2. Filter — {esc(by_key['trifles']['title'])}"><use href="#g-trifles" x="132" y="308" width="132" height="132"/></a>
      <circle class="e-pin" cx="142" cy="320" r="14"/><text class="e-pin-t" x="142" y="320">2</text>
      {pill(198, 454) if lead == 'trifles' else ''}
      <text class="e-part" x="198" y="502">{PARTS['trifles'][0]}</text>
      <text class="e-name" x="198" y="526">{esc(by_key['trifles']['title'])}</text>

      <!-- 3 timing belt around two pulleys -->
      <path class="e-belt" d="M412 236A28 28 0 0 1 468 236L512 368A72 72 0 0 1 368 368Z"/>
      <path class="e-belt-in" d="M412 236A28 28 0 0 1 468 236L512 368A72 72 0 0 1 368 368Z"/>
      <circle class="e-soft" cx="440" cy="236" r="20"/><circle class="e-solid" cx="440" cy="236" r="4"/>
      {halo(440, 368, 70, 'finished')}
      <a href="#sign-finished" aria-label="3. Timing belt — {esc(by_key['finished']['title'])}"><use href="#g-finished" x="376" y="304" width="128" height="128"/></a>
      <circle class="e-pin" cx="390" cy="316" r="14"/><text class="e-pin-t" x="390" y="316">3</text>
      {pill(440, 454) if lead == 'finished' else ''}
      <text class="e-part" x="440" y="502">{PARTS['finished'][0]}</text>
      <text class="e-name" x="440" y="526">{esc(by_key['finished']['title'])}</text>

      <!-- your AI agents, in the engine -->
      <rect class="e-ai-frame" x="582" y="242" width="96" height="96"/>
      <rect class="e-ai" x="609" y="269" width="42" height="42"/>
      <text class="e-who" x="630" y="370" text-anchor="middle">Your AI agents,</text>
      <text class="e-who" x="630" y="391" text-anchor="middle">in the engine</text>

      <!-- 4 flywheel -->
      <rect class="e-fill" x="730" y="354" width="24" height="28"/>
      <circle class="e-teeth" cx="842" cy="368" r="90"/>
      <circle class="e-soft" cx="842" cy="368" r="84"/>
      {halo(842, 368, 76, 'ahead')}
      <a href="#sign-ahead" aria-label="4. Flywheel — {esc(by_key['ahead']['title'])}"><use href="#g-ahead" x="772" y="298" width="140" height="140"/></a>
      <circle class="e-pin" cx="786" cy="312" r="14"/><text class="e-pin-t" x="786" y="312">4</text>
      {pill(842, 454) if lead == 'ahead' else ''}
      <text class="e-part" x="842" y="502">{PARTS['ahead'][0]}</text>
      <text class="e-name" x="842" y="526">{esc(by_key['ahead']['title'])}</text>

      <!-- 5 drive shaft -->
      <rect class="e-fill" x="932" y="356" width="192" height="24"/>
      <path class="e-thin" d="M948 356v24M956 356v24"/>
      <path class="e-solid" d="M1124 350l22 18-22 18z"/>
      {halo(1046, 368, 74, 'talks')}
      <a href="#sign-talks" aria-label="5. Drive shaft — {esc(by_key['talks']['title'])}"><use href="#g-talks" x="980" y="302" width="132" height="132"/></a>
      <circle class="e-pin" cx="992" cy="314" r="14"/><text class="e-pin-t" x="992" y="314">5</text>
      {pill(1046, 454) if lead == 'talks' else ''}
      <text class="e-part" x="1046" y="502">{PARTS['talks'][0]}</text>
      <text class="e-name" x="1046" y="526">{esc(by_key['talks']['title'])}</text>
    </svg>'''


def _tall_engine_svg(signs_data: list[dict[str, Any]], lead: str | None) -> str:
    """Vertical 5-part engine SVG for tablet/phone (<=1000px) with dynamic flagged halo & pill."""
    by_key = {s['key']: s for s in signs_data}

    def right_block(key: str, num: int, pin_y: int) -> str:
        s = by_key[key]
        lines = _tall_reading_lines(s)
        parts = [
            f'<circle class="e-pin" cx="173" cy="{pin_y}" r="13"/>'
            f'<text class="e-pin-t" x="173" y="{pin_y}">{num}</text>',
            f'<text class="e-part" x="194" y="{pin_y + 5}">{PARTS[key][0]}</text>',
            f'<text class="e-name" x="160" y="{pin_y + 36}">{esc(s["title"])}</text>',
        ]
        line_y = pin_y + 57
        for idx, txt in enumerate(lines):
            parts.append(f'<text class="e-kind" x="160" y="{line_y + idx * 19}">{esc(txt)}</text>')
        if key == lead:
            pill_y = line_y + (len(lines) - 1) * 19 + 12
            parts.append(
                f'<rect class="e-flag" x="160" y="{pill_y}" width="116" height="26" rx="13"/>'
                f'<text class="e-flag-t" x="218" y="{pill_y + 13.5:g}">Look here first</text>'
            )
        return '\n      '.join(parts)

    def halo(cy: int, r: int, key: str) -> str:
        return f'<circle class="e-halo" data-flagged="{key}" cx="80" cy="{cy}" r="{r}"/>' if key == lead else ''

    aria = esc(_engine_aria_label(signs_data, lead, vertical=True))
    return f'''    <svg class="engine engine-tall" viewBox="0 0 342 1018" role="img" aria-label="{aria}">
      <!-- you, at the wheel -->
      <circle class="e-human" cx="80" cy="14" r="11"/>
      <rect class="e-human" x="62" y="28" width="36" height="25" rx="10"/>
      <circle class="e-wheel" cx="80" cy="84" r="21"/>
      <path class="e-wheel" d="M59 84h42M80 84v21"/>
      <path class="e-dash" d="M80 108v14"/>
      <text class="e-who" x="160" y="66">You, at the wheel</text>

      <!-- 1 intake -->
      <rect class="e-fill" x="68" y="250" width="24" height="32"/>
      <rect class="e-soft" x="12" y="122" width="136" height="128" rx="20"/>
      {halo(186, 61, 'short_brief')}
      <a href="#sign-short_brief" aria-label="1. Intake — {esc(by_key['short_brief']['title'])}"><use href="#g-short_brief" x="24" y="130" width="112" height="112"/></a>
      {right_block('short_brief', 1, 148)}

      <!-- 2 filter -->
      <rect class="e-fill" x="68" y="406" width="24" height="32"/>
      <rect class="e-soft" x="16" y="282" width="128" height="124" rx="18"/>
      {halo(344, 61, 'trifles')}
      <a href="#sign-trifles" aria-label="2. Filter — {esc(by_key['trifles']['title'])}"><use href="#g-trifles" x="24" y="288" width="112" height="112"/></a>
      {right_block('trifles', 2, 306)}

      <!-- block with 3 timing belt and your AI agents -->
      <rect class="e-block" x="6" y="438" width="330" height="218" rx="10"/>
      <circle class="e-solid" cx="320" cy="454" r="3.5"/><circle class="e-solid" cx="320" cy="640" r="3.5"/>
      <path class="e-belt" d="M19 510A61 61 0 0 1 141 510L98 608A18 18 0 0 1 62 608Z"/>
      <path class="e-belt-in" d="M19 510A61 61 0 0 1 141 510L98 608A18 18 0 0 1 62 608Z"/>
      <circle class="e-soft" cx="80" cy="608" r="12"/><circle class="e-solid" cx="80" cy="608" r="3"/>
      {halo(510, 59, 'talks')}
      <a href="#sign-talks" aria-label="3. Timing belt — {esc(by_key['talks']['title'])}"><use href="#g-talks" x="26" y="456" width="108" height="108"/></a>
      {right_block('talks', 3, 466)}
      <rect class="e-ai-frame" x="160" y="594" width="44" height="44" stroke-dasharray="5 4.4"/>
      <rect class="e-ai" x="172" y="606" width="20" height="20"/>
      <text class="e-who" x="214" y="612" style="font-size:14px">Your AI agents,</text>
      <text class="e-who" x="214" y="631" style="font-size:14px">in the engine</text>

      <!-- 4 flywheel -->
      <rect class="e-fill" x="68" y="656" width="24" height="28"/>
      <circle class="e-teeth" cx="80" cy="750" r="68"/>
      <circle class="e-soft" cx="80" cy="750" r="63"/>
      {halo(750, 62, 'ahead')}
      <a href="#sign-ahead" aria-label="4. Flywheel — {esc(by_key['ahead']['title'])}"><use href="#g-ahead" x="24" y="694" width="112" height="112"/></a>
      {right_block('ahead', 4, 710)}

      <!-- 5 drive shaft -->
      <rect class="e-fill" x="68" y="820" width="24" height="174"/>
      <path class="e-solid" d="M62 992h36l-18 20z"/>
      {halo(908, 65, 'finished')}
      <a href="#sign-finished" aria-label="5. Drive shaft — {esc(by_key['finished']['title'])}"><use href="#g-finished" x="24" y="852" width="112" height="112"/></a>
      {right_block('finished', 5, 868)}
    </svg>'''


def _readouts_html(pkg: dict[str, Any], date_range: str) -> str:
    """Build hero readout cards cleanly for 0, 1, or 2+ tools from canonical assistant_history."""
    cards: list[str] = []
    if date_range:
        cards.append(
            f'<div class="readout"><div class="k">History read</div>'
            f'<div class="v">{esc(date_range)}</div></div>'
        )
    split = pkg.get('assistant_history') or {}
    known_order = [('claude', 'Claude Code'), ('codex', 'Codex'), ('antigravity', 'Antigravity'), ('gemini', 'Gemini CLI'), ('kimi', 'Kimi Code')]
    seen = set()
    entries = []
    for key, label in known_order:
        if key in split:
            entries.append((label, split[key]))
            seen.add(key)
    for key, row in split.items():
        if key not in seen and isinstance(row, dict):
            entries.append((key.replace('_', ' ').title(), row))

    for name, row in entries:
        n = row.get('sessions', 0)
        m = row.get('person_messages', 0)
        status = row.get('status')
        if not n:
            continue
        sess_label = f'{n:,} {"session" if n == 1 else "sessions"}'
        msg_label = f'{m:,} of your messages'
        if status == 'partial':
            msg_label += ' (some history unavailable)'
        cards.append(
            f'<div class="readout"><div class="k">{esc(name)}</div>'
            f'<div class="v">{esc(sess_label)}<span>{esc(msg_label)}</span></div></div>'
        )

    if not cards:
        return ''
    cls = 'readouts'
    if len(cards) == 1:
        cls += ' readouts-1'
    elif len(cards) == 2:
        cls += ' readouts-2'
    return f'<div class="{cls}" aria-label="History read">{"".join(cards)}</div>'


def _reading_cards_html(signs_data: list[dict[str, Any]], lead: str | None, show_ratings: bool) -> str:
    """Render the five reading cards below the engine in sign order 1-5."""
    items: list[str] = []
    for s in signs_data:
        key = s['key']
        flagged = key == lead
        cls = 'r flag' if flagged else 'r'
        part_upper = PARTS[key][0]
        kind_bits: list[str] = []
        if show_ratings and s['self_text']:
            kind_bits.append(f'<span>You {esc(s["self_text"])}</span>')
        reading = s['reading']
        if s['kind'] == 'point':
            reading = ('Partly measured ' if s['partial'] else 'Measured ') + reading
        kind_bits.append(f'<span>{esc(reading)}</span>')
        if s['badge']:
            kind_bits.append(f'<span class="tag">{esc(s["badge"])}</span>')
        if flagged:
            kind_bits.append('<span class="pill">Look here first</span>')
        note_html = f'<em>{esc(s["sparse_note"])}</em>' if s['sparse_note'] else ''
        items.append(
            f'      <li class="{cls}" id="sign-{key}" data-history="{esc(s["kind"])}">\n'
            f'        <div class="r-top"><b>{s["number"]}</b><span>{esc(part_upper)}</span></div>\n'
            f'        <h3>{esc(s["title"])}</h3>\n'
            f'        <p class="sub">{esc(s["description"])}</p>\n'
            f'        <p class="kind">{"".join(kind_bits)}</p>\n'
            f'        <p class="count">{esc(s["caption"])}{note_html}</p>\n'
            f'      </li>'
        )
    return '\n'.join(items)


CSS = """
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font);font-size:var(--type-1);line-height:var(--leading-body)}
h1,h2,h3,p,ul,ol,blockquote{margin:0}
ul,ol{padding:0;list-style:none}
a{color:var(--jade)}
a:hover{color:var(--jade-deep)}
:is(a,button,blockquote):focus-visible{outline:2px solid var(--jade);outline-offset:3px}
svg{display:block}
.wrap{max-width:var(--container);margin:0 auto;padding:0 var(--gutter)}
.band{padding:var(--space-5) 0}
.eyebrow{font-size:var(--type-0);font-weight:var(--weight-display);letter-spacing:var(--tracking-eyebrow);text-transform:uppercase;line-height:1.4}
h1{font-size:clamp(2rem,3.1vw,2.625rem);line-height:var(--leading-display);letter-spacing:var(--tracking-display);font-weight:var(--weight-display);color:var(--ink)}
h2{font-size:clamp(1.75rem,3vw,2.25rem);line-height:var(--leading-heading);letter-spacing:var(--tracking-heading);font-weight:var(--weight-display);color:var(--ink)}
h3{font-size:var(--type-1);line-height:1.3;font-weight:var(--weight-display);color:var(--ink)}
.small{font-size:var(--type-0);line-height:1.5}
.btn{display:inline-block;font:inherit;font-weight:var(--weight-display);font-size:var(--type-1);line-height:1.2;padding:14px 24px;border-radius:var(--radius);border:2px solid transparent;text-decoration:none;cursor:pointer;text-align:center;transition:background var(--motion-fast) var(--easing)}
.btn-jade{background:var(--jade);color:var(--text-on-dark);border-color:var(--jade)}
.btn-jade:hover{background:var(--jade-deep);border-color:var(--jade-deep);color:var(--text-on-dark)}

/* top bar */
.top{background:var(--surface);border-bottom:1px solid var(--line)}
.top .wrap{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);padding-top:12px;padding-bottom:12px}
.logo{display:block;width:150px;height:auto}
.top-id{display:flex;align-items:center;gap:12px;color:var(--text-secondary)}
.mech{width:42px;height:42px;flex:none;display:block}
.mech .a{fill:var(--amber)}
.mech .w{fill:none;stroke:var(--ink);stroke-width:8;stroke-linecap:round}

/* hero */
.hero{padding:var(--space-3) 0 var(--space-3)}
.hero-head{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:var(--space-3);align-items:end}
.hero-head.no-readouts{grid-template-columns:minmax(0,1fr)}
.chapters{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-3);margin-bottom:var(--space-2)}
.chapter{display:flex;align-items:center;gap:10px;color:var(--text-secondary)}
.chapter b{display:inline-grid;place-items:center;width:32px;height:32px;border-radius:50%;border:1.5px solid var(--text-secondary);font-size:var(--type-0);font-weight:var(--weight-display);letter-spacing:0}
.chapter.on{color:var(--jade-deep)}
.chapter.on b{background:var(--jade);color:var(--surface);border-color:var(--jade)}
.hero .lede{margin-top:var(--space-1);max-width:52ch;color:var(--text)}
.hero .lede b{font-weight:var(--weight-display);color:var(--ink)}
.hero .lede a.hero-jump{color:var(--ink);font-weight:var(--weight-display);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--ink) 40%,transparent);text-underline-offset:3px;text-decoration-thickness:1.5px}
.hero .lede a.hero-jump:hover{color:var(--jade-deep);text-decoration-color:var(--jade-deep)}
.readouts{display:grid;grid-template-columns:minmax(0,1.55fr) repeat(2,minmax(0,1fr));gap:var(--space-1)}
.readouts-1{grid-template-columns:minmax(0,1fr);max-width:280px;justify-self:end}
.readouts-2{grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)}
.readout{border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);padding:9px 12px}
.readout .k{font-size:var(--type-0);color:var(--text-secondary);line-height:1.3}
.readout .v{font-size:1rem;font-weight:var(--weight-display);line-height:1.35;font-variant-numeric:tabular-nums;color:var(--ink)}
.readout .v span{display:block;font-weight:var(--weight-body);font-size:var(--type-0);color:var(--text)}

/* engine panel */
.bay{margin-top:var(--space-2);background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:20px var(--space-4) var(--space-4)}
.bay-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:var(--space-2) var(--space-4)}
.bay-head .eyebrow{color:var(--jade-deep);margin-bottom:2px}
.bay-head h2{font-size:var(--type-3)}
.bay-head .intro{max-width:58ch;color:var(--text)}
.engine{width:100%;height:auto;margin-top:var(--space-2)}
.engine-tall{display:none}
.engine a{cursor:pointer}
.engine a:focus-visible{outline:2px solid var(--jade);outline-offset:2px}
.e-line{fill:none;stroke:var(--jade-deep);stroke-width:2.4;stroke-linejoin:round;stroke-linecap:round}
.e-fill{fill:var(--surface);stroke:var(--jade-deep);stroke-width:2.4;stroke-linejoin:round}
.e-block{fill:var(--bg);stroke:var(--jade-deep);stroke-width:2.4;stroke-linejoin:round}
.e-soft{fill:var(--jade-tint);stroke:var(--jade-deep);stroke-width:2.4;stroke-linejoin:round}
.e-thin{fill:none;stroke:var(--jade-deep);stroke-width:1.5;stroke-linecap:round}
.e-belt{fill:none;stroke:var(--jade-deep);stroke-width:7;stroke-linejoin:round;stroke-dasharray:3 4}
.e-belt-in{fill:none;stroke:var(--jade-deep);stroke-width:1.6;stroke-linejoin:round}
.e-teeth{fill:var(--surface);stroke:var(--jade-deep);stroke-width:8;stroke-dasharray:6 6}
.e-solid{fill:var(--jade-deep)}
.e-dash{fill:none;stroke:var(--text-secondary);stroke-width:1.8;stroke-dasharray:5 5;stroke-linecap:round}
.e-ai-frame{fill:var(--surface);stroke:var(--jade);stroke-width:2.6;stroke-dasharray:7 6}
.e-ai{fill:var(--jade)}
.e-human{fill:var(--amber)}
.e-wheel{fill:none;stroke:var(--ink);stroke-width:3;stroke-linecap:round}
.e-halo{fill:var(--amber-tint);stroke:var(--amber);stroke-width:3}
.e-pin{fill:var(--ink)}
.e-pin-t{fill:var(--text-on-dark);font-family:var(--font);font-size:15px;font-weight:800;text-anchor:middle;dominant-baseline:central}
.e-part{fill:var(--jade-deep);font-family:var(--font);font-size:13px;font-weight:800;letter-spacing:0.12em;text-anchor:middle}
.e-name{fill:var(--ink);font-family:var(--font);font-size:19px;font-weight:800;text-anchor:middle;letter-spacing:-0.01em}
.e-who{fill:var(--ink);font-family:var(--font);font-size:16px;font-weight:800}
.e-kind{fill:var(--text);font-family:var(--font);font-size:14px;font-weight:400}
.e-flag{fill:var(--amber);stroke:var(--ink);stroke-width:1.2}
.e-flag-t{fill:var(--ink);font-family:var(--font);font-size:13.5px;font-weight:800;text-anchor:middle;dominant-baseline:central}
.engine-tall .e-part,.engine-tall .e-name{text-anchor:start}
.engine-tall .e-name{font-size:18px}

/* dial */
.bezel{fill:var(--jade-tint);stroke:var(--jade-deep);stroke-width:2}
.bezel-flag{fill:var(--amber);stroke:var(--ink);stroke-width:2}
.face{fill:var(--surface);stroke:var(--jade-deep);stroke-width:1.2}
.face-flag{fill:var(--surface);stroke:var(--ink);stroke-width:1.2}
.track{fill:none;stroke:var(--line);stroke-width:6;stroke-linecap:round}
.tick{stroke:var(--ink);stroke-width:2.4;stroke-linecap:round}
.tick.minor{stroke:var(--text-secondary);stroke-width:1.4}
.num{fill:var(--ink);font-family:var(--font);font-size:19px;font-weight:800;text-anchor:middle;dominant-baseline:central}
.needle{fill:var(--jade)}
.needle-flag{fill:var(--ink);stroke:var(--ink);stroke-width:1.4;stroke-linejoin:round}
.needle-hollow{fill:var(--surface);stroke:var(--jade);stroke-width:2.4;stroke-linejoin:round}
.needle-hollow-flag{fill:var(--surface);stroke:var(--ink);stroke-width:2.4;stroke-linejoin:round}
.mark{fill:var(--jade)}
.mark-flag{fill:var(--amber);stroke:var(--ink);stroke-width:1.6}
.mark-hollow{fill:var(--surface);stroke:var(--jade);stroke-width:2.4}
.mark-hollow-flag{fill:var(--surface);stroke:var(--ink);stroke-width:2.4}
.mark-observed{fill:var(--surface);stroke:var(--jade-deep);stroke-width:2.6}
.square{fill:var(--amber);stroke:var(--ink);stroke-width:1.6}
.plumb{stroke:var(--ink);stroke-width:1.6}
.drop{fill:none;stroke:var(--ink);stroke-width:2.2;opacity:0.45}
.hub{fill:var(--ink)}
.hub-open{fill:var(--surface);stroke:var(--jade);stroke-width:2.4}
.rangeband{fill:none;stroke:var(--jade);stroke-width:12}
.rangecap{stroke:var(--jade-deep);stroke-width:3;stroke-linecap:round}
.read{fill:var(--ink);font-family:var(--font);font-size:31px;font-weight:800;text-anchor:middle;letter-spacing:-0.02em}
.read-range{font-size:25px}
.read-text{font-size:19px}

/* key + readings */
.key{display:flex;flex-wrap:wrap;gap:6px var(--space-3);margin-top:var(--space-2);padding-top:var(--space-2);border-top:1px solid var(--line);color:var(--text)}
.key li{display:flex;align-items:center;gap:8px}
.key svg{flex:none}
.readings{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--space-2);margin-top:var(--space-3)}
.r{border:1px solid var(--line);border-radius:12px;background:var(--bg);padding:var(--space-2);scroll-margin-top:var(--space-2)}
.r.flag{border:2px solid var(--amber);background:var(--amber-tint);padding:15px}
.r:target{box-shadow:0 0 0 3px var(--jade)}
.r-top{display:flex;align-items:center;gap:8px;margin-bottom:var(--space-1)}
.r-top b{display:grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--ink);color:var(--text-on-dark);font-size:var(--type-0);font-weight:var(--weight-display);flex:none}
.r-top span{font-size:0.75rem;font-weight:var(--weight-display);letter-spacing:var(--tracking-eyebrow);text-transform:uppercase;color:var(--jade-deep);line-height:1.3}
.r .sub{font-size:var(--type-0);line-height:1.4;color:var(--text-secondary);margin-top:2px}
.r.flag .sub{color:var(--text)}
.r .kind{display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px;margin-top:var(--space-1);font-size:var(--type-0);font-weight:var(--weight-display);line-height:1.3;color:var(--ink)}
.r,.r .kind>span{min-width:0;overflow-wrap:anywhere}
.r .kind .pill{background:var(--amber);border:1px solid var(--ink);border-radius:999px;padding:2px 10px;font-size:0.8125rem;color:var(--ink)}
.r .kind .tag{background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:2px 8px;font-size:0.8125rem;color:var(--ink)}
.r .count{margin-top:var(--space-1);padding-top:var(--space-1);border-top:1px solid var(--line);font-size:var(--type-0);line-height:1.5;color:var(--text)}
.r.flag .count{border-top-color:color-mix(in srgb,var(--ink) 22%,transparent)}
.r .count em{display:block;font-style:normal;color:var(--text-secondary);margin-top:4px}
.bay-foot{margin-top:var(--space-3);color:var(--text-secondary);max-width:90ch}

/* win-back / overnight tip */
.winback-band{padding:0 0 var(--space-4)}
.winback section{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:var(--space-4);color:var(--ink)}
.winback section.value{border-left:4px solid var(--jade)}
.winback h2{font-size:var(--type-2);letter-spacing:-0.01em;color:var(--jade-deep)}
.winback .big{margin-top:var(--space-2);font-size:clamp(1.75rem,3.6vw,2.75rem);line-height:1.15;letter-spacing:var(--tracking-heading);font-weight:var(--weight-display);color:var(--jade-deep);font-variant-numeric:tabular-nums}
.winback ul{max-width:72ch;margin-top:var(--space-2);padding-left:20px;list-style:disc;color:var(--text)}
.winback li::marker{color:var(--jade)}
.winback li+li{margin-top:var(--space-1)}
.winback .note{margin-top:var(--space-2);padding-top:var(--space-2);border-top:1px solid var(--line);background:transparent;font-size:var(--type-0);color:var(--text-secondary)}
.winback .night-tip p{max-width:74ch;margin-top:var(--space-1);color:var(--text)}

/* mechanic's note */
.mechanic-note{background:var(--amber-tint);color:var(--ink)}
.mechanic-note .wrap{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.1fr);gap:var(--space-5);align-items:start}
.note-tag{font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;font-style:italic;font-size:var(--type-1);line-height:1.4;margin-bottom:var(--space-2)}
.mechanic-note h2{max-width:17ch}
.mechanic-note .sys{margin-top:var(--space-2);color:var(--text)}
.slip{background:var(--surface);border-radius:var(--radius);padding:var(--space-3);border:1px solid color-mix(in srgb,var(--ink) 18%,transparent);border-top:6px solid var(--jade-deep)}
.slip .k{font-weight:var(--weight-display);color:var(--ink);margin-bottom:var(--space-1)}
.slip .rule{margin:0 0 var(--space-2);padding:var(--space-2);white-space:pre-wrap;font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;font-size:1rem;line-height:1.55;color:var(--ink);background:var(--bg);border:1.5px dashed var(--text-secondary);border-radius:var(--radius)}
.slip-actions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2)}
#copy-status{font-size:var(--type-0);font-weight:var(--weight-heading);color:var(--jade-deep)}

/* chapter 02 + call */
.after{display:grid;gap:var(--space-3)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:var(--space-4)}
.next{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--space-5);align-items:center;background:var(--jade-tint);border-color:var(--jade)}
.next .eyebrow{color:var(--jade-deep);margin-bottom:var(--space-1)}
.next p{margin-top:var(--space-2);max-width:46ch;color:var(--ink)}
.next p.lead{font-weight:var(--weight-display)}
.next .unlock-list{margin:var(--space-2) 0 0;padding:0 0 0 18px;max-width:46ch;color:var(--ink);font-size:var(--type-0);line-height:1.5}
.next .unlock-list li{margin-top:var(--space-1)}
.next .unlock-list b{color:var(--jade-deep);font-weight:var(--weight-display)}
.consent{border:1.5px solid var(--jade-deep);border-radius:var(--radius);background:var(--surface);padding:var(--space-2);font-size:1rem;line-height:1.5;color:var(--ink);margin:0 0 var(--space-2)!important;max-width:none!important}
.next p.upload-hint{margin:0 0 var(--space-1);max-width:none;font-size:var(--type-0);line-height:1.45;color:var(--ink)}
.next .upload-preview{margin:0 0 var(--space-2);padding:10px 12px;border:1px dashed color-mix(in srgb,var(--jade-deep) 40%,transparent);border-radius:var(--radius);background:color-mix(in srgb,var(--surface) 78%,var(--jade-tint));font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;font-size:0.8125rem;line-height:1.45;color:var(--text);overflow-wrap:anywhere}
.next .cta2{display:block;width:100%;font:inherit;font-weight:var(--weight-display);font-size:var(--type-1);line-height:1.2;padding:14px 24px;border-radius:var(--radius);border:2px solid var(--jade);background:var(--jade);color:var(--text-on-dark);text-decoration:none;text-align:center;cursor:pointer;transition:background var(--motion-fast) var(--easing)}
.next .cta2:hover:not(:disabled){background:var(--jade-deep);border-color:var(--jade-deep);color:var(--text-on-dark)}
.next .cta2:disabled{opacity:0.72;cursor:not-allowed}
.next #detail-copy-status{margin:var(--space-2) 0 0;max-width:none;font-size:var(--type-0)!important;line-height:1.45;font-weight:var(--weight-heading);color:var(--jade-deep)}
.next #detail-copy-status:empty{display:none}
.next #detail-phrase[hidden]{display:none}
.next textarea{width:100%;max-width:100%;box-sizing:border-box;margin-top:var(--space-1);padding:10px 12px;border:1.5px solid var(--jade-deep);border-radius:var(--radius);background:var(--surface);color:var(--ink);font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;font-size:0.8125rem;line-height:1.45;resize:vertical}
.next a:not(.cta2){display:inline-block;margin-top:var(--space-2);color:var(--jade-deep);font-weight:var(--weight-display);font-size:1rem}
.call{display:grid;grid-template-columns:minmax(0,1.4fr) auto;gap:var(--space-4);align-items:center}
.call h2{font-size:var(--type-2);letter-spacing:-0.01em}
.call p{margin-top:var(--space-1);max-width:60ch}
.method{color:var(--text-secondary)}
.foot{border-top:1px solid var(--line);padding:var(--space-3) 0 var(--space-5);background:var(--surface)}
.foot .wrap{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2);color:var(--text-secondary)}
.foot .logo{width:120px}

@media (max-width:1024px){
  .hero-head,.mechanic-note .wrap,.next{grid-template-columns:minmax(0,1fr);gap:var(--space-3)}
  .readouts-1{justify-self:start}
  .readings{grid-template-columns:repeat(2,minmax(0,1fr))}
  .call{grid-template-columns:minmax(0,1fr)}
}
@media (max-width:1000px){
  .engine-wide{display:none}
  .engine-tall{display:block;max-width:420px;margin-left:auto;margin-right:auto}
}
@media (max-width:640px){
  .wrap{padding:0 var(--space-2)}
  .band{padding:var(--space-4) 0}
  .hero{padding:var(--space-3) 0 var(--space-3)}
  .logo{width:110px}
  .mech{width:36px;height:36px}
  .top-id .eyebrow{font-size:0.6875rem;letter-spacing:0.08em;max-width:20ch;text-align:right;line-height:1.3}
  .top-id{gap:8px}
  .readouts{grid-template-columns:repeat(2,minmax(0,1fr))}
  .readouts-1{grid-template-columns:minmax(0,1fr);max-width:none}
  .readouts:not(.readouts-1):not(.readouts-2) .readout:first-child{grid-column:1 / -1}
  .bay{padding:var(--space-2) 12px var(--space-3);border-radius:12px}
  .readings{grid-template-columns:minmax(0,1fr);gap:var(--space-1)}
  .r{padding:12px}
  .r.flag{padding:11px}
  .winback section,.card{padding:var(--space-3)}
  .call .btn{width:100%}
}
@media print{
  body{background:var(--surface);-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .engine-wide{display:block!important}
  .engine-tall{display:none!important}
  .bay,.r,.winback section,.mechanic-note,.next,.call{break-inside:avoid}
}
"""


def _render_with_mods(
    pkg: dict[str, Any],
    *,
    share_bytes=None,
    example: bool = False,
    report,
    au_report,
    au_signs,
    au_run,
    au_share,
    asset_dir: Path,
) -> str:
    """Render the light-toned creative engine short report using loaded canonical modules."""
    # share_bytes is accepted for the common renderer interface, never embedded.
    _ = share_bytes

    local = pkg.get('au_signs') or {}
    result = local.get('canonical') or {}
    run = local.get('run') or {}
    v2 = 'ateam_v2_dials' in pkg
    quality = run.get('quality', pkg.get('quality'))
    incomplete = bool(pkg.get('scan_reasons'))
    if v2:
        readings = au_report.v2_readings(pkg)
        lead = au_report.v2_priority(pkg, readings)
        rule_title, rule_text = au_report.V2_RULES[lead or 'shows_its_work']
        kicker = ''
        headline = f'Focus on {au_report.V2_DIALS[lead]}.' if lead else ''
    else:
        rows = au_report.presentation_rows(pkg)
        ratings = (
            dict(zip(au_report.KEYS, ((local.get('self_ratings') or {}).get(title) for title in au_signs.SIGNS)))
            if au_run.ASK_SELF_RATINGS
            else dict.fromkeys(au_report.KEYS)
        )
        confident = au_report.priority_ready(pkg)
        rows['talks'] = au_report._performance_row(pkg)
        ratings['talks'] = None
        sample_context = au_report._sample_context(pkg)
        lead, kicker, headline = au_report._lead(rows, ratings, confident, names=au_signs.REPORT_SIGN_NAMES,
                                                capped=sample_context[0])
        chosen = lead or au_report.DEFAULT
        rule_title, rule_text, _ = au_report.RULES[chosen]
        rule_text = au_report.priority_rule(pkg, chosen, rule_text)
    paste, prompt = report.standing_prompt(pkg, rule_text, example=example)

    date_range = ''
    if run.get('end_date'):
        date_range = (
            report.short_window(run['start_date'], run['end_date'])
            if run.get('start_date')
            else f'{run["days"]} days ending {run["end_date"]}'
            if run.get('days')
            else f'Ending {run["end_date"]}'
        )
    if date_range and run.get('window_mode') == 'fallback':
        date_range += ' (wider window)'

    labels = {
        'provisional': 'Message labels are provisional. ',
        'incomplete': 'Message labels are incomplete. ',
    }
    limits = labels.get(quality, '') + 'Estimates are rough.'
    trace = result.get('trace_coverage', {})
    dropped = trace.get('dropped_lines', 0)
    if dropped:
        limits += (
            ' 1 unreadable log line was skipped.'
            if dropped == 1
            else f' {dropped:,} unreadable log lines were skipped.'
        )
    limits += au_report.skipped_note(pkg)
    limits += au_report.trace_note(pkg, trace.get('unreadable_tasks', 0))

    method_rows = []
    signs_data = []
    if not v2:
        meta_by_key = dict(zip(au_report.KEYS, zip(au_signs.REPORT_SIGN_NAMES, au_signs.REPORT_SIGN_DESCRIPTIONS)))
        for i, k in enumerate(FLOW_ORDER, 1):
            title, desc = meta_by_key[k]
            card_html, method_row = au_report._row(
                k, i, title, desc, rows[k], ratings[k], result, confident,
                show_ratings=au_run.ASK_SELF_RATINGS and k != 'talks', flagged=(k == lead), sample_context=sample_context,
            )
            method_rows.append(method_row)
            info = _extract_sign_fields(card_html, rows[k])
            has_self_mark = info['measured'] and au_report._rating(ratings[k])
            info.update(
                key=k,
                number=i,
                title=title,
                description=desc,
                row=rows[k],
                rating=ratings[k],
                uncertain=False,
                has_self_mark=has_self_mark,
            )
            signs_data.append(info)

        sparse_footer = ''
        if not sample_context[0] and any(
                row['kind'] == 'range' and row.get('reason') == 'sparse' for row in rows.values()):
            counts = pkg.get('counts') or {}
            sessions = run.get('sessions', counts.get('sessions', 0))
            days = run.get('active_days', counts.get('active_days', 0))
            if sessions is not None and days is not None and (sessions < 20 or days < 7):
                sparse_footer = (
                    f'    <p class="bay-foot small">Found {sessions:,} {au_report._noun(sessions, "session")} on '
                    f'{days:,} active {au_report._noun(days, "day")} on this computer. Run the Checkup on '
                    'the computer where you do most of your AI work, or point CODEX_HOME or '
                    'CLAUDE_CONFIG_DIR at that history.</p>\n'
                )

    disclosure = 'Nothing is sent until you ask your AI assistant to send it: counts, dates, tool versions, setup details.'
    private = 'No project names, message text or ratings.' if au_run.ASK_SELF_RATINGS else 'No project names or message text.'
    if au_share.SHARE_EXTENDED:
        disclosure = (
            'Nothing is sent until you see what the file holds and say yes: counts, dates, tool versions '
            'and setup details, without skill, MCP server and plugin names. ' + 'We keep a few basic facts about this computer and your AI assistant — the operating system and its version, the chip type, which assistant you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.'
        )
        private = (
            'No message text, file contents or ratings.'
            if au_run.ASK_SELF_RATINGS
            else 'No message text or file contents.'
        )
        private += ' Credentials and secrets are never sent. Screening redacts email addresses and file paths before upload.'

    fonts_path = asset_dir / 'report-fonts.css'
    fonts_css = fonts_path.read_text(encoding='utf-8') if fonts_path.is_file() else ''
    logo_b64 = b64encode((asset_dir / '8hats-lab-primary.svg').read_bytes()).decode('ascii')
    logo_src = f'data:image/svg+xml;base64,{logo_b64}'

    symbols = ''
    lead_title = au_report.V2_DIALS[lead] if v2 and lead else None
    if not v2:
        symbols = '\n'.join(
            _dial_symbol(
                s['key'],
                s['row'],
                s,
                s['key'] == lead,
                au_report,
                rating=s['rating'],
                uncertain=s['uncertain'],
            )
            for s in signs_data
        )
        lead_title = meta_by_key[lead][0] if lead else None
    readouts = _readouts_html(pkg, date_range)
    if v2:
        lamps = au_report.lamp_panel_html(au_report.V2_DIALS,
                                        {key: au_report.V2_TONES[row['color']] for key, row in readings.items()}, lead)
        readouts = f'<div>{readouts}{lamps}</div>'
    hero_cls = 'hero-head' if readouts else 'hero-head no-readouts'
    hero_headline_html = _format_hero_headline(headline, lead, lead_title)
    hero_kicker = f'<b>{esc(kicker)}</b> · ' if kicker else ''
    measured_intro = (
        ('Five dials from the AI history read on this computer. ' if v2 else
         f'{au_report.history_scope({} if example else pkg)} Each part of the engine carries one sign. ')
        + f'1 · More problems &nbsp; 5 · Fewer. {esc(limits)}'
    )
    note_heading = f'{"Optional rule · " if not lead else ""}{esc(rule_title)}'
    note_sys = (
        'Chosen automatically from the counts in this Checkup.'
        if lead
        else 'An optional rule for a future run.'
    )

    value_pkg = dict(pkg)
    if not isinstance(value_pkg.get('measures'), dict):
        value_pkg['measures'] = {}
    winback_html = au_report._winback_html(value_pkg)

    detail_pkg = dict(pkg)
    valid_results_url = _safe_results_url(detail_pkg.get('_results_url'))
    if valid_results_url:
        detail_pkg['_results_url'] = valid_results_url
    else:
        detail_pkg.pop('_results_url', None)

    valid_handoff = _valid_handoff_paths(detail_pkg.get('_handoff_paths'))
    if valid_handoff is not None:
        detail_pkg['_handoff_paths'] = valid_handoff
    else:
        detail_pkg.pop('_handoff_paths', None)

    if valid_results_url or (not example and detail_pkg.get('_upload_status') in ('confirmed-in-reports', 'unverified-receipt')):
        upload_guide_html = ''
    elif valid_handoff is not None:
        upload_guide_html = f'<p class="upload-hint">{esc(report.DETAIL_BEFORE)}</p>'
    else:
        example_prompt = report.DETAIL_REQUEST.format(
            '<your Checkup folder>',
            '<your work folder>',
            '<your results folder>',
        )
        upload_guide_html = (
            '<p class="upload-hint">'
            'In your own Checkup, clicking “Get detailed report” shows this prompt; copy it, or use Copy, and paste it into your AI assistant '
            '(disabled in this example):'
            '</p>'
            f'<div class="upload-preview">{esc(example_prompt)}</div>'
        )
    detail_html = report.detail_control(detail_pkg, example=example, shared_copy=True)

    self_rating_key = (
        '      <li><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">'
        '<rect x="3" y="3" width="10" height="10" rx="1.5" fill="var(--amber)" stroke="var(--ink)" stroke-width="1.5"/>'
        '</svg>Amber square: your own rating</li>\n'
        if any(s['has_self_mark'] for s in signs_data)
        else ''
    )
    top_eyebrow = f'8Hats AI Executive Checkup{" · Example" if example else ""}'
    foot_label = '8Hats AI Executive Checkup · Example report with example data' if example else '8Hats AI Executive Checkup'

    teaser_lead = (
        'Your server-side detailed report includes:'
        if valid_results_url
        else 'Upload to unlock your full server-side report (free account):'
    )
    service_record = f'''
  <div class="card next" aria-labelledby="next">
    <div>
      <p class="eyebrow">Next · chapter 02</p>
      <h2 id="next">Open your service record</h2>
      <p class="lead">{teaser_lead}</p>
      <ul class="unlock-list">
        <li><b>Private group comparison</b> — how you compare with founders, owners and executives in your role, as group figures only; nothing is shown to others.</li>
        <li><b>Technical vs non-technical split</b> — where your AI hours go across engineering vs business work.</li>
        <li><b>Day-by-day &amp; month-by-month trends</b> — track autonomy, rework, and saved hours over time.</li>
      </ul>
    </div>
    <div>
      <p class="consent">{esc(disclosure)} {esc(private)}</p>
      {upload_guide_html}
      {detail_html}
    </div>
  </div>

'''
    action_html = '' if incomplete and not lead else f'''<section class="winback-band"><div class="wrap">
  <div class="winback">{winback_html}</div>
</div></section>

<section class="band mechanic-note" aria-labelledby="action"><div class="wrap">
  <div>
    <p class="note-tag">Mechanic’s note · try this now</p>
    <h2 id="action">{note_heading}</h2>
    <p class="sys small">{esc(note_sys)}</p>
  </div>
  <div class="slip">
    <p class="k">{esc(paste)}</p>
    <blockquote class="rule" id="rule-text" tabindex="-1">{esc(prompt)}</blockquote>
    <div class="slip-actions"><button class="btn btn-jade" type="button" id="copy-rule">Copy prompt</button><span id="copy-status" role="status"></span></div>
    {au_report.COPY_FIELD}
  </div>
</div></section>

'''
    if v2:
        svg_library = ''
        dial_bay = f'''  <div class="bay" aria-labelledby="five">
    <h2 id="five">Five dials</h2>
    <p class="intro small">{measured_intro}</p>
    {au_report.scales_html(v2=True)}
    {au_report.v2_cards_html(pkg, readings, lead)}
    {au_report.v2_rework_html(pkg)}
  </div>'''
    else:
        svg_library = f'''<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">
  <symbol id="scale" viewBox="0 0 200 200">
    <path class="track" d="{au_report.ARC}"/>
    <g class="tick">
      <line x1="100" y1="15" x2="100" y2="26" transform="rotate(-135 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="26" transform="rotate(-67.5 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="26"/>
      <line x1="100" y1="15" x2="100" y2="26" transform="rotate(67.5 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="26" transform="rotate(135 100 100)"/>
    </g>
    <g class="tick minor">
      <line x1="100" y1="15" x2="100" y2="21" transform="rotate(-101.25 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="21" transform="rotate(-33.75 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="21" transform="rotate(33.75 100 100)"/>
      <line x1="100" y1="15" x2="100" y2="21" transform="rotate(101.25 100 100)"/>
    </g>
    <text class="num" x="63.2" y="136.8">1</text>
    <text class="num" x="52" y="80.1">2</text>
    <text class="num" x="100" y="48">3</text>
    <text class="num" x="148" y="80.1">4</text>
    <text class="num" x="136.8" y="136.8">5</text>
  </symbol>
{symbols}
</svg>
'''
        dial_bay = f'''  <div class="bay" aria-labelledby="five">
    <div class="bay-head">
      <div>
        <p class="eyebrow">Checkup results</p>
        <h2 id="five">Five signs, one engine</h2>
      </div>
      <p class="intro small">{measured_intro}</p>
    </div>

{_wide_engine_svg(signs_data, lead)}

{_tall_engine_svg(signs_data, lead)}

    <ul class="key small">
{self_rating_key}      <li><svg width="30" height="14" viewBox="0 0 30 14" aria-hidden="true"><path d="M1 7L20 4.5 20 9.5Z" fill="var(--jade)"/><circle cx="26" cy="7" r="3" fill="var(--jade)"/></svg>Needle and dot: measured estimate</li>
      <li><svg width="30" height="14" viewBox="0 0 30 14" aria-hidden="true"><path d="M2 12A16 16 0 0 1 28 12" fill="none" stroke="var(--jade)" stroke-width="5"/></svg>Band: range, no single estimate</li>
      <li><svg width="30" height="14" viewBox="0 0 30 14" aria-hidden="true"><path d="M2 7L20 4.5 20 9.5Z" fill="var(--surface)" stroke="var(--jade)" stroke-width="1.6" stroke-linejoin="round"/><circle cx="26" cy="7" r="2.6" fill="var(--surface)" stroke="var(--jade)" stroke-width="1.6"/></svg>Outline: partly measured</li>
      <li><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="var(--amber)" stroke="var(--ink)" stroke-width="1.2"/></svg>Amber rim: the part to look at first. A pointer, not an alarm.</li>
    </ul>

    <ol class="readings">
{_reading_cards_html(signs_data, lead, au_run.ASK_SELF_RATINGS)}
    </ol>
{sparse_footer}  </div>'''
    copy_meta = (f'<meta name="diagnostic-report-copy" content="{au_report.LOCAL_REPORT_COPY_REV}">\n'
                 if v2 else '')
    method_disclosure = (f'    <details>{au_report._disclosure("method", "report-method", "".join(method_rows))}</details>'
                         if method_rows else '')
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
{copy_meta}<meta name="design-system" content="8hats/design-system@{report.DESIGN_SYSTEM_COMMIT}">
<title>8Hats Lab · {esc(top_eyebrow)}</title>
<style>{fonts_css}{report.design_tokens()}{CSS}{au_report.SCORECARD_CSS}{au_report.DISCLOSURE_CSS}{au_report.GAUGE_CSS + au_report.LAMP_CSS + au_report.V2_CSS if v2 else ''}</style></head>
<body>

{svg_library}
<header class="top"><div class="wrap">
  <img class="logo" alt="8Hats Lab" width="150" height="20" src="{logo_src}">
  <div class="top-id">
    <span class="eyebrow">{esc(top_eyebrow)}</span>
    {au_report.MECHANIC}
  </div>
</div></header>

<main>
<section class="hero" aria-labelledby="checkup"><div class="wrap">
  <div class="{hero_cls}">
    <div>
      <ol class="chapters eyebrow">
        <li class="chapter on" aria-current="step"><b>01</b>8Hats AI Executive Checkup</li>
        <li class="chapter"><b>02</b>Your service record</li>
      </ol>
      <h1 id="checkup">{'One adjustment worth trying' if lead else 'Your 8Hats AI Executive Checkup'}</h1>
      {au_report.scan_banner(pkg)}{au_report.sample_banner(pkg)}
      {f'<p class="lede">{hero_kicker}{hero_headline_html}</p>' if (lead or not incomplete) and (hero_headline_html or not v2) else ''}
    </div>
    {readouts}
  </div>

{dial_bay}
</div></section>

<div class="wrap">{au_report.scorecard_html(pkg)}</div>
{action_html}
<section class="band"><div class="wrap after">
{service_record}{au_report.v2_benchmark_cta(pkg) if v2 else ''}
  <div class="card call">
    <div>
      <h2>{esc(report.S['call_h'])}</h2>
      <p>Get two setup changes for your AI assistants. Pick a time in the calendar. No account needed. Booking sends none of your Checkup data.</p>
    </div>
    <a class="btn btn-jade" href="{esc(report.DISCOVERY_CALL_URL)}">Book a free 15-minute call</a>
  </div>


</div></section>
</main>

<footer class="foot"><div class="wrap small">
  <img class="logo" alt="8Hats Lab" width="120" height="16" src="{logo_src}">
  <span>{esc(foot_label)}</span>
  <div class="report-footer">{au_report._manual_upload(example)}
{method_disclosure}
  </div>
</div></footer>
{au_report.COPY}</body></html>
'''


def render(pkg: dict[str, Any], share_bytes=None, example: bool = False) -> str:
    """Render the light-toned creative engine short report from a canonical diagnostic package."""
    import au_report
    import au_run
    import au_share
    import au_signs
    import report

    return _render_with_mods(
        pkg,
        share_bytes=share_bytes,
        example=example,
        report=report,
        au_report=au_report,
        au_signs=au_signs,
        au_run=au_run,
        au_share=au_share,
        asset_dir=report.HERE,
    )


def _load_producer(producer_dir: str | Path):
    """Import canonical diagnostic producer modules from producer_dir for standalone CLI runs."""
    target = Path(producer_dir).resolve()
    if not target.is_dir():
        raise FileNotFoundError(f'Producer directory not found: {target}')
    target_str = str(target)
    if target_str not in sys.path:
        sys.path.insert(0, target_str)
    elif sys.path[0] != target_str:
        sys.path.remove(target_str)
        sys.path.insert(0, target_str)
    mods = {
        name: importlib.import_module(name)
        for name in ('report', 'au_signs', 'au_share', 'au_report', 'au_run')
    }
    return target, mods


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Render the 8Hats Lab creative engine short report.')
    parser.add_argument('--in', dest='inp', required=True, help='Path to the Checkup package JSON (diagnostic-package.json)')
    parser.add_argument('--out', dest='out', required=True, help='Path to write output HTML')
    parser.add_argument('--example', action='store_true', help='Mark report as an example')
    parser.add_argument('--producer-dir', dest='producer_dir', default=None, help='Override canonical diagnose producer directory')
    args = parser.parse_args(argv)

    pkg = json.loads(Path(args.inp).read_text(encoding='utf-8'))
    if args.producer_dir:
        pdir, mods = _load_producer(args.producer_dir)
        out_html = _render_with_mods(
            pkg,
            example=args.example,
            report=mods['report'],
            au_report=mods['au_report'],
            au_signs=mods['au_signs'],
            au_run=mods['au_run'],
            au_share=mods['au_share'],
            asset_dir=pdir,
        )
    else:
        here = str(Path(__file__).resolve().parent)
        if here not in sys.path:
            sys.path.insert(0, here)
        out_html = render(pkg, example=args.example)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(out_html, encoding='utf-8')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
