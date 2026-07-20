// api/adlibrary.js
// Vercel Serverless Function — competitor ad intelligence via Meta's Ad Library API.
// Free; reuses META_ACCESS_TOKEN (needs a valid token — the public Ad Library archive is readable
// with a standard user/app token). Lets the team see what competitors are actively running.
//
//   GET /api/adlibrary?q=<brand or keyword>[&country=IN][&limit=20]
//   Response: { ok, configured, query, ads:[{ page, body, title, startTime, platforms, snapshotUrl }] }
//
// Notes: Ad Library coverage/fields vary by region and ad type. This requests the general archive
// (ad_type=ALL). If Meta returns a permissions/region error we surface it gracefully.

const GRAPH_VERSION = 'v21.0';
const GRAPH = 'https://graph.facebook.com/' + GRAPH_VERSION;

function first(arr) { return Array.isArray(arr) && arr.length ? arr[0] : ''; }

function normalizeAd(a) {
  return {
    page: a.page_name || '',
    body: first(a.ad_creative_bodies) || '',
    title: first(a.ad_creative_link_titles) || '',
    caption: first(a.ad_creative_link_captions) || '',
    startTime: a.ad_delivery_start_time || '',
    platforms: Array.isArray(a.publisher_platforms) ? a.publisher_platforms : [],
    snapshotUrl: a.ad_snapshot_url || ''
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1200');
  const token = process.env.META_ACCESS_TOKEN;
  const q = (req.query) || {};
  const search = (q.q || '').toString().trim();
  const country = (q.country || 'IN').toString().toUpperCase();
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 40);

  if (!token) {
    res.status(200).json({ ok: false, configured: false, ads: [], error: 'Set META_ACCESS_TOKEN to search the Ad Library.' });
    return;
  }
  if (!search) {
    res.status(200).json({ ok: false, configured: true, ads: [], error: 'Add a brand or keyword to search competitor ads.' });
    return;
  }

  try {
    const fields = 'page_name,ad_creative_bodies,ad_creative_link_titles,ad_creative_link_captions,ad_delivery_start_time,publisher_platforms,ad_snapshot_url';
    const url = GRAPH + '/ads_archive'
      + '?search_terms=' + encodeURIComponent(search)
      + '&ad_reached_countries=' + encodeURIComponent('["' + country + '"]')
      + '&ad_type=ALL&ad_active_status=ACTIVE'
      + '&fields=' + encodeURIComponent(fields)
      + '&limit=' + limit
      + '&access_token=' + encodeURIComponent(token);
    const r = await fetch(url);
    const data = await r.json();
    if (data.error) {
      res.status(200).json({ ok: false, configured: true, ads: [], query: search, error: data.error.message || 'Ad Library request failed.' });
      return;
    }
    const ads = (data.data || []).map(normalizeAd).filter((a) => a.page || a.body);
    res.status(200).json({ ok: true, configured: true, query: search, country, count: ads.length, ads });
  } catch (e) {
    res.status(200).json({ ok: false, configured: true, ads: [], error: String(e && e.message ? e.message : e) });
  }
};

module.exports._test = { normalizeAd, first };
