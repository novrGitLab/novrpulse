/**
 * Probe candidate news sources for usability BEFORE adding them to the registry.
 *
 * Run this on a network that can actually reach the publishers (the VPS), because
 * many sites block this dev machine's egress:
 *
 *   docker compose exec backend node scripts/probe-sources.mjs \
 *     "https://techweez.com/feed/" "https://www.itnewsafrica.com/feed/" ...
 *
 * For each URL it performs an SSRF-guarded fetch (the same guard the collector
 * uses) and reports whether the response is usable:
 *   - status
 *   - content-type
 *   - for RSS/Atom: item count (so you know it actually parses)
 *   - for JSON: top-level shape
 *   - a plain-English verdict: USABLE / EMPTY / NOT-A-FEED / BLOCKED / ERROR
 *
 * It does NOT modify the registry. Add only the USABLE ones, as config entries.
 */
import { pathToFileURL } from 'node:url';
import { fetchText } from '@novr/ingest/fetch';
import { parseRss } from '@novr/ingest/parse';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

export function looksRss(body) {
  return /<\?xml|<rss|<feed|<channel/i.test(body.slice(0, 2000));
}

export async function probe(url, { fetch = fetchText } = {}) {
  let res;
  try {
    res = await fetch(url, { logger: quiet, headers: { Accept: 'application/rss+xml, application/xml, application/json, text/html;q=0.8' } });
  } catch (err) {
    // `fetchText` THROWS on non-2xx (a FetchError carrying `.status`), so the HTTP
    // classification has to happen here, not after the call. 403/429 are bot/WAF
    // blocks; any other HTTP error is a plain ERROR. A transport/SSRF failure has
    // no status and falls back to the message heuristic.
    const status = err?.status;
    const msg = String(err?.message ?? err);
    if (status === 403 || status === 429)
      return { url, status, verdict: 'BLOCKED', detail: `HTTP ${status} (bot/WAF block — test again from another IP)` };
    if (status >= 400) return { url, status, verdict: 'ERROR', detail: `HTTP ${status}` };
    const blocked = /Blocked address|private|EBADIP|ETOOMANYREDIRECTS/i.test(msg);
    return { url, verdict: blocked ? 'BLOCKED' : 'ERROR', detail: msg.slice(0, 120) };
  }
  const status = res.status;
  const ct = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  const body = typeof res.body === 'string' ? res.body : '';

  if (/json/.test(ct) || (body.trim().startsWith('{') || body.trim().startsWith('['))) {
    try {
      const json = JSON.parse(body);
      const keys = Array.isArray(json) ? `array(${json.length})` : Object.keys(json).slice(0, 6).join(',');
      return { url, status, verdict: 'USABLE (JSON — needs a jsonMap config)', detail: keys };
    } catch {
      return { url, status, verdict: 'ERROR', detail: 'content-type json but body not parseable' };
    }
  }

  if (looksRss(body)) {
    try {
      const parsed = parseRss(body);
      const n = parsed?.items?.length ?? 0;
      return { url, status, verdict: n > 0 ? 'USABLE (RSS)' : 'EMPTY', detail: `${n} items` };
    } catch (err) {
      return { url, status, verdict: 'NOT-A-FEED', detail: `rss parse failed: ${String(err?.message).slice(0, 80)}` };
    }
  }

  return { url, status, verdict: 'NOT-A-FEED', detail: 'HTML page, no RSS/Atom/JSON — would need an htmlMap parser' };
}

// ── CLI entry (skipped when imported by a test) ───────────────────────────────
const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const URLs = process.argv.slice(2);
  if (URLs.length === 0) {
    console.log('Usage: node scripts/probe-sources.mjs <url> [url ...]');
    process.exit(0);
  }

  console.log(`\nProbing ${URLs.length} candidate source(s)…\n`);
  for (const url of URLs) {
    const r = await probe(url);
    const bits = [r.verdict.padEnd(38), (r.status ?? '').toString().padEnd(4), r.url];
    console.log(bits.join('  ') + (r.detail ? `  — ${r.detail}` : ''));
  }
  console.log('\nAdd only USABLE entries to the registry (backend/src/services/novrpulse/sources shim -> @novr/ingest sources). JSON sources need a jsonMap config.');
  process.exit(0);
}
