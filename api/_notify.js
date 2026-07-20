// api/_notify.js  (shared helper — underscore prefix keeps it off the public route table)
// One notification layer for the intelligence layer's alerts (daily brief, competitor movements).
// Delivers to Microsoft Teams (incoming webhook) and/or Outlook email (Microsoft Graph). Every
// channel is best-effort and independently gated by its own env var, so you enable what you use.
//
//   TEAMS_WEBHOOK_URL      — a Teams channel "Incoming Webhook" URL
//   NOTIFY_EMAIL_TO        — comma-separated recipient addresses (Outlook/any)
//   NOTIFY_EMAIL_FROM      — the sender mailbox (a user in your tenant, e.g. marketing@yourco.com)
//   GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET  (falls back to MS_* ) — Azure AD app
//                            with the Mail.Send APPLICATION permission (admin-consented)
//   SLACK_WEBHOOK_URL      — legacy; still honored if present

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// Teams incoming webhooks accept the legacy "MessageCard" JSON — simple and reliable.
async function notifyTeams(title, text) {
  const url = process.env.TEAMS_WEBHOOK_URL;
  if (!url) return false;
  const card = {
    '@type': 'MessageCard', '@context': 'http://schema.org/extensions',
    summary: title, themeColor: '0A3FAE', title,
    // Teams renders double newlines as paragraph breaks.
    text: String(text || '').replace(/\n/g, '\n\n')
  };
  try { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card) }); return r.ok; }
  catch (e) { return false; }
}

async function graphToken() {
  const tenant = process.env.GRAPH_TENANT_ID || process.env.MS_TENANT_ID;
  const cid = process.env.GRAPH_CLIENT_ID || process.env.MS_CLIENT_ID;
  const secret = process.env.GRAPH_CLIENT_SECRET || process.env.MS_CLIENT_SECRET;
  if (!tenant || !cid || !secret) return '';
  const body = new URLSearchParams({ client_id: cid, client_secret: secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' });
  try {
    const r = await fetch('https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const j = await r.json();
    return j.access_token || '';
  } catch (e) { return ''; }
}

// Send an Outlook/Exchange email via Microsoft Graph (app-only).
async function notifyEmail(subject, html) {
  const to = (process.env.NOTIFY_EMAIL_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
  const from = process.env.NOTIFY_EMAIL_FROM;
  if (!to.length || !from) return false;
  const token = await graphToken();
  if (!token) return false;
  const msg = {
    message: { subject, body: { contentType: 'HTML', content: html }, toRecipients: to.map((a) => ({ emailAddress: { address: a } })) },
    saveToSentItems: false
  };
  try {
    const r = await fetch('https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(from) + '/sendMail', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(msg)
    });
    return r.ok;
  } catch (e) { return false; }
}

// Fan out to every configured channel. `text` is plain (Teams/Slack), `html` optional (email).
async function notify({ title, text, html }) {
  const out = {};
  out.teams = await notifyTeams(title, text);
  out.email = await notifyEmail(title, html || ('<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;white-space:pre-wrap">' + esc(text) + '</div>'));
  if (process.env.SLACK_WEBHOOK_URL) {
    try { const r = await fetch(process.env.SLACK_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: title + '\n' + (text || '') }) }); out.slack = r.ok; }
    catch (e) { out.slack = false; }
  }
  return out;
}

module.exports = { notify, notifyTeams, notifyEmail, esc };
