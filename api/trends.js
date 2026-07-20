// api/trends.js
// Vercel Serverless Function — keyword TRENDS for Spark, from FREE sources (Google Trends blocks
// servers, so we don't use it):
//   • Momentum  — Wikipedia pageviews (12-month interest-over-time per topic; global proxy)
//   • Related   — Google autocomplete (what people actually search around a keyword, India-flavoured)
//
//   GET /api/trends                 -> { keywords:[{ term, cat, series, latest, momentum, direction }] }
//   GET /api/trends?related=<term>  -> { term, related:[...] }

// Wikimedia asks for a descriptive User-Agent with contact info.
const UA = { 'User-Agent': 'GSL-Marketing-Dashboard/1.0 (https://getsetlearn.info; contact: gslclaude@getsetlearn.info)' };

// Run async work with limited concurrency (kind to Wikimedia's per-IP rate limits).
async function mapPool(items, limit, fn) {
  const out = new Array(items.length); let i = 0;
  async function worker() { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// 20 GSL-relevant keywords, each mapped to a real Wikipedia article (so pageviews resolve).
const KEYWORDS = [
  { term: 'STEM education',        cat: 'STEM',     wiki: 'Science, technology, engineering, and mathematics' },
  { term: 'Robotics',              cat: 'Robotics', wiki: 'Robotics' },
  { term: 'Educational robotics',  cat: 'Robotics', wiki: 'Educational robotics' },
  { term: 'VEX Robotics',          cat: 'Robotics', wiki: 'VEX Robotics Competition' },
  { term: 'Coding / programming',  cat: 'Coding',   wiki: 'Computer programming' },
  { term: 'Python',                cat: 'Coding',   wiki: 'Python (programming language)' },
  { term: 'Scratch',               cat: 'Coding',   wiki: 'Scratch (programming language)' },
  { term: 'Educational technology',cat: 'EdTech',   wiki: 'Educational technology' },
  { term: 'Artificial intelligence',cat: 'AI',      wiki: 'Artificial intelligence' },
  { term: 'Machine learning',      cat: 'AI',       wiki: 'Machine learning' },
  { term: 'ChatGPT',               cat: 'AI',       wiki: 'ChatGPT' },
  { term: 'Drones',                cat: 'Maker',    wiki: 'Unmanned aerial vehicle' },
  { term: '3D printing',           cat: 'Maker',    wiki: '3D printing' },
  { term: 'Maker culture',         cat: 'Maker',    wiki: 'Maker culture' },
  { term: 'Gamification',          cat: 'EdTech',   wiki: 'Gamification' },
  { term: 'Internet of Things',    cat: 'Tech',     wiki: 'Internet of things' },
  { term: 'Virtual reality',       cat: 'Tech',     wiki: 'Virtual reality' },
  { term: 'Augmented reality',     cat: 'Tech',     wiki: 'Augmented reality' },
  { term: 'Entrepreneurship',      cat: 'Skills',   wiki: 'Entrepreneurship' },
  { term: '21st century skills',   cat: 'Skills',   wiki: '21st century skills' }
];

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) { return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '00'; }
function avg(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0; }

async function pageviews(article, start, end, curMonth) {
  try {
    const url = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/all-agents/'
      + encodeURIComponent(article.replace(/ /g, '_')) + '/monthly/' + start + '/' + end;
    const j = await (await fetch(url, { headers: UA })).json();
    let series = (j.items || []).map((x) => ({ m: x.timestamp.slice(0, 6), views: x.views }));
    // Drop the current (partial) month so it doesn't look like a crash.
    series = series.filter((s) => s.m !== curMonth);
    return series;
  } catch (e) { return []; }
}

function momentumOf(series) {
  const v = series.map((s) => s.views);
  if (v.length < 4) return { momentum: 0, direction: 'steady', latest: v[v.length - 1] || 0 };
  const last3 = avg(v.slice(-3)); const prev3 = avg(v.slice(-6, -3));
  const pct = prev3 > 0 ? Math.round(((last3 - prev3) / prev3) * 100) : 0;
  return { momentum: pct, direction: pct >= 12 ? 'rising' : (pct <= -12 ? 'falling' : 'steady'), latest: v[v.length - 1] || 0 };
}

async function autocomplete(term) {
  try {
    const url = 'https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=in&q=' + encodeURIComponent(term);
    const j = await (await fetch(url, { headers: UA })).json();
    return (Array.isArray(j) && Array.isArray(j[1]) ? j[1] : []).filter((s) => s && s.toLowerCase() !== term.toLowerCase()).slice(0, 8);
  } catch (e) { return []; }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate=43200'); // 6h edge cache
  const q = (req.query) || {};

  if (q.related) { res.status(200).json({ ok: true, term: String(q.related), related: await autocomplete(String(q.related)) }); return; }

  const now = new Date();
  const end = stamp(now);
  const startD = new Date(now); startD.setMonth(startD.getMonth() - 14);
  const start = stamp(startD);
  const curMonth = now.getFullYear() + pad(now.getMonth() + 1);

  try {
    const keywords = await mapPool(KEYWORDS, 3, async (k) => {
      const series = await pageviews(k.wiki, start, end, curMonth);
      const m = momentumOf(series);
      return { term: k.term, cat: k.cat, wiki: k.wiki, series: series.map((s) => s.views), months: series.map((s) => s.m), latest: m.latest, momentum: m.momentum, direction: m.direction };
    });
    keywords.sort((a, b) => b.momentum - a.momentum);
    res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), source: 'Wikipedia pageviews (12-mo) + Google autocomplete', keywords });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), keywords: [] });
  }
};

module.exports._test = { momentumOf, KEYWORDS };
