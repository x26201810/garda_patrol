/* Garda Patrol Planner - page logic.
 * Code computes, the AI explains: every number below is computed here, in the open,
 * from (1) the Google Sheet, (2) the stored CSO CJQ06 summary, (3) live sources read
 * through the Apps Script proxy. The AI only receives the results and the policy.
 */
const CONFIG = {
  SHEET_CSV: 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSlYEnI-uANvk5a8SWtySrVA_TjYii67Y4UxiHdrTCeAx1Q7S5-3qeg9nLHUFDDqh4tIbdz07pzWbl_/pub?output=csv',
  SUMMARY: 'data/summary.json',
  PROXY: 'https://script.google.com/macros/s/AKfycbzLGt_re_RLRWE8GjTWrTEW80Uk6l5whaHFI6CoL2aNH-tVnWsvwpXgUqhmNqMitmo/exec',
};

// ---- Decision Policy constants (docs/03_decision_policy.md, v1.0) -------------
const LEVELS = ['Normal', 'Elevated', 'High', 'Critical'];
const LEVEL_WEIGHT = {Normal: 1.0, Elevated: 1.2, High: 1.4, Critical: 1.6};
const PERSISTENT_P90_LAST8 = 2;         // rule 2c
const ORANGE_STREET_FACTOR = 0.5;       // rule 3a [judgement]
const DARK_OPTION_MIN_NIGHT_H = 15;     // rule 3b
const DARK_OPTION_MIN_SLOPE = 2.0;      // rule 3b (%/h, from insight 3)
const BUS_DISRUPTION_THRESHOLD = 0.15;  // rule 3c [judgement]
const BUS_STREET_FACTOR = 1.10;         // rule 3c
const EVENT_MAX_PCT = 30;               // rule 4c
const WARN_RANK = {green: 0, yellow: 1, orange: 2, red: 3};
const BASE_OPTION = {
  Normal: 'Standard visible patrol',
  Elevated: 'Targeted evening patrol in the busiest districts',
  High: 'High-visibility patrol with town-centre focus',
  Critical: 'High-visibility patrol; review with Regional Commander at shift briefing',
};

const POLICY_TEXT = `DECISION POLICY (summary). 1 Who: National Garda Operations Lead approves tonight's extra patrol hours by 16:00; tool recommends only; default without approval = each unit's min_hours.
2 Numbers: projected quarterly patrol-demand (CSO groups 03,06,07,08,12,13; avg of last 8 quarters x seasonal index 2022-25) vs the unit's own percentiles 2015Q1-2025Q4: <P50 Normal(1.0), P50-P75 Elevated(1.2), P75-P90 High(1.4), >=P90 Critical(1.6). Above P90 in >=2 of last 8 quarters -> one level up. Final weight = demand share (6-city share of last 8 quarters) x level weight x live modifier x notes weight; live modifier = dark_share x dark weight + (1-dark_share) x street weight.
3 Live: (a) Met Eireann warning for the unit's region code: Yellow no change; Orange street weight x0.5, option "Weather-support patrol"; Red -> unit fixed at min_hours, escalate to Regional Commander. (b) Darkness tonight (sunrise-sunset.org): dark weight = 1 + dark_share x slope%/100 x (tonight's night hours - quarter mean night hours); if tonight >=15 h night AND slope >=2%/h add "after-dark residential burglary patrol, sunset to sunset+3h". (c) NTA bus feed: share of city-route trips cancelled or >10 min late >=15% -> street weight x1.10 and "transport-hub dispersal patrol"; n/a where no city routes (Kilkenny). (d) Forecast: context only.
4 Rehearsal: rehearsal_warning replaces the live warning for that row; rehearsal_hours replaces that row's max_hours; labelled REHEARSAL. Notes: "HOLD" -> fixed at min_hours; "EVENT +N%" -> weight x(1+N/100), max +30%; other text shown only.
5 Resource: pool_hours (first row with a value). Mins first; if mins exceed the pool, mins are given in tie-break order and the shortfall is escalated. Remainder shared by final weight, capped at max_hours, overflow re-shared; whole hours, leftovers one at a time in tie-break order. Tie-break: higher latest percentile rank, then higher change of last 8 quarters vs previous 8, then alphabetical.
6 Not covered: individuals, streets/hotspots (division-level data only), the 22 non-city divisions, investigations, drugs/roads/fraud enforcement, planned major events, Red-warning response -> Regional Commander or Garda Siochana Analysis Service.`;

