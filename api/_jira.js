// api/_jira.js  (shared helper — underscore prefix keeps it off the public route table)
// Creates a Jira Cloud issue for an incoming marketing request and resolves its assignee.
// Used by api/requests.js so a new brief becomes a real Jira task for the owner
// (design → Haris, content → Joanna). The READ path (the Design board) stays in
// api/jira.js and remains read-only — this is the only place that WRITES to Jira.
//
// Reuses the same auth env as api/jira.js:
//   JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY (default "DES")
// Optional, for this feature:
//   JIRA_PROJECT_KEY_DESIGN / JIRA_PROJECT_KEY_CONTENT  — send each type to its own project
//   JIRA_REQUEST_ISSUETYPE  — issue type name to create (default "Task")
//   JIRA_ACCOUNT_HARIS / JIRA_ACCOUNT_JOANNA / JIRA_ACCOUNT_<NAME>  — that person's Jira
//        accountId OR email (an email is looked up to an accountId at submit time)
//   JIRA_ASSIGNEES  — alternative JSON map, e.g. {"Haris":"<accountId>","Joanna":"<email>"}

const API = '/rest/api/3';

function jiraCfg() {
  return {
    base: (process.env.JIRA_BASE_URL || '').replace(/\/+$/, ''),
    email: process.env.JIRA_EMAIL,
    token: process.env.JIRA_API_TOKEN
  };
}
function jiraHeaders(email, token, extra) {
  const auth = 'Basic ' + Buffer.from(email + ':' + token).toString('base64');
  return Object.assign({ Authorization: auth, Accept: 'application/json' }, extra || {});
}

// Which Jira project a request lands in — per-type override, else the shared default.
function projectKeyFor(type) {
  const t = (type || '').toLowerCase();
  if (t === 'content' && process.env.JIRA_PROJECT_KEY_CONTENT) return process.env.JIRA_PROJECT_KEY_CONTENT.trim();
  if (t === 'design' && process.env.JIRA_PROJECT_KEY_DESIGN) return process.env.JIRA_PROJECT_KEY_DESIGN.trim();
  return (process.env.JIRA_PROJECT_KEY || 'DES').trim();
}

// Look up the configured accountId/email for a person's name from env.
function assigneeSetting(name) {
  if (!name) return '';
  const raw = (process.env.JIRA_ASSIGNEES || '').trim();          // JSON map wins if it has the key
  if (raw) { try { const m = JSON.parse(raw); if (m && m[name]) return String(m[name]).trim(); } catch (e) { /* ignore bad JSON */ } }
  const key = 'JIRA_ACCOUNT_' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_'); // e.g. JIRA_ACCOUNT_HARIS
  return (process.env[key] || '').trim();
}

// Resolve a setting (accountId or email) to a Jira accountId. Emails are searched live.
async function resolveAccountId(setting, cfg) {
  if (!setting) return '';
  if (setting.indexOf('@') < 0) return setting;                    // already an accountId
  try {
    const url = cfg.base + API + '/user/search?query=' + encodeURIComponent(setting);
    const r = await fetch(url, { headers: jiraHeaders(cfg.email, cfg.token) });
    const list = await r.json().catch(() => []);
    if (Array.isArray(list) && list.length && list[0].accountId) return list[0].accountId;
  } catch (e) { /* fall through → unassigned */ }
  return '';
}

// Minimal Atlassian Document Format (ADF) doc from plain text — v3 needs ADF, not a string.
// Blank lines split paragraphs; single newlines become hard breaks within a paragraph.
function adf(text) {
  const blocks = String(text || '').split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const content = (blocks.length ? blocks : ['(no details provided)']).map((b) => ({
    type: 'paragraph',
    content: b.split('\n').reduce((acc, line, i) => {
      if (i) acc.push({ type: 'hardBreak' });
      if (line) acc.push({ type: 'text', text: line });
      return acc;
    }, [])
  }));
  return { type: 'doc', version: 1, content };
}

