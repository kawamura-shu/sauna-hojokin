// J-Net21（中小機構）の「支援情報 新着RSS」から、市町村・都道府県・商工会などの補助金を取り込む
// RSSには新着しか載らないため、取り込んだものを保存して蓄積し、締切を過ぎたら削除する
const fs = require("fs");

const RSS = process.env.JNET_RSS || "https://j-net21.smrj.go.jp/snavi/support/support.xml";
const KEEP_NO_DEADLINE_DAYS = 90; // 締切が書かれていないものを残す日数

// サウナ提案に関係する事業者向けのものだけ残す
const RELATED = [
  [/サウナ|浴場|銭湯|温泉/, "サウナ専用"],
  [/旅館|ホテル|宿泊|民泊|観光|インバウンド|集客施設/, "観光・宿泊"],
  [/設備|省力化|店舗|改装|改修|リフォーム|創業|起業|新事業|新分野|販路|空き店舗|開業|事業拡大|生産性|DX|機械|商工会|商工会議所/, "設備・販路"],
];
const EXCLUDE = /住宅|住まい|結婚|出産|子育て|農業|農産|漁業|林業|畜産|奨学|家庭|個人向け|市民向け|医療|介護|障害|融資|利子補給|保証料|セミナー|研修|資格|雇用|採用|人材|保健|衛生施設|精神|米価|物価高騰対策|燃料|電気代|国庫補助金/;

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

function classify(text) {
  if (EXCLUDE.test(text) && !/サウナ|浴場|温泉|旅館|宿泊|観光/.test(text)) return null;
  for (const [re, cat] of RELATED) if (re.test(text)) return cat;
  return null;
}

const cleanTitle = (t) => t.replace(/^【.+?】\s*補助金・助成金\s*[：:]\s*/, "").replace(/^「|」$/g, "").trim();

async function refreshJnet(storeFile) {
  let store = {};
  try { store = JSON.parse(fs.readFileSync(storeFile, "utf8")); } catch {}
  const now = new Date();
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
      institution: org + (/商工会議所/.test(text) ? "（商工会議所）" : /商工会/.test(text) ? "（商工会）" : ""),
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
    if (!classify(`${x.title} ${x.summary || ""}`)) delete store[id];
  }
  // 締切を過ぎたもの、締切不明で古くなったものを削除
  const today = now.toISOString().slice(0, 10);
  for (const [id, x] of Object.entries(store)) {
    const tooOld = !x.end && (now - new Date(x.firstSeen)) / 864e5 > KEEP_NO_DEADLINE_DAYS;
    if ((x.end && x.end < today) || tooOld) delete store[id];
  }
  fs.writeFileSync(storeFile, JSON.stringify(store, null, 1));
  console.log(`[J-Net21] 新規${added}件 / 保存中${Object.keys(store).length}件`);
  return Object.values(store);
}

module.exports = { refreshJnet, parseDeadline, parseCap, classify };
