// api/radar.js
// Vercel Serverless Function — the multi-source "Market Radar" feed for Spark.
// Aggregates several FREE, no-key sources into one deduped, time-sorted stream, each item tagged
// with a `kind` so the UI can filter:
//   • News     — Google News (GSL edtech topics)      [reuses api/news.js]
//   • News     — curated edtech publications (RSS)
//   • Tech     — Hacker News (AI / edtech tools)       [Algolia API]
//   • Trending — Google Trends daily, India            [for newsjacking / content ideas]
//
//   GET /api/radar[?kind=News|Tech|Trending][?limit=40]
//   Response: { ok, fetchedAt, counts:{News,Tech,Trending}, items:[{ title, source, url, publishedAt, category, kind }] }

const news = require('./news.js');
const profile = require('./_gsl-profile.js'); // GSL vertical topics + relevance gate (excludes exam/coaching news)

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; GSL-Mirror/1.0)' };

// Curated feeds. edtech-focused ones are kept whole; general startup feeds are keyword-filtered.
const RSS_FEEDS = [
  { source: 'EdTechReview',        cat: 'EdTech',    url: 'https://www.edtechreview.in/feed',                              filter: false },
  { source: 'ET Education',        cat: 'EdTech',    url: 'https://education.economictimes.indiatimes.com/rss/topstories', filter: false },
  { source: 'The Hindu Education', cat: 'Education',  url: 'https://www.thehindu.com/education/feeder/default.rss',         filter: false },
  { source: 'TOI Education',       cat: 'Education',  url: 'https://timesofindia.indiatimes.com/rssfeeds/913168846.cms',    filter: false },
  { source: 'YourStory',           cat: 'Startups',  url: 'https://yourstory.com/feed',                                    filter: true },
  { source: 'Inc42',               cat: 'Startups',  url: 'https://inc42.com/feed/',                                       filter: true }
];
// Relevance gate — an item must match this to appear on the radar, so everything stays on-topic
// for Get Set Learn (edtech: STEM, robotics, coding, skilling, schools, students, ed-policy).
const EDU_RE = /edtech|education|e-?learning|\blearn(ing|er)?\b|student|pupil|school|\bstem\b|coding|\bcode\b|\bskill|upskill|reskill|k-?12|\bexam|teacher|teaching|univers|college|robotic|vex\b|curriculum|tutor|scholarship|nep\s?20|cbse|icse|ncert|byju|unacademy|physicswallah|vedantu|classroom|olympiad|hackathon|bootcamp|admission|literacy|\bkids?\b|children|ai tutor|digital learning|online course|coaching/i;
function isRelevant(it){
  return EDU_RE.test((it.title||'') + ' ' + (it.category||'') + ' ' + (it.context||''));
}

function pubTime(s) { const t = Date.parse(s); return isFinite(t) ? t : 0; }

async function fetchRss() {
  const out = await Promise.all(RSS_FEEDS.map(async (f) => {
    try {
      const r = await fetch(f.url, { headers: UA });
      if (!r.ok) return [];
      const xml = await r.text();
      let items = news.parseRssItems(xml, f.source, 8, f.cat).map((it) => ({ ...it, source: f.source, kind: 'News' }));
      if (f.filter) items = items.filter((it) => EDU_RE.test(it.title));
      return items.slice(0, 6);
    } catch (e) { return []; }
  }));
  return out.flat();
}

async function fetchHN(cap) {
  try {
    const url = 'https://hn.algolia.com/api/v1/search_by_date?query=' + encodeURIComponent('education AI') +
      '&tags=story&hitsPerPage=' + (cap || 8);
    const r = await fetch(url);
    const j = await r.json();
    return (j.hits || []).filter((h) => h.title).map((h) => ({
      title: h.title,
      source: 'Hacker News',
      url: h.url || ('https://news.ycombinator.com/item?id=' + h.objectID),
      publishedAt: h.created_at,
      category: 'AI & Tech',
      kind: 'Tech'
    }));
  } catch (e) { return []; }
}

// Google Trends daily (India) — general trending searches, useful for newsjacking / content hooks.
function tagIn(block, name) {
  const m = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name.replace(/:.*/, '\\:.*?') + '>', 'i'));
  return m ? m[1] : '';
}
async function fetchTrends(cap) {
  try {
    const r = await fetch('https://trends.google.com/trending/rss?geo=IN', { headers: UA });
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const re = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = re.exec(xml)) && items.length < (cap || 8)) {
      const b = m[1];
      const title = (b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
      const traffic = (b.match(/<ht:approx_traffic>([\s\S]*?)<\/ht:approx_traffic>/) || [])[1] || '';
      const newsTitle = (b.match(/<ht:news_item_title>([\s\S]*?)<\/ht:news_item_title>/) || [])[1] || '';
      const newsUrl = (b.match(/<ht:news_item_url>([\s\S]*?)<\/ht:news_item_url>/) || [])[1] || '';
      const pub = (b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
      const clean = (s) => String(s).replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').trim();
      if (!title) continue;
      items.push({
        title: clean(title) + (traffic ? ' (' + clean(traffic) + ' searches)' : ''),
        source: 'Google Trends',
        url: clean(newsUrl) || 'https://trends.google.com/trending?geo=IN',
        publishedAt: clean(pub),
        category: 'Trending in India',
        kind: 'Trending',
        context: clean(newsTitle)
      });
    }
    return items;
  } catch (e) { return []; }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=1800');
  const q = (req.query) || {};
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 40, 1), 80);

  try {
    const [googleNews, rss, hn, trends] = await Promise.all([
      news.fetchNews(profile.NEWS_TOPICS, { limit: 16 }).then((arr) => arr.map((it) => ({ ...it, kind: 'News' }))).catch(() => []),
      fetchRss().catch(() => []),
      fetchHN(8).catch(() => []),
      fetchTrends(8).catch(() => [])
    ]);

    // Keep only items relevant to GSL's verticals — the profile gate also drops competitive-exam /
    // coaching / recruitment news that isn't part of GSL's offering.
    let all = [].concat(googleNews, rss, hn, trends)
      .filter((it) => profile.isRelevant((it.title || '') + ' ' + (it.category || '') + ' ' + (it.context || '')));
    if (q.kind) all = all.filter((it) => it.kind === q.kind);

    // Dedupe by title, newest first.
    const seen = new Set();
    const items = [];
    for (const it of all) {
      const key = (it.title || '').toLowerCase().slice(0, 90);
      if (!it.title || seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
    items.sort((a, b) => pubTime(b.publishedAt) - pubTime(a.publishedAt));

    const counts = items.reduce((m, it) => { m[it.kind] = (m[it.kind] || 0) + 1; return m; }, {});
    res.status(200).json({ ok: true, fetchedAt: new Date().toISOString(), counts, count: items.length, items: items.slice(0, limit) });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), items: [] });
  }
};

module.exports._test = { fetchRss, fetchHN, fetchTrends, EDU_RE };
