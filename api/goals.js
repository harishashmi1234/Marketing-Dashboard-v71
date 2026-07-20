// api/goals.js
// Vercel Serverless Function — quarterly employee goals (OKRs) for the Goals section.
// Backed by the Supabase `goals` table. CRUD, same graceful pattern as recommendations.js.
//
//   GET    /api/goals[?quarter=Q3%202026][?employee=Asha]  -> { ok, items:[...] }
//   POST   /api/goals   body { employee, quarter, objective, category?, metric?, unit?, target?, current?, status?, due_date?, notes? }
//   PATCH  /api/goals   body { id, ...any updatable fields }
//   DELETE /api/goals?id=<id>

const STATUSES = ['planned', 'on_track', 'at_risk', 'done', 'missed'];
const FIELDS = ['employee', 'quarter', 'objective', 'category', 'metric', 'unit', 'target', 'current', 'status', 'due_date', 'notes'];

function cfg() { return { base: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY }; }
function headers(key, extra) { return Object.assign({ apikey: key, Authorization: 'Bearer ' + key }, extra || {}); }
function parseBody(req) {
  let b = req && req.body;
  if (b == null) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } }
  return b;
}
function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }
function numOrNull(v) { if (v === '' || v == null) return null; const n = Number(v); return isFinite(n) ? n : null; }

// Build a clean row from a request body, keeping only known fields.
function pickRow(b, requireCore) {
  const row = {};
  if (b.employee != null) row.employee = clip(b.employee, 120);
  if (b.quarter != null) row.quarter = clip(b.quarter, 20);
  if (b.objective != null) row.objective = clip(b.objective, 400);
  if (b.category != null) row.category = clip(b.category, 60) || null;
  if (b.metric != null) row.metric = clip(b.metric, 60) || null;
  if (b.unit != null) row.unit = clip(b.unit, 16) || null;
  if (b.target !== undefined) row.target = numOrNull(b.target);
  if (b.current !== undefined) row.current = numOrNull(b.current);
  if (b.status != null && STATUSES.includes(b.status)) row.status = b.status;
  if (b.due_date != null) row.due_date = clip(b.due_date, 20) || null;
  if (b.notes != null) row.notes = clip(b.notes, 2000) || null;
  return row;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { base, key } = cfg();
  const method = (req.method || 'GET').toUpperCase();
  const q = (req.query) || {};

  if (!base || !key) {
    res.status(200).json({ ok: false, configured: false, items: [], error: 'Connect Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) to use Goals.' });
    return;
  }
  const rest = base.replace(/\/$/, '') + '/rest/v1/goals';

  try {
    if (method === 'GET') {
      let url = rest + '?select=*&order=quarter.desc,created_at.desc&limit=500';
      if (q.quarter) url += '&quarter=eq.' + encodeURIComponent(q.quarter);
      if (q.employee) url += '&employee=eq.' + encodeURIComponent(q.employee);
      const r = await fetch(url, { headers: headers(key) });
      const items = r.ok ? await r.json() : [];
      res.status(200).json({ ok: r.ok, configured: true, items: Array.isArray(items) ? items : [] });
      return;
    }

    if (method === 'POST') {
      const b = parseBody(req);
      const row = pickRow(b, true);
      if (!row.employee || !row.quarter || !row.objective) {
        res.status(200).json({ ok: false, configured: true, error: 'employee, quarter and objective are required.' });
        return;
      }
      if (!row.status) row.status = 'on_track';
      const r = await fetch(rest, {
        method: 'POST',
        headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify(row)
      });
      const created = r.ok ? await r.json() : null;
      res.status(200).json({ ok: r.ok, configured: true, item: Array.isArray(created) ? created[0] : created });
      return;
    }

    if (method === 'PATCH') {
      const b = parseBody(req);
      if (!b.id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const row = pickRow(b, false);
      row.updated_at = new Date().toISOString();
      if (Object.keys(row).length <= 1) { res.status(200).json({ ok: false, configured: true, error: 'Nothing to update.' }); return; }
      const r = await fetch(rest + '?id=eq.' + encodeURIComponent(b.id), {
        method: 'PATCH',
        headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify(row)
      });
      const updated = r.ok ? await r.json() : null;
      res.status(200).json({ ok: r.ok, configured: true, item: Array.isArray(updated) ? updated[0] : updated });
      return;
    }

    if (method === 'DELETE') {
      if (!q.id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const r = await fetch(rest + '?id=eq.' + encodeURIComponent(q.id), { method: 'DELETE', headers: headers(key) });
      res.status(200).json({ ok: r.ok, configured: true, id: q.id });
      return;
    }

    res.status(200).json({ ok: false, configured: true, error: 'Unsupported method ' + method });
  } catch (e) {
    res.status(200).json({ ok: false, configured: true, error: String(e && e.message ? e.message : e) });
  }
};

module.exports._test = { STATUSES, pickRow, numOrNull, parseBody };
