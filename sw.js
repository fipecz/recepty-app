/* sw.js – service worker mobilní aplikace Recepty: aplikace funguje i bez připojení.
 * Ukládá jen soubory aplikace (ne recepty – ty jsou v IndexedDB, viz store.js). Požadavky na Google se necachují.
 * Při změně kterékoli souboru aplikace zvyš VERSION – telefon pak nabídne „Načíst“ novou verzi. */
const VERSION = "rm-2026-12-03-a";
const SHELL = ["./", "index.html", "app.css", "app.js", "recipe.js", "store.js", "config.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png"];
const DEV = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(self.location.hostname);
const shellPaths = new Set(SHELL.map(p => new URL(p, self.registration.scope).pathname));

self.addEventListener("install", e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL))));
self.addEventListener("activate", e => e.waitUntil((async () => {
  for(const k of await caches.keys()) if(k.startsWith("rm-") && k !== VERSION) await caches.delete(k);   // jen staré verze aplikace
  await self.clients.claim();
})()));
self.addEventListener("message", e => { if(e.data === "skipWaiting") self.skipWaiting(); });
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if(req.method !== "GET" || url.origin !== self.location.origin || !shellPaths.has(url.pathname)) return;   // Disk, Google, data → síť
  if(DEV){ e.respondWith(fetch(req).catch(() => caches.match(req, {ignoreSearch: true}))); return; }      // vývoj: vždy nejnovější
  e.respondWith(caches.match(req, {ignoreSearch: true}).then(r => r || fetch(req)));
});
