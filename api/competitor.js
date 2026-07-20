// api/competitor.js
// Vercel Serverless Function — live competitor intelligence from FREE, no-key, no-permission sources.
//   • Numbers — YouTube subscribers, per-video views/likes → avg views, posts/week, top video;
//               news mention volume; blog cadence.
//   • Content — what they're communicating everywhere we can see: press (Google News),
//               YouTube uploads (with view counts) and their blog/RSS.
//
//   GET /api/competitor?name=<brand>[&youtube=<handle|id|url>][&website=<url>][&rss=<feed url>][&limit=8]
//   Response: { ok, name, channelId, subscribers, stats:{...}, news:[...], videos:[...], blog:[...], feedUrl }
//
// Ad creatives stay in the UI as public Ad Library deep links (the Ad Library API needs approval),
// so this endpoint never needs Meta permissions.

const news = require('./news.js');
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; GSL-Mirror/1.0)' };

function decode(s) {
  return String(s == null ? '' : s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').trim();
}
function num(x) { const n = Number(x); return isFinite(n) ? n : 0; }
function daysBetween(a, b) { const t1 = Date.parse(a), t2 = Date.parse(b); return (isFinite(t1) && isFinite(t2)) ? Math.abs(t1 - t2) / 86400000 : 0; }

// Resolve a YouTube handle / URL / channelId → { channelId, subscribers }.
async function resolveChannel(input) {
  if (!input) return { channelId: '', subscribers: '' };
  input = String(input).trim();
  const asId = /^UC[\w-]{20,}$/.test(input) ? input : (input.match(/channel\/(UC[\w-]+)/) || [])[1];
  const url = asId ? ('https://www.youtube.com/channel/' + asId)
    : (/^https?:\/\//.test(input) ? input : ('https://www.youtube.com/@' + input.replace(/^@/, '')));
  try {
    const page = await (await fetch(url, { headers: UA })).text();
    const channelId = asId || (page.match(/"channelId":"(UC[\w-]+)"/) || page.match(/channel\/(UC[\w-]+)/) || [])[1] || '';
    const subscribers = (page.match(/([\d.,]+\s*[KMB]?)\s*subscribers/i) || [])[1] || '';
    return { channelId, subscribers: subscribers.trim() };
  } catch (e) { return { channelId: asId || '', subscribers: '' }; }
}

// YouTube uploads RSS carries views + likes per video — free quantitative signal.
async function fetchVideos(channelId, cap) {
  if (!channelId) return [];
  try {
    const xml = await (await fetch('https://www.youtube.com/feeds/videos.xml?channel_id=' + channelId, { headers: UA })).text();
    const out = [];
    const re = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while ((m = re.exec(xml)) && out.length < (cap || 12)) {
      const b = m[1];
      const vid = (b.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || '';
      const title = decode((b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
      if (!vid || !title) continue;
      out.push({
        title, url: 'https://www.youtube.com/watch?v=' + vid,
        publishedAt: (b.match(/<published>([^<]+)<\/published>/) || [])[1] || '',
        views: num((b.match(/<media:statistics views="(\d+)"/) || [])[1]),
        likes: num((b.match(/<media:starRating count="(\d+)"/) || [])[1])
      });
    }
    return out;
  } catch (e) { return []; }
}

// Find a blog/RSS feed from a website's <link rel="alternate"> (or use an explicit feed URL).
async function discoverFeed(website) {
  if (!website) return '';
  let site = /^https?:\/\//.test(website) ? website : ('https://' + website);
  try {
    const html = await (await fetch(site, { headers: UA })).text();
    const tag = (html.match(/<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/i) || [])[0] || '';
    let href = (tag.match(/href=["']([^"']+)["']/) || [])[1] || '';
    if (!href) return '';
    if (href.startsWith('//')) href = 'https:' + href;
    else if (href.startsWith('/')) { const u = new URL(site); href = u.origin + href; }
    return href;
  } catch (e) { return ''; }
}

async function fetchBlog(feedUrl, cap) {
  if (!feedUrl) return [];
  try {
    const xml = await (await fetch(feedUrl, { headers: UA })).text();
    const out = [];
    // Handle both RSS <item> and Atom <entry>.
    const re = /<(item|entry)>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = re.exec(xml)) && out.length < (cap || 8)) {
      const b = m[2];
      const title = decode((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
      if (!title) continue;
      let link = decode((b.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '');
      if (!link) link = (b.match(/<link[^>]+href=["']([^"']+)["']/i) || [])[1] || '';
      const date = (b.match(/<(?:pubDate|published|updated)>([\s\S]*?)<\/(?:pubDate|published|updated)>/i) || [])[1] || '';
      out.push({ title, url: link, publishedAt: date });
    }
    return out;
  } catch (e) { return []; }
}

function computeStats(subscribers, videos, newsCount, blogCount) {
  const withViews = videos.filter((v) => v.views > 0);
  const totalViews = withViews.reduce((s, v) => s + v.views, 0);
  const avgViews = withViews.length ? Math.round(totalViews / withViews.length) : 0;
  const avgLikes = withViews.length ? Math.round(videos.reduce((s, v) => s + v.likes, 0) / withViews.length) : 0;
  const top = videos.slice().sort((a, b) => b.views - a.views)[0] || null;
  // Posting cadence from the span of fetched uploads.
  let perWeek = 0;
  const dated = videos.filter((v) => v.publishedAt).map((v) => v.publishedAt).sort();
  if (dated.length >= 2) { const span = daysBetween(dated[0], dated[dated.length - 1]); if (span > 0) perWeek = +(((dated.length - 1) / span) * 7).toFixed(1); }
  return {
    subscribers: subscribers || '',
    avgViews, totalRecentViews: totalViews, avgLikes,
    videoCount: videos.length,
    topVideo: top ? { title: top.title, views: top.views, url: top.url } : null,
    postsPerWeek: perWeek,
    newsMentions: newsCount,
    blogPosts: blogCount
  };
}

// Reusable: gather all live intel + numbers for one competitor (used by the handler AND by the
// nightly movement-tracking cron in api/competitors.js).
async function gatherStats(p, limit) {
  const name = (p.name || '').toString().trim();
  limit = limit || 10;
  const { channelId, subscribers } = p.youtube ? await resolveChannel(p.youtube) : { channelId: '', subscribers: '' };
  const feedUrl = p.rss ? String(p.rss) : (p.website ? await discoverFeed(p.website) : '');
  const [newsItems, videos, blog] = await Promise.all([
    news.fetchNews([{ cat: 'News', q: '"' + name + '"' }], { limit, perTopic: limit }).catch(() => []),
    fetchVideos(channelId, 12).catch(() => []),
    fetchBlog(feedUrl, 8).catch(() => [])
  ]);
  const stats = computeStats(subscribers, videos, newsItems.length, blog.length);
  return {
    name, channelId, subscribers, feedUrl, stats,
    news: newsItems.map((it) => ({ title: it.title, source: it.source, url: it.url, publishedAt: it.publishedAt })),
    videos, blog
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=1800');
  const q = (req.query) || {};
  const name = (q.name || '').toString().trim();
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 10, 1), 20);
  if (!name) { res.status(200).json({ ok: false, error: 'Pass ?name=<competitor>', news: [], videos: [], blog: [] }); return; }

  try {
    const out = await gatherStats({ name, youtube: q.youtube, website: q.website, rss: q.rss }, limit);
    res.status(200).json({ ok: true, ...out });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), news: [], videos: [], blog: [] });
  }
};

module.exports.gatherStats = gatherStats;
module.exports.discoverFeed = discoverFeed;
module.exports._test = { resolveChannel, fetchVideos, discoverFeed, fetchBlog, computeStats, decode };