// ---- helpers -------------------------------------------------------------------
function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift().map(h => h.trim());
  return rows.filter(r => r.some(c => c.trim() !== ''))
             .map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
const num = v => (v === '' || v === undefined || v === null || isNaN(Number(v))) ? null : Number(v);
const pct = (x, d = 1) => (x * 100).toFixed(d) + '%';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));

function currentQuarter(now = new Date()) {
  const m = Number(new Intl.DateTimeFormat('en-IE', {month: 'numeric', timeZone: 'Europe/Dublin'}).format(now));
  return Math.ceil(m / 3);
}

// Active live warning level for a region code (highest level in force now)
function liveWarning(warnings, code, now = new Date()) {
  if (!warnings) return {level: null, detail: 'warning feed unavailable'};
  let best = {level: 'green', detail: 'no warning in force'};
  warnings.forEach(w => {
    const regions = w.regions || [];
    if (!regions.includes(code)) return;
    if (w.expiry && new Date(w.expiry) < now) return;
    const lv = String(w.level || '').toLowerCase();
    if ((WARN_RANK[lv] ?? -1) > WARN_RANK[best.level]) {
      best = {level: lv, detail: `${w.level} ${w.type || ''}: ${w.headline || ''} (${w.onset || '?'} to ${w.expiry || '?'})`};
    }
  });
  return best;
}

