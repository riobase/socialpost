const CACHE = "socialmediaposts-static-v6";
const FILES = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;

  // Bypass the browser's HTTP cache. The service-worker cache is already
  // managed explicitly below; HTTP-cache hits can otherwise keep an old
  // index.html running after a successful GitHub Pages deployment.
  const freshRequest = new Request(request, { cache: "reload" });
  event.respondWith(fetch(freshRequest).then(response => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(request, copy));
    }
    return response;
  }).catch(() => caches.match(request).then(response => response || caches.match("./index.html"))));
});