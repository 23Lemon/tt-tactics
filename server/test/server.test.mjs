import assert from "node:assert/strict"
import test from "node:test"
import { createApp } from "../src/app.mjs"
import { DEFAULT_HOST, DEFAULT_PORT, resolveServerConfig } from "../src/config.mjs"
import { startServer } from "../src/index.mjs"

test("resolveServerConfig defaults to loopback 127.0.0.1 and rejects non-loopback hosts", () => {
  assert.deepEqual(resolveServerConfig({}), { host: DEFAULT_HOST, port: DEFAULT_PORT })
  assert.deepEqual(resolveServerConfig({ HOST: "localhost", PORT: "0" }), { host: "localhost", port: 0 })
  assert.deepEqual(resolveServerConfig({ HOST: "::1", PORT: "3100" }), { host: "::1", port: 3100 })

  assert.throws(() => resolveServerConfig({ HOST: "0.0.0.0" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ HOST: "192.168.1.10" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ PORT: "70000" }), /integer between 0 and 65535/i)
  assert.throws(() => resolveServerConfig({ PORT: "abc" }), /integer between 0 and 65535/i)
})

test("GET /api/health returns minimal payload with no-store header", async () => {
  const app = createApp()
  const response = await app.request("/api/health")

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.deepEqual(await response.json(), { status: "ok" })
})

test("unknown and unimplemented business routes return 404 without leaking details", async () => {
  const app = createApp()
  const requests = [
    ["GET", "/"],
    ["POST", "/api/health"],
    ["GET", "/api/routines"],
    ["POST", "/api/routines"],
    ["GET", "/api/preferences"],
    ["POST", "/api/auth/sign-in"],
    ["GET", "/api/admin/overview"],
    ["GET", "/api/does-not-exist"],
  ]

  for (const [method, path] of requests) {
    const response = await app.request(path, { method })
    assert.equal(response.status, 404, `${method} ${path} should return 404`)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), { error: "Not Found" })
  }
})

test("startServer listens on loopback and serves /api/health and 404 over real HTTP", async () => {
  const running = await startServer({ host: "127.0.0.1", port: 0 })
  try {
    assert.equal(running.host, "127.0.0.1")
    assert.ok(Number.isInteger(running.port) && running.port > 0)

    const healthRes = await fetch(`http://127.0.0.1:${running.port}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { status: "ok" })

    const missingRes = await fetch(`http://127.0.0.1:${running.port}/api/routines`)
    assert.equal(missingRes.status, 404)
    assert.deepEqual(await missingRes.json(), { error: "Not Found" })
  } finally {
    await running.close()
  }
})
