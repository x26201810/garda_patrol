/* Rendering, history and the ask flow. The policy engine is in app.js. */
let STATE = null;
let STATE_SUMMARY = {};
let ACTIVE_TAB = 'rec';
const HISTORY_KEY = 'gpp_history_v1';   // kept in this browser only; never sent to the AI
const HISTORY_MAX = 10;

const fmt0 = x => Number(x).toLocaleString('en-IE', {maximumFractionDigits: 0});
const fmt1 = x => Number(x).toLocaleString('en-IE', {maximumFractionDigits: 1});
const fmt2 = x => Number(x).toLocaleString('en-IE', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const lvlBadge = l => `<span class="lvl ${l}">${l}</span>`;
const yes = (on, text) => on ? `<span class="yes">✓ ${text}</span>` : '<span class="muted">–</span>';
const timeIE = iso => iso ? new Date(iso).toLocaleTimeString('en-IE', {hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin'}) : 'n/a';
const cityVar = u => `var(--c-${u}, #7a8796)`;
const dot = u => `<span class="dot" style="background:${cityVar(u)}"></span>`;
const attr = s => esc(s).replace(/'/g, '&#39;');
const table = (cls, head, body, foot = '') =>
  `<div class="tablewrap"><table class="${cls}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table></div>`;
const busTriggered = u => u.options.some(o => o.startsWith('Transport-hub'));
const darkTriggered = u => u.options.some(o => o.startsWith('After-dark'));

// ---------------------------------------------------------------- top of page
function renderHeader(res) {
  document.getElementById('qlabel').innerHTML = (STATE?.data?.snapshot ? '<strong>SNAPSHOT TEST MODE</strong><br>' : '') +
    `Quarter <strong>Q${res.quarter}</strong> · pool <strong>${res.pool} h</strong><br>computed ${new Date(res.computed_at).toLocaleString('en-IE', {timeZone: 'Europe/Dublin'})}`;
}

function renderKpis(data, res, ok) {
  const total = ok.reduce((t, u) => t + (u.hours || 0), 0);
  const sumMin = ok.reduce((t, u) => t + Math.min(u.min, u.max), 0);
  const counts = ['Critical', 'High', 'Elevated', 'Normal'].map(l => [l, ok.filter(u => u.level === l).length]).filter(x => x[1]);
  const bus = ok.filter(busTriggered).map(u => u.label);
  const warn = ok.filter(u => u.working.warning?.level && u.working.warning.level !== 'green');
  const close = ok.filter(u => u.working.nearest_threshold).sort((a, b) => a.working.nearest_threshold.margin - b.working.nearest_threshold.margin)[0];
  const dark = ok.filter(darkTriggered).map(u => u.label);
  const nights = ok.map(u => u.working.darkness?.night_hours).filter(x => x != null);
  const tiles = [
    {cls: total === res.pool ? 'ok' : 'warn', label: 'Hours allocated', value: `${total}<small> / ${res.pool} h</small>`,
     note: `${sumMin} h guaranteed minimums · ${res.pool - sumMin} h shared by weight`},
    {cls: counts.some(c => c[0] === 'Critical') ? 'crit' : 'warn', label: 'Levels tonight',
     small: true, value: counts.map(([l, n]) => `<span style="white-space:nowrap">${n}<small> ${l}</small></span>`).join('<br>'), note: 'Each city judged against its own 2015–2025 history'},
    {cls: bus.length || warn.length ? 'warn' : 'ok', label: 'Live triggers', value: `${bus.length + warn.length}`,
     note: `Bus ≥15%: ${bus.length ? bus.map(esc).join(', ') : 'none'} · Warnings: ${warn.length ? warn.map(u => esc(u.label) + ' ' + esc(u.working.warning.level)).join(', ') : 'none in force'}`},
    close ? {cls: close.working.nearest_threshold.margin < 0.02 ? 'warn' : 'ok', label: 'Closest call', small: true, value: esc(close.label),
     note: `${pct(close.working.nearest_threshold.margin, 2)} ${close.working.nearest_threshold.side} ${close.working.nearest_threshold.name}: its level could flip`} : null,
    nights.length ? {cls: 'ok', label: 'Night tonight', value: `${fmt1(Math.max(...nights))}<small> h max</small>`,
     note: `After-dark burglary patrol: ${dark.length ? dark.map(esc).join(', ') : 'none'}`} : null,
  ].filter(Boolean);
  document.getElementById('kpis').innerHTML = tiles.map(t =>
    `<div class="kpi ${t.cls}"><div class="k-label">${t.label}</div><div class="k-value${t.small ? ' sm' : ''}">${t.value}</div><div class="k-note">${t.note}</div></div>`).join('');
}

function renderSplit(res, ok) {
  const total = ok.reduce((t, u) => t + (u.hours || 0), 0);
  const segs = ok.filter(u => u.hours > 0).map(u => {
    const minPart = Math.min(u.min, u.hours), w = u.hours / res.pool * 100;
    const tip = `<b>${esc(u.label)}</b>: ${u.hours} h (${pct(u.hours / res.pool)} of pool)<br>${minPart} h minimum + ${u.hours - minPart} h by weight · max ${u.max}`;
    return `<div class="seg" style="flex:0 0 calc(${w}% - 2px);background:${cityVar(u.unit)}" data-tip='${attr(tip)}'><span class="seg-min" style="width:${minPart / u.hours * 100}%"></span><span class="seg-txt">${w > 7 ? `${esc(u.label.split(' ')[0])} ${u.hours}` : ''}</span></div>`;
  });
  if (total < res.pool) segs.push(`<div class="seg unalloc" style="flex:1" data-tip='${attr(`<b>Unallocated</b>: ${res.pool - total} h could not be placed`)}'>${res.pool - total} h unplaced</div>`);
  document.getElementById('split').innerHTML = `<div class="split">${segs.join('')}</div>
    <div class="legend">${ok.map(u => `<span><span class="sw" style="background:${cityVar(u.unit)}"></span>${esc(u.label)} <b>${u.hours} h</b></span>`).join('')}</div>`;
}

function gauge(u) {
  const P = u.working.projected;
  const lo = Math.min(P.p50 * 0.88, P.value * 0.97), hi = Math.max(P.p90 * 1.06, P.value * 1.03);
  const x = v => (v - lo) / (hi - lo) * 100;
  const bands = [['b-n', lo, P.p50, 'Normal: below P50'], ['b-e', P.p50, P.p75, 'Elevated: P50 to P75'],
                 ['b-h', P.p75, P.p90, 'High: P75 to P90'], ['b-c', P.p90, hi, 'Critical: P90 and above']];
  const n = u.working.nearest_threshold || {};
  const tip = `<b>Projected Q${STATE.res.quarter} demand ${fmt1(P.value)}</b><br>P50 ${fmt1(P.p50)} · P75 ${fmt1(P.p75)} · P90 ${fmt1(P.p90)}` +
              (n.name ? `<br>${pct(n.margin, 2)} ${n.side} ${n.name}` : '');
  return `<div data-tip='${attr(tip)}'>
    <div class="gauge-title"><span>Projected demand vs own history</span><span>${fmt0(P.value)}</span></div>
    <div class="gauge">${bands.map(([c, a, b]) => `<span class="band ${c}" style="flex:0 0 calc(${x(b) - x(a)}% - 2px)"></span>`).join('')}
      <span class="marker" style="left:${x(P.value)}%"></span></div>
    <div class="gauge-scale">P50 ${fmt0(P.p50)} · P75 ${fmt0(P.p75)} · P90 ${fmt0(P.p90)}${u.base_level !== u.level ? ` · base ${u.base_level}, raised one level` : ''}</div></div>`;
}

function renderCities(ok) {
  document.getElementById('cities').innerHTML = ok.map(u => {
    const W = u.working, D = W.darkness || {}, B = W.bus || {}, wl = W.warning?.level;
    const minPart = Math.min(u.min, u.hours), max = u.max || 1;
    const chips = [
      D.night_hours != null ? `<span class="chip${darkTriggered(u) ? ' on' : ''}" data-tip='${attr(`Night ${fmt2(D.night_hours)} h (quarter mean ${fmt2(D.quarter_mean)} h) · darkness slope ${fmt2(D.slope_pct_per_h)}%/h, ${esc(String(D.slope_source).split(' ')[0])}`)}'>🌙 ${fmt1(D.night_hours)} h night</span>` : '<span class="chip">🌙 n/a</span>',
      B.status === 'ok' ? `<span class="chip${busTriggered(u) ? ' on' : ''}" data-tip='${attr(`${B.cancelled + B.delayed} of ${B.trips} trips cancelled or &gt;10 min late · trigger 15%`)}'>🚌 ${pct(B.disruption_rate)} buses disrupted</span>`
        : `<span class="chip">🚌 ${B.status === 'n/a' ? 'no city routes' : 'bus data ' + esc(B.status || 'unavailable')}</span>`,
      wl ? `<span class="chip${wl !== 'green' ? ' alert' : ''}">⚠ ${wl === 'green' ? 'no warning' : esc(wl) + ' warning'}${W.warning.rehearsal ? ' (REHEARSAL)' : ''}</span>` : '<span class="chip">⚠ warnings n/a</span>',
    ];
    return `<article class="city" style="--cc:${cityVar(u.unit)}">
      <div class="city-head"><div class="city-name">${esc(u.label)}${(() => { const s = STATE_SUMMARY[u.unit]?.label || ''; return s && s !== u.label ? `<small>${esc(s)}</small>` : ''; })()}</div>${lvlBadge(u.level)}</div>
      <div>
        <div class="hours"><span class="big">${u.hours}</span><span class="unit">h</span>
          <span class="range">min ${u.min} · max ${u.max}${u.fixed ? '<br><b>fixed at minimum</b>' : ''}</span></div>
        <div class="track" data-tip='${attr(`${minPart} h guaranteed minimum + ${u.hours - minPart} h by weight, of a ${u.max} h maximum`)}'>
          <span class="t-min" style="width:${minPart / max * 100}%"></span><span class="t-add" style="width:${(u.hours - minPart) / max * 100}%"></span></div>
        <div class="mini-label"><span>0</span><span>max ${u.max}</span></div>
      </div>
      ${gauge(u)}
      <div class="chips">${chips.join('')}</div>
      <ul class="opts">${u.options.map(o => `<li>${esc(o)}</li>`).join('')}</ul>
      ${u.flags.length ? `<div class="flags">${u.flags.map(f => `<div class="flag">⚑ ${esc(f)}</div>`).join('')}</div>` : ''}
    </article>`;
  }).join('');
}

// ---------------------------------------------------------------- detail tabs (the table view)
function renderTabs(data, res, ok) {
  const q = res.quarter;
  const total = ok.reduce((t, u) => t + (u.hours || 0), 0);
  const sumMin = ok.reduce((t, u) => t + Math.min(u.min, u.max), 0);
  const sumW = ok.filter(u => !u.fixed).reduce((t, u) => t + u.weight, 0);
  const name = u => `${dot(u.unit)}<strong>${esc(u.label)}</strong>`;

  const t1 = table('', '<th>City</th><th>Level</th><th class="num">Extra hours</th><th class="num">Allowed</th><th>Recommended options</th><th>Points to note</th>',
    ok.map(u => `<tr><td>${name(u)}</td><td>${lvlBadge(u.level)}</td><td class="num"><strong>${u.hours}</strong></td><td class="num">${u.min}–${u.max}</td>
      <td>${u.options.map(esc).join('<br>')}</td><td>${u.flags.length ? u.flags.map(esc).join('<br>') : '<span class="muted">–</span>'}</td></tr>`).join(''),
    `<tfoot><tr><td colspan="2">Total</td><td class="num">${total}</td><td class="num">of ${res.pool}</td><td colspan="2" class="muted">Without approval by 16:00, each city gets its minimum (${sumMin} h).</td></tr></tfoot>`);

  const thr = (v, p) => `<td class="num${v >= p ? ' passed' : ''}">${fmt1(p)}</td>`;
  const t2 = `<p class="note">CSO CJQ06 recorded incidents, thresholds ${esc(data.summary.meta.reference_window)}. Shaded thresholds are the ones the projection has reached.</p>` +
    table('', `<th>City</th><th class="num">Projected Q${q}</th><th class="num">P50</th><th class="num">P75</th><th class="num">P90</th><th>Base level</th><th class="num">Quarters above P90 (last 8)</th><th>Final level</th><th>Closest threshold</th>`,
    ok.map(u => { const P = u.working.projected, n = u.working.nearest_threshold || {};
      return `<tr><td>${name(u)}</td><td class="num"><strong>${fmt1(P.value)}</strong></td>${thr(P.value, P.p50)}${thr(P.value, P.p75)}${thr(P.value, P.p90)}
        <td>${lvlBadge(u.base_level)}</td><td class="num">${STATE_SUMMARY[u.unit]?.quarters_above_p90_last8 ?? ''}</td>
        <td>${lvlBadge(u.level)}${u.base_level !== u.level ? '<div class="muted">raised one level</div>' : ''}</td>
        <td class="${n.margin < 0.02 ? 'close' : ''}">${n.name ? `${pct(n.margin, 2)} ${n.side} ${n.name}` : ''}</td></tr>`; }).join(''));

  const t3 = `<p class="note">Warnings read ${timeIE(data.live.sources?.warnings?.fetched_at)}, buses ${timeIE(data.live.sources?.bus?.fetched_at)}; darkness from sunrise-sunset.org.</p>` +
    table('', '<th>City</th><th>Met Éireann warning</th><th class="num">Night hours</th><th class="num">Darkness slope</th><th>After-dark patrol</th><th class="num">Buses disrupted</th><th>Hub patrol</th><th>Sheet notes</th>',
    ok.map(u => { const W = u.working, D = W.darkness || {}, B = W.bus || {};
      const warn = W.warning?.level ? `<span class="wl ${W.warning.level}">${esc(W.warning.level)}</span>${W.warning.rehearsal ? ' <strong>REHEARSAL</strong>' : ''}` : '<span class="muted">unavailable</span>';
      const busTxt = B.status === 'ok' ? `${pct(B.disruption_rate)}<div class="muted">${B.cancelled + B.delayed} of ${B.trips} trips</div>`
                   : B.status === 'n/a' ? '<span class="muted">n/a (no city routes)</span>' : `<span class="muted">${esc(B.status || 'unavailable')}</span>`;
      return `<tr><td>${name(u)}</td><td>${warn}</td><td class="num">${D.night_hours != null ? fmt2(D.night_hours) : '–'}</td>
        <td class="num">${D.night_hours != null ? `${fmt2(D.slope_pct_per_h)}%/h<div class="muted">${esc(String(D.slope_source).split(' ')[0])}</div>` : '–'}</td>
        <td>${yes(darkTriggered(u), 'added')}</td><td class="num">${busTxt}</td><td>${yes(busTriggered(u), 'added')}</td>
        <td>${W.notes && W.notes !== '(none)' ? esc(W.notes) : '<span class="muted">–</span>'}</td></tr>`; }).join(''));

  const t4 = `<p class="note">Minimums first (${sumMin} h), then the remaining ${res.pool - sumMin} h by final weight (demand share × level weight × live modifier × notes weight), rounded down; leftover hours go one at a time in tie-break order: ${res.tiebreak_order.join(' › ')}.</p>` +
    table('', '<th>City</th><th class="num">Minimum</th><th class="num">Final weight</th><th class="num">Share of weight</th><th class="num">Exact hours</th><th class="num">Tie-break +1</th><th class="num">Final hours</th>',
    ok.map(u => { const bonus = u.exact != null ? u.hours - Math.floor(u.exact + 1e-9) : 0;
      return `<tr><td>${name(u)}${u.fixed ? ' <span class="muted">(fixed)</span>' : ''}</td><td class="num">${u.min}</td><td class="num">${u.weight.toFixed(4)}</td>
        <td class="num">${u.fixed ? '–' : pct(u.weight / sumW)}</td><td class="num">${fmt2(u.exact ?? u.hours)}</td><td class="num">${bonus ? '+' + bonus : ''}</td><td class="num"><strong>${u.hours}</strong></td></tr>`; }).join(''),
    `<tfoot><tr><td>Total</td><td class="num">${sumMin}</td><td class="num">${sumW.toFixed(4)}</td><td></td><td></td><td></td><td class="num">${total}</td></tr></tfoot>`);

  const flat = (o, pre = '') => Object.entries(o).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) ? flat(v, pre + k + ' › ') : [[pre + k.replace(/_/g, ' '), Array.isArray(v) ? v.join(', ') : v]]);
  const t5 = `<p class="note">Every number used for each city, with its source and fetch time.</p>` + ok.map(u =>
    `<details class="wk"><summary>${dot(u.unit)}${esc(u.label)}</summary><table class="kv">${
      flat(u.working).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(typeof v === 'number' ? +v.toFixed(4) : v)}</td></tr>`).join('')}</table></details>`).join('');

  const tabs = [['rec', 'Recommendation', t1], ['why', 'Why each level', t2], ['live', 'Live conditions', t3], ['pool', 'How hours are shared', t4], ['work', 'Every number used', t5]];
  document.getElementById('tabs').innerHTML = tabs.map(([id, label]) =>
    `<button class="tab" role="tab" data-tab="${id}" aria-selected="${id === ACTIVE_TAB}">${label}</button>`).join('');
  document.getElementById('panels').innerHTML = tabs.map(([id, , html]) => `<div class="panel" data-panel="${id}" ${id === ACTIVE_TAB ? '' : 'hidden'}>${html}</div>`).join('');
}

document.getElementById('tabs').addEventListener('click', e => {
  const b = e.target.closest('.tab'); if (!b) return;
  ACTIVE_TAB = b.dataset.tab;
  document.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', t.dataset.tab === ACTIVE_TAB));
  document.querySelectorAll('.panel').forEach(p => p.hidden = p.dataset.panel !== ACTIVE_TAB);
});

function renderDecision(data, res) {
  const ok = res.units.filter(u => !u.error);
  renderHeader(res);
  renderKpis(data, res, ok);
  renderSplit(res, ok);
  renderCities(ok);
  renderTabs(data, res, ok);
  return ok;
}

// Minimal, safe Markdown → HTML for the AI's answer: text is escaped first, then only
// our own tags are added (tables, headings, lists, bold, italic, code).
function md(src) {
  const inline = t => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:]|$)/g, '$1<em>$2</em>');
  const lines = String(src).replace(/\r/g, '').split('\n');
  const isRow = l => /^\s*\|/.test(l);
  const isItem = l => /^\s*([-*•]|\d+[.)])\s+/.test(l);
  const cells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  let html = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (isRow(l)) {
      const rows = [];
      while (i < lines.length && isRow(lines[i])) rows.push(lines[i++]);
      const body = rows.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r)).map(cells);
      const head = body.shift() || [];
      const numCol = head.map((_, c) => body.length && body.every(r => /^[\s\d.,%+\-–()h€$]*$/.test(r[c] || '') && /\d/.test(r[c] || '')));
      html += `<div class="tablewrap"><table><thead><tr>${head.map((h, c) => `<th${numCol[c] ? ' class="num"' : ''}>${inline(h)}</th>`).join('')}</tr></thead><tbody>${
        body.map(r => `<tr>${head.map((_, c) => `<td${numCol[c] ? ' class="num"' : ''}>${inline(r[c] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    } else if (/^#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*:?\s*$/.test(l)) {
      html += `<h3>${inline(l.replace(/^#+\s*/, '').replace(/^\s*\*\*|\*\*:?\s*$/g, ''))}</h3>`; i++;
    } else if (isItem(l)) {
      const stack = [];
      while (i < lines.length && (isItem(lines[i]) || (/^\s+\S/.test(lines[i]) && stack.length))) {
        const m = lines[i].match(/^(\s*)([-*•]|\d+[.)])\s+(.*)$/);
        if (!m) { html += ' ' + inline(lines[i].trim()); i++; continue; }
        const ind = m[1].length, type = /\d/.test(m[2]) ? 'ol' : 'ul';
        while (stack.length && ind < stack[stack.length - 1].ind) html += `</li></${stack.pop().type}>`;
        const top = stack[stack.length - 1];
        if (top && ind === top.ind) html += '</li>';
        else { html += `<${type}>`; stack.push({ind, type}); }
        html += '<li>' + inline(m[3]); i++;
      }
      while (stack.length) html += `</li></${stack.pop().type}>`;
    } else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !isRow(lines[i]) && !isItem(lines[i]) && !/^#{1,6}\s/.test(lines[i])) para.push(lines[i++].trim());
      html += `<p>${para.map(inline).join('<br>')}</p>`;
    }
  }
  return html;
}

function renderSources(data) {
  const L = data.live, S = L.sources || {};
  const box = (title, body) => `<div class="src"><strong>${title}</strong>${body}</div>`;
  const warnings = L.warnings ? (L.warnings.length ? L.warnings.map(w => `${esc(w.level)} ${esc(w.type)} – ${esc((w.regions || []).join(', '))}`).join('<br>') : 'No warnings in force') : 'unavailable';
  const lines = f => Object.entries(L.units || {}).map(([u, v]) => `${dot(u)}${esc(u)}: ${f(v)}`).join('<br>');
  const sunLines = lines(v => v.sun ? `${v.sun.night_hours} h night` : 'n/a');
  const busLines = lines(v => { const b = v.bus; if (!b) return 'unavailable'; if (b.status === 'n/a') return 'n/a (no city routes)';
    return `${b.cancelled + b.delayed}/${b.trips} trips disrupted (${pct(b.disruption_rate || 0)})`; });
  const fc = lines(v => v.forecast ? `${v.forecast.evening_rain_mm} mm, ≤${v.forecast.max_rain_probability}% rain, min ${v.forecast.min_temp_c}°C` : 'n/a');
  document.getElementById('sources').innerHTML = [
    box('📋 Google Sheet', `units, hours, rehearsal, notes<br>${data.sheet.length} rows · read ${new Date(data.sheetFetchedAt).toLocaleTimeString('en-IE')}`),
    box('📊 Stored summary (CSO CJQ06)', `218,960 rows · latest quarter ${esc(data.summary.meta.latest_quarter)}<br>thresholds ${esc(data.summary.meta.reference_window)}`),
    box('⚠ Met Éireann warnings', `${warnings}<br><span class="muted">read ${esc(S.warnings?.fetched_at || 'n/a')}</span>`),
    box('🌙 sunrise-sunset.org (tonight)', sunLines),
    box('🚌 NTA live buses', `cancelled or &gt;10 min late<br>${busLines}<br><span class="muted">read ${esc(S.bus?.fetched_at || 'n/a')}</span>`),
    box('🌧 Met Éireann forecast (context only)', fc),
  ].join('');
}

async function refresh() {
  const status = document.getElementById('status');
  const alerts = document.getElementById('alerts');
  status.textContent = 'Reading the Sheet, stored summary and live sources…';
  const data = await loadAll();
  const res = applyPolicy(data.sheet, data.summary, data.live, data.now);
  STATE_SUMMARY = Object.fromEntries(data.summary.units.map(u => [u.unit, u]));
  STATE = {data, res};
  renderDecision(data, res);
  renderSources(data);
  const errs = (data.live.errors || []).concat(data.live.error ? [data.live.error] : []);
  let html = data.snapshot ? `<div class="banner red"><strong>SNAPSHOT TEST MODE (${esc(data.snapshot.id)})</strong>: frozen data captured ${esc(new Date(data.snapshot.captured_at).toLocaleString('en-IE', {timeZone: 'Europe/Dublin'}))}. Not live advice. <a href="./">Back to live</a></div>` : '';
  html += res.units.filter(u => u.error).map(u => `<div class="banner red">${esc(u.unit)}: ${esc(u.error)}</div>`).join('');
  html += res.notes.map(n => `<div class="banner${/ESCALATE/.test(n) ? ' red' : ''}">${esc(n)}</div>`).join('');
  html += errs.map(e => `<div class="banner">Live source problem: ${esc(e)}. The rule that uses it is not applied and is flagged on the city card.</div>`).join('');
  if (res.units.some(u => (u.flags || []).some(f => f.startsWith('REHEARSAL'))))
    html += '<div class="banner"><strong>REHEARSAL values are set in the Sheet.</strong> This is a what-if, not tonight\'s live advice.</div>';
  alerts.innerHTML = html;
  status.textContent = `Data read at ${new Date().toLocaleTimeString('en-IE')}.`;
  return STATE;
}

// ---------------------------------------------------------------- question history (browser only)
const loadHistory = () => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch (e) { return []; } };
const saveHistory = h => { try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, HISTORY_MAX))); } catch (e) { /* storage full or blocked */ } };