// Create a Jira issue for a request. Best-effort and self-healing:
// if the assignee/due-date makes the create fail, it retries with a safe minimal field set so
// the ticket is still opened (just unassigned). Returns { configured, ok, key, url, assigned, error }.
async function createRequestIssue(reqData) {
  const cfg = jiraCfg();
  if (!cfg.base || !cfg.email || !cfg.token) {
    return { configured: false, ok: false, error: 'Jira not configured (set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN).' };
  }

  // `type` may be a comma-joined list ("design, content"). Pick a primary for the project/summary
  // and add a label per token. The single ticket goes to the first owner in the assignee list.
  const tokens = String(reqData.type || 'design').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const primary = tokens.indexOf('design') >= 0 ? 'design' : (tokens.indexOf('content') >= 0 ? 'content' : (tokens[0] || 'design'));
  const issueType = (process.env.JIRA_REQUEST_ISSUETYPE || 'Task').trim();

  const firstAssignee = String(reqData.assignee || '').split(',')[0].trim();
  let accountId = '';
  try { accountId = await resolveAccountId(assigneeSetting(firstAssignee), cfg); } catch (e) { accountId = ''; }

  const tag = (tokens.length ? tokens : ['request']).map((t) => t.toUpperCase()).join('/');
  const summary = ('[' + tag + '] ' + (reqData.title || 'Marketing request')).slice(0, 250);

  const lines = [];
  if (reqData.requester) lines.push('Requested by: ' + reqData.requester + (reqData.team ? ' (' + reqData.team + ')' : ''));
  if (reqData.contact) lines.push('Contact: ' + reqData.contact);
  if (reqData.program) lines.push('Program / vertical: ' + reqData.program);
  if (reqData.purpose) lines.push('Who it is for: ' + reqData.purpose);
  if (reqData.audience) lines.push('Audience: ' + reqData.audience);
  if (reqData.objective) lines.push('Objective: ' + reqData.objective);
  if (reqData.priority) lines.push('Priority: ' + reqData.priority);
  lines.push('');
  lines.push(reqData.details || '(no details provided)');
  if (reqData.links) { lines.push(''); lines.push('References: ' + reqData.links); }

  const fields = {
    project: { key: projectKeyFor(primary) },
    issuetype: { name: issueType },
    summary,
    description: adf(lines.join('\n')),
    labels: ['marketing-request'].concat(tokens.length ? tokens : ['design'])
  };
  if (reqData.deadline) fields.duedate = reqData.deadline;
  if (accountId) fields.assignee = { accountId };

  async function postIssue(f) {
    const r = await fetch(cfg.base + API + '/issue', {
      method: 'POST',
      headers: jiraHeaders(cfg.email, cfg.token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fields: f })
    });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }

  try {
    let res = await postIssue(fields);
    // If the optional fields (assignee / duedate) are rejected by this project's config,
    // retry with only the always-safe fields so the request still becomes a ticket.
    if (res.status >= 400 && (fields.assignee || fields.duedate)) {
      const safe = { project: fields.project, issuetype: fields.issuetype, summary: fields.summary, description: fields.description, labels: fields.labels };
      const retry = await postIssue(safe);
      if (retry.status < 400) {
        const k = retry.body.key || '';
        return { configured: true, ok: true, key: k, url: cfg.base + '/browse/' + k, assigned: false, degraded: true };
      }
      res = retry; // report the retry's (still-failing) error
    }
    if (res.status >= 400) {
      const b = res.body || {};
      const msg = (b.errorMessages && b.errorMessages[0]) || (b.errors && Object.values(b.errors)[0]) || ('Jira error (status ' + res.status + ')');
      return { configured: true, ok: false, error: String(msg) };
    }
    const key = res.body.key || '';
    return { configured: true, ok: true, key, url: cfg.base + '/browse/' + key, assigned: !!accountId };
  } catch (e) {
    return { configured: true, ok: false, error: String(e && e.message ? e.message : e) };
  }
}

module.exports = { createRequestIssue, resolveAccountId, assigneeSetting, projectKeyFor, adf };
