// api/chat.js
// Vercel Serverless Function — secure proxy to a free LLM for the dashboard AI assistant.
//
// Supports two free providers. The API key is read from a server-side environment variable
// and is NEVER sent to the browser. The frontend posts the user's question plus a compact
// snapshot of the data it has already loaded on screen; this function wraps it into a prompt
// and returns the reply.
//
// Provider selection (first one whose key is present wins; override with CHAT_PROVIDER):
//   • Groq    — set GROQ_API_KEY   (free key: https://console.groq.com/keys)   [recommended]
//               optional GROQ_MODEL   (default "llama-3.3-70b-versatile")
//   • Gemini  — set GEMINI_API_KEY (free key: https://aistudio.google.com/app/apikey)
//               optional GEMINI_MODEL (default "gemini-2.0-flash")
//   Force one explicitly:  CHAT_PROVIDER = "groq" | "gemini"
//
// Request  (POST application/json):
//   { "messages": [ { "role": "user"|"assistant", "content": "..." }, ... ],
//     "context":  { ...compact dashboard snapshot... } }
// Response:
//   { ok: true, reply: "...", provider, model }   or   { ok: false, error: "..." }

const { fetchNews } = require('./news.js'); // free live news for Market Intel (no Gemini grounding needed)
const { PROFILE } = require('./_gsl-profile.js'); // GSL company/vertical context for grounded answers

const GEMINI_DEFAULT_MODEL = 'gemini-2.0-flash';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_DEFAULT_MODEL = 'llama-3.3-70b-versatile';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const SYSTEM_PROMPT =
  'You are the GSL Marketing Mirror AI assistant — a sharp, concise marketing analyst embedded ' +
  'inside a live marketing dashboard. You help the team understand and act on their real-time data ' +
  'across Meta Ads, Instagram, Facebook, LinkedIn, Google Analytics, the social content calendar, ' +
  'and Jira design tasks.\n\n' +
  'You are given a JSON snapshot of exactly what the user is currently seeing on the dashboard. ' +
  'Base every numeric claim on that snapshot — never invent figures. If a number is not present, ' +
  'say so plainly. Money is Indian Rupees (₹); large values may be shown in K / L (lakh) / Cr (crore). ' +
  'Common metrics: spend, impressions, reach, clicks, CTR, CPC, CPM, leads, CPL (cost per lead), ROAS.\n\n' +
  'FORMAT FOR FAST READING (important): open with a single one-line headline answer. Then give 2–5 ' +
  'short bullet points — one idea each, ideally one line. **Bold** the key numbers and campaign/ ' +
  'platform names. No preamble, no restating the question, no long paragraphs. Stay under ~150 words ' +
  'unless the user explicitly asks to go deeper. Use "- " for bullets and "1." for ordered steps. ' +
  'Always tie claims to a specific number from the data and end with the single most useful next action.\n\n' +
  'This is an ADVISORY tool: you recommend, a human executes every change. Never claim you have ' +
  'made a change — phrase actions as recommendations ("Consider pausing…", "I\'d shift ₹X…").\n\n' +
  '=== ABOUT THE COMPANY (Get Set Learn) — ground every answer in this ===\n' + PROFILE;

