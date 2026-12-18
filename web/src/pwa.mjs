export function registerWebServiceWorker({
  nav = globalThis.navigator,
  loc = globalThis.location,
  enabled = true,
} = {}) {
  if (!enabled || !nav?.serviceWorker || !loc) return Promise.resolve(null)
  if (loc.pathname === "/admin" || String(loc.pathname ?? "").startsWith("/admin/")) {
    return Promise.resolve(null)
  }
  const isLocalLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(loc.hostname)
  if (loc.protocol !== "https:" && !isLocalLoopback) return Promise.resolve(null)
  return nav.serviceWorker
    .register("./sw.js", { scope: "./", updateViaCache: "none" })
    .then((registration) => {
      registration?.update?.().catch?.(() => {})
      return registration
    })
    .catch(() => null)
}
