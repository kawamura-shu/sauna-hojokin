// サウナ補助金ボード サーバー（Node.js 18 以上、追加パッケージ不要）
// 起動: node server.js  →  http://localhost:3000 を開く
//
// やること
//  1. /api/live  : デジタル庁 jGrants 公開APIから「募集中」の関連補助金を取得（30分キャッシュ）
//  2. /api/watch : index.html に手入力した自治体等の公式ページを6時間ごとに巡回し、内容が変わったら検知
//  3. /          : 提案用ボード画面（index.html）を配信

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = +process.env.PORT || 3000;
const JGRANTS = process.env.JGRANTS_BASE || "https://api.jgrants-portal.go.jp/exp/v1/public";
const LIVE_TTL = 30 * 60 * 1000;          // jGrants 再取得の間隔
const WATCH_EVERY = 6 * 60 * 60 * 1000;   // 公式ページ巡回の間隔
const DIR = __dirname;
const { refreshJnet } = require("./jnet.js");
const JNET_FILE = process.env.JNET_FILE || path.join(DIR, "jnet-store.json");
const STATE_FILE = process.env.WATCH_FILE || path.join(DIR, "watch-state.json");

// jGrants の検索語と、画面上の分類。ここを増やせば対象が広がります
const KEYWORDS = [
  ["サウナ", "サウナ専用"],
  ["浴場", "浴場"],
  ["温泉", "観光・宿泊"],
  ["宿泊", "観光・宿泊"],
  ["観光", "観光・宿泊"],
  ["省力化", "設備・販路"],
  ["持続化", "設備・販路"],
  ["ものづくり", "設備・販路"],
  ["新事業進出", "設備・販路"],
  ["設備投資", "設備・販路"],
  ["施設整備", "観光・宿泊"],
];

// サウナ提案に関係ないもの・申請受付ではないものを除外
const EXCLUDE = /報告|交付申請|\d+次締切|工場|倉庫|オフィス|緑化|雇用創出|農業|漁業|林業|研究開発|輸出|M&A|事業承継|立地|先端産業|原子力|ニッチ|完了後/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url) {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// jGrants 一覧取得。キーワードは2文字以上が必須
async function searchJGrants(keyword) {
  const q = new URLSearchParams({ keyword, sort: "acceptance_end_datetime", order: "ASC", acceptance: "1" });
  try {
    return await getJSON(`${JGRANTS}/subsidies?${q}`);
  } catch (e) {
    // 仕様の書き方が変わった場合に備え、request=JSON 形式でも試す
    const req = encodeURIComponent(JSON.stringify(Object.fromEntries(q)));
    return getJSON(`${JGRANTS}/subsidies?request=${req}`);
  }
}

let liveCache = { fetchedAt: 0, items: [], errors: [] };
async function refreshLive() {
  const seen = new Map();
  const errors = [];
  for (const [kw, cat] of KEYWORDS) {
    try {
      const j = await searchJGrants(kw);
      for (const s of j.result || []) {
        if (seen.has(s.id)) continue;
        if (EXCLUDE.test(s.title || s.name || "")) continue;
        seen.set(s.id, {
          id: s.id,
          title: s.title || s.name,
          institution: s.institution_name || "",
          area: s.target_area_search || "",
          cap: s.subsidy_max_limit || null,
          start: s.acceptance_start_datetime || null,
          end: s.acceptance_end_datetime || null,
          url: `https://www.jgrants-portal.go.jp/subsidy/${encodeURIComponent(s.id)}`,
          keyword: kw,
          cat,
        });
      }
    } catch (e) {
      errors.push(`${kw}: ${e.message}`);
    }
    await sleep(400); // 公開APIに負荷をかけないよう間隔をあける
  }
  try {
    for (const x of await refreshJnet(JNET_FILE)) if (!seen.has(x.id)) seen.set(x.id, x);
  } catch (e) {
    errors.push(`J-Net21: ${e.message}`);
  }
  liveCache = { fetchedAt: Date.now(), items: [...seen.values()], errors };
  console.log(`[jGrants] ${liveCache.items.length}件取得 ${errors.length ? "エラー: " + errors.join(", ") : ""}`);
}

// index.html 内の手入力データ（<script id="seed">）から巡回先URLを取り出す
function seedUrls() {
  const html = fs.readFileSync(path.join(DIR, "index.html"), "utf8");
  const m = html.match(/<script type="application\/json" id="seed">([\s\S]*?)<\/script>/);
  if (!m) return [];
  return [...new Set(JSON.parse(m[1]).map((x) => x.url).filter(Boolean))];
}

let watch = {};
try { watch = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}

// ページ本文だけをハッシュ化（日付やスクリプトの揺れで誤検知しにくくする）
function pageFingerprint(html) {
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function runWatch() {
  for (const url of seedUrls()) {
    const prev = watch[url] || {};
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { "user-agent": "sauna-subsidy-board/1.0" } });
      const hash = pageFingerprint(await res.text());
      const now = new Date().toISOString();
      watch[url] = {
        hash,
        checkedAt: now,
        status: res.status,
        changedAt: prev.hash && prev.hash !== hash ? now : prev.changedAt || null,
      };
      if (prev.hash && prev.hash !== hash) console.log(`[更新検知] ${url}`);
    } catch (e) {
      watch[url] = { ...prev, checkedAt: new Date().toISOString(), error: e.message };
    }
    await sleep(1000);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(watch, null, 2));
}

function send(res, code, body, type) {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

if (require.main !== module) {
  module.exports = { refreshLive, runWatch, getLive: () => liveCache, getWatch: () => watch };
} else http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/api/live") {
      if (Date.now() - liveCache.fetchedAt > LIVE_TTL) await refreshLive();
      return send(res, 200, JSON.stringify(liveCache), "application/json; charset=utf-8");
    }
    if (u.pathname === "/api/watch") {
      return send(res, 200, JSON.stringify(watch), "application/json; charset=utf-8");
    }
    if (u.pathname === "/" || u.pathname === "/index.html") {
      return send(res, 200, fs.readFileSync(path.join(DIR, "index.html")), "text/html; charset=utf-8");
    }
    send(res, 404, "not found", "text/plain");
  } catch (e) {
    send(res, 500, JSON.stringify({ error: e.message }), "application/json");
  }
}).listen(PORT, () => {
  console.log(`サウナ補助金ボード: http://localhost:${PORT}`);
  refreshLive().catch(() => {});
  runWatch().catch(() => {});
  setInterval(() => runWatch().catch(() => {}), WATCH_EVERY);
});
