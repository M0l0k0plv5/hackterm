// Offline cache for the app shell. Bump VERSION whenever the list of files changes.
const VERSION = 'hackterm-v11';
const FILES = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/app.js', 'js/shell.js', 'js/vfs.js', 'js/commands.js', 'js/awk.js', 'js/game.js', 'js/world.js', 'js/more.js', 'js/tips.js',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

// Loads all files, past the browser's HTTP cache, or fails as a whole:
// modules of different versions don't work together.
async function fetchAll() {
  const all = await Promise.all(FILES.map(f => fetch(new Request(f, { cache: 'no-cache' }))));
  if (!all.every(res => res.ok)) throw new Error('incomplete');
  // Read completely before anything is stored.
  await Promise.all(all.map(res => res.clone().arrayBuffer()));
  return all;
}
async function store(all) {
  const cache = await caches.open(VERSION);
  await Promise.all(all.map((res, i) => cache.put(FILES[i], res)));
}

self.addEventListener('install', e => {
  e.waitUntil(fetchAll().then(store).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  // Other apps on the same origin have caches too: only remove our own old ones.
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('hackterm-') && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Background update on every start. It waits until the starting page has loaded its modules,
// so the page never gets old and new files mixed. The new version shows up on the next start.
async function update() {
  try {
    const all = await fetchAll();
    await new Promise(r => setTimeout(r, 3000));
    if (await caches.has(VERSION)) await store(all);
  } catch { /* offline or incomplete: keep the current version */ }
}

// Cache first: the app starts instantly even on a bad connection.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === 'navigate') e.waitUntil(update());
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    try {
      return await fetch(req);
    } catch {
      // Offline and not cached: navigations fall back to the app itself.
      return (req.mode === 'navigate' && await cache.match('index.html')) || Response.error();
    }
  })());
});
