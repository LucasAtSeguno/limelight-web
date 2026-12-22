/**
 * Limelight search & category rankings
 *
 * For each search term and category page in rankings-config.json, pages through
 * the Shopify App Store results until the app is found (or MAX_PAGES are checked)
 * and records its position. History is kept in data/rankings.json, one entry
 * per day per term (the latest run of the day wins).
 *
 * Positions count organic results only; anything marked as an ad is skipped.
 */

const fs = require('fs');
const path = require('path');

const CONFIG_FILE   = path.join(__dirname, 'rankings-config.json');
const RANKINGS_FILE = path.join(__dirname, 'data', 'rankings.json');
const MAX_PAGES     = 5;    // 24 results per page → top 120
const PAGE_DELAY_MS = 1000;
const HISTORY_DAYS  = 400;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function decode(str) {
  return str
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Parse the app cards on one results page, in order. */
function parseResults(html) {
  const cards = [];
  const re = /data-app-card-handle-value="([^"]+)"[\s\S]{0,400}?data-app-card-name-value="([^"]*)"[\s\S]{0,600}?data-app-card-app-link-value="([^"]*)"/g;
  for (const m of html.matchAll(re)) {
    const link = decode(m[3]);
    const surface = (link.match(/surface_type=([^&]+)/) || [])[1] || '';
    if (/ad/i.test(surface)) continue; // sponsored placement — not an organic rank
    cards.push({ handle: m[1], name: decode(m[2]) });
  }
  const text = html.replace(/<[^>]+>/g, ' ');
  const total = (text.match(/([\d,]+)\s+apps\b/) || [])[1];
  return { cards, total: total ? parseInt(total.replace(/,/g, ''), 10) : null };
}

function pageUrl(item, page) {
  if (item.type === 'search') {
    return `https://apps.shopify.com/search?q=${encodeURIComponent(item.query).replace(/%20/g, '+')}&page=${page}`;
  }
  const u = new URL(item.url);
  u.search = '';
  u.searchParams.set('page', String(page));
  return u.toString();
}

/** Find an app's organic position for one search term or category. */
async function checkRanking(item, appHandle, fetchHtml) {
  // Search results load inside a Turbo frame; asking for the frame returns the result list directly
  const headers = item.type === 'search' ? { 'Turbo-Frame': 'search_page' } : {};
  const seen = [];
  let total = null, pagesChecked = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const html = await fetchHtml(pageUrl(item, page), headers);
    pagesChecked++;
    const { cards, total: t } = parseResults(html);
    if (page === 1) total = t;
    if (!cards.length) break;
    for (const c of cards) if (!seen.some(s => s.handle === c.handle)) seen.push(c);
    const idx = seen.findIndex(c => c.handle === appHandle);
    if (idx !== -1) {
      return {
        rank: idx + 1, total, pagesChecked,
        above: seen.slice(Math.max(0, idx - 3), idx).map(c => c.name),
      };
    }
    await sleep(PAGE_DELAY_MS);
  }
  return { rank: null, total, pagesChecked, above: [], notFoundWithin: seen.length };
}

function itemsFromConfig(config) {
  const items = [];
  for (const [appId, cfg] of Object.entries(config.apps || {})) {
    for (const q of cfg.searches || []) {
      items.push({ key: `${appId}|search|${q.toLowerCase()}`, app: appId, handle: cfg.handle || appId, type: 'search', label: q, query: q });
    }
    for (const c of cfg.categories || []) {
      const slug = new URL(c.url).pathname.split('/')[2];
      items.push({ key: `${appId}|category|${slug}`, app: appId, handle: cfg.handle || appId, type: 'category', label: c.name, url: c.url, goal: c.goal ?? null });
    }
  }
  return items;
}

function etDate(iso) {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD
}

/** Run every configured check and update data/rankings.json. Returns a list of problems. */
async function runRankings(fetchHtml, now = new Date().toISOString()) {
  if (!fs.existsSync(CONFIG_FILE)) {
    console.log('No rankings-config.json — skipping rankings');
    return [];
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  let store;
  try { store = JSON.parse(fs.readFileSync(RANKINGS_FILE, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; store = { version: 1, terms: {} }; }

  const items = itemsFromConfig(config);
  const activeKeys = new Set(items.map(i => i.key));
  const problems = [];
  const day = etDate(now);
  const cutoff = new Date(Date.parse(now) - HISTORY_DAYS * 86400000).toISOString();

  for (const item of items) {
    let entry;
    try {
      const r = await checkRanking(item, item.handle, fetchHtml);
      entry = { at: now, date: day, ...r };
      console.log(`  ${item.type} "${item.label}": ${r.rank ? '#' + r.rank : 'not in top ' + r.notFoundWithin}${r.total ? ' of ' + r.total : ''}`);
    } catch (e) {
      entry = { at: now, date: day, rank: null, error: e.message };
      problems.push(`${item.type} "${item.label}": ${e.message}`);
      console.log(`  ${item.type} "${item.label}": FAILED — ${e.message}`);
    }
    const t = store.terms[item.key] || (store.terms[item.key] = { history: [] });
    Object.assign(t, { app: item.app, type: item.type, label: item.label, query: item.query, url: item.url, goal: item.goal ?? null, active: true });
    if (entry.error && t.history.some(h => h.date === day && !h.error)) {
      // keep the day's good result rather than replacing it with a failure
    } else {
      t.history = t.history.filter(h => h.date !== day);
      t.history.push(entry);
    }
    t.history = t.history.filter(h => h.at >= cutoff);
    await sleep(PAGE_DELAY_MS);
  }

  // Terms removed from the config keep their history but are marked inactive
  for (const [key, t] of Object.entries(store.terms)) if (!activeKeys.has(key)) t.active = false;

  store.updatedAt = now;
  fs.mkdirSync(path.dirname(RANKINGS_FILE), { recursive: true });
  fs.writeFileSync(RANKINGS_FILE, JSON.stringify(store, null, 2) + '\n');
  return problems;
}

module.exports = { runRankings, parseResults, checkRanking, itemsFromConfig, etDate };
