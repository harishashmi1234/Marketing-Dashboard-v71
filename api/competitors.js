// api/competitors.js
// Vercel Serverless Function — the competitor WATCHLIST (Supabase) + movement tracking.
//   GET    /api/competitors            -> { ok, configured, items:[ {…competitor, movement} ] }
//   POST   /api/competitors   body {name, website?, youtube?, rss?, instagram?, facebook?, x?, linkedin?}
//   PATCH  /api/competitors   body {id, ...fields}
//   DELETE /api/competitors?id=<id>
//   GET    /api/competitors?track=1    -> (cron, secret-gated) snapshot every competitor + diff + Slack
//
// The watchlist lives server-side so the nightly cron can read it, snapshot each competitor's public
// numbers (via api/competitor.gatherStats), and diff day-over-day to surface "movements".

const { gatherStats } = require('./competitor.js');
const { notify } = require('./_notify.js');

const FIELDS = ['name', 'website', 'youtube', 'rss', 'instagram', 'facebook', 'x', 'linkedin'];

function cfg() { return { base: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY }; }
function headers(key, extra) { return Object.assign({ apikey: key, Authorization: 'Bearer ' + key }, extra || {}); }
function parseBody(req) { let b = req && req.body; if (b == null) return {}; if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } } return b; }
function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }
function pickRow(b) { const r = {}; FIELDS.forEach((f) => { if (b[f] != null) r[f] = clip(b[f], 400) || null; }); return r; }
function num(x) { const n = Number(x); return isFinite(n) ? n : 0; }
function pctDelta(a, b) { a = num(a); b = num(b); if (b <= 0) return null; return Math.round(((a - b) / b) * 100); }

// Movement = latest snapshot vs the one before it.
function movementOf(snaps) {
  if (!snaps || snaps.length < 2) return null;
  const L = snaps[0], P = snaps[1];
  const flags = [];
  const pw = pctDelta(L.posts_per_week, P.posts_per_week);
  const nm = pctDelta(L.news_mentions, P.news_mentions);
  const av = pctDelta(L.avg_views, P.avg_views);
  if (pw != null && Math.abs(pw) >= 40) flags.push((pw > 0 ? 'ramped up' : 'slowed') + ' posting ' + Math.abs(pw) + '%');
  if (nm != null && nm >= 100) flags.push('news buzz up ' + nm + '%');
  if (av != null && Math.abs(av) >= 30) flags.push('avg views ' + (av > 0 ? 'up ' : 'down ') + Math.abs(av) + '%');
  return { since: P.captured_at, postsPerWeekDelta: pw, newsDelta: nm, avgViewsDelta: av, flags };
}

async function readAll(rest, key) {
  const list = await (await fetch(rest + '/competitors?select=*&order=created_at.asc', { headers: headers(key) })).json();
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return items;
  // Pull recent snapshots for all competitors in one query, group, attach movement.
  const snaps = await (await fetch(rest + '/competitor_snapshots?select=competitor_id,captured_at,subscribers,avg_views,posts_per_week,news_mentions,blog_posts&order=captured_at.desc&limit=400', { headers: headers(key) })).json();
  const byId = {};
  (Array.isArray(snaps) ? snaps : []).forEach((s) => { (byId[s.competitor_id] = byId[s.competitor_id] || []).push(s); });
  return items.map((c) => ({ ...c, latest: (byId[c.id] || [])[0] || null, movement: movementOf(byId[c.id]) }));
}

