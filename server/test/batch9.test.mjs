import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import {
  DEFAULT_RESEND_DAILY_LIMIT,
  DEFAULT_RESEND_MONTHLY_LIMIT,
  isProductionHttpsOrigin,
  resolveAuthConfig,
  resolveMailConfig,
  resolveRuntimeMode,
  resolveServerConfig,
} from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { renderAuthEmail } from "../src/email-templates.mjs"
import { createResendMailer, MailDeliveryError } from "../src/resend-mailer.mjs"
import { runClosedE2EVerification } from "../scripts/closed-e2e-verify.mjs"

const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname)
const PROD_ORIGIN = "https://tactics.example.com"
const PROD_HOST = "tactics.example.com"
const STRONG_SECRET = "9f4b6e2a1c8d7f0e3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c5d7e9f"
const FAKE_RESEND_KEY = "re_mock_9876543210abcdef1234567890"
const PROD_FROM = "TT-Tactics <noreply@tactics.example.com>"

function makeProdEnv(overrides = {}) {
  return {
    NODE_ENV: "production",
    APP_RUNTIME_MODE: "production",
    ENABLE_PRODUCTION_RUNTIME: "true",
    HOST: "127.0.0.1",
    PORT: "3001",
    APP_ORIGIN: PROD_ORIGIN,
    AUTH_SECRET: STRONG_SECRET,
    AUTH_REGISTRATION_MODE: "open",
    REVOCATION_LEDGER_PATH: "/tmp/prod-revocations.sqlite",
    DB_PATH: "/tmp/prod-main.sqlite",
    MAIL_PROVIDER: "resend",
    MAIL_FROM: PROD_FROM,
    RESEND_API_KEY: FAKE_RESEND_KEY,
    ...overrides,
  }
}

function makeCookieJar() {
  const cookies = new Map()
  return {
    capture(res) {
      const list =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie")].filter(Boolean)
      for (const raw of list) {
        const pair = raw.split(";")[0]
        const idx = pair.indexOf("=")
        if (idx === -1) continue
        const name = pair.slice(0, idx).trim()
        const value = pair.slice(idx + 1).trim()
        if (!value || /max-age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, value)
      }
      return list
    },
    get(name) {
      return cookies.get(name) ?? ""
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
  }
}

function dumpAllSqliteText(sqlite) {
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name)
  return tables.map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t}"`).all())).join("\n")
}

test("runtime modes (development / closed-test / production) fail closed by default and enforce strict production gates", () => {
  // Default development mode
  assert.equal(resolveRuntimeMode({}), "development")
  assert.equal(resolveRuntimeMode({ APP_RUNTIME_MODE: "closed-test" }), "closed-test")

  // Half-configured production flags MUST all fail closed
  assert.throws(() => resolveRuntimeMode({ NODE_ENV: "production" }), /production/i)
  assert.throws(() => resolveRuntimeMode({ APP_RUNTIME_MODE: "production" }), /production/i)
  assert.throws(() => resolveRuntimeMode({ ENABLE_PRODUCTION_RUNTIME: "true" }), /production/i)
  assert.throws(
    () => resolveRuntimeMode({ NODE_ENV: "production", APP_RUNTIME_MODE: "production" }),
    /ENABLE_PRODUCTION_RUNTIME=true/i,
  )
  assert.throws(
    () => resolveRuntimeMode({ NODE_ENV: "development", APP_RUNTIME_MODE: "production", ENABLE_PRODUCTION_RUNTIME: "true" }),
    /production/i,
  )
  assert.throws(
    () => resolveRuntimeMode({ NODE_ENV: "production", APP_RUNTIME_MODE: "closed-test" }),
    /production/i,
  )

  // Valid explicit production runtime
  assert.equal(resolveRuntimeMode(makeProdEnv()), "production")

  // Production host MUST remain loopback
  assert.throws(() => resolveServerConfig(makeProdEnv({ HOST: "0.0.0.0" })), /loopback/i)

  // Production rejects missing/weak secret, loopback/HTTP/IP/placeholder origin, mock mail, sandbox resend.dev, missing ledger
  assert.throws(() => resolveAuthConfig(makeProdEnv({ AUTH_SECRET: "" })), /AUTH_SECRET/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ AUTH_SECRET: "abcd".repeat(10) })), /high entropy/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ AUTH_SECRET: "placeholder-secret-12345678901234567890" })), /placeholder/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "" })), /APP_ORIGIN/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "http://tactics.example.com" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "https://127.0.0.1:8443" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "https://203.0.113.10" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "https://your-domain.example" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "https://app.local" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ APP_ORIGIN: "https://tactics.example.com/sub" })), /https:\/\//i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ REVOCATION_LEDGER_PATH: "" })), /REVOCATION_LEDGER_PATH/i)
  assert.throws(
    () => resolveAuthConfig(makeProdEnv({ REVOCATION_LEDGER_PATH: "/tmp/prod-main.sqlite" })),
    /independent/i,
  )
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_PROVIDER: "mock" })), /forbids mock/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ RESEND_API_KEY: "re_placeholder_123456789" })), /RESEND_API_KEY/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ RESEND_API_KEY: "invalid_key_12345678901234" })), /RESEND_API_KEY/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_FROM: "onboarding@resend.dev" })), /resend\.dev/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_FROM: "noreply@app.local" })), /official domain/i)
  assert.throws(
    () => resolveAuthConfig(makeProdEnv({ RESEND_API_BASE_URL: "http://127.0.0.1:9999" })),
    /api\.resend\.com/i,
  )
  assert.throws(() => resolveAuthConfig(makeProdEnv({ TRUST_PROXY: "all" })), /TRUST_PROXY/i)

  // Valid production config passes with safe defaults
  const prodCfg = resolveAuthConfig(makeProdEnv())
  assert.equal(prodCfg.enabled, true)
  assert.equal(prodCfg.runtimeMode, "production")
  assert.equal(prodCfg.strictHostCheck, true)
  assert.equal(prodCfg.trustProxy, "loopback")
  assert.equal(prodCfg.appOrigin, PROD_ORIGIN)
  assert.equal(prodCfg.mail.provider, "resend")
  assert.equal(prodCfg.mail.dailyLimit, DEFAULT_RESEND_DAILY_LIMIT)
  assert.equal(prodCfg.mail.monthlyLimit, DEFAULT_RESEND_MONTHLY_LIMIT)

  // Closed-test allows loopback http + mock mail, rejects public https
  const closedCfg = resolveAuthConfig({
    APP_RUNTIME_MODE: "closed-test",
    AUTH_SECRET: STRONG_SECRET,
    APP_ORIGIN: "http://127.0.0.1:18799",
  })
  assert.equal(closedCfg.runtimeMode, "closed-test")
  assert.equal(closedCfg.mail.provider, "mock")
  assert.equal(closedCfg.trustProxy, "none")
  assert.throws(
    () =>
      resolveAuthConfig({
        APP_RUNTIME_MODE: "closed-test",
        AUTH_SECRET: STRONG_SECRET,
        APP_ORIGIN: PROD_ORIGIN,
      }),
    /loopback/i,
  )
  assert.equal(isProductionHttpsOrigin(PROD_ORIGIN), true)
  assert.equal(isProductionHttpsOrigin("http://127.0.0.1:3001"), false)
})

