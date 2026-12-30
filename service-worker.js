const CACHE_NAME = "derm-estetika-pos-9f325b87dadc";
const APP_ASSETS = [
  "./",
  "./index.html",
  "./app.js?v=a1d317385f15",
  "./firebase.js",
  "./patients.js",
  "./inventory.js",
  "./inventory-usage.mjs",
  "./inventory-log.mjs",
  "./history.js",
  "./catalog-migration.mjs",
  "./catalog-data.mjs",
  "./money-utils.mjs",
  "./derm-estetika-pos.css?v=4818ebf6c1b6",
  "./manifest.webmanifest",
  "./assets/derm-estetika-logo.jpg"
];
const FIREBASE_MODULES = "https://www.gstatic.com/firebasejs/12.7.0/";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => Promise.all(
      cacheNames
        .filter((cacheName) => cacheName.startsWith("derm-estetika-pos-") && cacheName !== CACHE_NAME)
        .map((cacheName) => caches.delete(cacheName))
    ))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const requestUrl = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  const isAppAsset = requestUrl.origin === self.location.origin;
  const isFirebaseModule = requestUrl.origin === "https://www.gstatic.com"
    && requestUrl.href.startsWith(FIREBASE_MODULES);
  if (!isAppAsset && !isFirebaseModule) return;

  if (isAppAsset) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response.ok) {
          const cachedResponse = response.clone();
          event.waitUntil(caches.open(CACHE_NAME)
            .then((cache) => cache.put(event.request, cachedResponse))
            .catch((error) => console.error("Could not update the app cache.", error)));
        }
        return response;
      }).catch(() => caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        if (event.request.mode === "navigate") return caches.match("./index.html");
        return Response.error();
      }))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then((response) => {
        if (response.ok || response.type === "opaque") {
          return caches.open(CACHE_NAME)
            .then((cache) => cache.put(event.request, response.clone()))
            .then(() => response);
        }
        return response;
      });
    })
  );
});
