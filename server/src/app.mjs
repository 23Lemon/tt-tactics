import { Hono } from "hono"

function applyBaseHeaders(c) {
  c.header("Cache-Control", "no-store")
  c.header("X-Content-Type-Options", "nosniff")
}

export function createApp() {
  const app = new Hono()

  app.get("/api/health", (c) => {
    applyBaseHeaders(c)
    return c.json({ status: "ok" }, 200)
  })

  app.notFound((c) => {
    applyBaseHeaders(c)
    return c.json({ error: "Not Found" }, 404)
  })

  app.onError((_error, c) => {
    applyBaseHeaders(c)
    return c.json({ error: "Internal Server Error" }, 500)
  })

  return app
}
