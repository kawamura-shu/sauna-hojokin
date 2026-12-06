// GitHub Actions から1時間ごとに実行し、data/live.json と data/watch.json を更新する
const fs = require("fs");
const path = require("path");
process.env.WATCH_FILE = path.join(__dirname, "data", "watch.json");
process.env.JNET_FILE = path.join(__dirname, "data", "jnet-store.json");
const { refreshLive, runWatch, getLive } = require("./server.js");

(async () => {
  fs.mkdirSync(path.join(__dirname, "data"), { recursive: true });
  await refreshLive();
  const live = getLive();
  if (!live.items.length && live.errors.length) {
    console.error("jGrants から取得できませんでした。前回のデータを残します:", live.errors);
  } else {
    fs.writeFileSync(path.join(__dirname, "data", "live.json"), JSON.stringify(live, null, 1));
  }
  await runWatch();
  console.log("更新完了", new Date().toISOString());
})();
