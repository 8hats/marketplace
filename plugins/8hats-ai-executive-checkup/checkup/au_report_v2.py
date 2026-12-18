"""Short report (Checkup 2.1-R1): five frequency dials, Scale & autonomy, Business Outcomes, work mix,
one rule to try and setup readings. No grade, rank or comparison with other people.

au_report.render calls page when the package carries five-dial scores. Everything here is a view of that local
package. Missing readings are shown as not measured, never as zero.
"""
from base64 import b64encode
from collections import Counter
from decimal import Decimal, ROUND_HALF_UP
from html import escape as esc
from math import cos, pi, sin

import report

DETAIL_URL = 'https://app.8hats.ai/dashboard/diagnostics'
# Overnight autonomy: kept in facts for other readers; the 2.1 page shows no overnight row.
OVERNIGHT_ESTIMATE_MIN_PCT = 85
SAMPLE_REPORT_URL = 'https://app.8hats.ai/sample-report'
# Modest cross-links to 8hats.ai: plain links,
# no scripts; each carries the slot it sits in.
SITE = 'https://8hats.ai'



def site_link(url, slot, text, attrs=''):
    href = f'{url}?utm_source=checkup&amp;utm_medium=report&amp;utm_content={slot}'
    return f'<a{attrs} href="{href}" target="_blank" rel="noopener">{text}</a>'


PRIVACY = ('Uploads counts, dates and setup details (diagnostic-share.json), without skill, plugin and connector names. '
           'No message text, code or file contents. ' + 'We keep a few basic facts about this computer and your AI assistant — the operating system and its version, the chip type, which assistant you use and its version. To recognise this computer in your account, the Checkup sends a one-way code made from this computer’s system ID and your account; the ID itself never leaves the computer.')   # 7.24
MISSING = 'Not measured'

# Phosphor icons (MIT), regular weight.
_ICON = '<svg{cls} aria-hidden="true" viewBox="0 0 256 256" fill="currentColor"><path d="{d}"/></svg>'
ARROW = _ICON.format(cls=' class="arrow"', d='M221.66,133.66l-72,72a8,8,0,0,1-11.32-11.32L196.69,136H40a8,8,0,0,1,0-16H196.69L138.34,61.66a8,8,0,0,1,11.32-11.32l72,72A8,8,0,0,1,221.66,133.66Z')
COPY_ICON = _ICON.format(cls='', d='M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z')
CHECK_ICON = _ICON.format(cls='', d='M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z')
# Phosphor Regular linkedin-logo (MIT, @phosphor-icons/core 2.1.1), inline: no external fetch.
LINKEDIN_ICON = _ICON.format(cls='', d='M216,24H40A16,16,0,0,0,24,40V216a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V40A16,16,0,0,0,216,24Zm0,192H40V40H216V216ZM96,112v64a8,8,0,0,1-16,0V112a8,8,0,0,1,16,0Zm88,28v36a8,8,0,0,1-16,0V140a20,20,0,0,0-40,0v36a8,8,0,0,1-16,0V112a8,8,0,0,1,15.79-1.78A36,36,0,0,1,184,140ZM100,84A12,12,0,1,1,88,72,12,12,0,0,1,100,84Z')
SHIELD_ICON = _ICON.format(cls='', d='M208,40H48A16,16,0,0,0,32,56v56c0,52.72,25.52,84.67,46.93,102.19,23.06,18.86,46,25.26,47,25.53a8,8,0,0,0,4.2,0c1-.27,23.91-6.67,47-25.53C198.48,196.67,224,164.72,224,112V56A16,16,0,0,0,208,40Zm0,72c0,37.07-13.66,67.16-40.6,89.42A129.3,129.3,0,0,1,128,223.62a128.25,128.25,0,0,1-38.92-21.81C61.82,179.51,48,149.3,48,112l0-56,160,0ZM82.34,141.66a8,8,0,0,1,11.32-11.32L112,148.69l50.34-50.35a8,8,0,0,1,11.32,11.32l-56,56a8,8,0,0,1-11.32,0Z')

CSS = """
:root{--soft:var(--bg);--mint-soft:var(--jade-tint);--error-soft:var(--surface)}
@supports (color:color-mix(in srgb,red,blue)){:root{--soft:color-mix(in srgb,var(--bg) 65%,var(--surface));--mint-soft:color-mix(in srgb,var(--jade-tint) 45%,var(--surface));--error-soft:color-mix(in srgb,var(--error) 9%,var(--surface))}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:400 16px/24px var(--font)}
h1,h2,h3,p,dl,dd,ul{margin:0;padding:0}ul{list-style:none}
h1,h2,h3,b{color:var(--ink);font-weight:700}
h1{font-size:32px;line-height:40px;letter-spacing:-.6px;font-weight:800}
h2{font-size:20px;line-height:28px;letter-spacing:-.3px}
h3{font-size:16px;line-height:24px;letter-spacing:-.1px}
small,.small{font-size:14px;line-height:20px;color:var(--text-secondary)}
a{color:var(--jade);text-decoration:underline;text-underline-offset:3px;font-weight:700}
a:hover{color:var(--jade-deep)}
button,input{font-family:var(--font)}
:is(a,button,input):focus-visible{outline:2px solid var(--jade);outline-offset:2px}
svg{flex:none}
.js-only{display:none!important}.js .js-only{display:inline-flex!important}
.card{background:var(--surface);border:1px solid var(--line);border-radius:6px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 18px;border-radius:6px;border:1px solid var(--jade);font-size:14px;line-height:20px;font-weight:700;cursor:pointer;text-decoration:none;white-space:nowrap}
.btn svg{width:18px;height:18px}
.btn.primary{background:var(--jade);color:var(--text-on-dark)}.btn.primary:hover{background:var(--jade-deep);border-color:var(--jade-deep);color:var(--text-on-dark)}
.btn.secondary{background:var(--surface);color:var(--ink)}.btn.secondary:hover{border-color:var(--jade-deep);color:var(--jade-deep)}
.btn.big{min-height:48px;padding:0 24px;font-size:16px}
.badge,.fixpill{display:inline-flex;align-items:center;gap:6px;border-radius:3px;padding:3px 8px;font-size:14px;line-height:20px;font-weight:700;color:var(--ink);white-space:nowrap}
.badge i{width:8px;height:8px;border-radius:50%;background:var(--text-secondary)}
.badge.muted{background:var(--soft)}
.badge.strong{background:var(--mint-soft);color:var(--jade-deep)}.badge.strong i{background:var(--jade)}
.badge.room{background:var(--amber-tint)}.badge.room i{background:var(--amber)}
.badge.needs{background:var(--error-soft)}.badge.needs i{background:var(--error)}
.fixpill{background:var(--ink);color:var(--text-on-dark)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.arrow{width:16px;height:16px;vertical-align:-3px;margin-left:6px}
.hero{max-width:100%;display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.dials{display:grid;grid-template-columns:repeat(5,1fr)}
.dial{position:relative;min-width:0;display:flex;flex-direction:column;align-items:center;text-align:center;padding:24px 8px 16px}
.dial+.dial::before{content:"";position:absolute;left:0;top:0;bottom:0;width:1px;background:var(--line)}
.dial.fix::after{content:"";position:absolute;inset:0;border:2px solid var(--error);pointer-events:none}
.dial.fix:first-child::after{border-radius:6px 0 0 0}.dial.fix:last-child::after{border-radius:0 6px 0 0}
.gauge{display:block;margin-top:12px}
.gauge path{fill:none;stroke-width:10}
.g-needs{stroke:var(--error)}.g-room{stroke:var(--amber)}.g-strong{stroke:var(--jade)}.unmeasured path{stroke:var(--line)}
.g-dot{fill:var(--ink);stroke:var(--surface);stroke-width:3}
.g-num{font:800 28px var(--font);fill:var(--ink);letter-spacing:-.5px}.g-of{font:700 14px var(--font);fill:var(--text-secondary);letter-spacing:0}
.pills{display:flex;flex-direction:column;align-items:center;gap:4px;margin:8px 0}
.dial p{font-size:14px;line-height:20px;color:var(--text-secondary)}.dial p span{display:block}
.scale-note{border-top:1px solid var(--line);text-align:center;font-size:14px;line-height:20px;color:var(--text-secondary);padding:12px 16px}
.codebox{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:14px 18px;color:var(--ink);font-size:15px;line-height:23px;display:grid;gap:8px}
.mixbar{display:grid;gap:2px;height:14px;margin:14px 0}
.mixbar i{border-radius:3px}.biz{background:var(--amber)}.eng{background:var(--jade)}.other{background:var(--line)}
.mixkeys{display:grid;gap:2px}.mixkeys small{display:block;margin-left:18px}
.key{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px}
.checks{display:grid;gap:8px}.checks li{display:flex;gap:10px}.checks svg{width:18px;height:18px;margin-top:3px;color:var(--jade)}
.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.between{display:flex;justify-content:space-between;align-items:center;gap:24px}
.wrap{width:1120px;max-width:calc(100% - 48px);margin-inline:auto}
.mast{background:var(--surface);border-bottom:1px solid var(--line)}.mast .wrap{min-height:68px}
.logo{display:block;height:auto;margin-right:10px}
.by{display:flex;align-items:center;gap:8px;font-size:14px;line-height:20px;color:var(--text-secondary)}.by img{display:block;height:16px;width:auto}
.local{border:1px solid var(--line);border-radius:3px;padding:3px 10px;font-size:14px;line-height:20px;color:var(--text)}
.trust{display:flex;align-items:center;gap:8px;font-size:14px;line-height:20px;color:var(--text)}.trust svg{width:20px;height:20px;color:var(--jade)}
main{display:grid;grid-template-columns:minmax(0,1fr);gap:24px;padding:32px 0 40px}
main>*{min-width:0}
.head p{margin-top:4px}.head p[role=status]{margin-top:12px;padding:10px 14px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--ink)}
.head>a{font-size:14px;line-height:20px;white-space:nowrap}
.pad{padding:24px}
.fixcard .name{margin-top:12px}.num{font-weight:800;color:var(--ink)}
.lead{font-size:18px;line-height:26px;color:var(--ink);margin:10px 0 14px}
.act{margin-top:16px}
.copy{display:flex;align-items:center;gap:12px}
.field{display:block;width:100%;margin-top:12px;padding:10px 14px;border:1px solid var(--line);border-radius:6px;background:var(--soft);color:var(--ink);font:400 14px/20px var(--font)}.field[hidden]{display:none}
.later{margin-top:8px}.detail-request{margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}.detail-request>summary{cursor:pointer;font-weight:700;color:var(--ink)}.detail-request>summary+*{margin-top:12px}.detail-request .row{margin-top:12px}.btn[hidden]{display:none}
.unlock{border-color:var(--jade)}.unlock .checks{margin:14px 0 20px}.ctas{gap:24px;margin-bottom:14px}
footer{border-top:1px solid var(--line);padding:20px 0 28px}
@media(max-width:1099px){.between{flex-wrap:wrap}}
@media(max-width:860px){
.hero .dialcard{background:none;border:0}.dials{grid-template-columns:minmax(0,1fr);gap:12px}
.dial{background:var(--surface);border:1px solid var(--line);border-radius:6px;display:grid;grid-template-columns:128px minmax(0,1fr);grid-template-rows:auto auto 1fr;column-gap:16px;text-align:left;justify-items:start;padding:16px}
.dial+.dial::before{display:none}.dial.fix{border-color:var(--error)}.dial.fix::after,.dial.fix:first-child::after,.dial.fix:last-child::after{border-width:1px;border-radius:5px}
.gauge{grid-row:1/4;margin:0;align-self:center}.dial h3{grid-column:2;grid-row:1}.pills{grid-column:2;grid-row:2;flex-flow:row wrap;margin:4px 0}.dial p{grid-column:2;grid-row:3}
.scale-note{border:0}
.codebox{padding:14px}
h1{font-size:28px;line-height:36px}
.pad{padding:20px 16px}.wrap{max-width:calc(100% - 32px)}.mast .wrap{padding:14px 0;gap:10px}main{gap:16px;padding:24px 0 32px}.head{gap:8px}
.act .copy{width:100%;flex-direction:column;align-items:stretch;gap:8px}.copy span:empty{display:none}.act .btn,.ctas .btn{width:100%}.mixkeys{grid-template-columns:minmax(0,1fr)!important;gap:10px}
.ctas{gap:14px}
}
@media(max-width:359px){.dial{column-gap:10px;padding:16px 10px}.btn{white-space:normal}.btn.big{padding:0 12px}}
"""

