import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { createServer } from "vite"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const args = process.argv.slice(2)
const value = (name) => {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}

const host = value("--host") || process.env.WEB_HOST || "127.0.0.1"
if (!LOOPBACK_HOSTS.has(host)) {
  throw new Error("web/dev.mjs only allows loopback hosts (127.0.0.1, ::1, localhost).")
}

const port = Number(value("--port") || process.env.WEB_PORT || 18797)
const apiOrigin = (value("--api-origin") || process.env.API_ORIGIN || "http://127.0.0.1:3001").replace(/\/+$/, "")
const parsedApi = new URL(apiOrigin)
if (!LOOPBACK_HOSTS.has(parsedApi.hostname) && parsedApi.hostname !== "[::1]") {
  throw new Error("web/dev.mjs only proxies /api to a local loopback backend origin.")
}

const adminHeadersPlugin = {
  name: "tt-admin-private-headers",
  configureServer(devServer) {
    devServer.middlewares.use((req, res, next) => {
      const pathname = (req.url || "/").split("?")[0]
      if (pathname.startsWith("/admin/")) {
        res.statusCode = 308
        res.setHeader("Location", "/admin")
        res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate")
        res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive")
        res.end()
        return
      }
      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate")
        res.setHeader("Pragma", "no-cache")
        res.setHeader("Expires", "0")
        res.setHeader("X-Frame-Options", "DENY")
        res.setHeader("Referrer-Policy", "no-referrer")
        res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive")
      }
      next()
    })
  },
}

const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("./", import.meta.url)),
  publicDir: fileURLToPath(new URL("./public/", import.meta.url)),
  plugins: [react(), adminHeadersPlugin],
  server: {
    host,
    port,
    strictPort: true,
    fs: {
      allow: [fileURLToPath(new URL("../", import.meta.url))],
    },
    proxy: {
      "/api": {
        target: apiOrigin,
        changeOrigin: false,
      },
    },
  },
})

await server.listen()
server.printUrls()
