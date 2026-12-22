// Cache only the guest interface. Movie data stays in the browser library.
const cacheName = 'afterglow-shell-v1'
const files = ['./', 'style.css', 'dusk.webp', 'app.js', 'invite.js', 'sync.js', 'transfer.js','paths.js','peer.js','diagnostics.js', 'downloads.js', 'movie-worker.js', 'shelf.js']
const assets = new Set(files.map(file => new URL(file, self.registration.scope).href))
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  url.hash = ''
  if (event.request.method !== 'GET' || !assets.has(url.href)) return
  event.respondWith((async () => {
    const cache = await caches.open(cacheName)
    try {
      const response = await fetch(event.request, { signal: AbortSignal.timeout(4500) })
      if (response.ok) {
        await cache.put(url.href, response.clone()).catch(() => {})
        return response
      }
      return await cache.match(url.href) || response
    } catch {
      return cache.match(url.href)
    }
  })())
})