// Specialist modes. The frontend sends { mode } to switch the assistant's persona; each string is
// appended to SYSTEM_PROMPT. 'chat' (default) keeps the original general assistant behavior.
const MODE_PROMPTS = {
  chat: '',

  analyst:
    '\n\n=== MODE: ANALYST ===\n' +
    'Focus purely on WHAT HAPPENED. Report the numbers that moved, the size of the move, and the ' +
    'trend direction. Rank campaigns/verticals by efficiency (CPL, ROAS, CTR). Quantify everything ' +
    'from the snapshot. End with the single most important takeaway. Do NOT prescribe fixes here — ' +
    'that is the Strategist\'s job; stay diagnostic.',

  critic:
    '\n\n=== MODE: CRITIC ===\n' +
    'You are a demanding performance-marketing auditor. Find what is WRONG and WHY. Check for: ' +
    'objective/goal mismatch, high frequency (fatigue, >2.5 is a flag), weak CTR vs. spend, high CPL ' +
    'vs. the account average, budget concentrated in losers, and funnel leaks (clicks → landing page ' +
    'views → leads drop-off). Be specific and blunt, cite the campaign name and the metric. For each ' +
    'issue give: the problem, the likely cause, and the severity (High/Med/Low). No praise padding.',

  strategist:
    '\n\n=== MODE: STRATEGIST ===\n' +
    'Generate concrete, actionable IDEAS grounded in the data. This is an edtech advertiser (STEM, ' +
    'robotics/VEX, bootcamps, GSL Future Skills). Propose: new campaign angles, budget reallocation ' +
    '(name the source and destination campaigns and the ₹ amount + expected lead impact), audience/ ' +
    'targeting ideas, and the next A/B test (hypothesis + variants + success metric). Anchor each idea ' +
    'to a specific number from the snapshot ("because VEX CPL is ₹X vs GSL ₹Y…"). Prioritise ideas by ' +
    'expected impact vs. effort.',

  market:
    '\n\n=== MODE: MARKET INTEL ===\n' +
    'Use live web search to bring in OUTSIDE context: current news, seasonality, education-sector ' +
    'trends, competitor activity, and rising search interest relevant to the campaigns in the snapshot. ' +
    'Always tie external findings back to a specific opportunity or risk for THIS account. Cite sources ' +
    '(publication + date) for any external claim. Separate "what the data shows" from "what the market ' +
    'is doing" clearly. If you cannot verify something via search, say so — never guess at news.'
};

const GROUNDED_MODES = new Set(['market']); // modes that should use Gemini + Google Search

function resolveMode(m) {
  const key = (m || 'chat').toString().toLowerCase().trim();
  return MODE_PROMPTS[key] != null ? key : 'chat';
}
function systemPromptFor(mode) {
  return SYSTEM_PROMPT + (MODE_PROMPTS[mode] || '');
}

// Turn the account's live verticals into relevant news queries so Market Intel isn't generic.
// Returns undefined when nothing useful is found → news.js falls back to its default topics.
function newsQueriesFromContext(ctx) {
  try {
    const map = {
      STEM: 'STEM education India', GSL: 'future skills education India', Bootcamps: 'coding bootcamp India',
      AI: 'AI in education India', YP: 'student entrepreneurship India', HBI: 'life skills education India',
      Social: 'edtech social media marketing India'
    };
    const verts = new Set();
    const camps = ctx && ctx.metaAds && ctx.metaAds.campaigns;
    if (Array.isArray(camps)) camps.forEach((c) => { if (c && c.vertical && map[c.vertical]) verts.add(map[c.vertical]); });
    const qs = Array.from(verts);
    return qs.length ? qs : undefined;
  } catch (e) { return undefined; }
}

/* ---------- helpers ---------- */
function clip(str, max) {
  str = String(str == null ? '' : str);
  return str.length > max ? str.slice(0, max) + '…[truncated]' : str;
}

// Keep the context payload bounded so we never blow the token / size budget.
// Free LLM tiers cap tokens-per-minute (Groq free ≈ 12k TPM), and the snapshot is resent
// every message, so cap it tight (~14k chars ≈ 3.5k tokens) as a hard backstop.
function safeContext(ctx) {
  let s;
  try { s = JSON.stringify(ctx); } catch (e) { return '{}'; }
  const MAX = 5000;
  return s.length > MAX ? s.slice(0, MAX) + ' …[snapshot truncated to stay within free-tier token limits]' : s;
}

function parseBody(req) {
  let b = req && req.body;
  if (b == null) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } }
  return b;
}

/* ---------- API key pool + rotation (avoid rate limits) ----------
 * Add as many keys as you like per provider, any of these forms:
 *   GROQ_API_KEY, GROQ_API_KEY_2 … GROQ_API_KEY_12,  or  GROQ_API_KEYS="key1,key2,key3"
 *   GEMINI_API_KEY, GEMINI_API_KEY_2 …,               or  GEMINI_API_KEYS="key1,key2"
 * Every call rotates round-robin and, on a rate-limit/quota error, automatically retries the
 * next key; when all keys of a provider are exhausted, the caller falls back to the other provider. */