test("incremental migration 0004 upgrades an existing Batch 7 (0000-0003) database cleanly without data loss", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-mig0004-"))
  const dbPath = path.join(dir, "legacy-b7.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const rawDb = new Database(dbPath)
  try {
    rawDb.pragma("journal_mode = WAL")
    rawDb.exec("CREATE TABLE `__drizzle_migrations` (`id` SERIAL PRIMARY KEY, `hash` text NOT NULL, `created_at` numeric)")
    const tags = [
      ["0000_initial_sync.sql", 1765857600000],
      ["0001_auth_and_security.sql", 1765861200000],
      ["0002_trash_and_account_deletion.sql", 1765864800000],
      ["0003_admin_panel_and_metrics.sql", 1765868400000],
    ]
    for (const [fileName, ts] of tags) {
      const sqlText = fs.readFileSync(new URL(`../drizzle/${fileName}`, import.meta.url), "utf8")
      for (const stmt of sqlText.split("--> statement-breakpoint")) {
        const trimmed = stmt.trim()
        if (trimmed) rawDb.exec(trimmed)
      }
      rawDb.prepare("INSERT INTO `__drizzle_migrations` (`hash`, `created_at`) VALUES (?, ?)").run(`seed-${fileName}`, ts)
    }
    rawDb
      .prepare("INSERT INTO `site_settings` (`key`, `value`, `updated_at`, `updated_by`) VALUES (?, ?, ?, ?)")
      .run("registration_mode", "invite-only", 1765868400000, "admin-seed")
  } finally {
    rawDb.close()
  }

  const upgraded = openDatabase({ dbPath })
  try {
    assert.equal(upgraded.journalMode, "wal")
    upgraded.migrate() // repeatable
    const tables = new Set(
      upgraded.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    )
    assert.equal(tables.has("mail_quota_counters"), true)
    assert.equal(tables.has("mail_delivery_log"), true)
    const preserved = upgraded.sqlite.prepare("SELECT value FROM site_settings WHERE key = 'registration_mode'").get()
    assert.equal(preserved?.value, "invite-only")
  } finally {
    upgraded.close()
  }
})

test("Chinese mobile email templates escape dynamic HTML, configure brand/site URL, and reject unsafe URLs", () => {
  const rendered = renderAuthEmail(
    {
      type: "change-email-confirm",
      to: "user@example.com",
      url: "https://tactics.example.com/api/auth/verify-email?token=abc&callbackURL=https%3A%2F%2Ftactics.example.com%2F",
      meta: {
        newEmail: 'x"<script>alert(1)</script>@example.com',
        ttlSeconds: 1800,
      },
    },
    {
      brandName: '球友<script>战术</script>&"实验室"',
      siteUrl: PROD_ORIGIN,
      expectedOrigin: PROD_ORIGIN,
    },
  )

  assert.match(rendered.html, /<meta name="viewport" content="width=device-width,initial-scale=1"/)
  assert.equal(rendered.html.includes("<script>"), false, "HTML must escape all script tags")
  assert.match(rendered.html, /&lt;script&gt;/)
  assert.match(rendered.html, /https:\/\/tactics\.example\.com/)
  assert.match(rendered.text, /站点地址：https:\/\/tactics\.example\.com/)
  assert.equal(/[\r\n]/.test(rendered.subject), false, "subject must strip CR/LF")

  // Reject unsafe javascript: URL and untrusted cross-origin action URL
  assert.throws(
    () =>
      renderAuthEmail(
        { type: "verify-email", to: "u@example.com", url: "javascript:alert(1)" },
        { expectedOrigin: PROD_ORIGIN },
      ),
    /untrusted action URL/i,
  )
  assert.throws(
    () =>
      renderAuthEmail(
        { type: "verify-email", to: "u@example.com", url: "https://evil.example.net/steal" },
        { expectedOrigin: PROD_ORIGIN },
      ),
    /untrusted action URL/i,
  )
})

