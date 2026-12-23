// scripts/fetch-revenue.js
// Fetches TaiwanStockInfo + TaiwanStockMonthRevenue from FinMind and writes
// cached JSON snapshots (data/revenue-twse.json, data/revenue-tpex.json)
// used by the front-end so it does not have to query FinMind live, per
// stock, on every page load. This removes the rate-limited per-stock
// live loop that previously ran on every visit for the "搶先報" tabs.
//
// Resumable design: a stock is skipped entirely (no FinMind call) if its
// cached revenue history already has a value for the current "target
// month" (the month currently being progressively disclosed, before the
// 10th of the following month). Once every stock's target month is
// filled in, later scheduled runs in the same window do nothing.
const fs = require('fs');
const path = require('path');

const FINFO = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo';
const FREV = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&data_id=';
const TOKEN = process.env.FINMIND_TOKEN || '';
const BAD = ['ETF', '存託憑證', '特別股', '受益憑證'];
const BATCH = 10;
const DELAY_MS = 350;
const DATA_DIR = path.join(__dirname, '..', 'data');

function ok4(code) { return /^[1-9][0-9]{3}$/.test(code); }
function okName(name) { return !BAD.some(function (b) { return (name || '').indexOf(b) >= 0; }); }
function withToken(url) { return TOKEN ? url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + TOKEN : url; }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function isTaipeiWeekday() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const dow = now.getUTCDay();
  return dow >= 1 && dow <= 5;
}

function targetMonth() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const d = now.getUTCDate();
  let ty = y, tm;
  if (d > 15) { tm = m; } else { tm = m - 1; }
  if (tm <= 0) { tm += 12; ty -= 1; }
  return ty * 100 + tm;
}

async function fetchJson(url) {
  const res = await fetch(withToken(url));
  return res.json();
}

async function fetchStockList() {
  const data = await fetchJson(FINFO);
  if (data.status !== 200) return { twse: [], tpex: [] };
  return pickStocks(data.data || []);
}

// 轉板的股票會有多筆紀錄，且舊的（興櫃、上櫃）排在前面，例如 LINEPAY 先是 emerging 才是 twse。
// 必須以日期最新的一筆為準，否則由興櫃轉上市櫃的股票會整檔漏掉。
function pickStocks(rows) {
  const latest = {};
  for (const s of rows) {
    if (!ok4(s.stock_id) || !okName(s.stock_name || '')) continue;
    const cur = latest[s.stock_id];
    if (!cur || (s.date || '') > (cur.date || '')) latest[s.stock_id] = s;
  }
  const all = Object.values(latest);
  return { twse: all.filter(function (s) { return s.type === 'twse'; }), tpex: all.filter(function (s) { return s.type === 'tpex'; }) };
}

function loadExisting(market) {
  const file = path.join(DATA_DIR, 'revenue-' + market + '.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { updatedAt: '', targetMonth: {}, stocks: {} };
  }
}

function parseRevenueRows(arr) {
  const months = {};
  for (const d of arr) {
    if (d.revenue_year == null || d.revenue_month == null) continue;
    months[d.revenue_year + '_' + d.revenue_month] = d.revenue;
  }
  return months;
}

function prepare(market, stocks, targetKey) {
  const cache = loadExisting(market);
  if (!cache.stocks) cache.stocks = {};
  if (!cache.checked) cache.checked = {};
  const todo = stocks.filter(function (s) {
    const c = cache.stocks[s.stock_id];
    return !(c && c.months && c.months[targetKey] != null);
  }).map(function (s) { return { market: market, s: s, last: Date.parse(cache.checked[s.stock_id] || '') || 0 }; });
  // Least-recently-checked first, so stocks that have not reported yet do
  // not get re-fetched at the head of every run and starve the rest.
  todo.sort(function (a, b) { return a.last - b.last; });
  console.log('[' + market + '] total=' + stocks.length + ' todo=' + todo.length + ' targetKey=' + targetKey);
  return { cache: cache, todo: todo };
}

