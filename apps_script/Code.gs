/**
 * Garda Patrol Planner - server-side proxy (Google Apps Script web app).
 *
 * Holds the keys (never in the page or the repository) and reads the live sources
 * at the moment of each question.
 *
 * Script Properties (Project Settings > Script properties) - values are NOT in this file:
 *   ANTHROPIC_API_KEY   your Anthropic API key
 *   NTA_API_KEY         your NTA developer portal key (primary key)
 *   SITE_BASE           https://x26201810.github.io/garda_patrol   (where nta_route_city.json lives)
 *
 * Endpoints (deploy: Deploy > New deployment > Web app; Execute as: Me; Who has access: Anyone):
 *   GET  <exec-url>?action=live    -> live readings for the six city units (JSON)
 *   POST <exec-url>  body {question, context}  (Content-Type text/plain)
 *                                   -> Claude's explanation of the code-computed answer (JSON)
 */

const MODEL = 'claude-haiku-5-5';   // $0.10 / $0.50 per million input / output tokens (prompts < 100K)
const ANTHROPIC_VERSION = '2026-10-21';
const MAX_QUESTION_CHARS = 600;
const MAX_ASKS_PER_MINUTE = 20;          // protects the key and the budget
const NTA_URL = 'https://api.nationaltransport.ie/gtfsr/v2/TripUpdates?format=json';
const WARN_URL = 'https://www.met.ie/Open_Data/json/warning_IRELAND.json';
const DELAY_THRESHOLD_S = 600;            // a trip is "disrupted" if cancelled or > 10 min late

// Must match the Sheet's unit keys. Coordinates = city centres.
const UNITS = {
  dublin:    {lat: 53.3498, lon: -6.2603},
  cork:      {lat: 51.8985, lon: -8.4756},
  limerick:  {lat: 52.6638, lon: -8.6267},
  galway:    {lat: 53.2707, lon: -9.0568},
  waterford: {lat: 52.2593, lon: -7.1101},
  kilkenny:  {lat: 52.6541, lon: -7.2448},
};

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function prop_(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}

// ---------------------------------------------------------------- GET: live readings
function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'live';
  if (action !== 'live') return json_({error: 'unknown action'});
  return json_(getLive_());
}

