// J-Net21（中小機構）の「支援情報 新着RSS」から、市町村・都道府県・商工会などの補助金を取り込む
// RSSには新着しか載らないため、取り込んだものを保存して蓄積し、締切を過ぎたら削除する
const fs = require("fs");

const RSS = process.env.JNET_RSS || "https://j-net21.smrj.go.jp/snavi/support/support.xml";
const SEARCH = process.env.JNET_SEARCH || "https://j-net21.smrj.go.jp/snavi2/results.php";
const KEEP_NO_DEADLINE_DAYS = 90;
const BACKFILL_EVERY_H = 20; // 都道府県別検索での総ざらいは1日1回
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = { "user-agent": "sauna-subsidy-board/1.0 (+https://github.com/kawamura-shu/sauna-hojokin)" };
const toISO = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`; // 締切が書かれていないものを残す日数

// サウナ提案に関係する事業者向けのものだけ残す
const RELATED = [
  [/サウナ|浴場|銭湯|温泉/, "サウナ専用"],
  [/旅館|ホテル|宿泊|民泊|観光|インバウンド|集客施設/, "観光・宿泊"],
  [/設備|省力化|店舗|改装|改修|リフォーム|創業|起業|新事業|新分野|販路|空き店舗|開業|事業拡大|生産性|DX|機械|商工会|商工会議所|省エネ|再エネ|賃上げ|メニュー開発|商品開発|デジタル|IT化|経営強化/, "設備・販路"],
];
const EXCLUDE = /住宅|住まい|結婚|出産|子育て|農業|農産|漁業|林業|畜産|奨学|家庭|個人向け|市民向け|医療|介護|障害|融資|利子補給|保証料|セミナー|研修|資格|雇用|採用|人材|保健|衛生施設|精神|米価|物価高騰対策|燃料|電気代|国庫補助金|農家|肥料|利子|防災|イベント|健康経営|外国人材|福祉|保育/;

const z2h = (s) => s.replace(/[０-９．，]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
const pick = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
};
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

// 本文中の日付を拾い、いちばん遅い日付を締切とみなす
function parseDeadline(text, now) {
  const t = z2h(text);
  const dates = [];
  for (const m of t.matchAll(/令和\s*(\d+|元)\s*年\s*(\d+)\s*月\s*(\d+)\s*日/g)) dates.push([2018 + (m[1] === "元" ? 1 : +m[1]), +m[2], +m[3]]);
  for (const m of t.matchAll(/(20\d\d)\s*[年\/.-]\s*(\d+)\s*[月\/.-]\s*(\d+)/g)) dates.push([+m[1], +m[2], +m[3]]);
  if (!dates.length) {
    for (const m of t.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
      let y = now.getFullYear();
      if (new Date(y, +m[1] - 1, +m[2]) < new Date(now.getFullYear(), now.getMonth() - 2, 1)) y++;
      dates.push([y, +m[1], +m[2]]);
    }
  }
  if (!dates.length) return null;
  const last = dates.map(([y, mo, d]) => `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`).sort().pop();
  return last;
}

// 「上限○○万円」を拾う
function parseCap(text) {
  const t = z2h(text).replace(/，/g, ",");
  const m = t.match(/(?:上限|限度額|最大)[^0-9]{0,8}([\d,.]+)\s*(億|万)?\s*円/);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ""));
  return Math.round(n * (m[2] === "億" ? 1e8 : m[2] === "万" ? 1e4 : 1));
}

function classify(text, tags = "") {
  if (EXCLUDE.test(text) && !/サウナ|浴場|銭湯|温泉|旅館/.test(text)) return null;
  for (const [re, cat] of RELATED) if (re.test(text + " " + tags)) return cat;
  return null;
}

const cleanTitle = (t) => t.replace(/^(【.+?】)?\s*補助金・助成金\s*[：:]\s*/, "").replace(/^「|」$/g, "").trim();

// 検索結果1ページ分を読む
function parseResults(html) {
  const out = [];
  for (const [, a] of html.matchAll(/<article class="pickup-item">([\s\S]*?)<\/article>/g)) {
    const attr = (n) => decode((a.match(new RegExp(`data-${n}="([^"]*)"`)) || [, ""])[1]);
    const dd = (label) => decode(((a.match(new RegExp(`<dt>${label}：</dt>\\s*<dd>([\\s\\S]*?)</dd>`)) || [, ""])[1]).replace(/<[^>]+>/g, "").trim());
    const id = attr("id");
    if (!id) continue;
    const period = z2h(dd("募集期間"));
    const ds = [...period.matchAll(/(20\d\d)年(\d+)月(\d+)日/g)].map((m) => toISO(+m[1], +m[2], +m[3]));
    const startOnly = /～\s*$/.test(period) || (ds.length === 1 && /^\s*20/.test(period) && !/～\s*20/.test(period));
    out.push({
      id: "jnet-" + id,
      rawTitle: attr("title"),
      tags: attr("category"),
      region: attr("region"),
      org: dd("実施機関"),
      start: ds.length === 2 || startOnly ? ds[0] : null,
      end: ds.length === 2 ? ds[1] : !startOnly && ds.length === 1 ? ds[0] : null,
      url: `https://j-net21.smrj.go.jp/snavi/articles/${id}`,
    });
  }
  const last = +((html.match(/page=(\d+)[^"]*navitype=is-control\+nav-last/) || [, 1])[1]);
  return { items: out, last };
}

// 記事ページから上限額と概要を拾う
async function readArticle(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: UA });
    const t = decode((await r.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
    const i = t.indexOf("実施機関からのお知らせ");
    const body = i >= 0 ? t.slice(i + 11, i + 1600) : "";
    const end = body.search(/詳細情報を見る|お気に入り登録|関連する支援情報/);
    const main = (end > 0 ? body.slice(0, end) : body).trim();
    return { cap: parseCap(main), summary: main.slice(0, 160) };
  } catch { return { cap: null, summary: "" }; }
}

// 47都道府県の「募集中」を総ざらいする
async function backfill(store, now) {
  let added = 0, details = 0;
  for (let p = 1; p <= 47; p++) {
    const code = String(p).padStart(2, "0");
    for (let page = 1, last = 1; page <= last && page <= 10; page++) {
      const q = `?search_exec=1&category=2&prefecture%5B%5D=${code}&period=1&displaycount=30&page=${page}`;
      let html;
      try {
        const r = await fetch(SEARCH + q, { signal: AbortSignal.timeout(30000), headers: UA });
        html = await r.text();
      } catch (e) { console.log(`[J-Net21] ${code} 取得失敗 ${e.message}`); break; }
      const res = parseResults(html);
      last = res.last;
      for (const it of res.items) {
        if (store[it.id]) { if (it.end) store[it.id].end = it.end; if (it.start) store[it.id].start = it.start; continue; }
        const title = cleanTitle(it.rawTitle);
        const cat = classify(`${title} ${it.org}`, it.tags);
        if (!cat) continue;
        const extra = details < 150 ? await readArticle(it.url) : { cap: null, summary: "" };
        details++;
        const text = `${title} ${it.org} ${extra.summary}`;
        store[it.id] = {
          id: it.id, title,
          institution: it.org + (/商工会議所/.test(text) && !/商工会議所/.test(it.org) ? "（商工会議所経由）" : /商工会/.test(text) && !/商工会/.test(it.org) ? "（商工会経由）" : ""),
          area: it.region, cap: extra.cap, start: it.start, end: it.end, url: it.url,
          keyword: "J-Net21", source: "jnet", cat, tags: it.tags, summary: extra.summary, firstSeen: now.toISOString(),
        };
        added++;
        await sleep(300);
      }
      await sleep(800);
    }
  }
  console.log(`[J-Net21] 都道府県別の総ざらい 新規${added}件`);
}

async function refreshJnet(storeFile) {
  let store = {};
  try { store = JSON.parse(fs.readFileSync(storeFile, "utf8")); } catch {}
  const now = new Date();
  const meta = store._meta || {};
  delete store._meta;
  if (!meta.lastBackfill || (now - new Date(meta.lastBackfill)) / 36e5 > BACKFILL_EVERY_H) {
    try { await backfill(store, now); meta.lastBackfill = now.toISOString(); } catch (e) { console.log("[J-Net21] 総ざらい失敗", e.message); }
  }
  const res = await fetch(RSS, { signal: AbortSignal.timeout(30000), headers: { "user-agent": "sauna-subsidy-board/1.0" } });
  if (!res.ok) throw new Error(`J-Net21 HTTP ${res.status}`);
  const xml = await res.text();
  let added = 0;
  for (const [, body] of xml.matchAll(/<item[^>]*>([\s\S]*?)<\/item>/g)) {
    const title = decode(pick(body, "title"));
    const link = pick(body, "link");
    const desc = decode(pick(body, "description"));
    const pref = pick(body, "rdf:label");
    const id = "jnet-" + (link.match(/articles\/(\d+)/) || [, link])[1];
    if (!title || store[id]) continue;
    const text = `${title} ${desc}`;
    const cat = classify(text);
    if (!cat) continue;
    const org = (title.match(/^【(.+?)】/) || [, pref])[1];
    store[id] = {
      id,
      title: cleanTitle(title),
      institution: org + (/商工会議所/.test(text) ? "（商工会議所経由）" : /商工会/.test(text) ? "（商工会経由）" : ""),
      area: pref || "",
      cap: parseCap(desc),
      start: null,
      end: parseDeadline(desc, now),
      url: link,
      keyword: "J-Net21",
      source: "jnet",
      cat,
      summary: desc.slice(0, 160),
      firstSeen: now.toISOString(),
    };
    added++;
  }
  // 保存済みのものにも最新の除外条件と見出し整形をかけ直す
  for (const [id, x] of Object.entries(store)) {
    x.title = cleanTitle(x.title);
    const c = classify(`${x.title} ${x.institution || ""}`, `${x.tags || ""} ${x.summary || ""}`);
    if (!c) delete store[id]; else x.cat = c;
  }
  // 締切を過ぎたもの、締切不明で古くなったものを削除
  const today = now.toISOString().slice(0, 10);
  for (const [id, x] of Object.entries(store)) {
    const tooOld = !x.end && (now - new Date(x.firstSeen)) / 864e5 > KEEP_NO_DEADLINE_DAYS;
    if ((x.end && x.end < today) || tooOld) delete store[id];
  }
  fs.writeFileSync(storeFile, JSON.stringify({ _meta: meta, ...store }, null, 1));
  console.log(`[J-Net21] 新規${added}件 / 保存中${Object.keys(store).length}件`);
  return Object.values(store);
}

module.exports = { refreshJnet, parseDeadline, parseCap, classify, parseResults };
