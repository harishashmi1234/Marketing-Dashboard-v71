// api/radar-score.js
// Vercel Serverless Function — reliable "Score for GSL" for the Market Radar.
// Classifies each headline as Opportunity / Threat / Watch + a one-line so-what. Uses a DEDICATED
// scoring prompt (not the general chat assistant) so the strict output format is respected.
//
//   POST /api/radar-score   body { titles: ["headline", ...] }  (max 14)
//   Response: { ok, scores:[ { i, title, stance, soWhat } ] }

const { complete } = require('./chat.js');

const SYS =
  'You are a marketing analyst for Get Set Learn (GSL), an Indian edtech brand (STEM, robotics, ' +
  'coding, skilling, K-12). For each numbered news headline, judge how it affects GSL marketing and ' +
  'reply with STRICT lines — exactly one line per headline, in this format:\n' +
  'N|STANCE|note\n' +
  'where STANCE is one of Opportunity, Threat, Watch, and note is a concrete max-12-word action or ' +
  'insight for GSL. Output ONLY these lines — no preamble, no numbering changes, no extra text.';

function parseBody(req) { let b = req && req.body; if (b == null) return {}; if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } } return b; }

// Tolerant parse: accept |, -, : or . as separators between the three parts.
function parseScores(reply, titles) {
  const scores = [];
  String(reply || '').split('\n').forEach((line) => {
    const m = line.match(/^\s*(\d+)\s*[|\-:.]\s*(Opportunity|Threat|Watch)\s*[|\-:.]\s*(.+?)\s*$/i);
    if (!m) return;
    const idx = parseInt(m[1], 10) - 1;
    if (titles[idx] == null) return;
    scores.push({ i: idx, title: titles[idx], stance: m[2][0].toUpperCase() + m[2].slice(1).toLowerCase(), soWhat: m[3].trim() });
  });
  return scores;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const body = parseBody(req);
  const titles = Array.isArray(body.titles) ? body.titles.map((t) => String(t || '')).filter(Boolean).slice(0, 14) : [];
  if (!titles.length) { res.status(200).json({ ok: false, error: 'Provide { titles: [...] }.', scores: [] }); return; }

  try {
    const list = titles.map((t, i) => (i + 1) + '. ' + t).join('\n');
    const out = await complete(list, SYS, { maxTokens: 700 });
    if (out.error) { res.status(200).json({ ok: false, error: out.error, scores: [] }); return; }
    res.status(200).json({ ok: true, scores: parseScores(out.reply, titles) });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), scores: [] });
  }
};

module.exports._test = { parseScores };
