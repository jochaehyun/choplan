// Cache only this planner's public shell. Account and archive requests go directly to Supabase.
const scope = self.registration.scope;
const prefix = 'quokka-shell:' + scope + ':';
const version = prefix + '5';
const runtime = 'quokka-runtime-d4a4566a7d8f.js';
const shell = new URL('index.html', scope).href;
const assets = [runtime, 'nearby-vendor.js', 'archive-merge.js', 'nearby-sync.js?v=5', 'ggwave-0.4.0.js', 'nearby-audio.js', 'nearby-microphone.js', 'gmarket-sans-light.woff2', 'gmarket-sans-medium.woff2',
  'gmarket-sans-bold.woff2', 'apple-touch-icon.png'].map(path => new URL(path, scope).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(version);
    await cache.addAll([shell, ...assets].map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== version).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function openPlanner(request) {
  const cache = await caches.open(version);
  const saved = await cache.match(shell);
  if (saved && !self.navigator.onLine) return saved;
  const cutoff = new AbortController();
  const timer = saved && setTimeout(() => cutoff.abort(), 3500);
  try {
    const fresh = await fetch(request, { cache: 'no-cache', signal: cutoff.signal });
    if (!fresh.ok) return fresh.status >= 500 && saved ? saved : fresh;
    // Ordinary HTML-only releases still refresh the offline copy. A changed runtime
    // needs its matching worker to finish installation before it replaces this shell.
    if (!new URL(request.url).search && !fresh.redirected && fresh.headers.get('content-type')?.includes('text/html')) {
      const html = await fresh.clone().text();
      if (html.includes("src='./" + runtime + "'") && html.includes('src="./nearby-sync.js?v=5"')) await cache.put(shell, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch (error) {
    if (saved) return saved;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate' && (url.origin + url.pathname === scope || url.origin + url.pathname === shell)) {
    event.respondWith(openPlanner(request));
  } else if (assets.includes(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(version);
      const hit = await cache.match(request.url);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok) await cache.put(request.url, response.clone()).catch(() => {});
      return response;
    })());
  }
});