# Short Checkup layout (design checkup-short-1612): reading cards and the invitation panel.
CSS += """.axes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.axis{padding:22px 24px 14px;display:flex;flex-direction:column;gap:4px;min-width:0}
.axis+.axis{border-left:1px solid var(--line)}
.axis h3{display:flex;gap:10px;align-items:center;font-size:18px}
.axis h3 span{font-weight:800;color:var(--jade);font-size:14px}
.axis .reading{font-size:clamp(34px,3.2vw,42px);line-height:1.12;color:var(--jade);font-weight:800;letter-spacing:-.035em;margin-top:10px}
.axis .absent{font-size:24px;line-height:1.95}
.meaning{font-size:16px;font-weight:700;line-height:1.35}
.axis .context{font-size:14px;line-height:1.45;color:var(--text);padding:4px 0 10px;flex:1}
.hook{display:flex;justify-content:space-between;align-items:center;gap:16px;background:var(--band-warm);padding:18px 24px;border-block:1px solid var(--line)}
.hook h2{font-size:20px;line-height:1.3;margin:0 0 4px}
.hook p,.unlock>p{margin-top:5px}
.hook .small,.unlock .small{font-size:14px;line-height:1.5;color:var(--text)}
#next,#detail-prompt{scroll-margin-top:16px}
@media(max-width:980px){.axis{padding:16px}.hook{flex-wrap:wrap}}
@media(max-width:860px){.axes{grid-template-columns:1fr}.axis+.axis{border:0;border-top:1px solid var(--line)}.hook{padding:16px}.hook .btn{width:100%;white-space:normal;text-align:center}.axis .reading{margin-top:4px}.axis .context{padding-bottom:6px}.axis .context p{display:inline}.axis .context p+p:before{content:" · "}}
@media(max-width:359px){.dial{grid-template-columns:88px minmax(0,1fr)}.gauge{max-width:88px;height:auto}.dial h3{overflow-wrap:anywhere}}

.benefits svg{color:var(--jade);width:20px;height:20px;flex-shrink:0}
.hook{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);padding:24px 32px;gap:40px;align-items:center}
.hook h2{font-size:26px;line-height:1.22;letter-spacing:-.02em;max-width:25ch}
.hook .invitation>p{margin:12px 0 16px;max-width:49ch;line-height:1.45}
.hook .invitation .small{margin:8px 0 0;max-width:none}
.benefits{border-left:1px solid var(--text-secondary-on-dark);padding-left:32px;display:grid;gap:12px}
.benefits h3{font-size:18px}.benefits ul{padding:0;margin:0;display:grid;gap:12px;list-style:none}
.benefits li{display:flex;align-items:flex-start;gap:12px;font-size:15px;line-height:1.35}
.benefits p{margin:2px 0 0;font-size:14px;line-height:1.35}
.bottomCTA{margin-top:16px}
@media(max-width:860px){.hook{grid-template-columns:1fr;padding:20px 16px;gap:20px}.benefits{border:0;padding:0}.hook h2{font-size:22px}}
"""

# The copy buttons use the shared script from au_report (it also covers browsers that deny the clipboard).
SCRIPT = """<script>document.documentElement.classList.add('js');
(() => {const open = id => {const d = document.getElementById(id); if (d && d.tagName === 'DETAILS') {d.open = true; return d;}};
document.querySelectorAll('a[href="#detail-prompt"]').forEach(a => a.addEventListener('click', e => {
  const d = open(a.getAttribute('href').slice(1)); if (d) {e.preventDefault(); d.scrollIntoView({block: 'start'});}}));
if (location.hash) open(location.hash.slice(1));})();
</script>"""




def _round(value, places='0.1'):
    return Decimal(str(value)).quantize(Decimal(places), rounding=ROUND_HALF_UP)


def _fixed(value):
    return f'{_round(value):,.1f}'


def _short(value):
    return _fixed(value).removesuffix('.0')


def _whole(value):
    return f'{_round(value, "1"):,.0f}'


def _join(names):
    return names[0] if len(names) == 1 else f'{", ".join(names[:-1])} and {names[-1]}'


