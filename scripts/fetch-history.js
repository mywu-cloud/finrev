// scripts/fetch-history.js
// 建立個股視窗用的長期歷史營收（近 6 年）：data/history/<代號前兩碼>.json
//   { "2330": { "at": 202612, "m": { "2021_1": 126749000000, ... } } }
//
// 近兩年由 fetch-revenue.js 每月更新，這裡只補更早的部分，所以每檔通常只需抓一次。
// FinMind 額度與其他網站共用，每次最多抓 MAX_STOCKS 檔，沒抓完的下次接續；額度用完就停止並保留已抓的。
const fs = require('fs');
const path = require('path');
const { FREV, DATA_DIR, BATCH, DELAY_MS, fetchJson, fetchStockList, loadExisting, parseRevenueRows, sleep } = require('./fetch-revenue.js');

const DIR = path.join(DATA_DIR, 'history');
const bucket = (sid) => sid.slice(0, 2);

// 近兩年的檔案從去年 1 月開始，歷史檔必須涵蓋到前年 12 月（隔年 1 月公布，保守用 2 月之後抓的才算）
function needsFetch(entry, now) {
  return !entry || entry.at < (now.getUTCFullYear() - 1) * 100 + 2;
}

function readBuckets() {
  const all = {};
  if (!fs.existsSync(DIR)) return all;
  for (const f of fs.readdirSync(DIR)) if (/^\d\d\.json$/.test(f)) all[f.slice(0, 2)] = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  return all;
}

// 近兩年檔案沒有的優先（視窗目前完全沒資料），其餘依最新月營收由大到小
function sortTodo(ids, recent) {
  const size = (id) => {
    const m = recent[id] && recent[id].months;
    return m ? Math.max(0, ...Object.values(m)) : Infinity;
  };
  return ids.map((id) => [id, size(id)]).sort((a, b) => (b[1] === a[1] ? a[0].localeCompare(b[0]) : b[1] - a[1])).map((x) => x[0]);
}

async function main() {
  const max = parseInt(process.env.MAX_STOCKS || '400', 10);
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const at = now.getUTCFullYear() * 100 + now.getUTCMonth() + 1;
  const { twse, tpex } = await fetchStockList();
  if (!twse.length && !tpex.length) { console.log('::warning::股票清單是空的（額度用完？），這次不處理'); return; }

  const buckets = readBuckets();
  const recent = Object.assign({}, loadExisting('twse').stocks, loadExisting('tpex').stocks);
  const ids = twse.concat(tpex).map((s) => s.stock_id).filter((id) => needsFetch((buckets[bucket(id)] || {})[id], now));
  const todo = sortTodo(ids, recent).slice(0, max);
  console.log('待建檔 ' + ids.length + ' 檔，這次處理 ' + todo.length + ' 檔');

  const startDate = (now.getUTCFullYear() - 6) + '-01-01';
  const changed = new Set();
  let saved = 0, quota = false;
  for (let i = 0; i < todo.length && !quota; i += BATCH) {
    const results = await Promise.all(todo.slice(i, i + BATCH).map((id) =>
      fetchJson(FREV + id + '&start_date=' + startDate).catch(() => ({ status: 0 })).then((d) => ({ id, d }))));
    for (const { id, d } of results) {
      if (d.status === 402) { quota = true; continue; }
      if (d.status !== 200) continue;
      const b = bucket(id);
      (buckets[b] = buckets[b] || {})[id] = { at, m: parseRevenueRows(d.data || []) };
      changed.add(b);
      saved++;
    }
    if (i + BATCH < todo.length && !quota) await sleep(DELAY_MS);
  }

  fs.mkdirSync(DIR, { recursive: true });
  for (const b of changed) fs.writeFileSync(path.join(DIR, b + '.json'), JSON.stringify(buckets[b]));
  console.log('完成 ' + saved + ' 檔，還剩 ' + (ids.length - saved) + ' 檔' + (quota ? '（FinMind 額度用完，下次接續）' : ''));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { needsFetch, sortTodo };