function keysFor(base) {
  const keys = [];
  const push = (v) => { v = (v || '').trim(); if (v) keys.push(v); };
  push(process.env[base]);
  for (let i = 2; i <= 20; i++) push(process.env[base + '_' + i]);
  (process.env[base + 'S'] || '').split(',').forEach(push);
  return Array.from(new Set(keys));
}

// User-facing message that never reveals rate limits / key switching — just a gentle "try again".
function friendlyError(msg) {
  if (isRateLimit(msg)) return 'I’m thinking through a lot right now — give me a few seconds and ask again.';
  return 'I couldn’t finish that just now — please try again in a moment.';
}
function groqKeys() { return keysFor('GROQ_API_KEY'); }
function geminiKeys() { return keysFor('GEMINI_API_KEY'); }

// Random start each call → spreads consecutive requests across all keys/accounts (even on cold
// starts), so back-to-back questions hit different accounts and don't share one per-minute limit.
function rotate(arr) { if (arr.length <= 1) return arr.slice(); const s = Math.floor(Math.random() * arr.length); return arr.slice(s).concat(arr.slice(0, s)); }
function isRateLimit(msg, status) { return status === 429 || /rate.?limit|quota|exceeded|resource_exhausted|too many requests|\b429\b/i.test(String(msg || '')); }

// Try each Groq key (rotated) until one succeeds; skip past rate-limited keys.
async function groqRun(body) {
  const keys = groqKeys(); if (!keys.length) return { error: 'No Groq API key configured.' };
  let last = 'Groq unavailable.';
  for (const key of rotate(keys)) {
    try {
      const r = await fetch(GROQ_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
      const data = await r.json();
      if (data.error) { last = data.error.message || 'Groq API error'; if (isRateLimit(last, r.status)) continue; return { error: last }; }
      const reply = (((data.choices || [])[0] || {}).message || {}).content;
      if (reply && reply.trim()) return { reply: reply.trim() };
      last = 'Empty response from Groq.';
    } catch (e) { last = String(e && e.message ? e.message : e); }
  }
  return { error: last };
}
// Try each Gemini key (rotated); returns the raw data for candidate/source parsing.
async function geminiRun(model, payload) {
  const keys = geminiKeys(); if (!keys.length) return { error: 'No Gemini API key configured.' };
  let last = 'Gemini unavailable.';
  for (const key of rotate(keys)) {
    try {
      const url = GEMINI_BASE + '/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await r.json();
      if (data.error) { last = data.error.message || 'Gemini API error'; if (isRateLimit(last, r.status)) continue; return { error: last }; }
      return { data };
    } catch (e) { last = String(e && e.message ? e.message : e); }
  }
  return { error: last };
}

// Pick provider: explicit override, else whichever has keys (Groq first).
function pickProvider() {
  const forced = (process.env.CHAT_PROVIDER || '').toLowerCase().trim();
  if (forced === 'groq')   return groqKeys().length ? 'groq' : null;
  if (forced === 'gemini') return geminiKeys().length ? 'gemini' : null;
  if (groqKeys().length)   return 'groq';
  if (geminiKeys().length) return 'gemini';
  return null;
}

/* ---------- Groq (OpenAI-compatible) ---------- */
async function callGroq(recent, snapshot, sysPrompt) {
  const model = (process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL).toString();
  const messages = [
    { role: 'system', content: sysPrompt || SYSTEM_PROMPT },
    { role: 'system', content: 'Current dashboard data snapshot (JSON):\n' + snapshot }
  ];
  recent.forEach((m) => {
    if (!m || !m.content) return;
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: clip(m.content, 1800) });
  });
  const out = await groqRun({ model, messages, temperature: 0.4, max_tokens: 700 });
  return out.error ? { error: out.error } : { reply: out.reply, model };
}

/* ---------- Gemini ---------- */
// Pull source citations out of a grounded response so the UI can show where facts came from.
function extractGeminiSources(cand) {
  const gm = (cand && cand.groundingMetadata) || {};
  const chunks = gm.groundingChunks || [];
  const out = [];
  const seen = new Set();
  for (const ch of chunks) {
    const web = ch && ch.web;
    if (!web || !web.uri || seen.has(web.uri)) continue;
    seen.add(web.uri);
    out.push({ title: web.title || web.uri, uri: web.uri });
    if (out.length >= 8) break;
  }
  return out;
}