def facts(pkg):
    """The readings the page prints, taken from the same fields the dial formulas use. None means not measured."""
    local = pkg.get('au_signs') or {}
    run = local.get('run') or {}
    metrics = (local.get('canonical') or {}).get('metrics') or {}
    raw = pkg.get('raw_skeleton_v1') or {}
    activity = raw.get('concurrency') or {}
    full = raw.get('full_window') or {}
    audit = pkg.get('task_audit') or {}
    review = audit.get('independent_review') or {}
    evidence = audit.get('dial_evidence') or {}
    dials = pkg['ateam_v2_dials']
    loss = dials.get('where_youre_losing_time') or {}
    days = run.get('days') or 0
    complete = ((pkg.get('measures') or {}).get('coverage') or {}).get('complete')
    starts = run.get('tasks') if complete else None
    active, overnight = activity.get('active_minutes_union'), activity.get('overnight_autonomous_minutes')
    if not (dials.get('works_independently') or {}).get('overnight_measured'):
        overnight = None
    overnight_estimated = False
    night_cover = (pkg.get('author_coverage') or {}).get('overnight') or {}
    if (overnight is None and night_cover.get('status') == 'estimate' and night_cover.get('estimate') is not None
            and (night_cover.get('known_pct') or 0) >= OVERNIGHT_ESTIMATE_MIN_PCT):
        # Null only because some night authors are unknown: the local estimate, labelled; the dials and the share file
        # keep the canonical null (no ranking).
        overnight, overnight_estimated = night_cover['estimate'], True
    turns, calls = full.get('person_turns_total'), full.get('tool_calls_total')
    p90 = (raw.get('stretch_distribution') or {}).get('p90')
    # Full-window output: estimated from a stratified sample when capped.
    outcomes14 = (pkg.get('benchmark_daily') or {}).get('window_outcomes') or {}
    done14, clean14 = outcomes14.get('tasks_completed_14d') or {}, outcomes14.get('clean_business_outcomes_14d') or {}
    sampling = (pkg.get('benchmark_daily') or {}).get('sampling') or {}
    return dict(
        tasks_per_month=round(starts * 30 / days) if days and starts is not None else None,
        tasks_14d=done14.get('value'), clean_14d=clean14.get('value'),
        clean_est=bool(clean14.get('estimated')), reported_est=bool(done14.get('estimated')),
        estimated_14d=bool(done14.get('estimated') or clean14.get('estimated')),
        tasks_ci90=done14.get('ci90') if done14.get('estimated') else None,
        clean_ci90=clean14.get('ci90') if clean14.get('estimated') else None,
        checked_n=sampling.get('labelled_n'), eligible_n=sampling.get('eligible_n'),
        parallel_pct=activity.get('parallel_share_pct'),
        peak=activity.get('peak_concurrent_sessions') or None,      # 0 means no session was found, not a measured peak
        # Clock time over the measured days, not scaled: union minutes / 60, the cabinet's unit (wire contract row 9).
        active_hours=active / 60 if active else None,
        tools_per_turn=calls / turns if turns and calls is not None else None,
        p90=p90 / 60 if p90 is not None else None,
        overnight=overnight * 30 / days if overnight is not None and days >= 7 else None,
        overnight_estimated=overnight_estimated,
        no_proof=(metrics.get('no_proof') or {}).get('value'),
        review=review.get('weighted_coverage_R'),
        returns=review.get('human_return_tasks_U'),
        outcomes=evidence.get('outcome_tasks'),
        hours=loss.get('human_rework_hours_per_month'),
        capped=bool(loss.get('capped_sample')),
        days=days,
    )


def _tasks14(value, estimated):
    return f'~{value:,}' if estimated else f'{value:,}'


# Release brief 16.12.2026 (Business Outcomes): reported completions and clean business outcomes stay separate, with the
# checked denominator and the 90% range. No «Experimental» tag on the page.


def _range90(ci):
    low, high = ci or (None, None)
    return f'90% range {low:,}–{high:,}' if low is not None and high is not None else ''


def _checked(f):
    if not isinstance(f.get('checked_n'), int) or not isinstance(f.get('eligible_n'), int) or not f['eligible_n']:
        return ''
    return f'Checked {f["checked_n"]:,} of {f["eligible_n"]:,} messages'


def _overnight(minutes, estimated=False):
    if estimated:
        return (f'~{_fixed(minutes / 60)} h/mo' if minutes >= 60 else f'~{_whole(minutes)} min/mo') + ' · estimated'
    return f'{_fixed(minutes / 60)} hrs/mo' if minutes >= 60 else f'{_whole(minutes)} min/mo'


# Phosphor Regular (MIT), as in the 8Hats Cabinet icon set.
ICONS = {k: _ICON.format(cls='', d=v) for k, v in {'users-three': 'M244.8,150.4a8,8,0,0,1-11.2-1.6A51.6,51.6,0,0,0,192,128a8,8,0,0,1-7.37-4.89,8,8,0,0,1,0-6.22A8,8,0,0,1,192,112a24,24,0,1,0-23.24-30,8,8,0,1,1-15.5-4A40,40,0,1,1,219,117.51a67.94,67.94,0,0,1,27.43,21.68A8,8,0,0,1,244.8,150.4ZM190.92,212a8,8,0,1,1-13.84,8,57,57,0,0,0-98.16,0,8,8,0,1,1-13.84-8,72.06,72.06,0,0,1,33.74-29.92,48,48,0,1,1,58.36,0A72.06,72.06,0,0,1,190.92,212ZM128,176a32,32,0,1,0-32-32A32,32,0,0,0,128,176ZM72,120a8,8,0,0,0-8-8A24,24,0,1,1,87.24,82a8,8,0,1,0,15.5-4A40,40,0,1,0,37,117.51,67.94,67.94,0,0,0,9.6,139.19a8,8,0,1,0,12.8,9.61A51.6,51.6,0,0,1,64,128,8,8,0,0,0,72,120Z', 'chart-bar': 'M224,200h-8V40a8,8,0,0,0-8-8H152a8,8,0,0,0-8,8V80H96a8,8,0,0,0-8,8v40H48a8,8,0,0,0-8,8v64H32a8,8,0,0,0,0,16H224a8,8,0,0,0,0-16ZM160,48h40V200H160ZM104,96h40V200H104ZM56,144H88v56H56Z', 'wrench': 'M226.76,69a8,8,0,0,0-12.84-2.88l-40.3,37.19-17.23-3.7-3.7-17.23,37.19-40.3A8,8,0,0,0,187,29.24,72,72,0,0,0,88,96,72.34,72.34,0,0,0,94,124.94L33.79,177c-.15.12-.29.26-.43.39a32,32,0,0,0,45.26,45.26c.13-.13.27-.28.39-.42L131.06,162A72,72,0,0,0,232,96,71.56,71.56,0,0,0,226.76,69ZM160,152a56.14,56.14,0,0,1-27.07-7,8,8,0,0,0-9.92,1.77L67.11,211.51a16,16,0,0,1-22.62-22.62L109.18,133a8,8,0,0,0,1.77-9.93,56,56,0,0,1,58.36-82.31l-31.2,33.81a8,8,0,0,0-1.94,7.1L141.83,108a8,8,0,0,0,6.14,6.14l26.35,5.66a8,8,0,0,0,7.1-1.94l33.81-31.2A56.06,56.06,0,0,1,160,152Z', 'chart-line-up': 'M232,208a8,8,0,0,1-8,8H32a8,8,0,0,1-8-8V48a8,8,0,0,1,16,0V156.69l50.34-50.35a8,8,0,0,1,11.32,0L128,132.69,180.69,80H160a8,8,0,0,1,0-16h40a8,8,0,0,1,8,8v40a8,8,0,0,1-16,0V91.31l-58.34,58.35a8,8,0,0,1-11.32,0L96,123.31l-56,56V200H224A8,8,0,0,1,232,208Z', 'lock-simple': 'M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Z'}.items()}


def cta_target(pkg, example):
    """The one destination of the short report: the free private detailed report (design checkup-short-1612)."""
    if example:
        return SAMPLE_REPORT_URL, 'Preview detailed report'
    if pkg.get('_results_url'):
        return pkg['_results_url'], report.result_label(pkg.get('_results_exact', False))
    if pkg.get('_upload_status') in ('confirmed-in-reports', 'unverified-receipt'):
        return 'https://app.8hats.ai/dashboard/diagnostics', 'Open Reports'
    if pkg.get('_handoff_paths'):
        return '#detail-prompt', 'Get detailed report'
    return report.DETAILS_URL, 'Open Reports'


def mix_html(pkg):
    slices = pkg.get('domain_slices') or {}
    parts = []
    for key, label, cls in (('business', 'Business &amp; Leadership', 'biz'), ('engineering', 'Software Engineering', 'eng')):
        row = slices.get(key) or {}
        if row.get('tasks'):
            parts.append((label, cls, row['tasks'], row['share_pct'], ''))
    if not parts:
        return ''
    unknown = slices.get('unknown_tasks') or 0
    if unknown:
        total = unknown + sum(part[2] for part in parts)
        parts.append(('Not classified', 'other', unknown, 100 * unknown / total, ''))
    bar = ' '.join(f'{count}fr' for _, _, count, _, _ in parts)
    keys = ' '.join(f'minmax(220px,{count}fr)' for _, _, count, _, _ in parts)
    summary = ', '.join(f'{_whole(share)}% {label.replace("&amp;", "and")}' for label, _, _, share, _ in parts)
    legend = ''.join(
        f'<p><i class="key {cls}"></i><b>{_whole(share)}% {label}</b><small>{count:,} {"task" if count == 1 else "tasks"}{back}'
        '</small></p>' for label, cls, count, share, back in parts)
    segments = ''.join(f'<i class="{cls}"></i>' for _, cls, _, _, _ in parts)
    return (f'<section class="card pad mix" aria-labelledby="mix" data-contract="diagnostic.work-mix"><h2 id="mix">Work mix</h2>'
            f'<div class="mixbar" role="img" aria-label="{summary}" style="grid-template-columns:{bar}">{segments}</div>'
            f'<div class="mixkeys" style="grid-template-columns:{keys}">{legend}</div></section>')


# Setup readings: three independent readings, rendered locally
# from data the package already has; nothing here goes into an upload, no exact model id is shown and nothing feeds a
# score. Single-agent use is never inferred from one family alone. Unrecognised or contradictory evidence fails closed.
def _count(n):
    return type(n) is int and n >= 0


def _obj(x):
    return x if isinstance(x, dict) else {}


