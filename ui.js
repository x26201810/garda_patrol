/* Rendering and the ask flow. The policy engine is in app.js. */
let STATE = null;
let STATE_SUMMARY = {};
const fmt1 = x => Number(x).toLocaleString('en-IE', {maximumFractionDigits: 1});

const fmt2 = x => Number(x).toLocaleString('en-IE', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const lvlBadge = l => `<span class="lvl ${l}">${l}</span>`;
const yes = (on, text) => on ? `<span class="yes">✓ ${text}</span>` : '<span class="muted">–</span>';
const timeIE = iso => iso ? new Date(iso).toLocaleTimeString('en-IE', {hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Dublin'}) : 'n/a';
const table = (cls, head, body, foot = '') =>
  `<div class="tablewrap"><table class="${cls}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table></div>`;

function renderDecision(data, res) {
  const q = res.quarter;
  document.getElementById('qlabel').textContent =
    `· quarter Q${q} · pool ${res.pool} h · computed ${new Date(res.computed_at).toLocaleString('en-IE')}`;
  const ok = res.units.filter(u => !u.error);
  const errRows = res.units.filter(u => u.error).map(u => `<div class="warn">${esc(u.unit)}: ${esc(u.error)}</div>`).join('');
  const total = ok.reduce((t, u) => t + (u.hours || 0), 0);

  // 1. The recommendation
  const t1 = table('rec',
    '<th>City</th><th>Level</th><th class="num">Extra hours</th><th class="num">Allowed</th><th>Recommended options</th><th>Points to note</th>',
    ok.map(u => `<tr>
      <td><strong>${esc(u.label)}</strong></td>
      <td>${lvlBadge(u.level)}</td>
      <td class="num big">${u.hours}</td>
      <td class="num muted">${u.min}–${u.max}</td>
      <td><ul class="opts">${u.options.map(o => `<li>${esc(o)}</li>`).join('')}</ul></td>
      <td>${u.flags.length ? u.flags.map(f => `<div class="flag">⚑ ${esc(f)}</div>`).join('') : '<span class="muted">–</span>'}</td>
    </tr>`).join(''),
    `<tfoot><tr><td colspan="2"><strong>Total</strong></td><td class="num big">${total}</td><td class="num muted">of ${res.pool}</td>
     <td colspan="2" class="muted">Without approval by 16:00, each city gets its minimum (${ok.reduce((t, u) => t + u.min, 0)} h in total).</td></tr></tfoot>`);

  // 2. Why each level (CSO history)
  const thr = (v, p) => `<td class="num${v >= p ? ' passed' : ''}">${fmt1(p)}</td>`;
  const t2 = table('why',
    `<th>City</th><th class="num">Projected Q${q} demand</th><th class="num">P50</th><th class="num">P75</th><th class="num">P90</th>
     <th>Base level</th><th class="num">Quarters above P90<br>(last 8)</th><th>Final level</th><th>Closest threshold</th>`,
    ok.map(u => {
      const P = u.working.projected, n = u.working.nearest_threshold || {};
      const raised = u.base_level !== u.level;
      return `<tr><td><strong>${esc(u.label)}</strong></td>
        <td class="num"><strong>${fmt1(P.value)}</strong></td>${thr(P.value, P.p50)}${thr(P.value, P.p75)}${thr(P.value, P.p90)}
        <td>${lvlBadge(u.base_level)}</td>
        <td class="num">${STATE_SUMMARY[u.unit]?.quarters_above_p90_last8 ?? ''}</td>
        <td>${lvlBadge(u.level)}${raised ? '<div class="muted">raised one level (2+ quarters above P90)</div>' : ''}</td>
        <td class="${n.margin < 0.02 ? 'close' : ''}">${n.name ? `${pct(n.margin, 2)} ${n.side} ${n.name}` : ''}</td></tr>`;
    }).join(''));

  // 3. Tonight's live conditions
  const t3 = table('live',
    '<th>City</th><th>Met Éireann warning</th><th class="num">Night hours</th><th class="num">Darkness effect</th><th>After-dark patrol<br>(≥15 h and ≥2%/h)</th><th class="num">Buses disrupted</th><th>Hub patrol<br>(≥15%)</th><th>Sheet notes</th>',
    ok.map(u => {
      const W = u.working, D = W.darkness || {}, B = W.bus || {};
      const warn = W.warning?.level ? `<span class="wl ${W.warning.level}">${esc(W.warning.level)}</span>${W.warning.rehearsal ? ' <strong>REHEARSAL</strong>' : ''}` : '<span class="muted">unavailable</span>';
      const dark = D.night_hours != null;
      const darkOpt = u.options.some(o => o.startsWith('After-dark'));
      const busTxt = B.status === 'ok' ? `${pct(B.disruption_rate)} <div class="muted">${B.cancelled + B.delayed} of ${B.trips} trips</div>`
                   : B.status === 'n/a' ? '<span class="muted">n/a (no city routes)</span>' : '<span class="muted">unavailable</span>';
      const hub = u.options.some(o => o.startsWith('Transport-hub'));
      return `<tr><td><strong>${esc(u.label)}</strong></td><td>${warn}</td>
        <td class="num">${dark ? fmt2(D.night_hours) : '–'}</td>
        <td class="num">${dark ? `${fmt2(D.slope_pct_per_h)}%/h<div class="muted">${esc(String(D.slope_source).split(' ')[0])} slope</div>` : '–'}</td>
        <td>${yes(darkOpt, 'added')}</td><td class="num">${busTxt}</td><td>${yes(hub, 'added')}</td>
        <td>${W.notes && W.notes !== '(none)' ? esc(W.notes) : '<span class="muted">–</span>'}</td></tr>`;
    }).join(''));

  // 4. How the pool is shared
  const sumMin = ok.reduce((t, u) => t + Math.min(u.min, u.max), 0);
  const sumW = ok.filter(u => !u.fixed).reduce((t, u) => t + u.weight, 0);
  const t4 = table('pool',
    '<th>City</th><th class="num">Minimum</th><th class="num">Weight</th><th class="num">Share of weight</th><th class="num">Exact hours</th><th class="num">Tie-break +1</th><th class="num">Final hours</th>',
    ok.map(u => {
      const exact = u.exact ?? u.hours;
      const bonus = u.exact != null ? u.hours - Math.floor(u.exact + 1e-9) : 0;
      return `<tr><td><strong>${esc(u.label)}</strong>${u.fixed ? ' <span class="muted">(fixed at minimum)</span>' : ''}</td>
        <td class="num">${u.min}</td><td class="num">${u.weight.toFixed(3)}</td>
        <td class="num">${u.fixed ? '–' : pct(u.weight / sumW)}</td><td class="num">${fmt2(exact)}</td>
        <td class="num">${bonus ? '+' + bonus : ''}</td><td class="num"><strong>${u.hours}</strong></td></tr>`;
    }).join(''),
    `<tfoot><tr><td><strong>Total</strong></td><td class="num">${sumMin}</td><td></td><td></td><td></td><td></td><td class="num"><strong>${total}</strong></td></tr></tfoot>`);

  // 5. Full working, as readable key/value tables
  const flat = (o, pre = '') => Object.entries(o).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) ? flat(v, pre + k + ' › ') : [[pre + k.replace(/_/g, ' '), Array.isArray(v) ? v.join(', ') : v]]);
  const working = ok.map(u => `<details><summary>${esc(u.label)}</summary><table class="kv">${
    flat(u.working).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(typeof v === 'number' ? +v.toFixed(4) : v)}</td></tr>`).join('')}</table></details>`).join('');

  document.getElementById('decision').innerHTML = `
    ${errRows}${res.notes.map(n => `<div class="warn">${esc(n)}</div>`).join('')}
    ${t1}
    <h3>Why each level: projected demand against the city's own history</h3>
    <p class="muted">CSO CJQ06 recorded incidents, ${esc(data.summary.meta.reference_window)}. Shaded thresholds are the ones the projection has reached.</p>
    ${t2}
    <h3>Tonight's live conditions</h3>
    <p class="muted">Warnings and buses read ${timeIE(data.live.sources?.warnings?.fetched_at)} / ${timeIE(data.live.sources?.bus?.fetched_at)}; darkness from sunrise-sunset.org.</p>
    ${t3}
    <h3>How the ${res.pool} hours are shared</h3>
    <p class="muted">Minimums first (${sumMin} h), then the remaining ${res.pool - sumMin} h by weight (size × level × live conditions), rounded down; leftover hours go one at a time in tie-break order: ${res.tiebreak_order.join(' › ')}.</p>
    ${t4}
    <details class="allworking"><summary>Every number used, with its source and fetch time</summary>${working}</details>`;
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
  const box = (title, body) => `<div><strong>${title}</strong><br>${body}</div>`;
  const warnings = L.warnings ? (L.warnings.length ? L.warnings.map(w => `${esc(w.level)} ${esc(w.type)} – ${esc((w.regions || []).join(', '))}`).join('<br>') : 'No warnings in force') : 'unavailable';
  const sunLines = Object.entries(L.units || {}).map(([u, v]) => v.sun ? `${u}: ${v.sun.night_hours} h night` : `${u}: n/a`).join('<br>');
  const busLines = Object.entries(L.units || {}).map(([u, v]) => {
    const b = v.bus; if (!b) return `${u}: unavailable`;
    if (b.status === 'n/a') return `${u}: n/a (no city routes)`;
    return `${u}: ${b.cancelled + b.delayed}/${b.trips} trips disrupted (${pct(b.disruption_rate || 0)})`;
  }).join('<br>');
  const fc = Object.entries(L.units || {}).map(([u, v]) => v.forecast ? `${u}: ${v.forecast.evening_rain_mm} mm, ≤${v.forecast.max_rain_probability}% rain, min ${v.forecast.min_temp_c}°C` : `${u}: n/a`).join('<br>');
  document.getElementById('sources').innerHTML = [
    box('Google Sheet (units, hours, rehearsal, notes)', `${data.sheet.length} rows · read ${new Date(data.sheetFetchedAt).toLocaleTimeString('en-IE')}`),
    box('Stored summary (CSO CJQ06, 218,960 rows)', `latest quarter ${data.summary.meta.latest_quarter} · thresholds ${data.summary.meta.reference_window}`),
    box('Met Éireann warnings', `${warnings}<br><span class="muted">read ${S.warnings?.fetched_at || 'n/a'}</span>`),
    box('sunrise-sunset.org (tonight)', sunLines),
    box('NTA live buses (cancelled or >10 min late)', `${busLines}<br><span class="muted">read ${S.bus?.fetched_at || 'n/a'}</span>`),
    box('Met Éireann forecast, this evening (context only)', fc),
  ].join('');
}

async function refresh() {
  const status = document.getElementById('status');
  const alerts = document.getElementById('alerts');
  status.textContent = 'Reading the Sheet, stored summary and live sources…';
  const data = await loadAll();
  const res = applyPolicy(data.sheet, data.summary, data.live);
  STATE_SUMMARY = Object.fromEntries(data.summary.units.map(u => [u.unit, u]));
  STATE = {data, res};
  renderDecision(data, res);
  renderSources(data);
  const errs = (data.live.errors || []).concat(data.live.error ? [data.live.error] : []);
  alerts.innerHTML = errs.map(e => `<div class="warn">Live source problem: ${esc(e)}. The rule that uses it is not applied and is flagged on the row.</div>`).join('');
  const rehearsal = res.units.some(u => (u.flags || []).some(f => f.startsWith('REHEARSAL')));
  if (rehearsal) alerts.innerHTML += '<div class="warn"><strong>REHEARSAL values are set in the Sheet.</strong> This is a what-if, not tonight\'s live advice.</div>';
  status.textContent = `Data read at ${new Date().toLocaleTimeString('en-IE')}.`;
  return STATE;
}

async function ask(question) {
  const btns = document.querySelectorAll('button');
  const out = document.getElementById('answer');
  const meta = document.getElementById('answermeta');
  btns.forEach(b => b.disabled = true);
  out.className = 'loading';
  out.textContent = 'Re-reading data and recomputing…';
  meta.textContent = '';
  try {
    const st = await refresh();
    out.textContent = 'Asking the AI to explain the computed result…';
    const r = await fetch(CONFIG.PROXY, {
      method: 'POST',
      headers: {'Content-Type': 'text/plain;charset=utf-8'},   // simple request: no CORS preflight
      body: JSON.stringify({question, context: contextFor(st.data, st.res)}),
    }).then(r => r.json());
    out.className = '';
    if (r.error) { out.textContent = 'Could not get an explanation: ' + r.error + '\nThe table above is still the policy result computed in this page.'; return; }
    out.innerHTML = md(r.answer);
    if (r.usage) meta.textContent = `Model ${r.model} · ${r.usage.input_tokens} input / ${r.usage.output_tokens} output tokens`;
  } catch (e) {
    out.className = '';
    out.textContent = 'Error: ' + e;
  } finally {
    btns.forEach(b => b.disabled = false);
  }
}

document.querySelectorAll('.qbtns button').forEach(b => b.addEventListener('click', () => {
  document.getElementById('question').value = b.dataset.q;
  ask(b.dataset.q);
}));
document.getElementById('ask').addEventListener('click', () => {
  const q = document.getElementById('question').value.trim();
  if (q) ask(q);
});
refresh().catch(e => { document.getElementById('status').textContent = 'Could not load data: ' + e; });
