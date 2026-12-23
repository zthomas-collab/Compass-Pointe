/*
 * Keeps the hand-out counter usable without a connection. Registered by src/components/counter.tsx for /dashboard/.
 *
 *  - The counter tells this worker to keep its page once it is running ("keep"): the page, its scripts and styles are
 *    stored together, so a half-loaded version is never kept.
 *  - Pages come from the network first. The kept copy is used when there is no answer.
 *  - Checkouts are never handled here: the counter queues them itself (src/lib/offline-queue.ts).
 *
 * The cache holds staff-only stock data, so it is deleted when nobody is signed in (src/components/sign-out.tsx).
 */
const CACHE = "counter-v1"; // must match COUNTER_CACHE in src/lib/offline-queue.ts
const KEPT = { cacheName: CACHE, ignoreVary: true }; // Next.js varies on router headers a reload does not send
const COUNTER = /^\/dashboard\/orgs\/[^/]+\/counter$/;
const CATALOG = /^\/api\/orgs\/[^/]+\/inventory\/catalog$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
  if (e.data?.type === "keep") e.waitUntil(keep(e.data.url, e.data.assets).catch(() => {}));
  if (e.data?.type === "forget") {
    signedOut++;
    e.waitUntil(caches.delete(CACHE));
  }
});

/** Counts sign-outs, so a page asked for before one is not stored after it. */
let signedOut = 0;

// shortcut: files of earlier versions stay until sign-out; prune here if a device ever keeps many versions.
async function keep(url, assets) {
  const page = new URL(url, self.location.origin);
  if (page.origin !== self.location.origin || !COUNTER.test(page.pathname)) return;
  page.hash = "";
  const before = signedOut;
  const res = await fetch(page.href, { credentials: "same-origin" });
  if (!res.ok || res.redirected) return;
  const html = await res.clone().text();
  const inPage = html.match(/\/_next\/static\/[^"'\\\s)<>]+/g) ?? [];
  if (signedOut !== before) return;
  const cache = await caches.open(CACHE); // once deleted, writes through this handle are never seen again
  const files = [...new Set([...inPage, ...assets].map((a) => new URL(a, page).href))]
    .filter((a) => a.startsWith(`${self.location.origin}/_next/static/`) || a.startsWith(`${self.location.origin}/brand/`));
  await Promise.all(files.map(async (f) => { if (!(await cache.match(f, KEPT))) await cache.add(f); }));
  await cache.put(page.href, res);
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (e.request.mode === "navigate") e.respondWith(page(e.request));
  else if (url.pathname.startsWith("/_next/static/")) e.respondWith(caches.match(e.request, KEPT).then((r) => r ?? fetch(e.request)));
  else if (url.pathname.startsWith("/brand/")) e.respondWith(fetch(e.request).catch(async () => (await caches.match(e.request, KEPT)) ?? Response.error()));
  else if (CATALOG.test(url.pathname)) e.respondWith(catalog(e.request));
});

/** The network's answer, or null when there is none within a few seconds or the server is down. */
async function answer(request) {
  const res = await Promise.race([fetch(request).catch(() => null), new Promise((done) => setTimeout(done, 6000, null))]);
  return res && (res.status < 500 || res.type === "opaqueredirect") ? res : null;
}

async function page(request) {
  const kept = await caches.match(request.url.split("#")[0], KEPT);
  if (kept) return (await answer(request)) ?? kept;
  return fetch(request).catch(offlinePage);
}

async function catalog(request) {
  const cache = await caches.open(CACHE);
  const res = await answer(request);
  if (res?.ok) await cache.put(request, res.clone());
  if (res) return res;
  const kept = await cache.match(request, KEPT);
  if (!kept) return Response.error();
  // Marked, so the counter knows this is the last known stock and not a live answer.
  return new Response(await kept.text(), { headers: { "Content-Type": "application/json", "X-Offline-Copy": "1" } });
}

async function offlinePage() {
  const cache = await caches.open(CACHE);
  const links = [];
  for (const r of await cache.keys()) {
    const url = new URL(r.url);
    if (!COUNTER.test(url.pathname)) continue;
    const html = await (await cache.match(r)).text();
    const name = html.match(/<h1[^>]*>([^<]+)<\/h1>\s*<span[^>]*>([^<]+)<\/span>/); // already escaped by the page
    links.push(`<li><a href="${(url.pathname + url.search).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">Open the counter${name ? `: ${name[1]}, ${name[2]}` : ""}</a></li>`);
  }
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>You're offline</title>
<style>body{font:1rem/1.5 system-ui,sans-serif;margin:0 auto;max-width:36rem;padding:1.5rem 1rem;color:#222;background:#fff}h1{font-size:1.5rem}ul{list-style:none;padding:0}a{display:block;padding:.75rem 0;color:#1d4ed8}</style></head>
<body><h1>You're offline</h1>${links.length
      ? `<p>This page needs a connection. The counter still works, and sends what you hand out once you're back online.</p><ul>${links.join("")}</ul>`
      : "<p>This page needs a connection. Try again when you're back online.</p>"}</body></html>`,
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