def _family_view(pkg, full):
    """(number of recognised public model families, partial) across providers, or None."""
    import setup_profile as sp
    allow = set(sp.ALLOW['public_model_families']) - {'other'}
    primary = _obj(pkg.get('setup'))
    provider = _obj(primary.get('population')).get('provider')
    providers = _obj(pkg.get('providers')) or _obj(_obj(pkg.get('local_result')).get('providers'))
    sizes = _obj(full.get('provider_breakdown'))
    known, partial = set(), False
    if not sizes or not all(_count(x) for x in sizes.values()) or sum(sizes.values()) != full.get('sessions_total'):
        return None
    for name, size in sizes.items():
        if not size:
            continue
        profile = primary if name == provider else _obj(_obj(providers.get(name)).get('setup'))
        scope = _obj(profile.get('population'))
        if scope.get('provider') != name or scope.get('sdk_included') != full.get('sdk_included'):
            partial = True
            continue
        den = _obj(profile.get('denominators'))
        if den and den.get('sessions') != size:
            partial = True
            continue
        rows = _obj(profile.get('models')).get('value')
        if isinstance(rows, list) and rows:
            public = {r.get('family') for r in rows if isinstance(r, dict) and isinstance(r.get('family'), str)}
            if len(public) != len(rows):
                partial = True
        else:
            raw = _obj(_obj(profile.get('values')).get('models'))
            turns = den.get('turns')
            if (not raw or not _count(turns) or not turns or not all(_count(v) for v in raw.values())
                    or sum(raw.values()) != turns):
                partial = True
                continue
            families = Counter()
            for key, amount in raw.items():
                if amount:
                    families[sp.family(key)] += amount
            public = set(sp.shares(families, turns, allow, 3))
        partial |= bool(public - allow)
        known.update(public & allow)
    return (len(known), partial) if known else None


def _overlap(raw):
    c = _obj(raw.get('concurrency'))
    m, p, peak = (c.get(k) for k in ('active_minutes_union', 'active_minutes_ge2_sessions', 'peak_concurrent_sessions'))
    if not (_count(m) and m > 0 and _count(p) and p <= m and _count(peak) and peak >= 1 and (peak > 1) == bool(p)):
        return None
    return p, m, peak


def _delegation(raw, full):
    rows, n = raw.get('sessions_skeleton'), full.get('sessions_total')
    if not isinstance(rows, list) or not _count(n) or not n or n != len(rows):
        return None
    ids, counts = set(), []
    for r in rows:
        r = _obj(r)
        i, value = r.get('session_idx'), r.get('subagent_spawns')
        other = _obj(r.get('tool_calls_by_class')).get('subagent')
        if (not _count(i) or i in ids or r.get('is_subagent') is not False
                or not _count(value) or not _count(other) or value != other):
            return None
        ids.add(i)
        counts.append(value)
    return sum(counts), sum(x > 0 for x in counts), n


def setup_dimensions(pkg):
    """(families, overlap, delegation); each None when not measured. Never mutates the package."""
    raw = _obj(pkg.get('raw_skeleton_v1'))
    full = _obj(raw.get('full_window'))
    window = _obj(pkg.get('window'))
    if (full.get('window_days') != 14 or not _count(full.get('sessions_total'))
            or any(not window.get(k) or window.get(k) != _obj(raw.get('window')).get(k) for k in ('start_date', 'end_date'))):
        return None, None, None
    parallel = _overlap(raw)
    if parallel and parallel[-1] > full['sessions_total']:
        parallel = None
    return _family_view(pkg, full), parallel, _delegation(raw, full)


def setup_html(pkg):
    families, parallel, delegation = setup_dimensions(pkg)
    if not any((families, parallel, delegation)):
        return ''
    model = overlap = delegated = (MISSING, 'Insufficient recorded data')
    if families:
        n, partial = families
        model = (('At least ' if partial else '') + f'{n} {"family" if n == 1 else "families"}',
                 'Recognized across recorded sessions')
    if parallel:
        p, m, peak = parallel
        overlap = (f'{100 * p / m:.1f}% overlap', f'{p:,} of {m:,} active minutes · peak {peak}')
    if delegation:
        calls, used, total = delegation
        delegated = (f'{calls:,} launch {"attempt" if calls == 1 else "attempts"}', f'In {used:,} of {total:,} sessions')
    cells = ''.join(f'<div><dt>{key}</dt><dd><b>{esc(v)}</b><small>{esc(note)}</small></dd></div>'
                    for key, (v, note) in (('Model use', model), ('Parallel sessions', overlap), ('Delegation', delegated)))
    caution = (' Coverage may be incomplete.' if pkg.get('scan_reasons') or pkg.get('quality') in ('partial', 'provisional')
               else '')
    return ('<section class="card pad usage-view" aria-labelledby="usage-heading" data-contract="diagnostic.setup-readings">'
            f'<h2 id="usage-heading">How your setup worked</h2><dl>{cells}</dl>'
            '<p class="small">One model can run several sessions. A launch attempt does not confirm that a subagent ran or '
            f'finished.{caution}</p></section>')


CSS += """
.usage-view dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin:16px 0}
.usage-view dt,.usage-view small{font-size:14px;line-height:1.5;color:var(--text)}
.usage-view dd{margin:0}.usage-view dd b{display:block;color:var(--jade);font-size:20px;line-height:1.5}
.usage-view dl>div+div{border-left:1px solid var(--line);padding-left:24px}
@media(max-width:860px){.usage-view dl{grid-template-columns:minmax(0,1fr)}.usage-view dl>div+div{border:0;border-top:1px solid var(--line);padding:12px 0 0}}
"""


# ---------------------------------------------------------------------------------------------------------------------
# Checkup 2.1-R1 (REPORT-FREEZE-2026-12-17 + REPORT-METRICS-V4 items 1–9 and 12):
# five frequency dials in days out of 14, one legend, then Scale & autonomy, a separate
# Business Outcomes section. Same fields as the Cabinet: W = input_activity_v1.window, G = input_activity_v1.classified.g30,
# O = observed_activity_v1 (computed locally, never uploaded from here). Nothing missing is shown as zero; no grade, rank,
# founder figure or comparison with other people.
LEGEND = ('Color shows how often this happened over 14 days. The percentage below shows the share of minutes or input '
          'groups.')
FREQ_DIALS = (
    ('overlap', 'Session overlap', 'active minutes with 2+ sessions'),
    ('apps', 'Across apps', 'active minutes with 2+ apps'),
    ('five', 'Five or more', 'active minutes with 5+ sessions'),
    ('tools', 'Tool activity', 'tool-active minutes with calls in 2+ sessions'),
    ('input', 'After your input', 'input groups with 10+ active AI minutes'),
)
RULE = ('Separate fixes from new ideas',
        'Save the original acceptance criteria locally. For each follow-up, distinguish a missed requirement, a new idea, '
        'both or unclear. For a miss, identify the criterion and the mismatch. Record takeovers separately. Keep the last '
        'useful version. Never guess my intent.',
        'For 14 days, track missed requirements separately.')
PROMPT_RULE_ARTICLE = 'what-done-means'


def _nonneg(n):
    return type(n) is int and n >= 0


def activity_blocks(pkg):
    """(I, O): the validated input_activity_v1 and observed_activity_v1 of this run, each None when absent or invalid."""
    ia = pkg.get('input_activity_v1')
    try:
        import input_activity
        ia = ia if input_activity.valid(ia) else None
    except ImportError:          # editions that do not ship the module never carry the block
        ia = None
    od = pkg.get('_observed_activity_v1') or pkg.get('observed_activity_v1')
    if ia is None or od is None:
        return ia, None
    try:
        import observed_activity
        # The dials never use business; validate a display-only copy without it, so an optional business block
        # (which needs domain_slices to check) cannot blank the five independent activity days.
        shown = dict(od, business=None) if isinstance(od, dict) else od
        return ia, (shown if observed_activity.valid(shown, ia) else None)
    except ImportError:
        return ia, None


def frequency(pkg):
    """The five v4 dials: [(key, title, caption, days or None, numerator or None, denominator or None, reason)]."""
    ia, od = activity_blocks(pkg)
    w = (ia or {}).get('window') or {}
    g = ((ia or {}).get('classified') or {}).get('g30') if ia else None
    days = (od or {}).get('days') or [None] * 5
    occupied = w.get('occupied') if ia else None
    no_data = 'Activity counts were not recorded for this run'
    rows = []
    for i, (key, title, caption) in enumerate(FREQ_DIALS):
        num = den = None
        reason = ''
        if key == 'overlap':
            num, den = (w.get('overlap'), occupied) if ia else (None, None)
            reason = '' if ia else no_data
        elif key == 'apps':
            if od is not None and od.get('multi_app') is None:
                reason = 'App coverage is unknown'
            else:
                num, den = ((od['multi_app'], occupied) if od else (None, None))
                reason = '' if od else no_data
        elif key == 'five':
            num, den = ((od['five'], occupied) if od else (None, None))
            reason = '' if od else no_data
        elif key == 'tools':
            num, den = ((od['tool_multi'], od['tool_minutes']) if od else (None, None))
            reason = '' if od else no_data
        else:
            if g is None:
                reason = 'Input authors were not classified' if ia else no_data
            else:
                num, den = sum(v for k, v in g['hist'] if k >= 10), g['starts']
        if not (_nonneg(num) and _nonneg(den) and den > 0 and num <= den):
            if not reason:
                reason = 'No minutes with a tool attempt' if key == 'tools' else 'No measured minutes'
            num = den = None
        d = days[i] if i < len(days) else None
        if den is None:     # V4 items 5–7: no usable denominator → neutral arc, no marker, never «0/14 · Never»
            d = None
        rows.append((key, title, caption, d if _nonneg(d) and d <= 14 else None, num, den, reason))
    return rows