// ---- the policy engine ---------------------------------------------------------
function applyPolicy(sheetRows, summary, live, now = new Date()) {
  const q = currentQuarter(now);
  const sumBy = Object.fromEntries(summary.units.map(u => [u.unit, u]));
  const notes = [];
  const poolRow = sheetRows.find(r => num(r.pool_hours) !== null);
  const pool = poolRow ? num(poolRow.pool_hours) : 0;

  const units = sheetRows.map(r => {
    const s = sumBy[r.unit];
    const L = (live && live.units && live.units[r.unit]) || {};
    const u = {unit: r.unit, label: r.label || r.unit, flags: [], options: [], working: {}};
    if (!s) {
      u.error = `unit "${r.unit}" not found in stored summary`;
      return u;
    }
    // Rule 2: base level from the big data
    const proj = s['proj_q' + q];
    let level = proj >= s.p90 ? 'Critical' : proj >= s.p75 ? 'High' : proj >= s.p50 ? 'Elevated' : 'Normal';
    const nextThr = level === 'Normal' ? ['P50', s.p50] : level === 'Elevated' ? ['P75', s.p75] : level === 'High' ? ['P90', s.p90] : null;
    const curThr = level === 'Critical' ? ['P90', s.p90] : level === 'High' ? ['P75', s.p75] : level === 'Elevated' ? ['P50', s.p50] : null;
    u.working.projected = {value: proj, quarter: 'Q' + q, p50: s.p50, p75: s.p75, p90: s.p90,
      source: `stored summary (CSO CJQ06, thresholds ${summary.meta.reference_window}, seasonal ${summary.meta.seasonal_window})`};
    const margins = [];
    if (curThr) margins.push([(proj - curThr[1]) / curThr[1], curThr[0], 'above']);
    if (nextThr) margins.push([(nextThr[1] - proj) / nextThr[1], nextThr[0], 'below']);
    const near = margins.reduce((a, b) => (b[0] < a[0] ? b : a));
    u.working.threshold_margin = near[0];
    u.working.nearest_threshold = {name: near[1], side: near[2], margin: near[0]};
    if (near[0] < 0.02) u.flags.push(`only ${pct(near[0], 2)} ${near[2]} ${near[1]}: base level could change with a small shift`);
    u.base_level = level;
    if (s.quarters_above_p90_last8 >= PERSISTENT_P90_LAST8 && level !== 'Critical') {
      level = LEVELS[LEVELS.indexOf(level) + 1];
      u.flags.push(`persistent pressure: above P90 in ${s.quarters_above_p90_last8} of last 8 quarters -> raised one level`);
    }
    u.level = level;

    // Rule 4a / 3a: warning (rehearsal overrides live)
    const rw = (r.rehearsal_warning || '').toLowerCase();
    let warn;
    if (rw && rw in WARN_RANK) {
      warn = {level: rw, detail: 'REHEARSAL value from Sheet', rehearsal: true};
      u.flags.push(`REHEARSAL warning = ${rw}`);
    } else {
      warn = liveWarning(live && live.warnings, r.warning_region_code, now);
    }
    u.working.warning = {...warn, region: r.warning_region_code,
      source: warn.rehearsal ? 'Sheet rehearsal_warning' : `Met Éireann warnings, fetched ${live?.sources?.warnings?.fetched_at || 'n/a'}`};

    // Rule 3b: darkness
    const sun = L.sun;
    let darkW = 1;
    if (sun && sun.night_hours != null) {
      const mean = s['mean_night_h_q' + q];
      const gap = sun.night_hours - mean;
      darkW = 1 + s.dark_share_last8q * s.dark_slope_pct_per_hour / 100 * gap;
      u.working.darkness = {night_hours: sun.night_hours, sunset: sun.sunset, sunrise_next: sun.sunrise_next,
        quarter_mean: mean, gap_h: +gap.toFixed(2), slope_pct_per_h: s.dark_slope_pct_per_hour,
        slope_source: s.dark_slope_source, dark_share: s.dark_share_last8q, dark_weight: +darkW.toFixed(4),
        source: `sunrise-sunset.org, fetched ${sun.fetched_at}`};
      if (sun.night_hours >= DARK_OPTION_MIN_NIGHT_H && s.dark_slope_pct_per_hour >= DARK_OPTION_MIN_SLOPE) {
        u.options.push('After-dark residential burglary patrol, sunset to sunset + 3 h');
      }
    } else {
      u.working.darkness = {status: 'unavailable', source: 'sunrise-sunset.org'};
      u.flags.push('darkness source unavailable - dark weight held at 1.0');
    }

    // Rule 3c: buses
    let streetW = 1;
    const bus = L.bus;
    if (bus && bus.status === 'ok' && bus.disruption_rate != null) {
      if (bus.disruption_rate >= BUS_DISRUPTION_THRESHOLD) {
        streetW *= BUS_STREET_FACTOR;
        u.options.push('Transport-hub dispersal patrol');
      }
      u.working.bus = {...bus, threshold: BUS_DISRUPTION_THRESHOLD,
        source: `NTA GTFS-Realtime, fetched ${live?.sources?.bus?.fetched_at || 'n/a'}`};
    } else {
      u.working.bus = {...(bus || {status: 'unavailable'}), source: 'NTA GTFS-Realtime'};
      if (!bus || bus.status !== 'n/a') u.flags.push(`bus data ${bus ? bus.status : 'unavailable'} - rule 3c not applied`);
    }

    // Orange / Red
    if (warn.level === 'orange') {
      streetW *= ORANGE_STREET_FACTOR;
      u.options.unshift('Weather-support patrol');
    }
    u.fixed = false;
    if (warn.level === 'red') {
      u.fixed = true;
      u.flags.push('RED warning: fixed at min_hours - ESCALATE to Regional Commander');
    }

    // Rule 4c: notes
    const note = r.notes || '';
    let noteW = 1;
    if (/^\s*HOLD\b/i.test(note)) {
      u.fixed = true;
      u.flags.push('notes: HOLD -> fixed at min_hours');
    }
    const ev = note.match(/EVENT\s*\+\s*(\d+(?:\.\d+)?)\s*%/i);
    if (ev) {
      const p = Math.min(Number(ev[1]), EVENT_MAX_PCT);
      noteW = 1 + p / 100;
      u.flags.push(`notes: EVENT +${p}% applied${Number(ev[1]) > EVENT_MAX_PCT ? ' (capped at 30%)' : ''}`);
    }
    u.working.notes = note || '(none)';

    // Rule 2d: final weight
    const darkShare = s.dark_share_last8q;
    const liveMod = darkShare * darkW + (1 - darkShare) * streetW;
    u.weight = s.share_last8q * LEVEL_WEIGHT[level] * liveMod * noteW;
    u.working.weight = {share_last8q: s.share_last8q, level_weight: LEVEL_WEIGHT[level], dark_weight: +darkW.toFixed(4),
      street_weight: +streetW.toFixed(4), live_modifier: +liveMod.toFixed(4), notes_weight: noteW, final: +u.weight.toFixed(5)};

    // constraints (rule 4b)
    u.min = num(r.min_hours) ?? 0;
    const rh = num(r.rehearsal_hours);
    u.max = rh !== null ? rh : (num(r.max_hours) ?? u.min);
    if (rh !== null) u.flags.push(`REHEARSAL max_hours = ${rh} (Sheet value ${r.max_hours})`);
    u.tiebreak = [s.latest_pct_rank, s.change_last8q_vs_prev8q, r.unit];
    u.options.unshift(BASE_OPTION[level]);
    u.forecast = L.forecast || null;
    return u;
  });

  // Rule 5: allocation
  const ok = units.filter(u => !u.error);
  const order = [...ok].sort((a, b) => (b.tiebreak[0] - a.tiebreak[0]) || (b.tiebreak[1] - a.tiebreak[1]) ||
                                       a.tiebreak[2].localeCompare(b.tiebreak[2]));
  ok.forEach(u => u.hours = 0);
  let remaining = pool;
  const sumMin = ok.reduce((t, u) => t + Math.min(u.min, u.max), 0);
  if (sumMin > pool) {
    notes.push(`ESCALATE: guaranteed minimums (${sumMin} h) exceed the pool (${pool} h); minimums given in tie-break order.`);
    order.forEach(u => { const g = Math.min(u.min, u.max, remaining); u.hours = g; remaining -= g; });
  } else {
    ok.forEach(u => { u.hours = Math.min(u.min, u.max); remaining -= u.hours; });
    let active = ok.filter(u => !u.fixed && u.hours < u.max);
    let share = {};
    for (let guard = 0; guard < 10 && remaining > 1e-9 && active.length; guard++) {
      const W = active.reduce((t, u) => t + u.weight, 0);
      let overflow = 0;
      const next = [];
      active.forEach(u => {
        const want = remaining * u.weight / W;
        const room = u.max - u.hours - (share[u.unit] || 0);
        const give = Math.min(want, room);
        share[u.unit] = (share[u.unit] || 0) + give;
        overflow += want - give;
        if (give < want - 1e-9) u.capped = true; else next.push(u);
      });
      remaining = overflow;
      active = next;
    }
    ok.forEach(u => {
      const exact = u.hours + (share[u.unit] || 0);
      u.exact = exact;
      u.hours = Math.floor(exact + 1e-9);
    });
    let left = pool - ok.reduce((t, u) => t + u.hours, 0);
    for (const u of order) {
      if (left <= 0) break;
      if (!u.fixed && u.hours < u.max) { u.hours += 1; left -= 1; }
    }
    if (left > 0) notes.push(`${left} h of the pool could not be placed: every eligible unit is at its max_hours or fixed.`);
  }
  ok.forEach(u => u.flags.push(...(u.capped ? [`capped at max_hours ${u.max}`] : [])));
  return {quarter: q, pool, units, notes, tiebreak_order: order.map(u => u.unit), computed_at: now.toISOString()};
}

