import { parsers } from './parse/index.js';

/**
 * NovrPulse source registry (code-side).
 *
 * Mirror of docs/novrpulse/00-source-register.md and the reviewed
 * NovrPulse_Sources.xlsx (docs/novrpulse/08-source-register-review.md). The
 * markdown register stays the authoritative allowlist; this is the executable
 * subset. Adding a source here means adding a row there first (source policy Â§1).
 *
 * `enabled: true` means the source is collected today. It is set only for
 * sources whose endpoint was VERIFIED working and fresh on 2026-11-17. Sources
 * with dead/stale feeds, missing endpoints, or a licence that is not recorded are
 * kept with `enabled: false` and a `status` explaining why — never silently
 * dropped, so the register stays honest.
 *
 * `licence` is `unknown` everywhere until checked (policy Â§1). Collection is
 * RSS/API-only meanwhile; HTML scraping of an unknown-licence source is forbidden.
 *
 * @typedef {'rss'|'html'|'pdf'|'api'|'json'} SourceType
 * @typedef {'verified'|'unverified'|'dead'|'no-feed'|'blocked'} SourceStatus
 * @typedef {object} Source
 * @property {string} id            stable slug
 * @property {string} name
 * @property {string} url           primary site URL
 * @property {string} region        'NG' | 'GH' | 'KE' | 'ZA' | 'AF' | 'GLOBAL'
 * @property {number} tier          1=identity regulator, 2=local spine, 3=press, 4=global filler
 * @property {number[]} functions   NovrPulse functions this source feeds (1..8)
 * @property {SourceType} type
 * @property {boolean} hasRss
 * @property {string} licence       licence status ('unknown' until verified)
 * @property {boolean} paywall
 * @property {string} owner
 * @property {boolean} enabled
 * @property {string} status
 * @property {string} [feedUrl]
 * @property {object} [headers]     extra request headers; values may be '{env:VAR}' templates
 * @property {object} [map]         JSON field map for parser 'json' (itemPath + fields)
 * @property {string} [parser]      explicit parser key (defaults to type)
 * @property {object} [search]      search-discovery config: `{ provider, query }`
 * @property {boolean} [noFullText] search sources never fetch a result page
 * @property {string} [note]
 */

/**
 * Search discovery is an ORDINARY source row: a fixed provider endpoint plus a
 * JSON `request` query. There is no separate dispatcher, provider, or parser;
 * the standard `fetch → parse(jsonMap) → canary → freshness` path runs it.
 *
 * Bravery entries share the fixed Web Search endpoint (the query lives in
 * `request.query.q`, never in the URL) and the same JSON map. The four
 * NewsCatcher entries keep the pre-existing `results`/`published_at` map.
 * NewsCatcher is snippet-only. Brave can enrich publisher pages when requested.
 *
 * Credentials: a Brave request is authenticated by the COLLECTOR's own
 * `BRAVE_SEARCH_API_KEY` environment secret, injected by the transport at the
 * actual dispatch. Brave entries therefore carry NO header template and are
 * never attached to an app provider credential — the registry stays free of
 * any encrypted key duplication. NewsCatcher keeps its env header template.
 */
const SEARCH_BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

/**
 * The exact fixed Brave Web Search endpoint, exported so the SERVER can reject a
 * caller-attached provider credential for it using the SAME definition the
 * transport uses to decide "this request is Brave" (see
 * `isBraveSearchEndpoint` in `./fetch/index.js`). Matching is HTTPS-only,
 * hostname `api.search.brave.com`, the default port, path `/res/v1/web/search`,
 * no userinfo and no fragment.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isManagedBraveEndpoint(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' &&
    u.hostname === 'api.search.brave.com' &&
    u.port === '' &&
    !u.username &&
    !u.password &&
    !u.hash &&
    u.pathname === '/res/v1/web/search';
}

const SEARCH_NEWSCATCHER_BASE = 'https://api.newscatcherapi.com/news-api/search';
const SEARCH_NEWSCATCHER_KEY_ENV = 'NEWSCATCHER_API_KEY';

/** The exact eight Brave daily queries, in execution order. */
const BRAVE_QUERIES = Object.freeze([
  'Nigeria cybersecurity news',
  'Nigeria data breach',
  'Nigeria cyberattack ransomware',
  'Africa cybersecurity breach',
  'ransomware attack',
  'data breach disclosed',
  'CISA known exploited vulnerability',
  'zero-day vulnerability exploited patch',
]);