def frequency_label(days):
    if days == 0:
        return 'Never'
    if days == 14:
        return 'Every day'
    return 'Occasional' if days <= 5 else 'Regular' if days <= 10 else 'Frequent'


def frequency_tone(days):
    return 'needs' if days <= 5 else 'room' if days <= 10 else 'strong'


def _pct(num, den):
    return _fixed(Decimal(num) * 100 / Decimal(den))


def _arc_gauge(title, days):
    """The inherited three-segment arc; the marker sits at days/14 (breaks at 37.5% and 75%: 0–5, 6–10, 11–14)."""
    def point(degrees):
        turn = degrees * pi / 180
        return f'{64 + 51 * cos(turn):.2f}', f'{62 - 51 * sin(turn):.2f}'

    def angle(share):
        return 189 - share * 198

    def arc(start, end, cls):
        return f'<path class="{cls}" d="M{" ".join(point(start))}A51 51 0 0 1 {" ".join(point(end))}"/>'
    arcs = (arc(angle(0), angle(.375) + 1.6, 'g-needs') + arc(angle(.375) - 1.6, angle(.75) + 1.6, 'g-room')
            + arc(angle(.75) - 1.6, angle(1), 'g-strong'))
    if days is None:
        label, dot, number, cls = f'{title}: not measured', '', '<tspan class="g-num">—</tspan>', 'gauge unmeasured'
    else:
        x, y = point(angle(days / 14))
        label, cls = f'{title}: {days} of 14 days, {frequency_label(days)}', 'gauge'
        dot = f'<circle class="g-dot" cx="{x}" cy="{y}" r="7"/>'
        number = f'<tspan class="g-num">{days}</tspan><tspan class="g-of" dx="2">/14</tspan>'
    return (f'<svg class="{cls}" data-contract="diagnostic.gauge" width="128" height="78" viewBox="0 0 128 78" role="img" '
            f'aria-label="{label}">{arcs}{dot}<text x="64" y="69" text-anchor="middle">{number}</text></svg>')


def frequency_html(pkg):
    cards = []
    for key, title, caption, days, num, den, reason in frequency(pkg):
        if days is None:
            badge = '<span class="badge muted"><i></i>Not measured</span>'
        else:
            badge = f'<span class="badge {frequency_tone(days)}"><i></i>{frequency_label(days)}</span>'
        if num is not None:
            share = f'<span class="share"><b>{_pct(num, den)}%</b> · {num:,} of {den:,}</span><span>{caption}</span>'
        else:
            share = f'<span class="share"><b>Not measured</b></span><span>{esc(reason)}</span>'
        why = (f'<span class="why">Days not measured: {esc(reason or "activity days were not recorded for this run")}'
               '</span>' if days is None and num is not None else '')
        cards.append(f'<article class="dial" data-dial-id="{key}" aria-labelledby="dial-{key}"><h3 id="dial-{key}">{title}</h3>'
                     f'{_arc_gauge(title, days)}<div class="pills">{badge}</div><p>{share}{why}</p></article>')
    legend = ('<p class="scale-note legend" id="dial-legend">' + LEGEND + ' <span class="keys">'
              '<span><i class="k-needs"></i>Red 0–5 days · Occasional</span><span><i class="k-room"></i>Amber 6–10 · Regular'
              '</span><span><i class="k-strong"></i>Green 11–14 · Frequent</span></span></p>')
    return ('<div class="dials" data-contract="diagnostic.gauges" aria-describedby="dial-legend">' + '\n'.join(cards)
            + '</div>' + legend)


def _hours_minutes(minutes):
    h, m = divmod(minutes, 60)
    return f'{h:,} h {m} min' if h else f'{m} min'


def _minutes(seconds):
    value = _round(Decimal(str(seconds)) / 60)
    return f'{value:,.1f} min' if value else '<0.1 min'


def autonomy(pkg):
    """v4 item 9: pooled elapsed P50/P90 in seconds and the positive-run count, or None. No cap, no substitute."""
    stretch = (pkg.get('raw_skeleton_v1') or {}).get('stretch_distribution')
    if not isinstance(stretch, dict) or pkg.get('scan_reasons'):
        return None
    n, p50, p90 = stretch.get('count'), stretch.get('p50'), stretch.get('p90')
    if type(n) is not int or n <= 0:
        return None
    if any(type(x) not in (int, float) or not 0 < x < float('inf') for x in (p50, p90)) or p50 > p90:
        return None
    return p90, p50, n


def scale_autonomy_html(pkg):
    ia, od = activity_blocks(pkg)
    w = (ia or {}).get('window') or {}

    def area(idx, key, heading, metric, label, lines):
        return (f'<article class="axis" data-area="{key}"><h3><span>{idx}</span>{heading}</h3>'
                f'<strong class="reading{" absent" if metric == MISSING else ""}">{esc(metric)}</strong>'
                f'<p class="meaning">{esc(label)}</p><div class="context">{"".join(f"<p>{esc(x)}</p>" for x in lines if x)}'
                '</div></article>')
    occupied = w.get('occupied')
    if ia and occupied:
        width = _round(Decimal(w['session_minutes']) / Decimal(occupied), '0.01')
        peak = w['peak']
        at_peak = (f' · {od["peak_minutes"]:,} {"minute" if od["peak_minutes"] == 1 else "minutes"} at peak'
                   if od else '')
        parallel = area('01', 'parallel', 'Parallel activity', f'{width:.2f}', 'sessions per active minute',
                        [f'Peak of {peak:,} {"session" if peak == 1 else "sessions"} in one minute{at_peak}'])
    else:
        parallel = area('01', 'parallel', 'Parallel activity', MISSING, 'sessions per active minute',
                        ['Activity counts were not recorded for this run'])
    if od and od.get('multi_app') is not None:
        apps = area('02', 'apps', 'Across apps', _hours_minutes(od['multi_app']), 'with events in two or more apps',
                    ['Over the 14 days', 'Tasks may be unrelated'])
    else:
        apps = area('02', 'apps', 'Across apps', MISSING, 'with events in two or more apps',
                    ['App coverage is unknown' if od else 'Activity counts were not recorded for this run'])
    reading = autonomy(pkg)
    if reading:
        p90, p50, n = reading
        auto = area('03', 'autonomy', 'AI autonomy', _minutes(p90), 'Elapsed time · P90',
                    ['About 1 in 10 runs lasted this long or longer. Includes waits and may miss human input.',
                     f'Median {_minutes(p50)} · {n:,} {"run" if n == 1 else "runs"}'])
    else:
        auto = area('03', 'autonomy', 'AI autonomy', MISSING, 'Elapsed time · P90',
                    ['No complete run history for this window'])
    return (f'<div class="card overview" data-contract="diagnostic.scale"><h2 class="cardhead">Scale &amp; autonomy</h2>'
            f'<div class="axes">{parallel}{apps}{auto}</div></div>')


def invitation_html(pkg, example):
    """Freeze item 4: four benefits in the existing invitation panel; one destination; no comparison."""
    benefits = [
        ('chart-line-up', 'Your two weeks', 'See what changed by app and day.'),
        ('users-three', 'Activity after your input', 'Try different pause limits.'),
        ('wrench', 'Five prompts to try', 'Copy the prompt for each improvement.'),
        ('chart-bar', 'Your progress', 'Check again in 14 days. Share only if you choose.'),
    ]
    perks = ''.join(f'<li>{ICONS[icon]}<div><b>{title}</b><p>{text}</p></div></li>' for icon, title, text in benefits)
    href, label = cta_target(pkg, example)
    return ('<div class="card overview invite" id="compare"><div class="hook"><div class="invitation">'
            '<h2>Get your detailed report</h2><p>See your two weeks side by side, explore activity after your input and '
            'review business results separately.</p>'
            f'<a href="{esc(href)}" class="btn primary big" id="open-compare">{label}{ARROW}</a>'
            '<p class="small">Free and private. No subscription or contribution required.</p></div>'
            f'<div class="benefits"><h3>Inside your detailed report</h3><ul>{perks}</ul></div></div></div>')