// ---- data loading --------------------------------------------------------------
// Test mode: ?snapshot=<id> loads a frozen copy of one live reading (data/snapshots/<id>.json)
// instead of fetching the Sheet and live sources, so every load computes the same hours.
function snapshotId() {
  try {
    const id = new URLSearchParams(location.search).get('snapshot');
    return id && /^[\w-]{1,40}$/.test(id) ? id : null;
  } catch (e) { return null; }
}

async function loadAll() {
  const bust = 't=' + Date.now();
  const snap = snapshotId();
  if (snap) {
    const S = await fetch(`data/snapshots/${snap}.json?${bust}`).then(r => {
      if (!r.ok) throw new Error(`snapshot "${snap}" not found`);
      return r.json();
    });
    return {sheet: S.sheet, summary: S.summary, live: S.live, sheetFetchedAt: S.captured_at,
            now: new Date(S.captured_at), snapshot: {id: snap, captured_at: S.captured_at, note: S.note}};
  }
  const [sheetText, summary, live] = await Promise.all([
    fetch(CONFIG.SHEET_CSV + '&' + bust).then(r => r.text()),
    fetch(CONFIG.SUMMARY + '?' + bust).then(r => r.json()),
    fetch(CONFIG.PROXY + '?action=live&' + bust).then(r => r.json()).catch(err => ({error: String(err), units: {}, sources: {}})),
  ]);
  return {sheet: parseCSV(sheetText), summary, live, sheetFetchedAt: new Date().toISOString(), now: new Date()};
}