/** Brave's JSON map: results live at `web.results`; Brave exposes `page_age`. */
function braveMap() {
  return {
    itemPath: 'web.results',
    fields: {
      title: 'title',
      link: 'url',
      publishedAt: 'page_age',
      content: 'description',
      publisherName: 'profile.name',
    },
  };
}

/** The four NewsCatcher queries (region NG), sharing the existing map. */
const NEWSCATCHER_QUERIES = Object.freeze([
  { id: 'newscatcher-ng-cyber', name: 'NewsCatcher — Nigeria cybersecurity', query: 'Nigeria cybersecurity' },
  { id: 'newscatcher-ng-attack', name: 'NewsCatcher — Nigeria cyberattack', query: 'Nigeria cyberattack OR data breach' },
  { id: 'newscatcher-ng-ransomware', name: 'NewsCatcher — Nigeria ransomware', query: 'Nigeria ransomware OR fraud' },
  { id: 'newscatcher-africa-cyber', name: 'NewsCatcher — Africa cybersecurity', query: 'Africa cybersecurity breach' },
]);

/** The existing declarative JSON map for a NewsCatcher response. */
function newscatcherMap() {
  return {
    itemPath: 'results',
    fields: { title: 'title', link: 'url', publishedAt: 'published_at', content: 'summary' },
  };
}

function newscatcherEntry({ id, name, query }) {
  return {
    id,
    name,
    url: 'https://www.newscatcherapi.com',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'json',
    parser: 'json',
    hasRss: false,
    // The query lives in `request.query.q`, not in the URL.
    feedUrl: SEARCH_NEWSCATCHER_BASE,
    request: { method: 'GET', query: { q: query } },
    headers: { 'x-api-key': `{env:${SEARCH_NEWSCATCHER_KEY_ENV}}` },
    map: newscatcherMap(),
    licence: 'licensed',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    noFullText: true,
    note: 'Licensed News API (free plan, commercial data rights). Snippets only (title+summary); the result page is never fetched. Key in NEWSCATCHER_API_KEY env, never in the registry.',
  };
}