def business_html(pkg, f):
    """v4 item 12: a separate private section; each source keeps its own denominator. No clean-outcome estimate."""
    bd = pkg.get('benchmark_daily') or {}
    q = ((bd.get('quality_2x2') or {}).get('business')) or {}
    slices = (pkg.get('domain_slices') or {}).get('business') or {}
    trace = ((pkg.get('au_signs') or {}).get('canonical') or {}).get('trace_coverage') or {}
    lines = []
    head = []
    checked = _checked(f)
    if checked:
        head.append(checked)
    unreadable = trace.get('unreadable_tasks')
    if _nonneg(unreadable) and unreadable:
        head.append(f'{unreadable:,} unreadable {"task" if unreadable == 1 else "tasks"}')
    if f['tasks_14d'] is not None:
        rng = _range90(f['tasks_ci90']).replace('90% range', '90% sampling range')
        lines.append(f'{_tasks14(f["tasks_14d"], f["reported_est"])} reported completions across all work'
                     + (f' · {rng}' if rng else '') + '. These are AI claims.')
    cells = [q.get(k) for k in ('checked_n', 'clean_n', 'returned_only_n', 'no_proof_only_n', 'both_n', 'outcome_d')]
    if 'both_n' not in q:
        cells[4] = q.get('both_returned_and_no_proof_n')
    n, clean, back, proof, both, starts = cells
    if all(_nonneg(x) for x in cells) and n and clean + back + proof + both == n and n <= starts:
        lines.append(f'{clean:,} of {n:,} checked business task starts had no recorded change request, takeover or '
                     f'evidence gap. Change or takeover only {back:,} · evidence gap only {proof:,} · both {both:,}.')
        if starts > n:
            lines.append(f'A further {starts - n:,} task {"start" if starts - n == 1 else "starts"} had no recorded '
                         'completion claim or intervention.')
    sent = slices.get('sent_back') or {}
    if _nonneg(sent.get('n')) and _nonneg(sent.get('d')) and sent['d'] and sent['n'] <= sent['d']:
        lines.append(f'In a separate grouping, {sent["n"]:,} of {sent["d"]:,} business task groups had a change request or '
                     'takeover.')
    if not lines and not head:
        return ''
    return ('<section class="card pad business" aria-labelledby="biz-heading" data-contract="diagnostic.business">'
            '<h2 id="biz-heading">Business Outcomes · You + your setup</h2>'
            + (f'<p class="small">{esc(" · ".join(head))}</p>' if head else '')
            + ''.join(f'<p>{esc(x)}</p>' for x in lines)
            + '<p class="small">A new idea can look like a correction. Customer acceptance and time saved are unknown.</p>'
            '</section>')


def rule_html(assistants):
    title, rule, next_time = RULE
    where = f' in {_join(assistants)}' if assistants else ''
    intro = f'Add this rule to your standing instructions{where}, then confirm.'
    return (f'<section class="card pad fixcard" aria-labelledby="action"><h2 id="action">One rule to try</h2>'
            f'<div class="row name"><h3>{title}</h3><span class="small">Optional</span></div>'
            f'<div class="codebox" id="rule-text"><p>{intro}</p>\n\n<p>{rule}</p></div>'
            f'<div class="between act"><p class="small">{next_time}</p>'
            '<div class="copy"><span class="small" id="copy-status" role="status"></span>'
            f'<button type="button" class="btn primary big js-only" id="copy-rule">{COPY_ICON}Copy prompt</button></div></div>'
            '<textarea class="field" id="rule-copy-text" aria-label="Prompt to copy" hidden readonly rows="5"></textarea>'
            f'<p class="small">{site_link(f"{SITE}/articles/{PROMPT_RULE_ARTICLE}", "rule", f"Why this matters{ARROW}")}</p>'
            '</section>')


def header_facts(pkg, assistants, period, window_note):
    """Freeze item 1: apps, dates, sessions, coverage and automation scope. No guessed role or model."""
    full = (pkg.get('raw_skeleton_v1') or {}).get('full_window') or {}
    sessions = full.get('sessions_total')
    first = [' + '.join(assistants), period + window_note,
             f'{sessions:,} {"session" if sessions == 1 else "sessions"}' if _nonneg(sessions) and sessions else '']
    second = []
    if full.get('window_days') == 14 and not pkg.get('scan_reasons'):
        second.append('14 full days')
    elif pkg.get('scan_reasons'):
        second.append('Coverage incomplete')
    if full.get('sdk_included') is True:
        second.append('Automation included')
    elif full.get('sdk_included') is False:
        second.append('Automation excluded')
    return ' · '.join(x for x in first if x), ' · '.join(second)


CSS += """
.dialcard .dials{border-bottom:1px solid var(--line)}
.dial p .share{display:block;color:var(--ink)}.dial p .share b{font-size:16px}.dial p .why{display:block;margin-top:4px}
.legend{text-align:left;display:grid;gap:6px}.legend .keys{display:flex;flex-wrap:wrap;gap:6px 16px}
.legend .keys span{display:inline-flex;align-items:center;gap:6px}.legend i{width:10px;height:10px;border-radius:50%;display:inline-block}
.k-needs{background:var(--error)}.k-room{background:var(--amber)}.k-strong{background:var(--jade)}
.cardhead{padding:20px 24px 0}
.invite .hook{border:0}
.business p+p{margin-top:8px}.business h2+p{margin:6px 0 10px}
@media(max-width:860px){.cardhead{padding:16px 16px 0}}
"""



def upload_html(pkg, example):
    """How to send the results later: a prompt for the AI assistant that opens without a script, or a manual upload."""
    if example or pkg.get('_upload_status') in ('confirmed-in-reports', 'unverified-receipt'):
        return ''
    manual = (f'<a class="manual-upload" href="{esc(report.DETAILS_URL)}" target="_blank" rel="noopener">'
              'Manual upload in Reports</a>')
    if pkg.get('_results_url'):
        return f'<p class="small later">{manual}</p>'
    paths = pkg.get('_handoff_paths')
    if not paths:
        return f'<p class="small later">Not uploaded yet? {manual}</p>'
    host = pkg.get('_report_host')
    tool = host if host in ('Claude Code', 'Codex') else 'AI assistant'
    request = report.DETAIL_REQUEST.format(*paths)
    return (f'<p class="small later">Not uploaded yet? <a id="request-detail" href="#detail-prompt">Get detailed report</a> · '
            f'{manual}</p><details class="detail-request" id="detail-prompt"><summary>Prompt for your AI assistant</summary>'
            f'<p class="detail-hint">Copy this prompt and paste it into the same {esc(tool)} session where you ran this '
            'Checkup.</p><textarea id="detail-phrase" class="field" aria-label="Get detailed report" readonly rows="6">'
            f'{esc(request)}</textarea><div class="row"><button id="copy-detail-again" class="btn secondary" type="button" '
            f'hidden data-copied="Prompt copied.">{COPY_ICON}Copy</button>'
            '<span class="small" id="detail-copy-status" role="status"></span></div></details>')


def unlock_html(pkg, example):
    """Your next 14 days: the same single destination as the invitation, and the ways to send results later."""
    results = pkg.get('_results_url')
    href, label = cta_target(pkg, example)
    # The «Get detailed report» control, the prompt and the manual upload stay under the button: the flow's chat texts name
    # that control, and the manual upload is the fallback on every route.
    later = upload_html(pkg, example)
    upload_status = pkg.get('_upload_status')
    settled = bool(results) or upload_status in ('confirmed-in-reports', 'unverified-receipt')
    note = ('Example only · No upload. The next screen uses illustrative data.' if example else
            'Your report is saved in your account.' if results else
            'You confirmed your results file is in your 8Hats account → Reports; nothing more will be sent.' if upload_status == 'confirmed-in-reports' else
            'This run has no verified 8Hats receipt link. Open your 8Hats account → Reports to check whether the result arrived before uploading again.' if upload_status == 'unverified-receipt' else
            'Review the file with your AI agent before you approve the upload. You can also keep this report local.')
    external = '' if href.startswith('#') else ' target="_blank" rel="noopener"'
    return ('<section class="card pad unlock" aria-labelledby="next"><h2 id="next">Your next 14 days</h2>'
            '<p>Pick one change from your action plan. Check again in two weeks to see what changed.</p>'
            f'<div class="row ctas bottomCTA"><a class="btn primary big" id="open-detailed"{external} href="{esc(href)}">'
            f'{label}{"" if settled else ARROW}</a></div>'
            '<p class="small">Free and private with a saved Checkup.</p>'
            f'<p class="small">{note}</p>' + (f'<p class="small">{PRIVACY}</p>' if not example and not settled else '')
            + later + '</section>')


# ---------------------------------------------------------------------------------------------------------------------
# Share from the Short report. 8Hats edition only. The person previews the card image and
# an editable post, then copies each with its own action; PNG download and text selection are the fallbacks. Nothing is
# published and the page makes no network call: the PNG is drawn in the browser from the inline SVG.
# The card carries exactly: the product heading, «I took the 8Hats AI Executive Checkup», the observed peak, daily
# agent-hours and AI-reported business completions (with the caveat that claims repeat), and 8hats.ai/checkup.
# Never prompts, providers, models, harness names, personal text, report links, identifiers, dates or the test period.
SHARE_HEADING = '8Hats AI Executive Checkup'
SHARE_TOOK = 'I took the 8Hats AI Executive Checkup'
SHARE_URL = 'https://8hats.ai/checkup'
SHARE_URL_CARD = '8hats.ai/checkup'
SHARE_SAMPLE = 'Sample · Illustrative data'
SHARE_FEEDBACK_URL = 'https://app.8hats.ai/dashboard/feedback?topic=report'
SHARE_WINDOW_DAYS = 14
SHARE_CLAIMS_NOTE = 'AI claims, not checked results. One task can be reported done more than once.'
SHARE_PARALLEL_NOTE = 'Parallel chats each count toward AI agent-hours.'
SHARE_WITHHELD = ('Sharing is paused for this report. This setup is not tested yet, so these numbers may be unreliable.')