test("Resend free-tier mailer: retries transient 5xx/429/timeout with identical Idempotency-Key, deduplicates sent, recovers failed, persists daily/monthly quotas, and leaks nothing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-resend-"))
  const dbPath = path.join(dir, "resend.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  let currentNow = Date.UTC(2026, 11, 18, 10, 0, 0)
  const now = () => currentNow
  const sleepCalls = []
  const sleep = async (ms) => {
    sleepCalls.push(ms)
    currentNow += ms
  }

  const mailConfig = resolveMailConfig(
    {
      MAIL_PROVIDER: "resend",
      MAIL_FROM: PROD_FROM,
      RESEND_API_KEY: FAKE_RESEND_KEY,
      MAIL_DAILY_LIMIT: "3",
      MAIL_MONTHLY_LIMIT: "4",
      MAIL_TIMEOUT_MS: "2000",
      MAIL_MAX_RETRIES: "2",
    },
    { runtimeMode: "production", appOrigin: PROD_ORIGIN },
  )

  let dbHandle = openDatabase({ dbPath })
  const events = []
  const fetchCalls = []
  let script = []

  const fetchImpl = async (url, init) => {
    fetchCalls.push({
      url,
      headers: init.headers,
      body: JSON.parse(init.body),
    })
    const handler = script.shift()
    if (!handler) throw new Error("Unexpected fetch call")
    return handler(url, init)
  }

  let mailer = createResendMailer({
    db: dbHandle.db,
    secret: STRONG_SECRET,
    mailConfig,
    expectedOrigin: PROD_ORIGIN,
    fetchImpl,
    now,
    sleep,
    onEvent: (ev) => events.push(JSON.stringify(ev)),
    minRequestIntervalMs: 0,
    baseRetryBackoffMs: 10,
  })

  try {
    // 1. Transient 503 + 429 (with Retry-After) -> recovers on 3rd attempt with IDENTICAL Idempotency-Key!
    script.push(
      async () => new Response(JSON.stringify({ message: "server busy" }), { status: 503 }),
      async () =>
        new Response(JSON.stringify({ message: "rate limited" }), {
          status: 429,
          headers: { "Retry-After": "1" },
        }),
      async () => new Response(JSON.stringify({ id: "re_msg_001" }), { status: 200 }),
    )

    const token1 = "verify-secret-token-alpha-12345"
    const res1 = await mailer.send({
      type: "verify-email",
      to: "player1@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=${token1}`,
      token: token1,
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.deduplicated, false)
    assert.equal(res1.id, "re_msg_001")
    assert.equal(fetchCalls.length, 3)
    const idem1 = fetchCalls[0].headers["Idempotency-Key"]
    assert.ok(idem1 && idem1.length >= 32)
    assert.equal(fetchCalls[1].headers["Idempotency-Key"], idem1)
    assert.equal(fetchCalls[2].headers["Idempotency-Key"], idem1)
    assert.equal(fetchCalls[0].headers.Authorization, `Bearer ${FAKE_RESEND_KEY}`)
    assert.equal(mailer.getQuotaStatus().dayUsed, 1)
    assert.equal(mailer.getQuotaStatus().monthUsed, 1)

    // 2. Duplicate send of same logical message is deduplicated locally (zero extra fetch / quota)
    const dup1 = await mailer.send({
      type: "verify-email",
      to: "player1@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=${token1}`,
      token: token1,
    })
    assert.equal(dup1.ok, true)
    assert.equal(dup1.deduplicated, true)
    assert.equal(fetchCalls.length, 3)
    assert.equal(mailer.getQuotaStatus().dayUsed, 1)

    // 3. Exhausted 429 fails cleanly without consuming daily quota & IS recoverable on next attempt!
    const token2 = "reset-secret-token-beta-67890"
    script.push(
      async () => new Response("rate limit", { status: 429, headers: { "Retry-After": "2" } }),
      async () => new Response("rate limit", { status: 429, headers: { "Retry-After": "2" } }),
      async () => new Response("rate limit", { status: 429, headers: { "Retry-After": "2" } }),
    )
    await assert.rejects(
      () =>
        mailer.send({
          type: "reset-password",
          to: "player2@example.com",
          url: `${PROD_ORIGIN}/?resetToken=${token2}`,
          token: token2,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_RATE_LIMITED" && err.httpStatus === 429 && err.retryAfterSeconds === 2,
    )
    assert.equal(mailer.getQuotaStatus().dayUsed, 1, "definitive 429 must release quota reservation")

    // Retry the SAME failed message -> recovers cleanly!
    script.push(async () => new Response(JSON.stringify({ id: "re_msg_002" }), { status: 200 }))
    const recovered2 = await mailer.send({
      type: "reset-password",
      to: "player2@example.com",
      url: `${PROD_ORIGIN}/?resetToken=${token2}`,
      token: token2,
    })
    assert.equal(recovered2.ok, true)
    assert.equal(recovered2.id, "re_msg_002")
    assert.equal(mailer.getQuotaStatus().dayUsed, 2)

    // 4. Non-retryable 401 fails fast on 1 attempt and NEVER leaks RESEND_API_KEY
    script.push(
      async () =>
        new Response(JSON.stringify({ message: `bad api key ${FAKE_RESEND_KEY}` }), { status: 401 }),
    )
    const callsBefore401 = fetchCalls.length
    await assert.rejects(
      () =>
        mailer.send({
          type: "security-alert",
          to: "player3@example.com",
          meta: { event: "new_device_login" },
        }),
      (err) => {
        assert.ok(err instanceof MailDeliveryError)
        assert.equal(err.code, "MAIL_PROVIDER_AUTH_FAILED")
        assert.equal(err.message.includes(FAKE_RESEND_KEY), false)
        return true
      },
    )
    assert.equal(fetchCalls.length, callsBefore401 + 1, "401 must fail fast without retrying")
    assert.equal(mailer.getQuotaStatus().dayUsed, 2)

    // 5. Ambiguous timeout conservatively counts toward quota to stay strictly under free-tier cap
    script.push(
      async (_u, init) => {
        const abortErr = new Error("Aborted")
        abortErr.name = "AbortError"
        throw abortErr
      },
      async () => {
        const abortErr = new Error("Aborted")
        abortErr.name = "AbortError"
        throw abortErr
      },
      async () => {
        const abortErr = new Error("Aborted")
        abortErr.name = "AbortError"
        throw abortErr
      },
    )
    await assert.rejects(
      () =>
        mailer.send({
          type: "verify-email",
          to: "timeout-user@example.com",
          url: `${PROD_ORIGIN}/api/auth/verify-email?token=timeout-tok-1`,
          token: "timeout-tok-1",
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_TIMEOUT",
    )
    assert.equal(mailer.getQuotaStatus().dayUsed, 3, "ambiguous timeout conservatively consumes quota")

    // 6. Close & reopen SQLite DB: daily quota (3/3) MUST persist across restarts and block 4th send!
    dbHandle.close()
    dbHandle = openDatabase({ dbPath })
    mailer = createResendMailer({
      db: dbHandle.db,
      secret: STRONG_SECRET,
      mailConfig,
      expectedOrigin: PROD_ORIGIN,
      fetchImpl,
      now,
      sleep,
      onEvent: (ev) => events.push(JSON.stringify(ev)),
      minRequestIntervalMs: 0,
      baseRetryBackoffMs: 10,
    })
    assert.equal(mailer.getQuotaStatus().dayUsed, 3)

    await assert.rejects(
      () =>
        mailer.send({
          type: "verify-email",
          to: "blocked-daily@example.com",
          url: `${PROD_ORIGIN}/api/auth/verify-email?token=daily-cap-tok`,
          token: "daily-cap-tok",
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_QUOTA_EXCEEDED" && err.httpStatus === 429,
    )

    // 7. Advance to next UTC day: daily resets, monthly (3/4) allows 1 more, then monthly cap blocks!
    currentNow += 24 * 60 * 60 * 1000
    script.push(async () => new Response(JSON.stringify({ id: "re_msg_004" }), { status: 200 }))
    const day2Res = await mailer.send({
      type: "verify-email",
      to: "day2@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=day2-tok-4`,
      token: "day2-tok-4",
    })
    assert.equal(day2Res.ok, true)
    assert.equal(mailer.getQuotaStatus().monthUsed, 4)

    await assert.rejects(
      () =>
        mailer.send({
          type: "verify-email",
          to: "blocked-monthly@example.com",
          url: `${PROD_ORIGIN}/api/auth/verify-email?token=monthly-cap-tok`,
          token: "monthly-cap-tok",
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_QUOTA_EXCEEDED" && err.httpStatus === 503,
    )

    // 8. Zero sensitive leakage in SQLite tables & emitted events
    const dbDump = dumpAllSqliteText(dbHandle.sqlite)
    const eventDump = events.join("\n")
    for (const secretVal of [
      FAKE_RESEND_KEY,
      token1,
      token2,
      "player1@example.com",
      "player2@example.com",
      "day2@example.com",
    ]) {
      assert.equal(dbDump.includes(secretVal), false, `SQLite DB must not contain ${secretVal}`)
      assert.equal(eventDump.includes(secretVal), false, `events must not contain ${secretVal}`)
    }
  } finally {
    dbHandle.close()
  }
})

test("production mode end-to-end: Host/Origin/Proxy anti-spoofing, HTTPS Secure & Admin __Secure- cookies, Resend flows & standalone links", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-prod-e2e-"))
  const dbPath = path.join(dir, "prod.sqlite")
  const ledgerPath = path.join(dir, "prod-ledger.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  let currentNow = Date.UTC(2026, 11, 18, 12, 0, 0)
  const now = () => currentNow
  const dbHandle = openDatabase({ dbPath })
  const sentEmails = []
  let failNextResend = false
  const safeLogs = []

  const mailFetch = async (_url, init) => {
    if (failNextResend) {
      failNextResend = false
      return new Response(JSON.stringify({ message: "rate limited" }), {
        status: 429,
        headers: { "Retry-After": "1" },
      })
    }
    const payload = JSON.parse(init.body)
    sentEmails.push(payload)
    return new Response(JSON.stringify({ id: `re_prod_${sentEmails.length}` }), { status: 200 })
  }

  let authService = null
  try {
    const baseEnv = makeProdEnv({
      DB_PATH: dbPath,
      REVOCATION_LEDGER_PATH: ledgerPath,
      MAIL_MAX_RETRIES: "0",
    })
    const bootCfg = resolveAuthConfig(baseEnv, { host: "127.0.0.1", port: 3001, dbPath })
    authService = createAuthService({
      db: dbHandle.db,
      authConfig: bootCfg,
      mailFetch,
      mailSleep: async () => {},
      rateLimits: {
        signIn: { windowMs: 60_000, max: 3 },
        passwordResetRequest: { windowMs: 60_000, max: 2 },
      },
      now,
      onLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    // Ensure production forbids injecting a mock mailer
    assert.throws(
      () =>
        createAuthService({
          db: dbHandle.db,
          authConfig: bootCfg,
          mailer: { provider: "mock", async send() {} },
          now,
        }),
      /Mock mailer cannot be used in production/i,
    )

    let app = createApp({
      db: dbHandle.db,
      auth: authService,
      now,
      onAuthLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    const prodReq = async (
      pathname,
      {
        method = "GET",
        body,
        jar = null,
        headers = {},
        socketRemote = "127.0.0.1",
        omitOrigin = false,
      } = {},
    ) => {
      const h = new Headers({ Host: PROD_HOST, ...headers })
      if (!omitOrigin && method !== "GET" && method !== "HEAD" && !h.has("Origin")) {
        h.set("Origin", PROD_ORIGIN)
      }
      if (jar?.header()) h.set("Cookie", jar.header())
      if (body !== undefined) h.set("Content-Type", "application/json")
      const res = await app.request(
        `http://127.0.0.1:3001${pathname}`,
        {
          method,
          headers: h,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
        { incoming: { socket: { remoteAddress: socketRemote } } },
      )
      const setCookies = jar ? jar.capture(res) : []
      const text = await res.text()
      let json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }
      return { status: res.status, json, text, headers: res.headers, setCookies }
    }

    // 1. Health check works for BOTH loopback Docker healthcheck Host AND official domain Host
    assert.equal((await prodReq("/api/health", { headers: { Host: "127.0.0.1:3001" } })).status, 200)
    assert.equal((await prodReq("/api/health", { headers: { Host: PROD_HOST } })).status, 200)
    assert.equal((await prodReq("/api/health", { headers: { Host: "evil.example.net" } })).status, 400)

    // 2. Host & X-Forwarded-Host hygiene on non-health routes
    assert.equal((await prodReq("/api/routines", { headers: { Host: "evil.example.net" } })).status, 400)
    assert.equal(
      (await prodReq("/api/routines", { headers: { "X-Forwarded-Host": "evil.example.net" } })).status,
      400,
    )

    // 3. Open redirect rejection
    const badRedirect = await prodReq("/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "nobody@example.com", redirectTo: "https://evil.example.net/phish" },
    })
    assert.equal(badRedirect.status, 400)
    assert.equal(badRedirect.json.code, "INVALID_REDIRECT_URL")

    // 4. Sign-up via Resend -> capture actionable verification URL from email HTML/text -> browser-nav click redirects cleanly!
    const reg = await prodReq("/api/auth/sign-up/email", {
      method: "POST",
      body: { name: "生产测试用户", email: "prod-user@example.com", password: "ProdUser!1234" },
    })
    assert.equal(reg.status, 200)
    const userId = reg.json.user.id
    assert.equal(sentEmails.length, 1)
    assert.match(sentEmails[0].html, /验证我的邮箱/)
    const verifyUrlMatch = sentEmails[0].text.match(/https:\/\/tactics\.example\.com\/api\/auth\/verify-email\?[^\s]+/)
    assert.ok(verifyUrlMatch, "verify-email link must point to exact official HTTPS origin")

    // External email click (Sec-Fetch-Site: cross-site + Accept: text/html) succeeds and redirects to standalone landing!
    const verifyParsed = new URL(verifyUrlMatch[0])
    const verifyRes = await prodReq(`${verifyParsed.pathname}${verifyParsed.search}`, {
      headers: {
        Accept: "text/html",
        "Sec-Fetch-Site": "cross-site",
      },
    })
    assert.equal(verifyRes.status, 302)
    assert.equal(verifyRes.headers.get("location"), `${PROD_ORIGIN}/?authAction=verify-email&status=success`)

    // Replaying used verify link as browser navigation redirects to friendly error state (never raw JSON dump)
    const replayVerify = await prodReq(`${verifyParsed.pathname}${verifyParsed.search}`, {
      headers: { Accept: "text/html" },
    })
    assert.equal(replayVerify.status, 302)
    assert.match(replayVerify.headers.get("location") ?? "", /authAction=verify-email&status=error&code=TOKEN_ALREADY_USED/)

    // 5. Resend 429 during send-verification-email returns sanitized 429 + Retry-After (recoverable, no leak)
    failNextResend = true
    const resendRateLimited = await prodReq("/api/auth/send-verification-email", {
      method: "POST",
      body: { email: "prod-user@example.com" },
    })
    // Verified users may skip send or if unverified would trigger mail; test on a fresh unverified signup instead:
    failNextResend = true
    const reg2 = await prodReq("/api/auth/sign-up/email", {
      method: "POST",
      body: { name: "限频恢复用户", email: "retry-user@example.com", password: "RetryUser!1234" },
    })
    assert.equal(reg2.status, 429)
    assert.equal(reg2.json.code, "MAIL_RATE_LIMITED")
    assert.equal(reg2.text.includes(FAKE_RESEND_KEY), false)
    // Now recover via resend verification email!
    const recoverResend = await prodReq("/api/auth/send-verification-email", {
      method: "POST",
      body: { email: "retry-user@example.com" },
    })
    assert.equal(recoverResend.status, 200)

    // 6. Password reset link opens standalone `/?resetToken=...` directly AND legacy `/api/auth/reset-password/:token` redirects there!
    const resetReq = await prodReq("/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "prod-user@example.com" },
    })
    assert.equal(resetReq.status, 200)
    const resetMail = sentEmails[sentEmails.length - 1]
    const resetUrlMatch = resetMail.text.match(/https:\/\/tactics\.example\.com\/\?resetToken=([^\s]+)/)
    assert.ok(resetUrlMatch, "reset-password link must point directly to standalone /?resetToken=...")
    const resetToken = decodeURIComponent(resetUrlMatch[1])

    const legacyResetRedirect = await prodReq(`/api/auth/reset-password/${encodeURIComponent(resetToken)}`)
    assert.equal(legacyResetRedirect.status, 302)
    assert.equal(legacyResetRedirect.headers.get("location"), `${PROD_ORIGIN}/?resetToken=${encodeURIComponent(resetToken)}`)

    // Complete password reset
    const doReset = await prodReq("/api/auth/reset-password", {
      method: "POST",
      body: { token: resetToken, newPassword: "ProdUserNew!5678" },
    })
    assert.equal(doReset.status, 200)

    // 7. Re-init with userId as ADMIN_USER_IDS to verify HTTPS Secure cookies & __Secure-tt_admin_session!
    authService.close()
    const adminCfg = resolveAuthConfig(
      makeProdEnv({
        DB_PATH: dbPath,
        REVOCATION_LEDGER_PATH: ledgerPath,
        ADMIN_USER_IDS: userId,
        MAIL_MAX_RETRIES: "0",
      }),
      { host: "127.0.0.1", port: 3001, dbPath },
    )
    authService = createAuthService({
      db: dbHandle.db,
      authConfig: adminCfg,
      mailFetch,
      mailSleep: async () => {},
      rateLimits: {
        signIn: { windowMs: 60_000, max: 2 },
      },
      now,
      onLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })
    app = createApp({
      db: dbHandle.db,
      auth: authService,
      now,
      onAuthLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    // 8. Proxy trust & rate-limit anti-spoofing:
    // Client-prepended leftmost X-Forwarded-For CANNOT bypass the rightmost real IP (203.0.113.10)
    const r1 = await prodReq("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.1, 203.0.113.10" },
      body: { email: "nobody-a@example.com", password: "WrongPassword!1" },
    })
    const r2 = await prodReq("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.2, 203.0.113.10" },
      body: { email: "nobody-b@example.com", password: "WrongPassword!1" },
    })
    const r3 = await prodReq("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.3, 203.0.113.10" },
      body: { email: "nobody-c@example.com", password: "WrongPassword!1" },
    })
    assert.notEqual(r1.status, 429)
    assert.notEqual(r2.status, 429)
    assert.equal(r3.status, 429, "spoofing leftmost X-Forwarded-For must NOT bypass rate limit")

    // Distinct real client IP via Caddy's X-Real-IP IS NOT blocked by 203.0.113.10's bucket!
    const adminJar = makeCookieJar()
    const adminLogin = await prodReq("/api/auth/sign-in/email", {
      method: "POST",
      jar: adminJar,
      headers: { "X-Real-IP": "203.0.113.20" },
      body: { email: "prod-user@example.com", password: "ProdUserNew!5678" },
    })
    assert.equal(adminLogin.status, 200)
    const sessionCookieRaw = adminLogin.setCookies.find((c) => c.includes("session_token=")) ?? ""
    assert.match(sessionCookieRaw, /__Secure-better-auth\.session_token=/)
    assert.match(sessionCookieRaw, /Secure/i)
    assert.match(sessionCookieRaw, /HttpOnly/i)
    assert.match(sessionCookieRaw, /SameSite=Lax/i)

    // Browser same-origin GET (no Origin header, Sec-Fetch-Site: same-origin) works; cross-site blocked
    assert.equal(
      (await prodReq("/api/routines", { jar: adminJar, headers: { "Sec-Fetch-Site": "same-origin" } })).status,
      200,
    )
    assert.equal(
      (await prodReq("/api/routines", { jar: adminJar, headers: { "Sec-Fetch-Site": "cross-site" } })).status,
      403,
    )

    // Admin TOTP setup + confirm sets __Secure-tt_admin_session with Secure; HttpOnly; SameSite=Strict; Path=/api/admin
    const setupRes = await prodReq("/api/admin/mfa/setup", {
      method: "POST",
      jar: adminJar,
      body: { currentPassword: "ProdUserNew!5678" },
    })
    assert.equal(setupRes.status, 200)
    const totp = OTPAuth.URI.parse(setupRes.json.otpauthUri)
    const confirmRes = await prodReq("/api/admin/mfa/confirm", {
      method: "POST",
      jar: adminJar,
      body: { totpCode: totp.generate({ timestamp: now() }) },
    })
    assert.equal(confirmRes.status, 200)
    const adminCookieRaw = confirmRes.setCookies.find((c) => c.includes("__Secure-tt_admin_session=")) ?? ""
    assert.ok(adminCookieRaw, "HTTPS mode must set __Secure-tt_admin_session")
    assert.match(adminCookieRaw, /Secure/i)
    assert.match(adminCookieRaw, /HttpOnly/i)
    assert.match(adminCookieRaw, /SameSite=Strict/i)
    assert.match(adminCookieRaw, /Path=\/api\/admin/i)

    // Injecting non-__Secure tt_admin_session cookie in HTTPS mode MUST NOT work!
    const rawAdminToken = adminJar.get("__Secure-tt_admin_session")
    const downgradeAttempt = await prodReq("/api/admin/overview", {
      headers: {
        Cookie: `__Secure-better-auth.session_token=${adminJar.get("__Secure-better-auth.session_token")}; tt_admin_session=${rawAdminToken}`,
      },
    })
    assert.equal(downgradeAttempt.status, 403, "insecure tt_admin_session cookie must be ignored in HTTPS mode")

    // Genuine __Secure-tt_admin_session works with strict security headers
    const okOverview = await prodReq("/api/admin/overview", { jar: adminJar })
    assert.equal(okOverview.status, 200)
    assert.equal(okOverview.headers.get("x-frame-options"), "DENY")
    assert.equal(okOverview.headers.get("referrer-policy"), "no-referrer")
    assert.equal(okOverview.headers.get("cross-origin-resource-policy"), "same-origin")
    assert.equal(okOverview.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'")
    assert.equal(okOverview.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")

    // Change email two-step flow over Resend in production mode
    const changeReq = await prodReq("/api/auth/change-email", {
      method: "POST",
      jar: adminJar,
      body: { currentPassword: "ProdUserNew!5678", newEmail: "prod-new@example.com" },
    })
    assert.equal(changeReq.status, 200)
    const confirmOldMail = sentEmails[sentEmails.length - 1]
    assert.deepEqual(confirmOldMail.to, ["prod-user@example.com"])
    const confirmOldUrl = confirmOldMail.text.match(/https:\/\/tactics\.example\.com\/api\/auth\/verify-email\?[^\s]+/)
    assert.ok(confirmOldUrl)
    const confirmOldParsed = new URL(confirmOldUrl[0])
    const confirmOldRes = await prodReq(`${confirmOldParsed.pathname}${confirmOldParsed.search}`, {
      jar: adminJar,
      headers: { Accept: "text/html" },
    })
    assert.equal(confirmOldRes.status, 302)
    assert.match(confirmOldRes.headers.get("location") ?? "", /authAction=change-email-confirmed/)

    const verifyNewMail = sentEmails[sentEmails.length - 1]
    assert.deepEqual(verifyNewMail.to, ["prod-new@example.com"])
    const verifyNewUrl = verifyNewMail.text.match(/https:\/\/tactics\.example\.com\/api\/auth\/verify-email\?[^\s]+/)
    assert.ok(verifyNewUrl)
    const verifyNewParsed = new URL(verifyNewUrl[0])
    // Even if Resend fails on the trailing security alert, change-email completion MUST STILL succeed!
    failNextResend = true
    const finishChangeRes = await prodReq(`${verifyNewParsed.pathname}${verifyNewParsed.search}`, {
      jar: adminJar,
      headers: { Accept: "text/html" },
    })
    assert.equal(finishChangeRes.status, 302)
    assert.match(finishChangeRes.headers.get("location") ?? "", /authAction=change-email&status=success/)

    // Zero leakage of RESEND_API_KEY in logs or DB
    assert.equal(safeLogs.join("\n").includes(FAKE_RESEND_KEY), false)
    assert.equal(dumpAllSqliteText(dbHandle.sqlite).includes(FAKE_RESEND_KEY), false)
  } finally {
    authService?.close()
    dbHandle.close()
  }
})

test("Batch 9 static atomic release switch script, migrate CLI, closed-e2e script, and deployment governance audit", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-ops-"))
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }))

  // 1. Atomic static frontend release switch & rollback
  const makeFakeDist = (tag) => {
    const d = path.join(tempDir, `src-${tag}`)
    fs.mkdirSync(path.join(d, "web-assets"), { recursive: true })
    fs.writeFileSync(path.join(d, "index.html"), `<html><body>${tag}</body></html>`)
    fs.writeFileSync(path.join(d, "sw.js"), `// ${tag}`)
    fs.writeFileSync(path.join(d, "build-meta.json"), JSON.stringify({ version: tag }))
    fs.writeFileSync(path.join(d, "web-assets", `app-${tag}.js`), `console.log("${tag}")`)
    return d
  }

  const webLink = path.join(tempDir, "web")
  const releasesDir = path.join(tempDir, "releases")
  const switchScript = path.join(REPO_ROOT, "deploy", "scripts", "switch-web-release.sh")
  const env = {
    ...process.env,
    TT_WEB_LINK: webLink,
    TT_WEB_RELEASES_DIR: releasesDir,
    TT_WEB_KEEP_RELEASES: "2",
  }

  // Seed an initial plain directory (simulating initial server provisioning) to test safe archive migration
  fs.mkdirSync(webLink, { recursive: true })
  fs.writeFileSync(path.join(webLink, "legacy.txt"), "old")

  const out1 = JSON.parse(
    execFileSync("sh", [switchScript, "deploy", makeFakeDist("rel-1"), "rel-1"], { env, encoding: "utf8" }),
  )
  assert.equal(out1.ok, true)
  assert.equal(out1.release, "rel-1")
  assert.equal(fs.lstatSync(webLink).isSymbolicLink(), true)
  assert.match(fs.readFileSync(path.join(webLink, "index.html"), "utf8"), /rel-1/)

  const out2 = JSON.parse(
    execFileSync("sh", [switchScript, "deploy", makeFakeDist("rel-2"), "rel-2"], { env, encoding: "utf8" }),
  )
  assert.equal(out2.release, "rel-2")
  assert.match(fs.readFileSync(path.join(webLink, "index.html"), "utf8"), /rel-2/)

  const rbOut = JSON.parse(execFileSync("sh", [switchScript, "rollback"], { env, encoding: "utf8" }))
  assert.equal(rbOut.ok, true)
  assert.equal(rbOut.release, "rel-1")
  assert.match(fs.readFileSync(path.join(webLink, "index.html"), "utf8"), /rel-1/)

  // Reject path traversal release ID and incomplete dist directory
  assert.throws(() => execFileSync("sh", [switchScript, "deploy", makeFakeDist("bad"), "../escape"], { env, stdio: "pipe" }))

  // 2. Migrate CLI works idempotently with sanitized output
  const migDbPath = path.join(tempDir, "mig-cli.sqlite")
  const migOut = JSON.parse(
    execFileSync("node", [path.join(REPO_ROOT, "server", "scripts", "migrate.mjs"), "--db-path", migDbPath], {
      encoding: "utf8",
    }),
  )
  assert.equal(migOut.ok, true)
  assert.equal(migOut.journalMode, "wal")
  assert.equal(migOut.integrity, "ok")
  assert.equal(migOut.hasMailQuotaTables, true)
  assert.equal(JSON.stringify(migOut).includes(tempDir), false, "migrate output must not leak host paths")

  // 3. Closed E2E verification script passes cleanly in-process
  const closedResult = await runClosedE2EVerification()
  assert.equal(closedResult.ok, true)
  assert.equal(closedResult.mode, "closed-test")
  assert.ok(closedResult.checks.includes("admin_totp_isolation_and_privacy_redline"))
  assert.ok(closedResult.checks.includes("zero_plaintext_token_leakage"))

  // 4. Hardened Batch 9 container / Compose / Caddy / env / CI static governance checks
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "server", "Dockerfile"), "utf8")
  const compose = fs.readFileSync(path.join(REPO_ROOT, "deploy", "docker-compose.yml"), "utf8")
  const caddyProd = fs.readFileSync(path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.production.template"), "utf8")
  const caddyLocal = fs.readFileSync(path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.local"), "utf8")
  const envExample = fs.readFileSync(path.join(REPO_ROOT, "deploy", "env", "server.env.example"), "utf8")
  const workflow = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "independent-site-build.yml"), "utf8")

  assert.match(dockerfile, /test "\$\{APP_UID\}" -ne 0/)
  assert.match(dockerfile, /STOPSIGNAL SIGTERM/)
  assert.match(dockerfile, /org\.opencontainers\.image\.version/)
  assert.match(dockerfile, /ENABLE_PRODUCTION_RUNTIME=false/)
  assert.match(compose, /init:\s*true/)
  assert.match(compose, /stop_grace_period:/)
  assert.match(compose, /cpus:\s*"1\.0"/)
  assert.equal(/^\s+PORT:\s*"\$\{PORT/m.test(compose), false, "Compose must not hard-override env_file PORT")
  assert.match(caddyProd, /header_up X-Real-IP \{remote_host\}/)
  assert.match(caddyProd, /header_up -X-Forwarded-Host/)
  assert.match(caddyProd, /Permissions-Policy/)
  assert.match(caddyProd, /\/build-meta\.json/)
  assert.match(caddyLocal, /header_up X-Real-IP \{remote_host\}/)
  assert.match(envExample, /^APP_RUNTIME_MODE=development$/m)
  assert.match(envExample, /^ENABLE_PRODUCTION_RUNTIME=false$/m)
  assert.match(envExample, /^RESEND_API_KEY=$/m)
  assert.match(envExample, /^MAIL_DAILY_LIMIT=90$/m)
  assert.match(envExample, /^MAIL_MONTHLY_LIMIT=2700$/m)
  assert.match(workflow, /npm run verify:closed/)
  assert.equal(/ssh\s|scp\s|rsync\s|docker push/i.test(workflow), false)
})
