// api/requests.js
// Vercel Serverless Function — creative & content request intake for outside teams
// (Sales, Ops, …). Backed by the Supabase `requests` table, same graceful pattern as goals.js.
//
// On create it ALSO opens a Jira task for the owner (design → Haris, content → Joanna) via the
// shared api/_jira.js helper, then stores the Jira key/url back on the row so the tab can link it.
// The Jira step is best-effort: if Jira is unset or errors, the request is still saved.
//
//   GET    /api/requests[?type=&assignee=&status=]  -> { ok, items:[...] }
//   POST   /api/requests   body { type, title, requester, ... }  -> creates row + Jira task
//   PATCH  /api/requests   body { id, ...updatable }             -> owner updates status/notes/etc.
//   DELETE /api/requests?id=<id>

const { createRequestIssue } = require('./_jira.js');

// A request can need several kinds of work (or "others"), so `type` is a comma-joined list of these.
const TYPE_TOKENS = ['design', 'content', 'others'];
const STATUSES = ['New', 'In Progress', 'In Review', 'Delivered', 'On Hold'];
const PRIORITIES = ['High', 'Medium', 'Low'];
// Auto-routing rule: design → Haris, content → Joanna ("others" has no default owner).
const ROUTING = { design: 'Haris', content: 'Joanna' };

// Normalise a type value to a de-duped comma-joined list of allowed tokens (default "design").
function normType(v) {
  const toks = String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter((t) => TYPE_TOKENS.includes(t));
  const uniq = toks.filter((t, i) => toks.indexOf(t) === i);
  return uniq.length ? uniq.join(', ') : 'design';
}
// Owners for a type string, de-duped and comma-joined (e.g. "design, content" → "Haris, Joanna").
function assigneeForType(typeStr) {
  const owners = String(typeStr || '').split(',').map((s) => s.trim().toLowerCase()).map((t) => ROUTING[t]).filter(Boolean);
  const uniq = owners.filter((o, i) => owners.indexOf(o) === i);
  return uniq.join(', ');
}

function cfg() { return { base: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY }; }
function headers(key, extra) { return Object.assign({ apikey: key, Authorization: 'Bearer ' + key }, extra || {}); }
function parseBody(req) {
  let b = req && req.body;
  if (b == null) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } }
  return b;
}
function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }

// Build a clean row from a request body, keeping only known fields.
function pickRow(b) {
  const row = {};
  if (b.type != null) row.type = normType(b.type);
  if (b.title != null) row.title = clip(b.title, 200);
  if (b.requester != null) row.requester = clip(b.requester, 120) || null;
  if (b.contact != null) row.contact = clip(b.contact, 120) || null;
  if (b.team != null) row.team = clip(b.team, 80) || null;
  if (b.program != null) row.program = clip(b.program, 80) || null;
  if (b.purpose != null) row.purpose = clip(b.purpose, 160) || null;
  if (b.audience != null) row.audience = clip(b.audience, 200) || null;
  if (b.objective != null) row.objective = clip(b.objective, 200) || null;
  if (b.details != null) row.details = clip(b.details, 4000) || null;
  if (b.links != null) row.links = clip(b.links, 1000) || null;
  if (b.deadline != null) row.deadline = clip(b.deadline, 20) || null;
  if (b.priority != null && PRIORITIES.includes(b.priority)) row.priority = b.priority;
  if (b.assignee != null) row.assignee = clip(b.assignee, 80) || null;
  if (b.status != null && STATUSES.includes(b.status)) row.status = b.status;
  if (b.notes != null) row.notes = clip(b.notes, 4000) || null;
  if (b.jira_key != null) row.jira_key = clip(b.jira_key, 40) || null;
  if (b.jira_url != null) row.jira_url = clip(b.jira_url, 300) || null;
  return row;
}