def share_readings(pkg):
    """{'peak', 'daily', 'claims'}: each (number, unit line 1, unit line 2) or None when not measured. No substitutes."""
    ia, _ = activity_blocks(pkg)
    w = (ia or {}).get('window') or {}
    occupied, minutes, peak = w.get('occupied'), w.get('session_minutes'), w.get('peak')
    measured = ia is not None and _nonneg(occupied) and occupied > 0
    out = {'peak': None, 'daily': None, 'claims': None}
    if measured and _nonneg(peak) and peak >= 1:
        out['peak'] = (f'{peak:,}', 'active AI chat in' if peak == 1 else 'active AI chats in', 'my busiest minute')
    if measured and _nonneg(minutes) and minutes > 0:
        per_day = Decimal(minutes) / SHARE_WINDOW_DAYS
        hours = per_day / 60
        out['daily'] = ((_fixed(hours), 'AI agent-hours a day', '') if hours >= 1 else
                        (_fixed(per_day), 'AI agent-minutes a day', ''))
    business = (pkg.get('domain_slices') or {}).get('business') or {}
    claims = (business.get('no_proof') or {}).get('d')
    if _nonneg(business.get('tasks')) and business['tasks'] > 0 and _nonneg(claims):
        out['claims'] = (f'{claims:,}', 'time AI said “done” on' if claims == 1 else 'times AI said “done” on',
                         'business tasks')
    return out


def share_driver(pkg, brand):
    """AI driver v1: the copy entry or None. 8Hats edition only; the AU ZIP ships no module."""
    if brand.get('name') != '8Hats Lab':
        return None
    try:
        import driver_type
    except ImportError:
        return None
    return driver_type.for_package(pkg)


def driver_html(pkg, example, brand):
    """The unnumbered teaser after the readings, with the one existing link to the detailed report (its portrait).
    Personal reports only: the public sample is unchanged."""
    d = None if example else share_driver(pkg, brand)
    if not d:
        return ''
    href, _ = cta_target(pkg, example)
    external = '' if href.startswith('#') else ' target="_blank" rel="noopener"'
    return ('<section class="card pad driver" aria-labelledby="driver-heading" data-contract="diagnostic.driver">'
            f'<p class="small">Your AI driver{" · " + SHARE_SAMPLE if example else ""}</p>'
            f'<h2 id="driver-heading">{esc(d["title"])}</h2><p class="lead">{esc(d["teaser"])}</p>'
            f'<p class="small"><a href="{esc(href)}"{external}>See your driver portrait in the detailed report{ARROW}</a>'
            ' · A playful reading of your activity, not a score.</p></section>')


def _unit(value):
    return ' '.join(x for x in value if x)


def share_post(r, example=False, driver=None):
    """The editable post draft. Plain text; the only link is the Checkup page."""
    def line(label, value, extra=''):
        return f'{label}: {_unit(value)}{extra}' if value else f'{label}: {MISSING}'
    took = [f'{SHARE_TOOK}. My AI driver type: {driver["title"]}.', driver['post']] if driver else [f'{SHARE_TOOK}.']
    lines = ([f'{SHARE_SAMPLE}. Not real results.', ''] if example else []) + took + ['',
        line('Peak', r['peak']),
        line('Usage', r['daily'], ' (parallel chats each count)'),
        line('Output', r['claims'], ' (AI claims; one task can be reported done more than once)'), '']
    lines += (['What kind of AI driver are you?'] if driver else []) + [SHARE_URL]
    return '\n'.join(lines)


def _logo_data(name):
    return 'data:image/svg+xml;base64,' + b64encode((report.HERE / name).read_bytes()).decode('ascii')


def _wrap(sentence, width):
    lines, line = [], ''
    for word in sentence.split():
        if line and len(line) + 1 + len(word) > width:
            lines.append(line)
            line = word
        else:
            line = f'{line} {word}'.strip()
    return lines + [line] if line else lines


def share_card_svg(r, example=False, driver=None):
    """The 1200×1200 card as self-contained inline SVG (one embedded data: logo, page fonts, no external reference)."""
    font = "font-family=\"Mulish,system-ui,-apple-system,'Segoe UI',sans-serif\""

    def text(x, y, size, weight, fill, value, anchor='start'):
        align = '' if anchor == 'start' else f' text-anchor="{anchor}"'
        return (f'<text x="{x}" y="{y}" {font} font-size="{size}" font-weight="{weight}" fill="{fill}"{align}>'
                f'{esc(value)}</text>')

    def column(x, title, value):
        parts = [text(x, 652, 30, 700, '#00695E', title)]
        if value:
            parts += [text(x, 768, 112, 800, '#1C1C1A', value[0]),
                      text(x, 822, 32, 700, '#1C1C1A', value[1]), text(x, 864, 32, 700, '#1C1C1A', value[2])]
        else:
            parts += [text(x, 748, 56, 800, '#6A6A66', MISSING)]
        return ''.join(parts)
    intro = (f'{SHARE_SAMPLE} · ' if example else '') + 'My AI setup averaged'
    daily = r['daily']
    if driver:      # the type name and its fixed card line sit above the intro; the reading moves down and shrinks
        lines = _wrap(driver['card_line'], 66)
        title = text(68, 196, 40, 800, '#FFFFFF', driver['title']) + ''.join(
            text(68, 238 + 34 * i, 27, 600, '#C7E2D8', line) for i, line in enumerate(lines))
        top = 238 + 34 * len(lines) + 28
        big = (text(68, top + 132, 128, 800, '#FFFFFF', daily[0]) + text(72, top + 190, 42, 700, '#F4F1E8', daily[1])
               if daily else text(68, top + 110, 84, 800, '#FFFFFF', MISSING)
               + text(72, top + 170, 36, 700, '#F4F1E8', 'AI agent-hours a day'))
        intro_y = top + 10
    else:
        title, intro_y = '', 214
        big = (text(68, 392, 156, 800, '#FFFFFF', daily[0]) + text(72, 466, 50, 700, '#F4F1E8', daily[1]) if daily else
               text(68, 372, 96, 800, '#FFFFFF', MISSING) + text(72, 450, 40, 700, '#F4F1E8', 'AI agent-hours a day'))
    label = '; '.join(f'{name}: {_unit(v)}' if v else f'{name}: {MISSING}'
                      for name, v in (('Usage', daily), ('Power', r['peak']), ('Output', r['claims'])))
    return (f'<svg class="share-card" id="share-card" viewBox="0 0 1200 1200" width="1200" height="1200" role="img" '
            f'xmlns="http://www.w3.org/2000/svg" aria-label="{esc((SHARE_SAMPLE + ". ") if example else "")}{esc(SHARE_HEADING)} share card. '
            f'{esc(driver["title"] + ". " + driver["card_line"] + " ") if driver else ""}'
            f'{esc(label)}. {esc(SHARE_TOOK)}. {SHARE_URL_CARD}">'
            '<rect width="1200" height="1200" fill="#F3F7F7"/>'
            f'<image x="68" y="46" width="270" height="36" href="{_logo_data("8hats-lab-primary.svg")}"/>'
            + text(1132, 78, 34, 700, '#1C1C1A', SHARE_HEADING, 'end')
            + '<rect y="134" width="1200" height="440" fill="#00695E"/>'
            + title + text(68, intro_y, 30 if driver else 34, 600, '#F4F1E8', intro) + big
            + '<line x1="574" y1="620" x2="574" y2="868" stroke="#D6E1DE" stroke-width="2"/>'
            + column(68, 'Power', r['peak']) + column(624, 'Output*', r['claims'])
            + '<line x1="68" y1="906" x2="1132" y2="906" stroke="#D6E1DE" stroke-width="2"/>'
            + text(68, 962, 26, 400, '#3A3A38', SHARE_PARALLEL_NOTE) + text(68, 1002, 26, 400, '#3A3A38', '*' + SHARE_CLAIMS_NOTE)
            + ('' if not example else text(68, 1042, 26, 700, '#A35A00', 'Sample card with illustrative data.'))
            + '<rect y="1092" width="1200" height="108" fill="#C7E2D8"/>'
            + text(68, 1157, 30, 700, '#1C1C1A', SHARE_TOOK) + text(1132, 1159, 36, 800, '#00695E', SHARE_URL_CARD, 'end')
            + '</svg>')


