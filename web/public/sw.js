const SHELL_CACHE = "tt-tactics-web-shell-v3"
const CORE_SHELL_URLS = [
  "./",
  "./index.html",
  "./favicon.svg",
  "./icon-v4.svg",
  "./apple-touch-icon-180-v4.png",
  "./icon-192-v4.png",
  "./icon-512-v4.png",
  "./icon-maskable-512-v4.png",
  "./manifest.webmanifest",
  "./manifest.webmanifest?v=4",
]
const PRECACHE_ASSETS = [/*__TT_WEB_PRECACHE_ASSETS__*/]

self.addEventListener("install", (event) => {
  const urls = Array.from(new Set([...CORE_SHELL_URLS, ...PRECACHE_ASSETS]))
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          urls.map((url) =>
            fetch(new Request(url, { cache: "reload" }))
              .then((response) => {
                if (isCacheableResponse(response)) return cache.put(url, response)
                return null
              })
              .catch(() => null),
          ),
        ),
      )
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("tt-tactics-web-shell-") && key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

function isCacheableResponse(response) {
  if (!response || response.status !== 200 || response.type !== "basic") return false
  const cacheControl = (response.headers.get("Cache-Control") || "").toLowerCase()
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) return false
  return true
}

self.addEventListener("fetch", (event) => {
  const { request } = event
  if (request.method !== "GET") return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // Security boundary: NEVER intercept or cache any /api/* or /admin* request.
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCacheableResponse(response)) {
            const copy = response.clone()
            caches.open(SHELL_CACHE).then((cache) => cache.put("./index.html", copy)).catch(() => {})
          }
          return response
        })
        .catch(() =>
          caches
            .match("./index.html", { ignoreSearch: true })
            .then((cached) => cached || caches.match("./", { ignoreSearch: true })),
        ),
    )
    return
  }

  const isStaticAsset =
    url.pathname.includes("/web-assets/") ||
    url.pathname.endsWith(".svg") ||
    url.pathname.endsWith(".png") ||
    url.pathname.endsWith(".webmanifest") ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".css")

  if (!isStaticAsset) return

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached
      return fetch(request).then((response) => {
        if (isCacheableResponse(response)) {
          const copy = response.clone()
          caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
        }
        return response
      })
    }),
  )
})