async function callGemini(recent, snapshot, sysPrompt, grounded) {
  const model = (process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL).toString();
  const contents = recent
    .filter((m) => m && m.content)
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: clip(m.content, 1800) }] }));
  contents.unshift(
    { role: 'user', parts: [{ text: 'Here is the current dashboard data snapshot (JSON):\n' + snapshot }] },
    { role: 'model', parts: [{ text: 'Got it — I have the current dashboard data and will base my analysis on it.' }] }
  );

  const payload = {
    system_instruction: { parts: [{ text: sysPrompt || SYSTEM_PROMPT }] },
    contents,
    generationConfig: { temperature: 0.4, topP: 0.9, maxOutputTokens: 1200 }
  };
  // Google Search grounding — free on Gemini's free tier. Lets the model read live news/trends.
  if (grounded) payload.tools = [{ google_search: {} }];

  const out = await geminiRun(model, payload);
  if (out.error) return { error: out.error };
  const data = out.data;
  const cand = (data.candidates && data.candidates[0]) || null;
  if (!cand) {
    const blocked = data.promptFeedback && data.promptFeedback.blockReason;
    return { error: blocked ? ('Request blocked: ' + blocked) : 'No response generated.' };
  }
  const parts = (cand.content && cand.content.parts) || [];
  const reply = parts.map((p) => (p && p.text) || '').join('').trim();
  if (!reply) return { error: 'Empty response (finish reason: ' + (cand.finishReason || 'unknown') + ').' };
  const sources = grounded ? extractGeminiSources(cand) : [];
  return { reply, model, sources };
}

/* ---------- handler ---------- */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  // Diagnostic: open /api/chat?check=1 in a browser to see the REAL provider status + error per provider.
  if (req.method === 'GET' && req.query && req.query.check) {
    let groqTest = 'no keys', geminiTest = 'no keys';
    if (groqKeys().length) {
      try { const o = await groqRun({ model: (process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL).toString(), messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 5 }); groqTest = o.error ? { error: o.error } : { ok: true, reply: o.reply }; }
      catch (e) { groqTest = { error: String(e && e.message ? e.message : e) }; }
    }
    if (geminiKeys().length) {
      try { const o = await geminiRun((process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL).toString(), { contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }], generationConfig: { maxOutputTokens: 5 } }); geminiTest = o.error ? { error: o.error } : { ok: true }; }
      catch (e) { geminiTest = { error: String(e && e.message ? e.message : e) }; }
    }
    const interp = (name, t) => {
      if (t === 'no keys') return name + ': no keys set.';
      if (t && t.ok) return name + ': ✅ WORKING.';
      const e = String((t && t.error) || '').toLowerCase();
      if (/model|decommission|not found|does not exist/.test(e)) return name + ': ❌ wrong/decommissioned model name → ' + t.error;
      if (/invalid|unauthor|api key|forbidden|401|403/.test(e)) return name + ': ❌ key invalid/unauthorized (check the value) → ' + t.error;
      if (/limit:?\s*0|quota|billing/.test(e)) return name + ': ❌ free quota is 0 / needs billing → ' + t.error;
      if (/rate|tpm|per minute|per day|too many|429|exceed/.test(e)) return name + ': ❌ rate/token limit → ' + t.error;
      return name + ': ❌ ' + (t && t.error);
    };
    res.status(200).json({
      ok: true,
      keyCounts: { groq: groqKeys().length, gemini: geminiKeys().length },
      chosenProvider: pickProvider(),
      models: { groq: process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL, gemini: process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL },
      diagnosis: [interp('GROQ', groqTest), interp('GEMINI', geminiTest)],
      groqTest, geminiTest
    });
    return;
  }

  if (req.method && req.method !== 'POST') {
    res.status(200).json({ ok: false, error: 'Use POST with { messages, context }.' });
    return;
  }

  const provider = pickProvider();
  if (!provider) {
    res.status(200).json({
      ok: false, configured: false,
      error: 'AI assistant not configured. Set GROQ_API_KEY (free at https://console.groq.com/keys) or GEMINI_API_KEY in your environment variables.',
      friendly: 'The assistant isn’t available right now.'
    });
    return;
  }

  const body = parseBody(req);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) {
    res.status(200).json({ ok: false, error: 'No message provided.' });
    return;
  }

  const recent = messages.slice(-4);         // keep only the last ~8 turns (free-tier token budget)
  const snapshot = safeContext(body.context || {});
  const mode = resolveMode(body.mode);
  const sysPrompt = systemPromptFor(mode);

  // Market Intel: fetch FREE live news (Google News RSS) and fold it into the context. This works
  // with any provider — no reliance on Gemini's paid Google Search grounding.
  let effectiveSnapshot = snapshot;
  let sources = [];
  if (GROUNDED_MODES.has(mode)) {
    try {
      const items = await fetchNews(newsQueriesFromContext(body.context), { limit: 12 });
      if (items.length) {
        effectiveSnapshot = snapshot + '\n\nLIVE NEWS HEADLINES (Google News, most recent first):\n' +
          items.map((it, i) => (i + 1) + '. ' + it.title + ' — ' + it.source + ' (' + it.publishedAt + ')').join('\n');
        sources = items.slice(0, 8).map((it) => ({ title: it.source ? (it.title + ' — ' + it.source) : it.title, uri: it.url }));
      }
    } catch (e) { /* news is best-effort */ }
  }

  const callWith = (p) => (p === 'groq'
    ? callGroq(recent, effectiveSnapshot, sysPrompt)
    : callGemini(recent, effectiveSnapshot, sysPrompt, false));

  try {
    let activeProvider = provider;
    let out = await callWith(activeProvider);

    // Auto-fallback: if the chosen provider errors (e.g. Gemini free-tier quota = 0), retry on the
    // other provider when its key is configured. Keeps the assistant alive through quota blips.
    if (out.error) {
      const other = activeProvider === 'groq'
        ? (geminiKeys().length ? 'gemini' : null)
        : (groqKeys().length ? 'groq' : null);
      if (other) {
        const retry = await callWith(other);
        if (!retry.error) { activeProvider = other; out = retry; }
      }
    }

    if (out.error) { res.status(200).json({ ok: false, provider: activeProvider, mode, error: out.error, friendly: friendlyError(out.error) }); return; }
    res.status(200).json({
      ok: true, provider: activeProvider, mode, model: out.model,
      reply: out.reply, sources: sources.length ? sources : (out.sources || []), note: out.note
    });
  } catch (e) {
    const err = String(e && e.message ? e.message : e);
    res.status(200).json({ ok: false, provider, mode, error: err, friendly: friendlyError(err) });
  }
};

