// api/competitor-discover.js
// Vercel Serverless Function — auto-fill a competitor's links from just their NAME (free, no key).
//   1) name → domain   (Clearbit autocomplete)
//   2) fetch their homepage → scrape Instagram / Facebook / X / LinkedIn / YouTube links + blog feed
//
//   GET /api/competitor-discover?name=Vedantu   (or ?domain=vedantu.com)
//   Response: { ok, name, website, youtube, instagram, facebook, x, linkedin, rss, found:[...] }

const { discoverFeed } = require('./competitor.js');
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; GSL-Mirror/1.0)' };

// Path segments that are NOT real handles (share widgets, generic pages).
const SKIP = {
  instagram: new Set(['p', 'explore', 'accounts', 'reel', 'reels', 'tv', 'stories']),
  facebook: new Set(['sharer', 'sharer.php', 'tr', 'dialog', 'plugins', 'profile.php', 'pages', 'people', 'events', 'groups', 'share.php']),
  x: new Set(['intent', 'share', 'home', 'hashtag', 'i', 'search', 'explore']),
  linkedin: new Set(['sharearticle', 'sharearticle', 'share', 'sharing'])
};

function first(re, html) { const m = html.match(re); return m ? m[1] : ''; }

async function nameToDomain(name) {
  try {
    const r = await fetch('https://autocomplete.clearbit.com/v1/companies/suggest?query=' + encodeURIComponent(name), { headers: UA });
    const j = await r.json();
    return (Array.isArray(j) && j[0] && j[0].domain) || '';
  } catch (e) { return ''; }
}

// Wikidata has structured social handles for many known companies — a great fallback for the
// links a JS-rendered homepage won't expose. Returns handles/ids (X, Instagram, Facebook,
// YouTube channel id, LinkedIn) + the official website.
async function fromWikidata(name) {
  try {
    const s = await (await fetch('https://www.wikidata.org/w/api.php?action=wbsearchentities&search=' + encodeURIComponent(name) + '&language=en&format=json&type=item&limit=1', { headers: UA })).json();
    const id = s.search && s.search[0] && s.search[0].id;
    if (!id) return {};
    const c = ((await (await fetch('https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=' + id + '&format=json', { headers: UA })).json()).claims) || {};
    const val = (p) => { try { return c[p][0].mainsnak.datavalue.value; } catch (e) { return ''; } };
    return { website: val('P856'), x: val('P2002'), instagram: val('P2003'), facebook: val('P2013'), youtube: val('P2397'), linkedin: val('P4264') || val('P6634') };
  } catch (e) { return {}; }
}

function scrapeSocials(html) {
  const ig = first(/instagram\.com\/([A-Za-z0-9_.]+)/i, html);
  const fb = first(/facebook\.com\/([A-Za-z0-9_.\-]+)/i, html);
  const x = first(/(?:twitter|x)\.com\/([A-Za-z0-9_]+)/i, html);
  const li = first(/linkedin\.com\/company\/([A-Za-z0-9_\-]+)/i, html);
  const yt = (html.match(/https?:\/\/(?:www\.)?youtube\.com\/(?:channel\/|c\/|user\/|@)[A-Za-z0-9_\-]+/i) || [])[0] || '';
  const clean = (v, kind) => (v && !SKIP[kind].has(v.toLowerCase())) ? v : '';
  return {
    instagram: clean(ig, 'instagram'),
    facebook: clean(fb, 'facebook'),
    x: clean(x, 'x'),
    linkedin: clean(li, 'linkedin'),
    youtube: (yt && !/\/(watch|embed)/i.test(yt)) ? yt : ''
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=172800');
  const q = (req.query) || {};
  const name = (q.name || '').toString().trim();
  let domain = (q.domain || '').toString().trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!name && !domain) { res.status(200).json({ ok: false, error: 'Pass ?name= or ?domain=' }); return; }

  try {
    // Run Clearbit + Wikidata in parallel.
    const [clearbitDomain, wd] = await Promise.all([
      (!domain && name) ? nameToDomain(name) : Promise.resolve(domain),
      name ? fromWikidata(name) : Promise.resolve({})
    ]);
    if (!domain) domain = clearbitDomain || (wd.website ? wd.website.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : '');
    if (!domain) { res.status(200).json({ ok: true, name, website: '', found: [], note: 'Could not find a website automatically — add it manually.' }); return; }

    const website = 'https://' + domain.replace(/^www\./, '');
    let socials = { instagram: '', facebook: '', x: '', linkedin: '', youtube: '' };
    let rss = '';
    try { socials = scrapeSocials(await (await fetch(website, { headers: UA })).text()); } catch (e) { /* homepage JS-rendered / unreachable */ }
    try { rss = await discoverFeed(website); } catch (e) {}

    // Merge: prefer what we scraped from the site, fall back to Wikidata for anything missing.
    const merged = {
      instagram: socials.instagram || wd.instagram || '',
      facebook: socials.facebook || wd.facebook || '',
      x: socials.x || wd.x || '',
      linkedin: socials.linkedin || wd.linkedin || '',
      youtube: socials.youtube || wd.youtube || ''   // Wikidata youtube is a UC… channel id
    };
    const out = { ok: true, name: name || domain, website, rss, ...merged };
    out.found = Object.keys(merged).filter((k) => merged[k]).concat(rss ? ['rss'] : []).concat(['website']);
    res.status(200).json(out);
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e) });
  }
};

module.exports._test = { scrapeSocials, nameToDomain };