// ── Local-dev in-memory fallback ─────────────────────────────────────────────
// When Supabase is NOT configured (i.e. local `node server.js` with no keys) we keep an
// in-memory store so the Requests tab is fully usable for local demos — add, move, delete.
// This branch NEVER runs on Vercel/production, where SUPABASE_URL + SERVICE_ROLE_KEY are set.
// Data lives only in this process and resets on restart. Responses carry `dev:true` so the UI
// can badge it clearly.
const DEV = { seq: 100, seeded: false, rows: [] };
function devSeedOnce() {
  if (DEV.seeded) return; DEV.seeded = true;
  const now = Date.now();
  const samples = [
    { type: 'design', title: 'STEM Expo Mumbai — stage backdrop & signage', requester: 'Rahul', team: 'Sales', program: 'STEM', purpose: 'New School', audience: 'Principals, Parents', objective: 'Get schools to sign up for a demo day', details: '20x10ft stage backdrop + 4 standees for the Jio World Centre expo. Include school logos and the STEM Expo lockup. Confirmed date 20 Jul.', deadline: '2026-07-20', priority: 'High', status: 'In Progress', assignee: 'Haris', jira_key: 'DES-142', jira_url: '#' },
    { type: 'content', title: 'Launch reel for Young Pioneers Ep 5', requester: 'Meera', team: 'Operations', program: 'YP', purpose: 'Converted School', audience: 'Students', objective: 'Drive reel views and shares', details: '30-sec launch reel script + captions for Instagram. Hook on the Cambridge partnership. Tone: energetic, aspirational.', deadline: '2026-07-16', priority: 'Medium', status: 'New', assignee: 'Joanna', jira_key: 'DES-145', jira_url: '#' },
    { type: 'design, content', title: 'HBI Life Skills — principal pack (one-pager + reel)', requester: 'Sana', team: 'Sales', program: 'HBI', purpose: 'New School', audience: 'Principals', objective: 'Book principal meetings', details: 'A4 one-pager for principal meetings AND a 20-sec explainer reel. Offerings + benefits + Harvard Business Impact faculty.', deadline: '2026-07-09', priority: 'High', status: 'In Review', assignee: 'Haris, Joanna', jira_key: 'DES-139', jira_url: '#' },
    { type: 'content', title: 'Email copy — Summer Bootcamp waitlist', requester: 'Karan', team: 'Sales', program: 'Bootcamps', purpose: 'Converted School', audience: 'Parents', objective: 'Convert the waitlist to enrolments', details: 'Nurture email to convert the VibeCodeX waitlist. Include the early-bird offer and the deadline.', deadline: '2026-07-24', priority: 'Low', status: 'Delivered', assignee: 'Joanna', jira_key: 'DES-131', jira_url: '#' }
  ];
  samples.forEach((s, i) => { DEV.rows.push(Object.assign({ id: DEV.seq++, created_at: new Date(now - i * 86400000).toISOString(), updated_at: new Date(now - i * 86400000).toISOString(), notes: null, links: null }, s)); });
}
async function handleDev(req, res, method, q) {
  devSeedOnce();
  if (method === 'GET') {
    let rows = DEV.rows.slice().sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    if (q.type) rows = rows.filter((r) => r.type === q.type);
    if (q.assignee) rows = rows.filter((r) => r.assignee === q.assignee);
    if (q.status) rows = rows.filter((r) => r.status === q.status);
    res.status(200).json({ ok: true, configured: true, dev: true, items: rows });
    return;
  }
  if (method === 'POST') {
    const b = parseBody(req); const row = pickRow(b);
    if (!row.title) { res.status(200).json({ ok: false, configured: true, dev: true, error: 'A short title / summary is required.' }); return; }
    if (!row.type) row.type = 'design';
    if (!row.assignee) row.assignee = assigneeForType(row.type) || null;
    if (!row.status) row.status = 'New';
    if (!row.priority) row.priority = 'Medium';
    row.id = DEV.seq++; row.created_at = new Date().toISOString(); row.updated_at = row.created_at;
    DEV.rows.push(row);
    let jira = { configured: false, ok: false };
    try { jira = await createRequestIssue(row); } catch (e) { jira = { configured: true, ok: false, error: String(e && e.message ? e.message : e) }; }
    if (jira && jira.ok && jira.key) { row.jira_key = jira.key; row.jira_url = jira.url; }
    res.status(200).json({ ok: true, configured: true, dev: true, item: row, jira });
    return;
  }
  if (method === 'PATCH') {
    const b = parseBody(req); if (!b.id) { res.status(200).json({ ok: false, configured: true, dev: true, error: 'id is required.' }); return; }
    const row = DEV.rows.find((r) => String(r.id) === String(b.id));
    if (!row) { res.status(200).json({ ok: false, configured: true, dev: true, error: 'Not found.' }); return; }
    Object.assign(row, pickRow(b), { updated_at: new Date().toISOString() });
    res.status(200).json({ ok: true, configured: true, dev: true, item: row });
    return;
  }
  if (method === 'DELETE') {
    if (!q.id) { res.status(200).json({ ok: false, configured: true, dev: true, error: 'id is required.' }); return; }
    DEV.rows = DEV.rows.filter((r) => String(r.id) !== String(q.id));
    res.status(200).json({ ok: true, configured: true, dev: true, id: q.id });
    return;
  }
  res.status(200).json({ ok: false, configured: true, dev: true, error: 'Unsupported method ' + method });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { base, key } = cfg();
  const method = (req.method || 'GET').toUpperCase();
  const q = (req.query) || {};

  if (!base || !key) { await handleDev(req, res, method, q); return; }
  const rest = base.replace(/\/$/, '') + '/rest/v1/requests';

  try {
    if (method === 'GET') {
      let url = rest + '?select=*&order=created_at.desc&limit=500';
      if (q.type) url += '&type=eq.' + encodeURIComponent(q.type);
      if (q.assignee) url += '&assignee=eq.' + encodeURIComponent(q.assignee);
      if (q.status) url += '&status=eq.' + encodeURIComponent(q.status);
      const r = await fetch(url, { headers: headers(key) });
      const items = r.ok ? await r.json() : [];
      res.status(200).json({ ok: r.ok, configured: true, items: Array.isArray(items) ? items : [] });
      return;
    }

    if (method === 'POST') {
      const b = parseBody(req);
      const row = pickRow(b);
      if (!row.title) { res.status(200).json({ ok: false, configured: true, error: 'A short title / summary is required.' }); return; }
      if (!row.type) row.type = 'design';
      if (!row.assignee) row.assignee = assigneeForType(row.type) || null;   // auto-route unless overridden
      if (!row.status) row.status = 'New';
      if (!row.priority) row.priority = 'Medium';

      // 1) Save the intake row first — this is the source of truth for the Requests tab.
      const r = await fetch(rest, {
        method: 'POST',
        headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify(row)
      });
      const created = r.ok ? await r.json() : null;
      let item = Array.isArray(created) ? created[0] : created;
      if (!r.ok || !item) { res.status(200).json({ ok: false, configured: true, error: 'Could not save the request.' }); return; }

      // 2) Open a Jira task for the owner (best-effort — never blocks the save).
      let jira = { configured: false, ok: false };
      try { jira = await createRequestIssue(row); } catch (e) { jira = { configured: true, ok: false, error: String(e && e.message ? e.message : e) }; }

      // 3) Write the Jira key/url back onto the row so the tab can deep-link the ticket.
      if (jira && jira.ok && jira.key) {
        try {
          const r2 = await fetch(rest + '?id=eq.' + encodeURIComponent(item.id), {
            method: 'PATCH',
            headers: headers(key, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
            body: JSON.stringify({ jira_key: jira.key, jira_url: jira.url, updated_at: new Date().toISOString() })
          });
          const patched = r2.ok ? await r2.json() : null;
          if (Array.isArray(patched) && patched[0]) item = patched[0];
        } catch (e) { /* keep the saved row even if the write-back fails */ }
      }

      res.status(200).json({ ok: true, configured: true, item, jira });
      return;
    }

    if (method === 'PATCH') {
      const b = parseBody(req);
      if (!b.id) { res.status(200).json({ ok: false, configured: true, error: 'id is required.' }); return; }
      const row = pickRow(b);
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

module.exports._test = { TYPE_TOKENS, STATUSES, PRIORITIES, ROUTING, normType, assigneeForType, pickRow, parseBody };
