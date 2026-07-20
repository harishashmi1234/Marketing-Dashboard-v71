// api/_gsl-profile.js  (shared context — underscore keeps it off the public route table)
// ─────────────────────────────────────────────────────────────────────────────
// THE SINGLE SOURCE OF TRUTH for "who Get Set Learn is". Edit this one file (or hand the
// details to your dev / assistant) and it flows everywhere:
//   • Spark's AI (injected into every answer's system prompt) → answers understand your OFFERINGS,
//     not just campaign numbers.
//   • Market Radar relevance → only news about YOUR verticals shows; competitive-exam / coaching
//     news is filtered out.
//
// ⚠️ DRAFT — the descriptions below are inferred from the campaign taxonomy in api/meta.js.
//    Please correct each vertical's blurb and add anything missing (offerings, audience, USPs).
// ─────────────────────────────────────────────────────────────────────────────

// A compact company brief the LLM reads before answering. Keep it tight (~250 words) — it is sent
// on every request. Lead with what GSL IS and, crucially, what it is NOT.
const PROFILE = [
  'Get Set Learn (GSL) is an Indian edtech company building FUTURE-READY 21st-century skills for',
  'K-12 students and schools through hands-on, experiential learning. GSL is NOT a competitive-exam',
  'or coaching brand — it does NOT do NEET/JEE/UPSC/board-exam prep, entrance coaching, or',
  'result/admit-card content. Audience: schools (B2B), students and parents (B2C) across India.',
  '',
  'Verticals & offerings:',
  '• STEM & Robotics — hands-on STEM labs, tinkering/maker, and VEX robotics competitions for schools.',
  '• Future Skills (GSL core) — flagship future-skills programs; includes the DAU and TMA programs.',
  '• Bootcamps — short immersive programs: ImagineX, VideoGenX, VibeCodeX, DroneX, StudyX.',
  '• AI — AI filmmaking, AIQ, and AI-literacy offerings for students.',
  '• Young Pioneers (YP) — student entrepreneurship / innovation program.',
  '• HBI — holistic / life-skills & behavioural learning.',
  '• Social — organic social presence (Instagram/Facebook boosts, reels, engagement).',
  '',
  'Marketing goals: quality leads for schools & programs, brand awareness, and enrolments — optimising',
  'for cost-per-quality-lead, not just cheapest clicks. (Refine this profile in api/_gsl-profile.js.)'
].join('\n');

// GSL-specific Google News queries for the radar (vertical-focused, avoids generic exam news).
const NEWS_TOPICS = [
  { cat: 'STEM',     q: 'STEM education schools India hands-on' },
  { cat: 'Robotics', q: 'VEX robotics competition school India' },
  { cat: 'Robotics', q: 'robotics coding education kids India' },
  { cat: 'Coding',   q: 'coding for kids India school' },
  { cat: 'AI',       q: 'AI literacy students schools India' },
  { cat: 'Skills',   q: 'future skills 21st century education India' },
  { cat: 'Maker',    q: 'tinkering lab atal innovation school India' },
  { cat: 'Policy',   q: 'NEP 2020 experiential skill education schools' }
];

// Relevance gate for the radar. An item is relevant if it matches GSL's domains (INCLUDE) and is
// NOT competitive-exam / coaching / recruitment noise (EXCLUDE) — unless it clearly hits a CORE
// GSL topic (so e.g. a "science olympiad" or "robotics" story survives).
const INCLUDE_RE = /edtech|education technology|\b21st.?century\b|future skill|experiential|hands-?on learning|\bstem\b|steam\b|robotic|\bvex\b|coding|\bcode\b|maker|tinker|drone|\bai\b|artificial intelligence|innovation|young pioneer|entrepreneur(ship)?|life skill|k-?12|school (program|partnership|curriculum)|skilling|upskill|atal (tinkering|innovation)/i;

const EXCLUDE_RE = /\bneet\b|\bjee\b|\bupsc\b|\bssc\b|\bgate\b|\bcat\b exam|\bclat\b|board exam|board result|exam result|result 20\d\d|cut.?off|admit card|answer key|entrance exam|competitive exam|coaching|\bias\b|\bips\b|\btet\b|\bctet\b|merit list|counsell?ing|rank list|question paper|mock test|previous year|sarkari|government job|recruitment|vacancy|\bnaukri\b|pay scale|time table|hall ticket/i;

const CORE_RE = /robotic|\bvex\b|coding|\bstem\b|steam\b|maker|tinker|drone|hackathon|olympiad|future skill|young pioneer|life skill|edtech|ai (for|in) education|21st.?century/i;

function isRelevant(text) {
  text = String(text == null ? '' : text);
  if (!INCLUDE_RE.test(text)) return false;
  if (EXCLUDE_RE.test(text) && !CORE_RE.test(text)) return false;
  return true;
}

module.exports = { PROFILE, NEWS_TOPICS, INCLUDE_RE, EXCLUDE_RE, CORE_RE, isRelevant };