function braveSlug(query) {
  return `brave-search-${query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

function braveEntry(query) {
  return {
    id: braveSlug(query),
    name: `Brave Search — ${query}`,
    url: 'https://search.brave.com',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'json',
    parser: 'json',
    hasRss: false,
    // Fixed endpoint; the query NEVER appears in the URL (see `request`).
    feedUrl: SEARCH_BRAVE_ENDPOINT,
    request: {
      method: 'GET',
      query: { q: query, freshness: 'pd', count: 20, country: 'ALL', search_lang: 'en', safesearch: 'moderate' },
    },
    map: braveMap(),
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    noFullText: false,
    note: 'Brave Web Search discovery via the standard JSON path. `page_age` is a page-published OR page-modified date, not necessarily the original publication time. Publisher pages are fetched through the guarded shared extractor when full text is requested; failed extraction retains the snippet. Authenticated by the collector server-side BRAVE_SEARCH_API_KEY environment secret; no provider credential is attached.',
  };
}

/** @type {Source[]} */
export const SOURCES = [
  // ── Search discovery: NewsCatcher (4) + Brave (8) ─────────────────────────
  // Additive discovery over the same neutral item contract. Every entry is an
  // ordinary JSON source: fixed endpoint + `request.query`, `json` parser and
  // the declarative map below. All are registry-enabled per the owner brief;
  // DB-owned sources stay the production authority.
  ...NEWSCATCHER_QUERIES.map(newscatcherEntry),
  ...BRAVE_QUERIES.map(braveEntry),

  // â”€â”€ Tier 1: Nigerian regulators & CERTs (the identity / unique value) â”€â”€â”€â”€â”€â”€â”€
  {
    id: 'cbn',
    name: 'Central Bank of Nigeria',
    url: 'https://www.cbn.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [1, 7],
    type: 'pdf',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'no-feed',
    note: 'Notices are PDFs — needs a dedicated PDF collector. `/feed` 404.',
  },
  {
    id: 'ncc',
    name: 'Nigerian Communications Commission',
    url: 'https://www.ncc.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [1, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.ncc.gov.ng/rss.xml',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Feed works but is OFTEN STALE (newest item months old). Freshness gate handles it.',
  },
  {
    id: 'nitda',
    name: 'National Information Technology Development Agency',
    url: 'https://nitda.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [1, 3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://nitda.gov.ng/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Feed verified fresh.',
  },
  {
    id: 'ndpc',
    name: 'Nigeria Data Protection Commission',
    url: 'https://ndpc.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [1, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://ndpc.gov.ng/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Feed works; can be stale — freshness gate handles it.',
  },
  {
    id: 'ngcert',
    name: 'ngCERT',
    url: 'https://cert.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [7, 8],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'blocked',
    note: '403 WAF on home + feed. Re-probe from prod IP; likely HTML/PDF.',
  },
  {
    id: 'efcc',
    name: 'Economic and Financial Crimes Commission',
    url: 'https://efcc.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'no-feed',
    note: 'No feed. Arrest items — defamation policy applies (public tier omits names).',
  },
  {
    id: 'npf-nccc',
    name: 'NPF National Cybercrime Centre',
    url: 'https://npf.gov.ng',
    region: 'NG',
    tier: 1,
    functions: [7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'blocked',
    note: 'Probe blocked (429). Arrest items — defamation policy applies.',
  },
  {
    id: 'cybersafe-foundation',
    name: 'Cybersafe Foundation',
    url: 'https://cybersafefoundation.org',
    region: 'NG',
    tier: 1,
    functions: [3, 6],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'unverified',
    note: 'NGO: awareness + scholarships. Confirm URL/activity and feed before enabling.',
  },

  // â”€â”€ Tier 2: Nigerian tech (the local spine) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  {
    id: 'techpoint',
    name: 'Techpoint Africa',
    url: 'https://techpoint.africa',
    region: 'NG',
    tier: 2,
    functions: [4, 7, 8],
    type: 'api',
    hasRss: true,
    feedUrl: 'https://techpoint.africa/wp-json/wp/v2/posts?per_page=20',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'No XML feed; WP REST works (no key). Fresh daily.',
  },
  {
    id: 'techcabal',
    name: 'TechCabal',
    url: 'https://techcabal.com',
    region: 'NG',
    tier: 2,
    functions: [4, 7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techcabal.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Fresh daily.',
  },
  {
    id: 'techeconomy',
    name: 'Techeconomy',
    url: 'https://techeconomy.ng',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techeconomy.ng/feed.xml',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Feed path is /feed.xml (not /feed). Fresh daily; has a security section.',
  },
  {
    id: 'techdigest',
    name: 'Tech Digest NG',
    url: 'https://techdigest.ng',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techdigest.ng/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Fresh; re-reports regulator advisories.',
  },
  {
    id: 'itedgenews',
    name: 'ITEdgeNews Africa',
    url: 'https://itedgenews.africa',
    region: 'NG',
    tier: 2,
    functions: [4, 7, 8],
    type: 'api',
    hasRss: true,
    feedUrl: 'https://itedgenews.africa/wp-json/wp/v2/posts?per_page=20',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'No XML feed; WP REST works. Fresh daily.',
  },
  {
    id: 'nairametrics',
    name: 'Nairametrics',
    url: 'https://nairametrics.com',
    region: 'NG',
    tier: 2,
    functions: [1, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://nairametrics.com/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Fresh but mostly business/markets; some regulator coverage.',
  },
  {
    id: 'businessday-tech',
    name: 'BusinessDay (Technology)',
    url: 'https://businessday.ng',
    region: 'NG',
    tier: 2,
    functions: [1, 4, 7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://businessday.ng/category/technology/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Technology category feed, not the main news feed.',
  },
  {
    id: 'vanguard-tech',
    name: 'Vanguard (Technology)',
    url: 'https://www.vanguardngr.com',
    region: 'NG',
    tier: 2,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.vanguardngr.com/category/technology/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Technology category feed. Main site WAF-blocks bots; feed reachable.',
  },

  // â”€â”€ Tier 3: Nigerian general press (supplement, keyword-filtered) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  {
    id: 'ncs-training',
    name: 'National Cyber Security Training Academy',
    url: 'https://blog.nationalcybersecuritytrainingacademy.com',
    region: 'NG',
    tier: 2,
    functions: [3, 7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://blog.nationalcybersecuritytrainingacademy.com/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Verified 2026-12-05: /feed 10 items, newest today; NG cyber law, sextortion, crypto fraud.',
  },
  {
    id: 'mosravo',
    name: 'Mosravo',
    url: 'https://mosravo.com',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://mosravo.com/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Verified 2026-12-05: /feed 10 items, newest 2026-12-04; NG scam alerts (NCC phishing warnings).',
  },
  {
    id: 'techcabal-cyber',
    name: 'TechCabal Cybersecurity',
    url: 'https://techcabal.com/tag/cybersecurity/',
    region: 'NG',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techcabal.com/tag/cybersecurity/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Verified 2026-12-05: tag feed 10 items, newest 2026-11-25; trailing slash required (no slash = 403). Cyber-only slice of TechCabal main feed.',
  },
  {
    id: 'punch',
    name: 'Punch',
    url: 'https://punchng.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://punchng.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Fresh but ~5% cyber. Enable only with a hard keyword filter. Verified 2026-12-05: /feed/ fresh, 30 items, newest today.',
  },
  {
    id: 'thisday',
    name: 'ThisDay',
    url: 'https://www.thisdaylive.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.thisdaylive.com/index.php/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Fresh but low cyber signal. Keyword filter needed. Verified 2026-12-05: /feed/ fresh, 25 items, newest today.',
  },
  {
    id: 'dailytrust',
    name: 'Daily Trust',
    url: 'https://dailytrust.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://dailytrust.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Fresh but low cyber signal. Keyword filter needed. Verified 2026-12-05: /feed/ fresh, 14 items, newest today.',
  },
  {
    id: 'sahara',
    name: 'Sahara Reporters',
    url: 'https://saharareporters.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://saharareporters.com/rss.xml',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Fresh. Legal sensitivity — defamation policy strict. Verified 2026-12-05: /rss.xml fresh, 10 items, newest yesterday (home page is 403, feed works).',
  },
  {
    id: 'legit',
    name: 'Legit.ng',
    url: 'https://www.legit.ng',
    region: 'NG',
    tier: 3,
    functions: [3, 6],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.legit.ng/rss/all.rss',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Noisy general news. Curate hard; keyword filter mandatory. Verified 2026-12-05: /rss/all.rss fresh, 30 items, newest today.',
  },
  {
    id: 'guardian-ng',
    name: 'The Guardian Nigeria',
    url: 'https://guardian.ng',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'blocked',
    note: 'WAF 403 to bots. Re-probe from prod IP; feed likely exists.',
  },
  {
    id: 'thecable',
    name: 'The Cable',
    url: 'https://www.thecable.ng',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'blocked',
    note: 'WAF 403 to bots. Re-probe from prod IP.',
  },
  {
    id: 'channels-tv',
    name: 'Channels TV',
    url: 'https://www.channelstv.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.channelstv.com/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Verified 2026-12-05: /feed works, 10 items, newest today. Was WAF-blocked in earlier probes.',
  },
  {
    id: 'peoples-gazette',
    name: 'Peoples Gazette',
    url: 'https://gazettengr.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://gazettengr.com/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Verified 2026-12-05: /feed works, 10 items, newest today. Legal sensitivity — defamation policy strict.',
  },
  {
    id: 'premiumtimes',
    name: 'Premium Times',
    url: 'https://www.premiumtimesng.com',
    region: 'NG',
    tier: 3,
    functions: [3, 7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.premiumtimesng.com/feed',
    licence: 'unknown',
    paywall: true,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Feed returned 0 items on probe. Partly paywalled — republish limits apply.',
  },

  // â”€â”€ Tier 4: global security (the daily-volume filler, NG/AF-relevant) â”€â”€â”€â”€â”€â”€â”€
  {
    id: 'bleepingcomputer',
    name: 'BleepingComputer',
    url: 'https://www.bleepingcomputer.com',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.bleepingcomputer.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. High volume, fresh hourly. Filter for NG/AF relevance.',
  },
  {
    id: 'hackernews',
    name: 'The Hacker News',
    url: 'https://thehackernews.com',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://feeds.feedburner.com/TheHackersNews',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. High volume, fresh. Filter for NG/AF relevance.',
  },
  {
    id: 'therecord',
    name: 'The Record (Recorded Future News)',
    url: 'https://therecord.media',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://therecord.media/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. Incident/gov-focused; fresh. Filter for NG/AF relevance.',
  },
  {
    id: 'securityweek',
    name: 'SecurityWeek',
    url: 'https://www.securityweek.com',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.securityweek.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. Fresh. Filter for NG/AF relevance.',
  },
  {
    id: 'darkreading',
    name: 'Dark Reading',
    url: 'https://www.darkreading.com',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.darkreading.com/rss.xml',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. Fresh. Filter for NG/AF relevance.',
  },
  {
    id: 'cyberscoop',
    name: 'CyberScoop',
    url: 'https://cyberscoop.com',
    region: 'GLOBAL',
    tier: 4,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://cyberscoop.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Global filler. Security policy/incidents. Filter for NG/AF relevance.',
  },

  // â”€â”€ Tier 4 (other region): West Africa + wider Africa, verified where possible
  {
    id: 'itweb.africa',
    name: 'ITWeb Africa',
    url: 'https://itweb.africa',
    region: 'AF',
    tier: 2,
    functions: [4, 7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://itweb.africa/rss',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Pan-African tech. Fresh daily.',
  },
  {
    id: 'techafrica',
    name: 'TechAfrica News',
    url: 'https://techafricanews.com',
    region: 'AF',
    tier: 2,
    functions: [4, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techafricanews.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: true,
    status: 'verified',
    note: 'Pan-African tech. Fresh daily.',
  },
  {
    id: 'techcentral-za',
    name: 'TechCentral (South Africa)',
    url: 'https://techcentral.co.za',
    region: 'ZA',
    tier: 2,
    functions: [4, 7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://techcentral.co.za/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'South African tech. Enable when widening beyond Nigeria.',
  },
  {
    id: 'myjoyonline',
    name: 'MyJoyOnline (Ghana)',
    url: 'https://www.myjoyonline.com',
    region: 'GH',
    tier: 3,
    functions: [3, 4],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.myjoyonline.com/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'verified',
    note: 'Ghana press. Enable with West Africa expansion.',
  },
  {
    id: 'csa-ghana',
    name: 'Cyber Security Authority Ghana',
    url: 'https://www.csa.gov.gh',
    region: 'GH',
    tier: 1,
    functions: [7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'no-feed',
    note: 'No feed found; home OK. Needs HTML scrape or correct feed path. Foreign regulator — not a Regulatory-Impact (01) source; feeds Breaking News (7) only.',
  },
  {
    id: 'ke-cirt',
    name: 'KE-CIRT/CC (Kenya)',
    url: 'https://ke-cirt.go.ke',
    region: 'KE',
    tier: 1,
    functions: [7],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://ke-cirt.go.ke/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'dead',
    note: 'Feed DEAD: newest item 2021-03. Do not enable until it publishes again. Foreign regulator — not a Regulatory-Impact (01) source; feeds Breaking News (7) only.',
  },
  {
    id: 'africacert',
    name: 'Africa CERT',
    url: 'https://www.africacert.org',
    region: 'AF',
    tier: 1,
    functions: [5, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.africacert.org/home/feed/',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'dead',
    note: 'Feed DEAD: newest ~11 months old. Dead/dormant — do not build on it.',
  },
  {
    id: 'osiris-sn',
    name: 'Osiris.sn (Senegal, French)',
    url: 'https://www.osiris.sn',
    region: 'AF',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.osiris.sn/spip.php?page=backend',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'unverified',
    note: 'Feed path exists but returned 0 items. Verify manually; French-language.',
  },
  {
    id: 'itnewsafrica',
    name: 'IT News Africa',
    url: 'https://www.itnewsafrica.com',
    region: 'AF',
    tier: 2,
    functions: [4, 7],
    type: 'html',
    hasRss: false,
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'unverified',
    note: 'No XML feed found; WP REST returned HTML. Re-probe before enabling.',
  },
  {
    id: 'techinafrica',
    name: 'Tech In Africa (cybersecurity)',
    url: 'https://www.techinafrica.com',
    region: 'AF',
    tier: 2,
    functions: [7, 8],
    type: 'rss',
    hasRss: true,
    feedUrl: 'https://www.techinafrica.com/category/cybersecurity/feed',
    licence: 'unknown',
    paywall: false,
    owner: 'operator',
    enabled: false,
    status: 'dead',
    note: 'Feed exists but dormant (~10 months stale). Do not enable.',
  },
];

/** All sources, in registry order. */
export function allSources() {
  return SOURCES;
}

/** Look up a source by id, or undefined. */
export function getSource(id) {
  return SOURCES.find((s) => s.id === id);
}

/** Sources of a given tier. */
export function sourcesByTier(tier) {
  return SOURCES.filter((s) => s.tier === tier);
}

/**
 * Sources that should actually be collected: enabled, feed-backed, and bound to
 * a parser the engine knows. `parser ?? type` picks the registry key, mirroring
 * the pipeline's dispatch, so a source can name an explicit parser while `type`
 * stays a classification label. `enabled` still gates: this change never enables
 * a source that was disabled.
 */
export function enabledCollectorSources() {
  return SOURCES.filter((s) => s.enabled && s.feedUrl && (s.parser ?? s.type) in parsers);
}

/** Registry stats for quick health checks. */
export function registryStats() {
  const byStatus = {};
  for (const s of SOURCES) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
  return { total: SOURCES.length, enabled: enabledCollectorSources().length, byStatus };
}

/**
 * Frozen registry counts. A count change is a data change: edit this object in
 * the SAME change that adds or removes a source.
 *
 * 46-entry baseline + 4 NewsCatcher (one folds the pre-existing
 * `newscatcher-ng-cyber`) + 8 Brave daily queries = 57 total. All 11 search
 * entries are now ENABLED as ordinary JSON sources per the owner brief, so
 * enabled = baseline 23 + 11 = 34 (no `gated` metadata any more).
 *
 * NOTE: `enabled` here is a REGISTRY flag count, NOT the dispatchable set
 * (`enabledCollectorSources()` also requires a feedUrl and a known parser).
 * Tests pin that dispatchable array explicitly rather than comparing this
 * object to a count derived from it.
 */
export const REGISTRY_COUNTS = Object.freeze({ total: 57, enabled: 34 });

/**
 * Engine source files that must stay BYTE-IDENTICAL across the two copies
 * (`vendor/ingest` here, `packages/ingest` in novrcampaign). The two copies
 * already diverged in `parse/*` and `pipeline.js` before search discovery; the
 * shared surface is the registry (search sources are now plain registry rows —
 * there is no separate search layer). A search source is never full-text
 * enriched (`noFullText` is enforced by endpoint identity in BOTH pipeline
 * copies), so the registry stays behaviour-identical even where the
 * national-event pipeline differs. Every file listed here is RAW-BYTE identical.
 */
export const MIRRORED_FILES = Object.freeze([
  'src/sources.js',
]);
export default { SOURCES, allSources, getSource, sourcesByTier, enabledCollectorSources, registryStats, REGISTRY_COUNTS, MIRRORED_FILES, isManagedBraveEndpoint };
