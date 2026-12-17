import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createApp } from "../src/app.mjs"
import {
  DEFAULT_ADMIN_SESSION_TTL_SECONDS,
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
  DEFAULT_DB_PATH,
  DEFAULT_DELETION_GRACE_SECONDS,
  DEFAULT_EMAIL_VERIFICATION_TTL_SECONDS,
  DEFAULT_HOST,
  DEFAULT_PASSWORD_RESET_TTL_SECONDS,
  DEFAULT_PORT,
  DEFAULT_REVOCATION_LEDGER_PATH,
  DEFAULT_SESSION_EXPIRES_IN_SECONDS,
  DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  DEFAULT_TRASH_RETENTION_SECONDS,
  resolveAuthConfig,
  resolveServerConfig,
} from "../src/config.mjs"
import { startServer } from "../src/index.mjs"

const VALID_TEST_SECRET = "9f4b6e2a1c8d7f0e3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c5d7e9f"

test("resolveServerConfig defaults to loopback 127.0.0.1 and validates host, port, and db settings", () => {
  assert.deepEqual(resolveServerConfig({}), {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    dbPath: DEFAULT_DB_PATH,
    busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
    revocationLedgerPath: DEFAULT_REVOCATION_LEDGER_PATH,
    trashRetentionSeconds: DEFAULT_TRASH_RETENTION_SECONDS,
    accountDeletionGraceSeconds: DEFAULT_DELETION_GRACE_SECONDS,
    cleanupIntervalMs: DEFAULT_CLEANUP_INTERVAL_MS,
    backupStatusPath: null,
    backupDir: null,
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
      revocationLedgerPath: path.resolve("./data/custom.revocations.sqlite"),
      trashRetentionSeconds: DEFAULT_TRASH_RETENTION_SECONDS,
      accountDeletionGraceSeconds: DEFAULT_DELETION_GRACE_SECONDS,
      cleanupIntervalMs: DEFAULT_CLEANUP_INTERVAL_MS,
      backupStatusPath: null,
      backupDir: null,
    },
  )
  assert.deepEqual(resolveServerConfig({ HOST: "::1", PORT: "3100" }), {
    host: "::1",
    port: 3100,
    dbPath: DEFAULT_DB_PATH,
    busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
    revocationLedgerPath: DEFAULT_REVOCATION_LEDGER_PATH,
    trashRetentionSeconds: DEFAULT_TRASH_RETENTION_SECONDS,
    accountDeletionGraceSeconds: DEFAULT_DELETION_GRACE_SECONDS,
    cleanupIntervalMs: DEFAULT_CLEANUP_INTERVAL_MS,
    backupStatusPath: null,
    backupDir: null,
  })

  assert.throws(() => resolveServerConfig({ HOST: "0.0.0.0" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ HOST: "192.168.1.10" }), /loopback/i)
  assert.throws(() => resolveServerConfig({ PORT: "70000" }), /integer between 0 and 65535/i)
  assert.throws(() => resolveServerConfig({ PORT: "abc" }), /integer between 0 and 65535/i)
  assert.throws(() => resolveServerConfig({ DB_PATH: ":memory:" }), /file path/i)
  assert.throws(() => resolveServerConfig({ DB_BUSY_TIMEOUT_MS: "50" }), /busy timeout/i)
  assert.throws(() => resolveServerConfig({ REVOCATION_LEDGER_PATH: ":memory:" }), /persistent file path/i)
  assert.throws(
    () => resolveServerConfig({ DB_PATH: "./data/same.sqlite", REVOCATION_LEDGER_PATH: "./data/same.sqlite" }),
    /independent/i,
  )
})

