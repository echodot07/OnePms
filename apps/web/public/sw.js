// OnePMS installable app. Keeps the app's own files so it opens fast.
// Hotel data (/api) is never stored on the device and always comes live from the server.
const CACHE = "onepms-shell-v4";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Hotel data (/api) and public hotel pages (/h/) are never kept.
  if (req.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/h/")) return;
  // Pages: always the newest from the server; the saved copy only when offline.
  if (req.mode === "navigate") {
    // Each page is kept under its own address ("/" is the website for visitors and the app for staff).
    e.respondWith(fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(url.pathname, copy)); } return res; })
      .catch(() => caches.match(url.pathname).then((r) => r || caches.match("/login")).then((r) => r || new Response("OnePMS is offline. Check the internet connection.", { status: 503, headers: { "content-type": "text/plain" } }))));
    return;
  }
  // Built files have a unique name per version, so a saved copy is always right.
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; })));
  }
});
