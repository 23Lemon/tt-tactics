import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
}

export function startWebPreviewServer({
  host = "127.0.0.1",
  port = 18798,
  apiOrigin = "http://127.0.0.1:3001",
  distDir = fileURLToPath(new URL("./dist/", import.meta.url)),
} = {}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("Preview server host must be a loopback address.")
  }
  const normalizedApi = apiOrigin.replace(/\/+$/, "")
  const parsedApi = new URL(normalizedApi)
  if (!LOOPBACK_HOSTS.has(parsedApi.hostname) && parsedApi.hostname !== "[::1]") {
    throw new Error("Preview server only proxies /api to a loopback origin.")
  }
  const resolvedDist = path.resolve(distDir)

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${host}:${port}`)

    if (reqUrl.pathname === "/api" || reqUrl.pathname.startsWith("/api/")) {
      const proxyReq = http.request(
        {
          hostname: parsedApi.hostname.replace(/^\[|\]$/g, ""),
          port: parsedApi.port || 80,
          path: `${reqUrl.pathname}${reqUrl.search}`,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
          proxyRes.pipe(res)
        },
      )
      proxyReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          })
          res.end(JSON.stringify({ error: "无法连接本地后端服务。" }))
        }
      })
      req.pipe(proxyReq)
      return
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Cache-Control": "no-store" })
      res.end("Method Not Allowed")
      return
    }

    let safePath = decodeURIComponent(reqUrl.pathname)
    const isAdminRoute = safePath === "/admin" || safePath.startsWith("/admin/")
    if (safePath.startsWith("/admin/")) {
      res.writeHead(308, {
        Location: "/admin",
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      })
      res.end()
      return
    }
    if (safePath === "/") safePath = "/index.html"
    const filePath = path.resolve(resolvedDist, `.${safePath}`)
    if (!filePath.startsWith(resolvedDist + path.sep) && filePath !== resolvedDist) {
      res.writeHead(403)
      res.end("Forbidden")
      return
    }

    const target = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
      ? filePath
      : path.join(resolvedDist, "index.html")
    if (!fs.existsSync(target)) {
      res.writeHead(404)
      res.end("Build web/dist first via npm run build:web")
      return
    }

    const ext = path.extname(target).toLowerCase()
    const headers = isAdminRoute
      ? {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store, no-cache, must-revalidate",
          Pragma: "no-cache",
          Expires: "0",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "X-Robots-Tag": "noindex, nofollow, noarchive",
        }
      : {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control":
            target.endsWith("sw.js") ||
            target.endsWith("index.html") ||
            target.endsWith("build-meta.json") ||
            target.endsWith("manifest.webmanifest")
              ? "no-cache"
              : "public, max-age=3600",
        }
    res.writeHead(200, headers)
    if (req.method === "HEAD") {
      res.end()
      return
    }
    fs.createReadStream(target).pipe(res)
  })

  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      const address = server.address()
      const listenPort = typeof address === "object" && address ? address.port : port
      const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
      resolve({
        server,
        host,
        port: listenPort,
        origin: `http://${displayHost}:${listenPort}`,
        close: () => new Promise((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      })
    })
  })
}

const isDirectEntry =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]

if (isDirectEntry) {
  const args = process.argv.slice(2)
  const value = (name) => {
    const index = args.indexOf(name)
    return index < 0 ? undefined : args[index + 1]
  }
  const running = await startWebPreviewServer({
    host: value("--host") || process.env.WEB_HOST || "127.0.0.1",
    port: Number(value("--port") || process.env.WEB_PORT || 18798),
    apiOrigin: value("--api-origin") || process.env.API_ORIGIN || "http://127.0.0.1:3001",
  })
  console.log(`Web preview listening on ${running.origin}`)
  const shutdown = async () => {
    await running.close()
    process.exit(0)
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