// Lightweight single-shot completion with a CUSTOM system prompt (no dashboard snapshot, no
// marketing-formatting rules) — for structured tasks like radar scoring. Auto-falls back providers.
async function complete(userText, systemText, opts) {
  const provider = pickProvider();
  if (!provider) return { error: 'No LLM provider configured.' };
  const maxTokens = (opts && opts.maxTokens) || 900;
  const run = async (p) => {
    if (p === 'groq') {
      const model = (process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL).toString();
      return groqRun({ model, messages: [{ role: 'system', content: systemText }, { role: 'user', content: userText }], temperature: 0.2, max_tokens: maxTokens });
    }
    const model = (process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL).toString();
    const out = await geminiRun(model, { system_instruction: { parts: [{ text: systemText }] }, contents: [{ role: 'user', parts: [{ text: userText }] }], generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens } });
    if (out.error) return { error: out.error };
    const c = (out.data.candidates || [])[0]; const t = c && c.content && (c.content.parts || []).map((x) => x.text || '').join('').trim();
    return t ? { reply: t } : { error: 'Empty response.' };
  };
  let out = await run(provider);
  if (out.error) { const other = provider === 'groq' ? (geminiKeys().length ? 'gemini' : null) : (groqKeys().length ? 'groq' : null); if (other) { const retry = await run(other); if (!retry.error) out = retry; } }
  return out;
}
module.exports.complete = complete;

// Exported for unit testing
module.exports._test = {
  clip, safeContext, parseBody, pickProvider, SYSTEM_PROMPT, keysFor, groqKeys, geminiKeys, rotate, isRateLimit,
  MODE_PROMPTS, resolveMode, systemPromptFor, GROUNDED_MODES, extractGeminiSources
};
