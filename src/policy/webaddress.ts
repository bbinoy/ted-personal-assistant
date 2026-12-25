// Opening a web page is free, in every run. The floor is only
// about where the address POINTS: http or https, no credentials, no port, a named public host (no IP address, localhost, local or rebinding name), so a
// fetch is not sent to an obviously private name. It is name-based only: WebFetch is the SDK's own fetcher, so this check cannot see what a public name
// resolves to or where a redirect leads. What the address carries is not checked: the run is told to keep private data out of it, and the audit has the whole
// address. (The tool modules make a public page free with this check: src/modules/builtin.ts, files/module.ts.)
const LOCAL_HOST = /(^|\.)(localhost|local|internal|lan|home|corp|test|invalid|example|localdomain|intranet|private|arpa|box)$/i;
// Public names that resolve to a private or loopback address anyway (127.0.0.1.nip.io, 192-168-1-5.sslip.io, localtest.me), so a
// "named public host" can still point inside this machine's network.
export const REBINDING_HOST = /(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|traefik\.me)$|(^|[.-])\d{1,3}([.-])\d{1,3}\2\d{1,3}\2\d{1,3}($|[.-])/i;
export function isPublicWebAddress(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/\.+$/, ""); // (a trailing dot is the same name: "localhost." is localhost)
  return (
    (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !u.port &&
    host.includes(".") && !LOCAL_HOST.test(host) && !REBINDING_HOST.test(host) && !/^[\d.]+$/.test(host) && !host.includes(":") && !host.startsWith("[")
  );
}