// Round-robin merge so TWSE and TPEx share the FinMind quota fairly
// (previously TWSE ran first and used it all, leaving TPEx empty).
function interleave(a, b) {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

async function fetchAll(caches, todo, startDate) {
  let quotaHit = false, done = 0, filled = { twse: 0, tpex: 0 };
  for (let i = 0; i < todo.length && !quotaHit; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(function (t) {
      const url = FREV + t.s.stock_id + '&start_date=' + startDate;
      return fetchJson(url).catch(function () { return { status: 0, data: [] }; }).then(function (d) { return { t: t, d: d }; });
    }));
    for (const r of results) {
      if (r.d && r.d.status === 402) { quotaHit = true; break; }
      done++;
      if (!r.d || r.d.status !== 200) continue;
      const cache = caches[r.t.market];
      const sid = r.t.s.stock_id;
      cache.checked[sid] = new Date().toISOString();
      const months = parseRevenueRows(r.d.data || []);
      if (!Object.keys(months).length) continue;
      const prev = cache.stocks[sid] || {};
      if (months[caches.targetKey] != null && !(prev.months && prev.months[caches.targetKey] != null)) filled[r.t.market]++;
      cache.stocks[sid] = {
        name: r.t.s.stock_name || prev.name || '',
        industry: r.t.s.industry_category || prev.industry || '',
        months: months
      };
    }
    console.log('progress ' + Math.min(i + BATCH, todo.length) + '/' + todo.length + (quotaHit ? ' (quota hit)' : ''));
    if (i + BATCH < todo.length && !quotaHit) await sleep(DELAY_MS);
  }
  console.log('fetched=' + done + ' newTarget twse=' + filled.twse + ' tpex=' + filled.tpex);
}

async function main() {
  const force = process.env.FORCE_RUN === '1' || process.env.FORCE_RUN === 'true';
  if (!force) {
    if (!isTaipeiWeekday()) { console.log('Not a Taipei weekday, skipping run.'); return; }
    const day = new Date(Date.now() + 8 * 3600 * 1000).getUTCDate();
    if (day < 5 || day > 15) { console.log('Outside day 5-15 window (day=' + day + '), skipping run.'); return; }
  }

  const { twse, tpex } = await fetchStockList();
  console.log('stock universe: twse=' + twse.length + ' tpex=' + tpex.length);
  if (!twse.length && !tpex.length) { console.log('Empty stock list (quota?), skipping.'); return; }

  const target = targetMonth();
  const ty = Math.floor(target / 100), tm = target % 100;
  const targetKey = ty + '_' + tm;
  const startDate = (new Date().getFullYear() - 1) + '-01-01';

  const pT = prepare('twse', twse, targetKey);
  const pO = prepare('tpex', tpex, targetKey);
  const caches = { twse: pT.cache, tpex: pO.cache, targetKey: targetKey };
  // 已轉板的股票，從原市場的檔案移除，避免停在舊月份
  for (const s of twse) delete pO.cache.stocks[s.stock_id];
  for (const s of tpex) delete pT.cache.stocks[s.stock_id];
  await fetchAll(caches, interleave(pT.todo, pO.todo), startDate);

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const m of ['twse', 'tpex']) {
    const c = caches[m];
    c.updatedAt = new Date().toISOString();
    c.targetMonth = { year: ty, month: tm, key: targetKey };
    fs.writeFileSync(path.join(DATA_DIR, 'revenue-' + m + '.json'), JSON.stringify(c));
  }
  console.log('Done.');
}

if (require.main === module) main().catch(function (e) { console.error(e); process.exit(1); });

module.exports = { FREV, DATA_DIR, BATCH, DELAY_MS, fetchJson, fetchStockList, pickStocks, loadExisting, parseRevenueRows, sleep };