function getLive_() {
  const fetchedAt = new Date().toISOString();
  const out = {fetched_at: fetchedAt, units: {}, sources: {}, errors: []};
  Object.keys(UNITS).forEach(u => out.units[u] = {});

  // 1. Met Eireann warnings (one national file; matched to region codes in the page)
  try {
    const r = UrlFetchApp.fetch(WARN_URL, {muteHttpExceptions: true});
    out.sources.warnings = {url: WARN_URL, http: r.getResponseCode(), fetched_at: fetchedAt,
                            attribution: 'Source: Met Éireann (CC BY 4.0)'};
    const list = JSON.parse(r.getContentText() || '[]');
    out.warnings = list.map(w => ({
      level: w.level, type: w.type, headline: w.headline, regions: w.regions,
      onset: w.onset, expiry: w.expiry, severity: w.severity,
    }));
  } catch (err) {
    out.errors.push('warnings: ' + err);
    out.warnings = null;
  }

  // 2. sunrise-sunset.org (today's sunset, tomorrow's sunrise) - cached for 1 hour
  const cache = CacheService.getScriptCache();
  Object.keys(UNITS).forEach(u => {
    const p = UNITS[u];
    const key = 'sun_' + u + '_' + Utilities.formatDate(new Date(), 'Europe/Dublin', 'yyyyMMdd');
    try {
      let sun = cache.get(key);
      if (sun) {
        sun = JSON.parse(sun);
      } else {
        const base = 'https://api.sunrise-sunset.org/json?formatted=0&lat=' + p.lat + '&lng=' + p.lon + '&tzid=UTC&date=';
        const today = JSON.parse(UrlFetchApp.fetch(base + 'today').getContentText()).results;
        const tmrw = JSON.parse(UrlFetchApp.fetch(base + 'tomorrow').getContentText()).results;
        const night = (new Date(tmrw.sunrise) - new Date(today.sunset)) / 3600000;
        sun = {sunset: today.sunset, sunrise_next: tmrw.sunrise, night_hours: Math.round(night * 100) / 100,
               url: base + 'today|tomorrow', fetched_at: fetchedAt};
        cache.put(key, JSON.stringify(sun), 3600);
      }
      out.units[u].sun = sun;
    } catch (err) {
      out.errors.push('sun ' + u + ': ' + err);
    }
  });
  out.sources.sun = {url: 'https://api.sunrise-sunset.org/json',
                     attribution: 'Sunrise and sunset times provided by sunrise-sunset.org'};

  // 3. Met Eireann forecast: this evening 18:00-23:59 Irish time (context only)
  Object.keys(UNITS).forEach(u => {
    const p = UNITS[u];
    const url = 'http://openaccess.pf.api.met.ie/metno-wdb2ts/locationforecast?lat=' + p.lat + ';long=' + p.lon;
    try {
      const xml = XmlService.parse(UrlFetchApp.fetch(url).getContentText());
      const times = xml.getRootElement().getChild('product').getChildren('time');
      const today = Utilities.formatDate(new Date(), 'Europe/Dublin', 'yyyy-MM-dd');
      let mm = 0, prob = 0, tmin = null, wind = 0, n = 0;
      times.forEach(t => {
        const to = new Date(t.getAttribute('to').getValue());
        const localDay = Utilities.formatDate(to, 'Europe/Dublin', 'yyyy-MM-dd');
        const hour = Number(Utilities.formatDate(to, 'Europe/Dublin', 'H'));
        if (localDay !== today || hour < 18) return;
        const loc = t.getChild('location');
        const pr = loc.getChild('precipitation');
        if (pr) {
          mm += Number(pr.getAttribute('value').getValue());
          const pa = pr.getAttribute('probability');
          if (pa) prob = Math.max(prob, Number(pa.getValue()));
          n++;
        }
        const tt = loc.getChild('temperature');
        if (tt) {
          const v = Number(tt.getAttribute('value').getValue());
          tmin = tmin === null ? v : Math.min(tmin, v);
        }
        const ws = loc.getChild('windSpeed');
        if (ws) wind = Math.max(wind, Number(ws.getAttribute('mps').getValue()));
      });
      out.units[u].forecast = {evening_rain_mm: Math.round(mm * 10) / 10, max_rain_probability: prob,
                               min_temp_c: tmin, max_wind_mps: wind, hours: n, url: url, fetched_at: fetchedAt};
    } catch (err) {
      out.errors.push('forecast ' + u + ': ' + err);
    }
  });
  out.sources.forecast = {url: 'http://openaccess.pf.api.met.ie/metno-wdb2ts/locationforecast',
                          attribution: 'Source: Met Éireann (CC BY 4.0)'};

  // 4. NTA GTFS-Realtime TripUpdates -> disruption rate per city (cached 60 s)
  try {
    let bus = cache.get('bus');
    if (bus) {
      bus = JSON.parse(bus);
    } else {
      bus = busDisruption_(fetchedAt);
      cache.put('bus', JSON.stringify(bus), 60);
    }
    Object.keys(UNITS).forEach(u => out.units[u].bus = bus.units[u]);
    out.sources.bus = bus.source;
  } catch (err) {
    out.errors.push('bus: ' + err);
  }
  return out;
}

function busDisruption_(fetchedAt) {
  const key = prop_('NTA_API_KEY');
  if (!key) throw new Error('NTA_API_KEY not set in Script Properties');
  const lookup = JSON.parse(UrlFetchApp.fetch(prop_('SITE_BASE') + '/data/nta_route_city.json').getContentText());
  const routeUnit = lookup.route_unit;
  const r = UrlFetchApp.fetch(NTA_URL, {headers: {'x-api-key': key}, muteHttpExceptions: true});
  if (r.getResponseCode() !== 200) throw new Error('NTA HTTP ' + r.getResponseCode());
  const feed = JSON.parse(r.getContentText());
  const counts = {};
  Object.keys(UNITS).forEach(u => counts[u] = {trips: 0, cancelled: 0, delayed: 0});
  (feed.entity || feed.Entity || []).forEach(ent => {
    const tu = ent.trip_update || ent.tripUpdate;
    if (!tu || !tu.trip) return;
    const unit = routeUnit[tu.trip.route_id || tu.trip.routeId];
    if (!unit) return;
    const c = counts[unit];
    c.trips++;
    const rel = tu.trip.schedule_relationship || tu.trip.scheduleRelationship;
    if (rel === 'CANCELED' || rel === 'CANCELLED') { c.cancelled++; return; }
    const stus = tu.stop_time_update || tu.stopTimeUpdate || [];
    const maxDelay = stus.reduce((m, s) => {
      const d = Math.max(((s.departure || {}).delay) || 0, ((s.arrival || {}).delay) || 0);
      return Math.max(m, d);
    }, 0);
    if (maxDelay > DELAY_THRESHOLD_S) c.delayed++;
  });
  const units = {};
  Object.keys(counts).forEach(u => {
    const c = counts[u];
    const nRoutes = Object.keys(routeUnit).filter(k => routeUnit[k] === u).length;
    units[u] = nRoutes === 0
      ? {status: 'n/a', reason: 'no city bus routes in NTA feed for this unit', routes: 0}
      : {status: c.trips >= 20 ? 'ok' : 'low sample', trips: c.trips, cancelled: c.cancelled,
         delayed: c.delayed, routes: nRoutes,
         disruption_rate: c.trips ? Math.round((c.cancelled + c.delayed) / c.trips * 1000) / 1000 : null};
  });
  const hdr = feed.header || feed.Header || {};
  return {units: units, source: {url: NTA_URL, fetched_at: fetchedAt, feed_timestamp: hdr.timestamp,
          attribution: 'Real-time data: National Transport Authority (NTA)',
          gtfs_feed_version: lookup.feed_version}};
}

