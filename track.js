#!/usr/bin/env node
/**
 * Limelight review tracker
 *
 * Crawls every review page for each tracked app, keeps a per-review archive,
 * and logs changes between runs: new, edited, reply added/removed, removed,
 * and reinstated reviews.
 *
 * Reads and writes files in ./data (the workflow commits them afterwards):
 *   data/reviews.json  — archive: one record per Shopify review ID
 *   data/events.json   — change log, newest first
 *   data/summary.json  — small file for the dashboard (counts, currently removed)
 *
 * Removal guards:
 *   - A review is only marked removed after it is missing from
 *     MISSES_TO_REMOVE consecutive *complete* crawls, spanning at least
 *     MIN_MISSING_HOURS (so two runs close together can't confirm a removal).
 *   - A crawl is complete only if every page loaded and the number of unique
 *     reviews found equals the "Reviews (N)" total shown on the page.
 *     Incomplete crawls still record new reviews and edits, but never count
 *     a review as missing.
 *
 * No external dependencies — Node 18+ built-in fetch.
 */

const fs = require('fs');
const path = require('path');

const APPS = [
  { id: 'seguno',                  name: 'Seguno Email Marketing', url: 'https://apps.shopify.com/seguno/reviews' },
  { id: 'bulk-discount-generator', name: 'Bulk Discount Code Bot', url: 'https://apps.shopify.com/bulk-discount-generator/reviews' },
  { id: 'canva-connect',           name: 'Canva Connect',          url: 'https://apps.shopify.com/canva-connect/reviews' },
];

const DATA_DIR = path.join(__dirname, 'data');
const FILES = {
  reviews: path.join(DATA_DIR, 'reviews.json'),
  events:  path.join(DATA_DIR, 'events.json'),
  summary: path.join(DATA_DIR, 'summary.json'),
};

const MISSES_TO_REMOVE = 2;   // consecutive complete crawls a review must be missing from
const MIN_MISSING_HOURS = 12; // ...and it must have been missing for at least this long
const PAGE_DELAY_MS    = 1000; // pause between page requests (keeps clear of Shopify rate limits)
const APP_DELAY_MS     = 10000; // pause between apps
const MAX_PAGES        = 300; // safety cap per app
const BACKDATED_DAYS   = 14;  // a "new" review dated older than this is flagged as backdated

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DATE_RE = new RegExp(`(${MONTHS.join('|')})\\s+(\\d{1,2}),\\s+(\\d{4})`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ── Fetch ── */
// Shopify rate-limits fast crawlers (HTTP 429). Back off and honour Retry-After.
async function fetchHtml(url, extraHeaders = {}, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { ...HEADERS, ...extraHeaders } });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = parseInt(res.headers.get('retry-after'), 10);
        const waitMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 15000 * 2 ** i; // 15s, 30s, 60s, 120s
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        console.log(`    ${res.status} — waiting ${Math.round(waitMs / 1000)}s before retry ${i + 1}/${attempts - 1}`);
        if (i < attempts - 1) await sleep(waitMs);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const html = await res.text();
      if (!html || html.length < 500) throw new Error(`Response too short for ${url}`);
      return html;
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await sleep(2000 * (i + 1));
    }
  }
  throw lastErr;
}

