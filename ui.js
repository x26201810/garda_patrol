/* Rendering and the ask flow. The policy engine is in app.js. */
let STATE = null;
const fmt1 = x => Number(x).toLocaleString('en-IE', {maximumFractionDigits: 1});

function renderDecision(data, res) {
  const q = res.quarter;
  document.getElementById('qlabel').textContent =
    `· quarter Q${q} · pool ${res.pool} h · computed ${new Date(res.computed_at).toLocaleString('en-IE')}`;
  const rows = res.units.map(u => {
    if (u.error) return `<tr><td colspan="6">${esc(u.unit)}: ${esc(u.error)}</td></tr>`;
    const flags = u.flags.map(f => `<span class="flag">⚑ ${esc(f)}</span>`).join('');
    return `<tr>
      <td><strong>${esc(u.label)}</strong>${flags}</td>
      <td><span class="lvl ${u.level}">${u.level}</span>${u.base_level !== u.level ? `<div class="muted">base ${u.base_level}</div>` : ''}</td>
      <td class="num"><strong>${u.hours}</strong> h<div class="muted">min ${u.min} · max ${u.max}</div></td>
      <td>${u.options.map(esc).join('<br>')}</td>
      <td class="num">${fmt1(u.working.projected.value)}<div class="muted">P50 ${fmt1(u.working.projected.p50)} · P75 ${fmt1(u.working.projected.p75)} · P90 ${fmt1(u.working.projected.p90)}</div></td>
      <td><details><summary>working</summary><pre>${esc(JSON.stringify(u.working, null, 1))}</pre></details></td>
    </tr>`;
  }).join('');
  const total = res.units.reduce((t, u) => t + (u.hours || 0), 0);
  document.getElementById('decision').innerHTML = `
    <table><thead><tr><th>City unit</th><th>Level</th><th class="num">Extra hours</th><th>Recommended option</th>
    <th class="num">Projected Q${q} demand vs thresholds</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr><td colspan="2"><strong>Total</strong></td><td class="num"><strong>${total}</strong> / ${res.pool} h</td>
    <td colspan="3" class="muted">Tie-break order: ${res.tiebreak_order.join(' > ')}</td></tr></tfoot></table>
    ${res.notes.map(n => `<div class="warn">${esc(n)}</div>`).join('')}`;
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
    out.textContent = r.answer;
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
