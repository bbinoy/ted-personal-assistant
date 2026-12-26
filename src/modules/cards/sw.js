// The practice page's service worker: it keeps the page itself, so the page opens while Ted cannot be reached (the page keeps the deck and the answers, page.html). Network first: with Ted there, always the live page.
const PAGE = self.registration.scope;
const CACHE = 'cards:' + new URL(PAGE).pathname;

async function page() {
  const cache = await caches.open(CACHE);
  let res;
  try {
    res = await fetch(PAGE, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (res.ok) { await cache.put(PAGE, res.clone()); return res; }
  } catch (e) { /* not reachable: the kept page */ }
  return (await cache.match(PAGE)) || res || Response.error(); // (a revoked link's 404 too: the kept page then asks for the deck, says so and cleans up)
}

self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(page()); });
self.addEventListener('fetch', e => { if (e.request.mode === 'navigate') e.respondWith(page()); });
