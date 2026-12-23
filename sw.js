/* 鋼鐵前線 PWA service worker
   策略：
   - 頁面導覽（navigation）一律 network-first：永遠先抓最新版遊戲，
     邀請連結參數（?room=…）與 LINE 的 openExternalBrowser 跳轉都不受快取影響；
     只有離線時才退回快取的 index.html，讓已安裝的遊戲能離線開啟（單人模式）。
   - 同源靜態檔案（圖示、manifest）stale-while-revalidate。
   - 跨源請求（連機伺服器 Socket.IO 等）完全不攔截、不快取。 */
var CACHE_NAME = "steel-frontline-v13";
var PRECACHE = [
  "index.html",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      /* 逐一快取，單一檔案失敗不拖垮整個安裝 */
      return Promise.all(PRECACHE.map(function (url) {
        return cache.add(url).catch(function () { /* 忽略，之後用到再補 */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE_NAME ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  /* 跨源（連機伺服器等）不攔截 */
  if (url.origin !== self.location.origin) return;
  /* service worker 本身永遠走網路，確保能更新 */
  if (url.pathname.slice(-6) === "/sw.js") return;

  if (request.mode === "navigate") {
    /* network-first：先抓最新版；成功就更新離線備份（固定存成 index.html，
       不把邀請參數或 LINE 參數寫進快取鍵）；離線才用備份開啟。 */
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put("index.html", copy);
          }).catch(function () { /* 快取失敗不影響載入 */ });
        }
        return response;
      }).catch(function () {
        return caches.match("index.html", { ignoreSearch: true });
      })
    );
    return;
  }

  /* 同源靜態檔案：先給快取、背景更新 */
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(request, copy);
          }).catch(function () { /* 忽略 */ });
        }
        return response;
      }).catch(function () { return cached; });
      return cached || network;
    })
  );
});