function renderHistory(openFirst = false) {
  const h = loadHistory();
  document.getElementById('histcount').textContent = h.length ? `last ${h.length} of up to ${HISTORY_MAX}, newest first` : '';
  document.getElementById('history').innerHTML = h.length ? h.map((e, i) => `
    <details class="qa"${openFirst && i === 0 ? ' open' : ''}>
      <summary><span class="q">${esc(e.q)}</span><span class="when">${esc(new Date(e.t).toLocaleString('en-IE', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}))}</span></summary>
      <div class="answer">${checkBox(e)}${md(e.a)}<p class="muted">${e.snapshot ? `<strong>Snapshot ${esc(e.snapshot)}</strong> · ` : ''}${e.model ? `Model ${esc(e.model)}` : ''}${e.inTok ? ` · ${e.inTok} input / ${e.outTok} output tokens` : ''} · data read ${esc(new Date(e.t).toLocaleTimeString('en-IE'))}</p></div>
    </details>`).join('') : '<div class="empty">No questions yet. Type one above and press Ask.</div>';
}

// Result of the automatic hours check, shown at the top of each saved answer.
function checkBox(e) {
  if (!e.computed) return '';                      // answers saved before the check existed
  const c = checkAnswerHours(e.a, e.computed);
  if (c.issues.length) return `<div class="check bad"><strong>⚠ Automatic check: the AI's hours differ from the page's computed result.</strong> Use the page's figures.<ul>${c.issues.map(i => `<li>${esc(i)}</li>`).join('')}</ul></div>`;
  if (c.checked) return `<div class="check ok">✓ Automatic check: all ${c.checked} hour figures in this answer's tables match the page's computed result.</div>`;
  return '';
}

