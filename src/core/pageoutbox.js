(o) => {
  // The outbox of a conversation's web page (pageapp.ts puts this function into the page's own script): what a person does is kept in localStorage first, with the moment it was done, and leaves only when the
  // server has it. So it works while Ted is away, counts for its own time, and is never lost or (the server knows the moment) done twice. Oldest first, one at a time.
  //   base, key        the link's path, and the localStorage key
  //   token            a page that needs one (the one it came with): <base>/token is asked first, for `request`
  //   request(a,token) [path, fetch options] of one entry
  //   sent(a,reply)    the server has it, and said so in JSON (a page that has this keeps an entry until such a reply came);  refused(a,status)  it can never be done, and is dropped
  //   state(away)      after each round: could the server not be reached?
  //   freed()          nothing is held any more
  //   wake()           instead of `flush` when the page is back (shown, online, or every 30 seconds with something waiting)
  const REFUSED = [400, 409, 410, 413];
  let mem, round = null, held = 0, timer; // (held: the `at` of an entry that can still be undone: it waits, always the last one)
  // (mem: what the browser would not keep, no storage or full; it lasts as long as the page)
  const list = () => { if (mem) return mem; try { return JSON.parse(localStorage.getItem(o.key) || '[]'); } catch (e) { return []; } };
  const keep = v => { try { localStorage.setItem(o.key, JSON.stringify(v)); mem = undefined; } catch (e) { mem = v; } };
  const drop = at => keep(list().filter(a => a.at !== at));
  const free = () => { clearTimeout(timer); held = 0; if (o.freed) o.freed(); };
  /** Puts in what was done; `hold`: so long (ms) it is not sent, unless something else is done or the page is left. */
  const add = (a, hold) => {
    free();
    const l = list();
    a.at = Math.max(Date.now(), ...l.map(x => x.at + 1));
    keep([...l, a]);
    if (hold) { held = a.at; timer = setTimeout(() => { free(); flush(); }, hold); }
    return a;
  };
  const hit = (path, init) => fetch(o.base + path, { cache: 'no-store', credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined, ...init });
  /** The link was replaced (404) or the PIN is due (401): nothing kept is shown any more, and the server's page says what to do. What waits here stays, for after the PIN. */
  const shut = async status => {
    if (status !== 401 && status !== 404) return false;
    try { for (const k of await caches.keys()) if (k.endsWith(':' + o.base)) await caches.delete(k); } catch (e) {}
    location.reload();
    return true;
  };
  const deliver = async () => {
    try {
      let token;
      for (let a; (a = list()[0]) && a.at !== held;) {
        if (o.token && token === undefined) {
          const t = await hit('/token');
          if (await shut(t.status)) return false;
          if (!t.ok) throw t;
          token = await t.text();
        }
        const r = await hit(...o.request(a, token));
        if (await shut(r.status)) return false;
        const ok = r.ok || r.type === 'opaqueredirect';
        if (!ok && !REFUSED.includes(r.status)) throw r;
        const reply = ok && o.sent ? await r.json() : undefined;
        drop(a.at);
        if (!ok) o.refused(a, r.status); else if (o.sent) o.sent(a, reply);
      }
      o.state(false);
      return true;
    } catch (e) { o.state(true); return false; }
  };
  /** Sends what waits. False: something could not be sent. */
  const flush = () => round || (round = deliver().finally(() => { round = null; }));
  const wake = () => { if (document.hidden) return; if (o.wake) o.wake(); else if (list().length) flush(); };
  addEventListener('online', wake);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !held) return wake();
    // Left while something is held: a beacon outlives the page. It stays queued too, for when the beacon fails (the server never does one twice), and goes alone: it must not overtake what was done before it.
    const [a] = list();
    if (a && a.at === held) { const [path, init] = o.request(a, o.token); navigator.sendBeacon(o.base + path, init.body); }
    free();
    flush();
  });
  setInterval(wake, 30000);
  if (navigator.serviceWorker) navigator.serviceWorker.register(o.base + '/sw.js', { scope: o.base }).catch(() => {}); // (no worker: the page works, but does not open while Ted is away)
  return { list, add, drop, free, flush, hit, shut, held: () => held, busy: () => !!round };
}
