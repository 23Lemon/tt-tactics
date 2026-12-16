const SHELL_CACHE = "tt-tactics-web-shell-v1"
const CORE_SHELL_URLS = ["./", "./index.html", "./favicon.svg", "./manifest.webmanifest"]

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(CORE_SHELL_URLS))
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

  // Security boundary: NEVER intercept or cache any /api/* request.
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return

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
        .catch(() => caches.match("./index.html").then((cached) => cached || caches.match("./"))),
    )
    return
  }

  const isStaticAsset =
    url.pathname.includes("/web-assets/") ||
    url.pathname.endsWith(".svg") ||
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
