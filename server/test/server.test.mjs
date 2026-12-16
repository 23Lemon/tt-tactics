import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createApp } from "../src/app.mjs"
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_DB_PATH,
  DEFAULT_HOST,
  DEFAULT_PORT,
  resolveServerConfig,
} from "../src/config.mjs"
import { startServer } from "../src/index.mjs"

test("resolveServerConfig defaults to loopback 127.0.0.1 and validates host, port, and db settings", () => {
  assert.deepEqual(resolveServerConfig({}), {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    dbPath: DEFAULT_DB_PATH,
    busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
  })
  assert.deepEqual(
    resolveServerConfig({
      HOST: "localhost",
      PORT: "0",
      DB_PATH: "./data/custom.sqlite",
      DB_BUSY_TIMEOUT_MS: "2500",
    }),
    {
      host: "localhost",
      port: 0,
      dbPath: path.resolve("./data/custom.sqlite"),
      busyTimeoutMs: 2500,
    },
  )
  assert.deepEqual(resolveServerConfig({ HOST: "::1", PORT: "3100" }), {
    host: "::1",
    port: 3100,
    dbPath: DEFAULT_DB_PATH,
    busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
  })

  assert.throws(() => resolveServerConfig({ HOST: "0.0.0.0" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ HOST: "192.168.1.10" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ PORT: "70000" }), /integer between 0 and 65535/i)
  assert.throws(() => resolveServerConfig({ PORT: "abc" }), /integer between 0 and 65535/i)
  assert.throws(() => resolveServerConfig({ DB_PATH: ":memory:" }), /file path/i)
  assert.throws(() => resolveServerConfig({ DB_BUSY_TIMEOUT_MS: "50" }), /busy timeout/i)
})

test("GET /api/health returns minimal payload with no-store header", async () => {
  const app = createApp()
  const response = await app.request("/api/health")

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.deepEqual(await response.json(), { status: "ok" })
})

test("default app denies all business routes with 401 and ignores spoofed headers", async () => {
  const app = createApp()
  const spoofedHeaders = {
    "x-user-id": "spoofed-user",
    "x-test-user": "spoofed-user",
    "x-owner": "spoofed-user",
    authorization: "Bearer spoofed-token",
    "content-type": "application/json",
  }

  const businessRequests = [
    ["GET", "/api/routines"],
    ["POST", "/api/routines"],
    ["PUT", "/api/routines"],
    ["PATCH", "/api/routines"],
    ["DELETE", "/api/routines"],
    ["POST", "/api/routines/import"],
    ["GET", "/api/preferences"],
    ["PUT", "/api/preferences"],
  ]

  for (const [method, routePath] of businessRequests) {
    const response = await app.request(routePath, {
      method,
      headers: spoofedHeaders,
      ...(method === "GET" ? {} : { body: "{}" }),
    })
    assert.equal(response.status, 401, `${method} ${routePath} should deny unauthenticated access`)
    assert.equal(response.headers.get("cache-control"), "private, no-store")
    assert.equal(response.headers.get("x-content-type-options"), "nosniff")
    const payload = await response.json()
    assert.equal(typeof payload.error, "string")
    assert.equal(payload.items, undefined)
    assert.equal(payload.account, undefined)
  }
})

test("unknown and unimplemented routes return 404 without leaking details", async () => {
  const app = createApp()
  const requests = [
    ["GET", "/"],
    ["POST", "/api/health"],
    ["POST", "/api/auth/sign-in"],
    ["GET", "/api/admin/overview"],
    ["GET", "/api/routines/unknown"],
    ["GET", "/api/does-not-exist"],
  ]

  for (const [method, routePath] of requests) {
    const response = await app.request(routePath, { method })
    assert.equal(response.status, 404, `${method} ${routePath} should return 404`)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), { error: "Not Found" })
  }
})

test("startServer listens on loopback, serves /api/health, denies business routes, and returns 404 on unknown paths", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-server-http-"))
  const dbPath = path.join(tempDir, "runtime.sqlite")
  const running = await startServer({ host: "127.0.0.1", port: 0, dbPath })
  try {
    assert.equal(running.host, "127.0.0.1")
    assert.ok(Number.isInteger(running.port) && running.port > 0)

    const healthRes = await fetch(`http://127.0.0.1:${running.port}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { status: "ok" })

    const deniedRes = await fetch(`http://127.0.0.1:${running.port}/api/routines`, {
      headers: { "x-user-id": "spoofed-user" },
    })
    assert.equal(deniedRes.status, 401)
    assert.equal(deniedRes.headers.get("cache-control"), "private, no-store")

    const missingRes = await fetch(`http://127.0.0.1:${running.port}/api/does-not-exist`)
    assert.equal(missingRes.status, 404)
    assert.deepEqual(await missingRes.json(), { error: "Not Found" })
  } finally {
    await running.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
