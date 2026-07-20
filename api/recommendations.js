// api/recommendations.js
// Vercel Serverless Function — the advisory "action ledger" for the Spark intelligence layer.
//
// Stores the actions Spark suggests (and flags you choose to track) so you can mark them
// accepted / rejected / done and, later, record whether they worked. Advisory only — nothing
// is ever pushed to Meta automatically. Backed by the Supabase `recommendations` table.
//
//   GET    /api/recommendations[?status=proposed]   -> { ok, items:[...] }
//   POST   /api/recommendations   body { action, rationale?, expected?, entity?, mode? }
//   PATCH  /api/recommendations   body { id, status?, outcome? }
//   DELETE /api/recommendations?id=<id>
//
// If Supabase isn't configured yet, every call returns { ok:false, configured:false } so the UI
// can show a friendly "connect Supabase" message instead of erroring.

const STATUSES = ['proposed', 'accepted', 'rejected', 'done'];

function cfg() {
  return { base: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
}
function headers(key, extra) {
  return Object.assign({ apikey: key, Authorization: 'Bearer ' + key }, extra || {});
}
function parseBody(req) {
  let b = req && req.body;
  if (b == null) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } }
  return b;
}
function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { base, key } = cfg();
  const method = (req.method || 'GET').toUpperCase();
  const q = (req.query) || {};

  if (!base || !key) {
    res.status(200).json({ ok: false, configured: false, items: [], error: 'Connect Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) to save and track actions.' });
    return;
  }
  const rest = base.replace(/\/$/, '') + '/rest/v1/recommendations';

  try {
    if (method === 'GET') {
      let url = rest + '?select=*&order=created_at.desc&limit=200';
      if (q.status && STATUSES.includes(q.status)) url += '&status=eq.' + encodeURIComponent(q.status);
      const r = await fetch(url, { headers: headers(key) });
      const items = r.ok ? await r.json() : [];
      res.status(200).json({ ok: r.ok, configured: true, items: Array.isArray(items) ? items : [] });
      return;
    }

    if (method === 'POST') {
      const b = parseBody(req);
      const action = clip((b.action || '').toString().trim(), 500);
      if (!action) { res.status(200).json({ ok: false, configured: true, error: 'An action is required.' }); return; }
      const row = {
        action,
        rationale: clip((b.rationale || '').toString(), 4000) || null,
        expected: clip((b.expected || '').toString(), 500) || null,
        entity: clip((b.entity || '').toString(), 300) || null,
        mode: clip((b.mode || '').toString(), 40) || null,
        status: 'proposed'
      };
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
      const id = b.id;
      if (!id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const patch = {};
      if (b.status && STATUSES.includes(b.status)) patch.status = b.status;
      if (typeof b.outcome === 'string') patch.outcome = clip(b.outcome, 2000);
      if (!Object.keys(patch).length) { res.status(200).json({ ok: false, configured: true, error: 'Nothing to update.' }); return; }
      const r = await fetch(rest + '?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify(patch)
      });
      const updated = r.ok ? await r.json() : null;
      res.status(200).json({ ok: r.ok, configured: true, item: Array.isArray(updated) ? updated[0] : updated });
      return;
    }

    if (method === 'DELETE') {
      const id = q.id;
      if (!id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const r = await fetch(rest + '?id=eq.' + encodeURIComponent(id), { method: 'DELETE', headers: headers(key) });
      res.status(200).json({ ok: r.ok, configured: true, id });
      return;
    }

    res.status(200).json({ ok: false, configured: true, error: 'Unsupported method ' + method });
  } catch (e) {
    res.status(200).json({ ok: false, configured: true, error: String(e && e.message ? e.message : e) });
  }
};

module.exports._test = { STATUSES, parseBody, clip };