/* ── Parsing helpers ── */
function decodeEntities(str) {
  return str
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

function toIsoDate(str) {
  const m = str && str.match(DATE_RE);
  if (!m) return null;
  const month = String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0');
  return `${m[3]}-${month}-${m[2].padStart(2, '0')}`;
}

function splitReviewBlocks(html) {
  return html
    .split(/(?=<div\s+data-merchant-review=""\s+data-review-content-id=")/)
    .filter(p => /^<div\s+data-merchant-review=""/.test(p));
}

function parseTotal(html) {
  for (const m of html.matchAll(/<h2[^>]*>([\s\S]{0,400}?)<\/h2>/g)) {
    const stripped = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const n = stripped.match(/Reviews\s*\(([\d,]+)\)/);
    if (n) return parseInt(n[1].replace(/,/g, ''), 10);
  }
  return null;
}

function parseLastPage(html) {
  const pages = [...html.matchAll(/[?&;]page=(\d+)/g)].map(m => parseInt(m[1], 10));
  return pages.length ? Math.max(...pages) : 1;
}

function parseReview(rawBlock) {
  const id = (rawBlock.match(/data-review-content-id="(\d+)"/) || [])[1];
  if (!id) return null;

  const block = rawBlock.replace(/<svg[\s\S]*?<\/svg>/g, '');
  const replyIdx = block.indexOf('data-merchant-review-reply');
  const reviewPart = replyIdx > -1 ? block.slice(0, replyIdx) : block;
  const replyPart  = replyIdx > -1 ? block.slice(replyIdx) : '';

  const stars = parseInt((reviewPart.match(/aria-label="(\d) out of 5 stars"/) || [])[1], 10) || null;
  const date  = toIsoDate((reviewPart.match(DATE_RE) || [])[0]);

  const bodyMatch = reviewPart.match(/data-truncate-content-copy[^>]*>([\s\S]*?)<\/div>/);
  const text = bodyMatch ? htmlToText(bodyMatch[1]) : '';

  const titles = [...reviewPart.matchAll(/title="([^"]{1,120})"/g)].map(m => m[1]);
  const store = decodeEntities(titles.find(t => t !== 'Copy link to review') || 'Unknown');

  // Plain <div>…</div> lines under the store name: country, then "X using the app"
  const infoLines = [...reviewPart.matchAll(/<div>\s*([^<]{1,80}?)\s*<\/div>/g)].map(m => decodeEntities(m[1]));
  const usage   = infoLines.find(l => /using the app/i.test(l)) || null;
  const country = infoLines.find(l => !/using the app/i.test(l)) || null;

  let reply = null;
  const replyId = (replyPart.match(/id="review-reply-(\d+)"/) || [])[1];
  if (replyId) {
    reply = {
      id: replyId,
      date: toIsoDate((replyPart.match(/replied\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/) || [])[1]),
    };
  }

  return { id, store, country, usage, date, stars, text, reply };
}

function parseReviewPage(html) {
  return splitReviewBlocks(html).map(parseReview).filter(Boolean);
}

/* ── Crawl one app ── */
async function crawlApp(app) {
  const reviews = new Map();
  let total = null, lastPage = 1, error = null, pagesFetched = 0;

  for (let page = 1; page <= Math.min(lastPage, MAX_PAGES); page++) {
    let html;
    try {
      html = await fetchHtml(`${app.url}?sort_by=newest&page=${page}`);
    } catch (e) {
      error = `page ${page}: ${e.message}`;
      break;
    }
    pagesFetched++;
    if (page === 1) {
      total = parseTotal(html);
      lastPage = parseLastPage(html);
    }
    const found = parseReviewPage(html);
    if (!found.length) break;
    for (const r of found) if (!reviews.has(r.id)) reviews.set(r.id, r);
    await sleep(PAGE_DELAY_MS);
  }

  const crawled = reviews.size;
  const complete = !error && total !== null && crawled === total;
  let note = null;
  if (error) note = `Fetch failed at ${error}`;
  else if (total === null) note = 'Could not read review total from page';
  else if (crawled !== total) note = `Found ${crawled} reviews but page says ${total}`;

  return { reviews, total, crawled, pagesFetched, complete, note };
}

/* ── Diff a crawl into the archive ── */
function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

function normText(t) {
  return (t || '').replace(/\s+/g, ' ').trim();
}

function applyCrawl(archive, app, crawl, now) {
  const events = [];
  const today = now.slice(0, 10);
  const appMeta = archive.apps[app.id] || (archive.apps[app.id] = {});
  const isBaseline = !appMeta.baselineAt;

  const ev = (type, r, details = {}) => events.push({
    at: now, app: app.id, type, reviewId: r.id, store: r.store, stars: r.stars, reviewDate: r.date, ...details,
  });

  for (const r of crawl.reviews.values()) {
    const prev = archive.reviews[r.id];

    if (!prev) {
      archive.reviews[r.id] = {
        app: app.id, ...r, status: 'active', firstSeen: now, lastSeen: now, missCount: 0,
      };
      if (!isBaseline) {
        const backdated = r.date && daysBetween(r.date, today) > BACKDATED_DAYS;
        ev('new', r, { text: r.text, ...(backdated ? { backdated: true } : {}) });
      }
      continue;
    }

    if (prev.status === 'removed') {
      ev('reinstated', r, {
        removedAt: prev.removedAt,
        daysRemoved: prev.removedAt ? daysBetween(prev.removedAt, now) : null,
        text: r.text,
      });
    }

    const changes = {};
    if (prev.stars !== r.stars) changes.stars = { from: prev.stars, to: r.stars };
    if (normText(prev.text) !== normText(r.text)) changes.text = { from: prev.text, to: r.text };
    if (prev.date !== r.date) changes.date = { from: prev.date, to: r.date };
    if (Object.keys(changes).length) ev('edited', r, { changes });

    const prevReply = prev.reply ? prev.reply.id : null;
    const newReply  = r.reply ? r.reply.id : null;
    if (!prevReply && newReply) ev('reply_added', r, { replyDate: r.reply.date });
    else if (prevReply && !newReply) ev('reply_removed', r);
    else if (prevReply && newReply && prevReply !== newReply) ev('reply_changed', r, { replyDate: r.reply.date });

    Object.assign(prev, r, { status: 'active', lastSeen: now, missCount: 0 });
    delete prev.removedAt;
    delete prev.firstMissingAt;
  }

  // Only complete crawls can count reviews as missing
  if (crawl.complete && !isBaseline) {
    for (const rec of Object.values(archive.reviews)) {
      if (rec.app !== app.id || rec.status === 'removed' || crawl.reviews.has(rec.id)) continue;
      rec.missCount = (rec.missCount || 0) + 1;
      if (!rec.firstMissingAt) rec.firstMissingAt = now;
      const hoursMissing = (new Date(now) - new Date(rec.firstMissingAt)) / 3600000;
      if (rec.missCount >= MISSES_TO_REMOVE && hoursMissing >= MIN_MISSING_HOURS) {
        rec.status = 'removed';
        rec.removedAt = rec.firstMissingAt;
        ev('removed', rec, { lastSeen: rec.lastSeen, text: rec.text });
      } else {
        rec.status = 'missing';
      }
    }
  }

  // The baseline is the first *complete* crawl; until then reviews are added silently
  if (isBaseline && crawl.complete) {
    appMeta.baselineAt = now;
    events.push({ at: now, app: app.id, type: 'baseline', count: crawl.crawled });
  }
  appMeta.lastCrawl = {
    at: now, total: crawl.total, crawled: crawl.crawled, pages: crawl.pagesFetched,
    complete: crawl.complete, note: crawl.note,
  };
  if (crawl.complete) appMeta.lastCompleteCrawl = now;

  return events;
}

/* ── Summary for the dashboard ── */
const WEEK_MS = 7 * 86400000;
const NEEDS_REPLY_DAYS = 30; // how far back to look for reappeared/reinstated reviews without a reply

function weeklyCounts(events, appId, now) {
  const since = new Date(Date.parse(now) - WEEK_MS).toISOString();
  const ev = events.filter(e => e.app === appId && e.at >= since);
  const c = {
    new: ev.filter(e => e.type === 'new' && !e.backdated).length,
    reappeared: ev.filter(e => e.type === 'new' && e.backdated).length,
    removed: ev.filter(e => e.type === 'removed').length,
    reinstated: ev.filter(e => e.type === 'reinstated').length,
    edited: ev.filter(e => e.type === 'edited').length,
  };
  c.net = c.new + c.reappeared + c.reinstated - c.removed;
  return { since, ...c };
}

// Old reviews that come back keep their original date, so the newest-first
// unreplied check in update.js can miss them. List the ones without a reply.
function needsReply(archive, events, appId, now) {
  const since = new Date(Date.parse(now) - NEEDS_REPLY_DAYS * 86400000).toISOString();
  const out = new Map();
  for (const e of events) { // newest first, so the first hit per review is the latest
    if (e.app !== appId || e.at < since || out.has(e.reviewId)) continue;
    const kind = e.type === 'reinstated' ? 'reinstated' : (e.type === 'new' && e.backdated ? 'reappeared' : null);
    if (!kind) continue;
    const r = archive.reviews[e.reviewId];
    if (!r || r.status !== 'active' || r.reply) continue;
    out.set(e.reviewId, {
      reviewId: r.id, store: (r.store || '').trim(), stars: r.stars, reviewDate: r.date,
      text: (r.text || '').slice(0, 300), kind, detectedAt: e.at,
      url: `https://apps.shopify.com/reviews/${r.id}`,
    });
  }
  return [...out.values()];
}

function buildSummary(archive, events, now) {
  const apps = {};
  for (const app of APPS) {
    const recs = Object.values(archive.reviews).filter(r => r.app === app.id);
    const count = s => recs.filter(r => r.status === s).length;
    apps[app.id] = {
      name: app.name,
      active: count('active'),
      missing: count('missing'),
      removed: count('removed'),
      lastCrawl: archive.apps[app.id]?.lastCrawl || null,
      week: weeklyCounts(events, app.id, now),
      needsReply: needsReply(archive, events, app.id, now),
      baselineAt: archive.apps[app.id]?.baselineAt || null,
      currentlyMissing: recs
        .filter(r => r.status === 'missing')
        .map(r => ({
          reviewId: r.id, store: r.store, stars: r.stars, reviewDate: r.date,
          firstMissingAt: r.firstMissingAt, lastSeen: r.lastSeen, text: (r.text || '').slice(0, 300),
        })),
      currentlyRemoved: recs
        .filter(r => r.status === 'removed')
        .sort((a, b) => (b.removedAt || '').localeCompare(a.removedAt || ''))
        .map(r => ({
          reviewId: r.id, store: r.store, stars: r.stars, reviewDate: r.date,
          removedAt: r.removedAt, text: (r.text || '').slice(0, 300),
          url: `https://apps.shopify.com/reviews/${r.id}`,
        })),
    };
  }
  return {
    updatedAt: now,
    apps,
    recentEvents: events.filter(e => e.type !== 'baseline').slice(0, 50),
  };
}

/* ── File helpers ── */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

/* ── Main ── */
async function main() {
  const now = new Date().toISOString();
  const archive = readJson(FILES.reviews, { version: 1, apps: {}, reviews: {} });
  const log = readJson(FILES.events, { version: 1, events: [] });

  const newEvents = [];
  for (const app of APPS) {
    console.log(`Crawling ${app.name}…`);
    const crawl = await crawlApp(app);
    console.log(`  ${crawl.crawled}/${crawl.total ?? '?'} reviews over ${crawl.pagesFetched} pages` +
      (crawl.complete ? ' (complete)' : ` (INCOMPLETE: ${crawl.note})`));
    const evs = applyCrawl(archive, app, crawl, now);
    const counts = evs.reduce((o, e) => (o[e.type] = (o[e.type] || 0) + 1, o), {});
    console.log(`  Events: ${JSON.stringify(counts)}`);
    newEvents.push(...evs);
    await sleep(APP_DELAY_MS);
  }

  console.log('Checking search & category rankings…');
  let rankingProblems = [];
  try {
    rankingProblems = await require('./rankings').runRankings(fetchHtml, now);
  } catch (e) {
    rankingProblems = [e.message];
    console.log(`  Rankings failed: ${e.message}`);
  }

  archive.updatedAt = now;
  log.events = [...newEvents, ...log.events];
  log.updatedAt = now;

  writeJson(FILES.reviews, archive);
  writeJson(FILES.events, log);
  writeJson(FILES.summary, { ...buildSummary(archive, log.events, now), rankingProblems });
  console.log(`Done. ${newEvents.length} new event(s).`);
}

/* ── Completeness check (workflow alert) ──
 * `node track.js --check` reads data/summary.json and exits with an error if
 * any app's latest crawl was incomplete. The workflow runs it as its last step,
 * so an incomplete crawl marks the run as failed and GitHub sends an email.
 */
function checkCrawls() {
  const summary = readJson(FILES.summary, null);
  if (!summary) {
    console.log('::error title=No tracking summary::data/summary.json is missing');
    process.exitCode = 1;
    return;
  }
  const problems = Object.values(summary.apps)
    .filter(a => a.lastCrawl && !a.lastCrawl.complete);
  for (const a of problems) {
    console.log(`::error title=Incomplete crawl - ${a.name}::${a.lastCrawl.note || 'Unknown reason'} ` +
      `(${a.lastCrawl.crawled}/${a.lastCrawl.total ?? '?'} reviews). Removal tracking skipped this app for this run.`);
  }
  for (const p of summary.rankingProblems || []) {
    console.log(`::warning title=Ranking check failed::${p}`);
  }
  if (problems.length) {
    process.exitCode = 1;
  } else {
    console.log('All crawls complete.');
  }
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    checkCrawls();
  } else {
    main().catch(err => {
      console.error('Tracking failed:', err.message);
      process.exit(1);
    });
  }
}

module.exports = { parseReview, parseReviewPage, parseTotal, parseLastPage, applyCrawl, buildSummary, weeklyCounts, needsReply, fetchHtml, APPS };