test("resolveAuthConfig has no hardcoded secret default, refuses production and non-loopback origins", () => {
  const unconfigured = resolveAuthConfig({})
  assert.equal(unconfigured.enabled, false)
  assert.equal(unconfigured.secret, null)
  assert.equal(unconfigured.appOrigin, null)

  const configured = resolveAuthConfig(
    {
      AUTH_SECRET: VALID_TEST_SECRET,
      ADMIN_USER_IDS: " admin-1 , admin-2 , admin-1 ",
    },
    { host: "127.0.0.1", port: 3001 },
  )
  assert.equal(configured.enabled, true)
  assert.equal(configured.appOrigin, "http://127.0.0.1:3001")
  assert.equal(configured.registrationMode, "invite-only")
  assert.deepEqual(Array.from(configured.adminUserIds), ["admin-1", "admin-2"])
  assert.equal(configured.sessionExpiresInSeconds, DEFAULT_SESSION_EXPIRES_IN_SECONDS)
  assert.equal(configured.sessionUpdateAgeSeconds, DEFAULT_SESSION_UPDATE_AGE_SECONDS)
  assert.equal(configured.passwordResetTtlSeconds, DEFAULT_PASSWORD_RESET_TTL_SECONDS)
  assert.equal(configured.emailVerificationTtlSeconds, DEFAULT_EMAIL_VERIFICATION_TTL_SECONDS)
  assert.equal(configured.adminSessionTtlSeconds, DEFAULT_ADMIN_SESSION_TTL_SECONDS)

  assert.throws(() => resolveAuthConfig({ AUTH_SECRET: "short-secret" }), /at least 32/i)
  assert.throws(
    () => resolveAuthConfig({ AUTH_SECRET: "better-auth-secret-12345678901234567890" }),
    /weak or placeholder/i,
  )
  assert.throws(() => resolveAuthConfig({ AUTH_SECRET: "a".repeat(40) }), /weak or placeholder/i)
  assert.throws(
    () => resolveAuthConfig({ AUTH_SECRET: VALID_TEST_SECRET, NODE_ENV: "production" }),
    /production/i,
  )
  assert.throws(
    () =>
      resolveAuthConfig({
        AUTH_SECRET: VALID_TEST_SECRET,
        APP_ORIGIN: "https://tactics.example.com",
      }),
    /loopback/i,
  )
  assert.throws(
    () =>
      resolveAuthConfig({
        AUTH_SECRET: VALID_TEST_SECRET,
        ADMIN_SESSION_TTL_SECONDS: "7200",
      }),
    /ADMIN_SESSION_TTL_SECONDS/i,
  )
})

test("GET /api/health returns minimal payload with no-store header", async () => {
  const app = createApp()
  const response = await app.request("/api/health")

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.deepEqual(await response.json(), { status: "ok" })
})

test("default unconfigured app denies business routes with 401 and auth/admin routes with 503", async () => {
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

  const unconfiguredAuthRoutes = [
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/sign-up/email"],
    ["GET", "/api/auth/get-session"],
    ["GET", "/api/admin/session"],
    ["POST", "/api/admin/mfa/setup"],
    ["GET", "/api/admin/overview"],
    ["GET", "/api/admin/users"],
    ["GET", "/api/admin/invites"],
    ["GET", "/api/admin/settings"],
  ]

  for (const [method, routePath] of unconfiguredAuthRoutes) {
    const response = await app.request(routePath, {
      method,
      headers: spoofedHeaders,
      ...(method === "GET" ? {} : { body: "{}" }),
    })
    assert.equal(response.status, 503, `${method} ${routePath} should default-deny when unconfigured`)
    if (routePath.startsWith("/api/admin/")) {
      assert.equal(response.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
      assert.equal(response.headers.get("x-frame-options"), "DENY")
    } else {
      assert.equal(response.headers.get("cache-control"), "private, no-store")
    }
  }
})

test("unknown and unimplemented routes return 404 without leaking details", async () => {
  const app = createApp()
  const requests = [
    ["GET", "/"],
    ["POST", "/api/health"],
    ["GET", "/api/admin/impersonate"],
    ["GET", "/api/admin/users/fake-id/routines"],
    ["GET", "/api/mock-mail"],
    ["GET", "/api/routines/unknown"],
    ["GET", "/api/does-not-exist"],
  ]

  for (const [method, routePath] of requests) {
    const response = await app.request(routePath, { method })
    assert.equal(response.status, 404, `${method} ${routePath} should return 404`)
    if (routePath.startsWith("/api/admin/")) {
      assert.equal(response.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    } else {
      assert.equal(response.headers.get("cache-control"), "no-store")
    }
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

test("startServer fails closed BEFORE binding when independent revocation ledger is missing or corrupted", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-server-ledger-gate-"))
  const dbPath = path.join(tempDir, "runtime.sqlite")
  const missingLedgerPath = path.join(tempDir, "missing-ledger.sqlite")
  const corruptLedgerPath = path.join(tempDir, "corrupt-ledger.sqlite")
  fs.writeFileSync(corruptLedgerPath, "corrupted-revocation-ledger-payload")
  const secret = "b6-test-strong-secret-0123456789abcdef0123456789"
  try {
    await assert.rejects(
      () =>
        startServer({
          host: "127.0.0.1",
          port: 0,
          dbPath,
          authSecret: secret,
          revocationLedgerPath: missingLedgerPath,
          requireExistingRevocationLedger: true,
        }),
      (err) => err?.code === "LEDGER_MISSING",
    )

    await assert.rejects(
      () =>
        startServer({
          host: "127.0.0.1",
          port: 0,
          dbPath,
          authSecret: secret,
          revocationLedgerPath: corruptLedgerPath,
          requireExistingRevocationLedger: true,
        }),
      (err) => err?.code === "LEDGER_CORRUPTED",
    )
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