/* ---------- nightly tracking (cron) ---------- */
async function trackAll(rest, key) {
  const items = await (await fetch(rest + '/competitors?select=*&order=created_at.asc', { headers: headers(key) })).json();
  const list = Array.isArray(items) ? items : [];
  const today = new Date().toISOString().slice(0, 10);
  const results = [];
  for (const c of list) {
    try {
      // Skip if we already snapshotted this competitor today.
      const existing = await (await fetch(rest + '/competitor_snapshots?select=id&competitor_id=eq.' + c.id + '&captured_day=eq.' + today, { headers: headers(key) })).json();
      if (Array.isArray(existing) && existing.length) { results.push({ name: c.name, skipped: true }); continue; }
      const prev = await (await fetch(rest + '/competitor_snapshots?select=*&competitor_id=eq.' + c.id + '&order=captured_at.desc&limit=1', { headers: headers(key) })).json();
      const g = await gatherStats(c, 10);
      const s = g.stats || {};
      const row = {
        competitor_id: c.id, captured_day: today,
        subscribers: g.subscribers || null, avg_views: s.avgViews || 0, posts_per_week: s.postsPerWeek || 0,
        news_mentions: s.newsMentions || 0, blog_posts: s.blogPosts || 0,
        payload: { topVideo: s.topVideo || null, videoCount: s.videoCount || 0 }
      };
      await fetch(rest + '/competitor_snapshots', { method: 'POST', headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify(row) });
      const mv = movementOf([row, (Array.isArray(prev) ? prev[0] : null)].filter(Boolean));
      results.push({ name: c.name, flags: (mv && mv.flags) || [] });
    } catch (e) { results.push({ name: c.name, error: String(e && e.message ? e.message : e) }); }
  }
  return results;
}

async function sendMovements(results) {
  const moved = results.filter((r) => r.flags && r.flags.length);
  if (!moved.length) return { sent: false, reason: 'no-movement' };
  const lines = ['Competitor movements detected:'];
  moved.forEach((r) => lines.push('• ' + r.name + ': ' + r.flags.join(' · ')));
  return notify({ title: 'GSL Spark — Competitor movements', text: lines.join('\n') });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { base, key } = cfg();
  const method = (req.method || 'GET').toUpperCase();
  const q = (req.query) || {};
  if (!base || !key) { res.status(200).json({ ok: false, configured: false, items: [], error: 'Connect Supabase to track competitors over time.' }); return; }
  const rest = base.replace(/\/$/, '') + '/rest/v1';

  try {
    // Cron: snapshot everyone + alert. Secret-gated (CRON_SECRET / INSIGHTS_CRON_SECRET).
    if (method === 'GET' && q.track === '1') {
      const secret = process.env.CRON_SECRET || process.env.INSIGHTS_CRON_SECRET;
      const auth = (req.headers && (req.headers['authorization'] || req.headers['x-cron-secret'])) || '';
      const provided = String(q.secret || auth).replace(/^Bearer\s+/i, '');
      if (secret && provided !== secret) { res.status(200).json({ ok: false, error: 'unauthorized' }); return; }
      const results = await trackAll(rest, key);
      const notified = await sendMovements(results);
      res.status(200).json({ ok: true, tracked: results.length, results, notified });
      return;
    }

    if (method === 'GET') { res.status(200).json({ ok: true, configured: true, items: await readAll(rest, key) }); return; }

    if (method === 'POST') {
      const b = parseBody(req); const row = pickRow(b);
      if (!row.name) { res.status(200).json({ ok: false, configured: true, error: 'name is required.' }); return; }
      const r = await fetch(rest + '/competitors', { method: 'POST', headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }), body: JSON.stringify(row) });
      const created = r.ok ? await r.json() : null;
      res.status(200).json({ ok: r.ok, configured: true, item: Array.isArray(created) ? created[0] : created });
      return;
    }

    if (method === 'PATCH') {
      const b = parseBody(req); if (!b.id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const row = pickRow(b); if (!Object.keys(row).length) { res.status(200).json({ ok: false, configured: true, error: 'Nothing to update.' }); return; }
      const r = await fetch(rest + '/competitors?id=eq.' + encodeURIComponent(b.id), { method: 'PATCH', headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }), body: JSON.stringify(row) });
      const updated = r.ok ? await r.json() : null;
      res.status(200).json({ ok: r.ok, configured: true, item: Array.isArray(updated) ? updated[0] : updated });
      return;
    }

    if (method === 'DELETE') {
      if (!q.id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const r = await fetch(rest + '/competitors?id=eq.' + encodeURIComponent(q.id), { method: 'DELETE', headers: headers(key) });
      res.status(200).json({ ok: r.ok, configured: true, id: q.id });
      return;
    }

    res.status(200).json({ ok: false, configured: true, error: 'Unsupported method ' + method });
  } catch (e) {
    res.status(200).json({ ok: false, configured: true, error: String(e && e.message ? e.message : e) });
  }
};

module.exports._test = { pctDelta, movementOf, pickRow };