async function ask(question) {
  const btns = document.querySelectorAll('button');
  const st = document.getElementById('askstatus');
  btns.forEach(b => b.disabled = true);
  st.className = 'loading';
  st.textContent = 'Re-reading data and recomputing…';
  try {
    const s = await refresh();
    st.textContent = 'Asking the AI to explain the computed result…';
    // Only this question and tonight's computed context are sent; history is never sent.
    const r = await fetch(CONFIG.PROXY, {
      method: 'POST',
      headers: {'Content-Type': 'text/plain;charset=utf-8'},   // simple request: no CORS preflight
      body: JSON.stringify({question, context: contextFor(s.data, s.res)}),
    }).then(r => r.json());
    st.className = '';
    if (r.error) { st.textContent = 'Could not get an explanation: ' + r.error + '. The cards and tables above are still the policy result computed in this page.'; return; }
    const h = loadHistory();
    const ok = s.res.units.filter(u => !u.error);
    h.unshift({q: question, a: r.answer, t: new Date().toISOString(), model: r.model,
               inTok: r.usage?.input_tokens, outTok: r.usage?.output_tokens,
               snapshot: s.data.snapshot?.id,
               // the hours the page computed for THIS question, so the check never uses later live data
               computed: {pool: s.res.pool, hours: Object.fromEntries(ok.map(u => [u.unit, u.hours]))}});
    saveHistory(h);
    renderHistory(true);
    document.getElementById('question').value = '';
    st.textContent = '';
  } catch (e) {
    st.className = '';
    st.textContent = 'Error: ' + e;
  } finally {
    btns.forEach(b => b.disabled = false);
  }
}

