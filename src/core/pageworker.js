// The service worker of ONE link (its scope), so the page opens while Ted is away or slow: a GET of one of the page's own addresses goes to the network first and the answer is kept in this browser; when the network
// fails, or has not answered in 4 seconds, the kept copy is shown (and a late answer still replaces it). A 401 (the PIN is due) or 404 (the link was replaced) is shown and DELETES what was kept: such a
// device keeps nothing to read. A POST is never touched (the page's outbox, pageoutbox.js, keeps what was done).
const B = new URL(self.registration.scope).pathname, C = NAME + ':' + B, FILES = KEEP.map(x => B + x), shut = s => s === 401 || s === 404;
const net = async req => {
  const res = await fetch(req);
  try {
    if (shut(res.status)) await caches.delete(C);
    else if (res.ok && res.type === 'basic') await (await caches.open(C)).put(at(req.url || new URL(req, location.origin)), res.clone());
  } catch (e) { /* no room: it works, but does not open while Ted is away */ }
  return res;
};
const at = url => new URL(url).pathname.replace(/\/$/, ''); // (an app installed long ago opens the address with a slash)
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(net(B).catch(() => {})); });
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || !FILES.includes(at(u))) return;
  const live = net(r);
  e.waitUntil(live.catch(() => {}));
  e.respondWith(caches.open(C).then(c => c.match(at(u))).then(old => old ? Promise.race([live, new Promise(ok => setTimeout(() => ok(old), 4000))]).then(res => res.ok || shut(res.status) ? res : old, () => old) : live));
});