def share_html(pkg, example, brand):
    """The share block of the 8Hats edition, or '' (other editions, the public sample, or nothing measured)."""
    if brand.get('name') != '8Hats Lab' or example:
        return ''
    r = share_readings(pkg)
    if not any(r.values()):
        return ''
    withheld = (f'<div class="share-withheld"{"" if pkg.get("_untested_setup") else " hidden"}><p>{esc(SHARE_WITHHELD)} '
                f'<a href="{SHARE_FEEDBACK_URL}" target="_blank" rel="noopener">Tell us how it went</a></p></div>')
    head = ('<section class="card pad share" id="share" aria-labelledby="share-heading" data-contract="diagnostic.share">'
            '<h2 id="share-heading">Share your Checkup</h2>')
    if pkg.get('_untested_setup'):
        return head + withheld + '</section>'
    driver = share_driver(pkg, brand)
    post = share_post(r, example, driver)
    sample = f'<p class="badge room"><i></i>{SHARE_SAMPLE}</p>' if example else ''
    # One prominent «Share on LinkedIn» button. Its click only opens the preview below
    # (native <details>, works without scripts); it never opens LinkedIn or publishes anything.
    return (head + withheld + '<div class="share-live">'
            '<p class="small">Show three readings from this report on LinkedIn. You see the card and the post first.</p>'
            '<details class="share-open" id="share-open">'
            f'<summary class="btn linkedin" id="share-linkedin">{LINKEDIN_ICON}Share on LinkedIn</summary>'
            '<div class="share-panel">'
            '<p class="small">Preview the image and the post first. Nothing is published: you paste them yourself. '
            'Paste the image first, then copy the post.</p>' + sample +
            f'<div class="share-grid"><figure class="share-preview">{share_card_svg(r, example, driver)}</figure>'
            '<div class="share-side"><label for="share-post"><b>Post text</b> <span class="small">You can edit it.</span></label>'
            f'<textarea class="field" id="share-post" rows="10" spellcheck="true">{esc(post)}</textarea>'
            '<div class="share-actions">'
            f'<button type="button" class="btn primary js-only" id="share-copy-image">{COPY_ICON}1. Copy image</button>'
            f'<button type="button" class="btn secondary js-only" id="share-copy-post">{COPY_ICON}2. Copy post</button>'
            '<button type="button" class="btn secondary js-only" id="share-download">Download PNG</button></div>'
            '<p class="small" id="share-status" role="status"></p>'
            '<noscript><p class="small">Scripts are off: take a screenshot of the card and copy the post from the box.</p></noscript>'
            '</div></div><p class="small">The card shows only these three readings. Your report stays private.</p>'
            '</div></details></div></section>')


SHARE_CSS = """
.share-open{margin-top:12px}.share-open>summary{list-style:none}.share-open>summary::-webkit-details-marker{display:none}
.btn.linkedin{background:var(--ink);border-color:var(--ink);color:var(--text-on-dark);min-height:48px;padding:0 24px;font-size:16px;line-height:22px;white-space:normal;text-align:center}
.btn.linkedin svg{width:24px;height:24px}
.btn.linkedin:hover{background:var(--band-dark);color:#FFFFFF}
.btn.linkedin:focus-visible{outline:3px solid var(--jade);outline-offset:3px}
.share-open[open]>summary{margin-bottom:12px}
@media(max-width:860px){.btn.linkedin{width:100%}}
.driver h2{font-size:24px;line-height:1.25;margin-top:2px}.driver .lead{margin:8px 0 10px;max-width:70ch}
.share h2+.small,.share-live>.small:first-child{margin-top:6px}
.share .badge{margin-top:10px}
.share-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;margin:16px 0 12px;align-items:start}
.share-preview{margin:0}.share-preview svg{display:block;width:100%;height:auto;border:1px solid var(--line);border-radius:6px}
.share-side label{display:block}.share-side .field{margin-top:8px;resize:vertical;min-height:220px}
.share-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
.share-withheld[hidden]{display:none}
body>[role=note]~main .share-live,body>[role=note]~main .driver{display:none}body>[role=note]~main .share-withheld{display:block}
@media(max-width:860px){.share-grid{grid-template-columns:minmax(0,1fr)}.share-actions .btn{width:100%}}
"""

# Browser-side PNG and clipboard. No fetch, XHR, beacon or socket; the only image sources are data: and blob: URLs.
SHARE_SCRIPT = """<script>
(() => {
  const root = document.getElementById('share');
  if (!root || document.querySelector('body>[role=note]') || !root.querySelector('.share-live')) return;
  const svg = document.getElementById('share-card');
  const post = document.getElementById('share-post');
  const status = document.getElementById('share-status');
  const say = text => { status.textContent = text; };
  const fontCss = () => {
    let css = '';
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of rules) if (rule.type === 5) css += rule.cssText + '\\n';
    }
    return css;
  };
  const png = () => new Promise((resolve, reject) => {
    const clone = svg.cloneNode(true);
    clone.removeAttribute('class');
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = fontCss();
    clone.insertBefore(style, clone.firstChild);
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1200;
        canvas.getContext('2d').drawImage(image, 0, 0, 1200, 1200);
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('png')), 'image/png');
      } catch (error) { reject(error); }
    };
    image.onerror = () => reject(new Error('svg'));
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone));
  });
  const download = async () => {
    const blob = await png();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = '8hats-checkup-card.png';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  };
  document.getElementById('share-copy-image').addEventListener('click', async () => {
    try {
      if (!(window.isSecureContext && navigator.clipboard && navigator.clipboard.write && window.ClipboardItem)) throw new Error('clipboard');
      await navigator.clipboard.write([new ClipboardItem({'image/png': png()})]);
      say('Image copied. Paste it into your post, then copy the post.');
    } catch {
      say('Your browser did not allow copying the image. Use Download PNG and attach the file.');
      document.getElementById('share-download').focus();
    }
  });
  document.getElementById('share-copy-post').addEventListener('click', async () => {
    const text = post.value;
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); say('Post copied.'); return; } catch { /* selection fallback */ }
    }
    post.focus();
    post.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* manual copy */ }
    say(copied ? 'Post copied.' : 'The post is selected. Press Cmd+C / Ctrl+C to copy it.');
  });
  document.getElementById('share-download').addEventListener('click', async () => {
    try { await download(); say('PNG saved to your downloads.'); }
    catch { say('The image could not be made here. Take a screenshot of the card instead.'); }
  });
})();
</script>"""


def page(pkg, *, readings, lead, assistants, period, window_note, notices, notes, brand, head, copy_rev, copy_script,
         example=False):
    """Render the report. `notices` is ready HTML (scan and sample banners); `notes` is plain text about limits.

    `readings` and `lead` (the old 1–5 dial scores) are accepted for the shared interface and not shown (2.1-R1: no grade).
    The 8Hats edition renders the Clay Pit Crew kit page instead (basic_report_data.kit_page).
    """
    if brand.get('name') == '8Hats Lab':
        import basic_report_data
        return basic_report_data.kit_page(pkg, example=example, brand=brand, copy_rev=copy_rev, copy_script=copy_script)
    f = facts(pkg)
    share = driver_html(pkg, example, brand) + share_html(pkg, example, brand)
    share_line = share + '\n' if share else ''
    context, scope = header_facts(pkg, assistants, period, window_note)
    fonts_path = report.HERE / 'report-fonts.css'
    fonts = fonts_path.read_text(encoding='utf-8') if fonts_path.is_file() else ''

    def logo(name):
        return 'data:image/svg+xml;base64,' + b64encode((report.HERE / name).read_bytes()).decode('ascii')
    by = (f'<span class="by">by <img alt="8Hats Lab" src="{logo(brand["parent_logo"])}"></span>'
          if brand['logo'] != brand['parent_logo'] else '')
    year = f'{period[-4:]} ' if period[-4:].isdigit() else ''
    role = pkg.get('_role')            # only a role the person gave; never guessed
    context = ' · '.join(x for x in (f'Role: {role.capitalize()}' if role in ('founder', 'owner', 'executive') else '',
                                     context) if x)
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="diagnostic-report-copy" content="{copy_rev}">
<meta name="design-system" content="8hats/design-system@{report.DESIGN_SYSTEM_COMMIT}">
<title>{brand["name"]} · {head}</title>
<style>{fonts}{report.design_tokens()}{CSS}{SHARE_CSS if share else ''}</style></head><body>
<header class="mast"><div class="wrap between"><div class="row">{site_link(SITE + "/", "logo", f'<img class="logo" alt="{brand["name"]}" width="{brand["width"]}" src="{logo(brand["logo"])}">')}{by}<span class="local">8Hats AI Executive Checkup · Local Read-Only Report{' · Example' if example else ''}</span></div>
<p class="trust">{SHIELD_ICON}No chat text in the Checkup upload</p></div></header>
<main class="wrap">
<div class="head between"><div><h1 id="checkup">Your 8Hats AI Executive Checkup</h1>{f'<p>{esc(context)}</p>' if context else ''}{f'<p class="small">{esc(scope)}</p>' if scope else ''}{notices}{f'<p class="small">{esc(notes)}</p>' if notes else ''}<div class="small history">{report.assistant_history_html(pkg)}</div></div>
</div>
<section class="hero" id="hero" aria-label="How often your sessions overlapped">
<div class="card dialcard">{frequency_html(pkg)}</div>
{scale_autonomy_html(pkg)}
{invitation_html(pkg, example)}
</section>
{share_line}{business_html(pkg, f)}
{mix_html(pkg)}
{'' if pkg.get('scan_reasons') else rule_html(assistants)}
{setup_html(pkg)}
{unlock_html(pkg, example)}
</main>
<footer class="wrap between small"><span>© {year}8Hats Lab</span><span>{site_link(SITE + "/", "footer-home", "8hats.ai")} · {site_link(SITE + "/articles", "footer-articles", "Articles")}</span></footer>
{SCRIPT}{copy_script}{SHARE_SCRIPT if share else ''}</body></html>
'''