document.getElementById('ask').addEventListener('click', () => {
  const q = document.getElementById('question').value.trim();
  if (q) ask(q);
});
document.getElementById('question').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) document.getElementById('ask').click();
});
document.getElementById('startover').addEventListener('click', () => {
  if (loadHistory().length && !confirm('Clear the saved questions and answers in this browser?')) return;
  try { localStorage.removeItem(HISTORY_KEY); } catch (e) { /* ignore */ }
  document.getElementById('question').value = '';
  document.getElementById('askstatus').textContent = '';
  renderHistory();
});
document.getElementById('refresh').addEventListener('click', () =>
  refresh().catch(e => { document.getElementById('status').textContent = 'Could not load data: ' + e; }));

// ---------------------------------------------------------------- tooltip
const tip = document.getElementById('tip');
document.addEventListener('mouseover', e => {
  const t = e.target.closest('[data-tip]');
  if (!t) { tip.style.display = 'none'; return; }
  tip.innerHTML = t.dataset.tip;   // tip text is built from escaped values only
  tip.style.display = 'block';
});
document.addEventListener('mousemove', e => {
  if (tip.style.display !== 'block') return;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.min(e.clientX + 14, innerWidth - w - 8) + 'px';
  tip.style.top = (e.clientY + 18 + h > innerHeight ? e.clientY - h - 12 : e.clientY + 18) + 'px';
});

renderHistory();
refresh().catch(e => { document.getElementById('status').textContent = 'Could not load data: ' + e; });