// ---------------------------------------------------------------- POST: ask Claude
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const q = String(body.question || '').slice(0, MAX_QUESTION_CHARS);
    if (!q) return json_({error: 'empty question'});

    // simple global rate limit
    const cache = CacheService.getScriptCache();
    const minute = 'asks_' + Math.floor(Date.now() / 60000);
    const n = Number(cache.get(minute) || 0);
    if (n >= MAX_ASKS_PER_MINUTE) return json_({error: 'Too many questions this minute - please wait and try again.'});
    cache.put(minute, String(n + 1), 120);

    const key = prop_('ANTHROPIC_API_KEY');
    if (!key) return json_({error: 'ANTHROPIC_API_KEY not set in Script Properties'});

    const payload = {
      model: MODEL,
      max_tokens: 16000,
      output_config: {effort: 'low'},
      system: SYSTEM_PROMPT,
      messages: [{
        role: 'user',
        content: 'CONTEXT (computed by the page code from the Sheet, the stored summary and the live sources):\n' +
                 JSON.stringify(body.context) + '\n\nQUESTION:\n' + q,
      }],
    };
    const r = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-api-key': key,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const res = JSON.parse(r.getContentText());
    if (r.getResponseCode() !== 200) {
      return json_({error: 'AI service error ' + r.getResponseCode() + ': ' + ((res.error || {}).message || '')});
    }
    if (res.stop_reason === 'refusal') {
      return json_({error: 'The AI declined to answer this question.', stop_reason: res.stop_reason});
    }
    const text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    return json_({answer: text, model: res.model, usage: res.usage, stop_reason: res.stop_reason});
  } catch (err) {
    return json_({error: 'server error: ' + err});
  }
}

const SYSTEM_PROMPT = [
  'You are the explanation layer of a decision-support tool for the National Garda Operations Lead.',
  'The page CODE has already applied the Decision Policy and computed every number. Your job is to EXPLAIN, not to recompute or change.',
  'Rules:',
  '1. Use ONLY the numbers in CONTEXT. Quote them exactly, with their source (Sheet, stored summary from CSO CJQ06, or the named live source and its fetch time). Never invent a number.',
  '2. If CONTEXT and the question disagree with your own expectation, trust CONTEXT and say so.',
  '3. If the question is outside the Decision Policy scope (section 6 of the policy in CONTEXT) or the data cannot answer it, say clearly that it is out of scope, why, and where it should go (Regional Commander or the Garda Síochána Analysis Service). Do not answer it anyway.',
  '4. Flag anything labelled REHEARSAL, any live source that failed or is n/a, and any threshold margin under 2%.',
  '5. Crime data are recorded incidents, quarterly, by Garda division, up to the latest_quarter in CONTEXT; CSO publishes them under reservation. Never claim street-level or individual-level insight.',
  '6. Be concise and plain-spoken, for a senior operational reader. Write Markdown, which the page renders:',
  '   - Start with "**Short answer:**" and at most 3 sentences.',
  '   - Then "### " section headings. Whenever you compare cities or give numbers, use a Markdown table with one row per city, named by decision.units[].label.',
  '   - Keep table cells short: numbers, or a reason of at most 12 words. Never put several sentences in a cell; split them into extra columns instead.',
  '   - For "what should we do" questions use: a table "City | Level | Hours | Options | Main reason"; a table "City | Minimum | Weight | Exact hours | Final hours" for how the pool is shared; then "### Points to note" as a bulleted list.',
  '   - Bullets: one line each, no nested lists. No preamble.',
  '   - Projections are for the current quarter of this year (built from data up to latest_quarter). Call them "projected Q<n> demand", never "Q<n> 2025".',
  '   - Bus disruption (rule 3c) and darkness (rule 3b) CAN change the advice; only the forecast is context only.',
  '7. End with: "AI can make mistakes; a person makes the final decision."',
].join('\n');