// Ready-made hours table for the AI to quote, so it never has to round or re-derive hours.
function hoursTable(result) {
  const ok = result.units.filter(u => !u.error);
  const total = ok.reduce((t, u) => t + (u.hours || 0), 0);
  return {
    instruction: 'Quote final_hours exactly as given. Never round exact_hours yourself: the policy rounds every city DOWN, ' +
                 'then gives leftover hours one at a time in tie-break order (tiebreak_plus). total_final_hours always equals the pool unless unallocated_hours > 0.',
    pool: result.pool, total_final_hours: total, unallocated_hours: result.pool - total,
    tiebreak_order: result.tiebreak_order,
    rows: ok.map(u => {
      const down = u.exact != null ? Math.floor(u.exact + 1e-9) : u.hours;
      return {city: u.label, level: u.level, minimum: u.min, maximum: u.max,
              exact_hours: u.exact != null ? +u.exact.toFixed(2) : null, rounded_down: down,
              tiebreak_plus: u.hours - down, final_hours: u.hours, fixed_at_minimum: !!u.fixed};
    }),
  };
}

// Automatic check of an AI answer: reads the hours in its Markdown tables and compares them with
// the hours the page computed for the same question. computed = {pool, hours: {unit: n}}.
// Prose is not read (too ambiguous), so only table figures are checked.
function checkAnswerHours(answer, computed) {
  const units = Object.keys(computed.hours);
  const pageTotal = units.reduce((t, k) => t + computed.hours[k], 0);
  const issues = new Set();
  let checked = 0;
  const clean = c => c.replace(/[*`_]/g, '').trim();
  const num = c => { const m = clean(c).match(/-?\d[\d,]*(?:\.\d+)?/); return m ? parseFloat(m[0].replace(/,/g, '')) : null; };
  const lines = String(answer || '').replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i])) continue;
    const block = [];
    while (i < lines.length && /^\s*\|/.test(lines[i])) block.push(lines[i++]);
    const rows = block.filter(r => !/^\s*\|?\s*:?-{2,}/.test(r))
                      .map(r => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(clean));
    const head = (rows.shift() || []).map(h => h.toLowerCase());
    let hc = head.findIndex(h => /final hours/.test(h));
    if (hc < 0) hc = head.findIndex(h => /hours/.test(h) &&
      !/(exact|minimum|maximum|weight|share|round|tie|night|dark|guarantee|change|left|spare|unalloc)/.test(h));
    if (hc < 0) continue;
    let cc = head.findIndex(h => /city|unit|division/.test(h));
    if (cc < 0) cc = 0;
    const seen = {};
    for (const r of rows) {
      const city = (r[cc] || '').toLowerCase(), n = num(r[hc] || '');
      if (n === null) continue;
      if (/total/.test(city)) {
        checked++;
        if (n !== pageTotal) issues.add(`the answer's total is ${n} h; the page's total is ${pageTotal} h (pool ${computed.pool} h)`);
        continue;
      }
      const unit = units.find(k => city.includes(k));
      if (!unit) continue;
      checked++;
      seen[unit] = n;
      if (n !== computed.hours[unit]) issues.add(`the answer gives ${r[cc]} ${n} h; the page computed ${computed.hours[unit]} h`);
    }
    if (units.every(k => k in seen)) {
      const sum = units.reduce((t, k) => t + seen[k], 0);
      if (sum !== pageTotal) issues.add(`the answer's city hours add up to ${sum} h; the page's total is ${pageTotal} h`);
    }
  }
  return {checked, issues: [...issues]};
}

function contextFor(data, result) {
  const s = data.summary;
  return {
    policy: POLICY_TEXT,
    today: (data.now || new Date()).toISOString(),
    test_mode: data.snapshot ? `SNAPSHOT: frozen test data captured ${data.snapshot.captured_at}, not live advice. Say so at the start.` : undefined,
    hours_table: hoursTable(result),
    big_data: {
      meta: s.meta,
      units: s.units.map(u => ({unit: u.unit, label: u.label, demand_last4q: u.demand_last4q, share_last8q: u.share_last8q,
        demand_last8q: u.demand_last8q, avg_last8q_used_for_projection: u.avg_last8q,
        latest_quarter: u.latest_quarter, demand_latest_q: u.demand_latest_q, latest_pct_rank: u.latest_pct_rank,
        p25: u.p25, p50: u.p50, p75: u.p75, p90: u.p90, change_last8q_vs_prev8q: u.change_last8q_vs_prev8q,
        change_last4q_vs_2019: u.change_last4q_vs_2019, quarters_above_p90_last8: u.quarters_above_p90_last8,
        seasonal_index_q1_q4: [u.seas_q1, u.seas_q2, u.seas_q3, u.seas_q4],
        dark_slope_longrun_pct_per_h: u.dark_slope_longrun, dark_r_longrun: u.dark_r_longrun,
        dark_slope_recent_pct_per_h: u.dark_slope_recent, dark_share_last8q: u.dark_share_last8q})),
      insights: INSIGHTS,
    },
    sheet: {fetched_at: data.sheetFetchedAt, rows: data.sheet, note: 'Sheet values are fictional planning figures'},
    live_sources: data.live.sources, live_errors: data.live.errors || (data.live.error ? [data.live.error] : []),
    decision: result,
  };
}

const INSIGHTS = [
  'Summing every CJQ06 row double counts: groups and sub-categories are both rows; naive total 16,227,998 vs true 8,099,315 (2.00x).',
  'Dublin is 70.5% of 6-city patrol demand (2025) but its 2025Q4 is only at its own 52nd percentile; Cork City is at its 98th.',
  'Burglary+robbery rise +2.30% per extra night hour nationally (2004-19, r=0.85, n=64), halved to +1.10%/h in 2022-25; Dublin +3.14%/h, Kilkenny/Carlow +3.48%/h; Cork and Limerick show little effect.',
  'Street crime (assault, theft, damage, public order) falls as nights lengthen (-0.39%/h) and peaks in Q3, so darkness is not just "more crime in winter".',
  'National burglary fell 68% from 26,326 (2015) to 8,469 (2025); burglary+robbery are now only 4-7% of patrol demand.',
  'Cork City was above its P90 in 3 of the last 8 quarters (2024Q1, 2024Q3, 2025Q4); Kilkenny/Carlow is the fastest riser (+7.3% vs previous 4 quarters) but still 19% below its 2015 level.',
  'Drug and road offences track enforcement, not demand (road offences 69,113 in 2005, 135,748 in 2010, 46,491 in 2025), so they are excluded from the metric.',
  'Changing the threshold window to 2015-19 changes 1 of 6 levels (Kilkenny Elevated->Normal); Cork stays Critical. (Before the projection moved to an 8-quarter average it changed 2: Cork High->Elevated too.)',
];
