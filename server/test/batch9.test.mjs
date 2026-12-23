import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import {
  DEFAULT_RESEND_DAILY_LIMIT,
  DEFAULT_RESEND_MONTHLY_LIMIT,
  MAX_RESEND_FREE_DAILY_LIMIT,
  MAX_RESEND_FREE_MONTHLY_LIMIT,
  isProductionHttpsOrigin,
  resolveAuthConfig,
  resolveMailConfig,
  resolveRuntimeMode,
  resolveServerConfig,
} from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { renderAuthEmail } from "../src/email-templates.mjs"
import { startServer } from "../src/index.mjs"
import { createResendMailer, MailDeliveryError } from "../src/resend-mailer.mjs"
import { runClosedE2EVerification } from "../scripts/closed-e2e-verify.mjs"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))
const PROD_ORIGIN = "https://tactics.example.com"
const PROD_HOST = "tactics.example.com"
const PROD_FROM = "TT-Tactics <noreply@tactics.example.com>"

function makeDynamicStrongSecret() {
  return randomBytes(32).toString("hex")
}

function makeDynamicSynthResendKey() {
  return `re_${randomBytes(18).toString("hex")}`
}

function makeProdEnv(overrides = {}) {
  return {
    NODE_ENV: "production",
    APP_RUNTIME_MODE: "production",
    ENABLE_PRODUCTION_RUNTIME: "true",
    HOST: "127.0.0.1",
    PORT: "3001",
    APP_ORIGIN: PROD_ORIGIN,
    AUTH_SECRET: makeDynamicStrongSecret(),
    AUTH_REGISTRATION_MODE: "open",
    REVOCATION_LEDGER_PATH: "/tmp/prod-revocations.sqlite",
    DB_PATH: "/tmp/prod-main.sqlite",
    MAIL_PROVIDER: "resend",
    MAIL_FROM: PROD_FROM,
    RESEND_API_KEY: makeDynamicSynthResendKey(),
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

test("runtime modes (development / closed-test / production) fail closed, block non-prod Resend, enforce explicit MAIL_PROVIDER and free-tier 100/3000 ceilings", () => {
  const dynamicSecret = makeDynamicStrongSecret()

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

  // Non-production (development & closed-test) MUST reject MAIL_PROVIDER=resend to prevent accidental real external delivery!
  assert.throws(
    () =>
      resolveAuthConfig({
        APP_RUNTIME_MODE: "development",
        AUTH_SECRET: dynamicSecret,
        APP_ORIGIN: "http://127.0.0.1:18799",
        MAIL_PROVIDER: "resend",
        MAIL_FROM: PROD_FROM,
        RESEND_API_KEY: makeDynamicSynthResendKey(),
      }),
    /only allow MAIL_PROVIDER=mock/i,
  )
  assert.throws(
    () =>
      resolveAuthConfig({
        APP_RUNTIME_MODE: "closed-test",
        AUTH_SECRET: dynamicSecret,
        APP_ORIGIN: "http://127.0.0.1:18799",
        MAIL_PROVIDER: "resend",
        MAIL_FROM: PROD_FROM,
        RESEND_API_KEY: makeDynamicSynthResendKey(),
      }),
    /only allow MAIL_PROVIDER=mock/i,
  )

  // Production MUST require EXPLICIT MAIL_PROVIDER=resend (omitting MAIL_PROVIDER is rejected)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_PROVIDER: "" })), /explicit MAIL_PROVIDER=resend/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_PROVIDER: "mock" })), /forbids mock/i)

  // Free-tier hard limits CANNOT be exceeded via env (101/day or 3001/month rejected!)
  assert.equal(MAX_RESEND_FREE_DAILY_LIMIT, 100)
  assert.equal(MAX_RESEND_FREE_MONTHLY_LIMIT, 3000)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_DAILY_LIMIT: "101" })), /MAIL_DAILY_LIMIT/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_MONTHLY_LIMIT: "3001" })), /MAIL_MONTHLY_LIMIT/i)

  // Reject obvious mock/fake/placeholder/low-entropy Resend keys
  for (const badKey of [
    ["re", "placeholder", "1234567890abcdef"].join("_"),
    ["re", "mock", "9876543210abcdef123456"].join("_"),
    ["re", "fake", "9876543210abcdef123456"].join("_"),
    ["re", "test", "9876543210abcdef123456"].join("_"),
    ["re", "sample", "9876543210abcdef1234"].join("_"),
    `re_${"a".repeat(26)}`,
    ["invalid", "key", "12345678901234567"].join("_"),
  ]) {
    assert.throws(() => resolveAuthConfig(makeProdEnv({ RESEND_API_KEY: badKey })), /RESEND_API_KEY/i)
  }

  // Production rejects missing/weak secret, loopback/HTTP/IP/placeholder origin, sandbox resend.dev, missing ledger, invalid trust proxy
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
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_FROM: "onboarding@resend.dev" })), /resend\.dev/i)
  assert.throws(() => resolveAuthConfig(makeProdEnv({ MAIL_FROM: "noreply@app.internal" })), /official domain/i)
  assert.throws(
    () => resolveAuthConfig(makeProdEnv({ RESEND_API_BASE_URL: "http://127.0.0.1:9999" })),
    /api\.resend\.com/i,
  )
  assert.throws(() => resolveAuthConfig(makeProdEnv({ TRUST_PROXY: "all" })), /TRUST_PROXY/i)
  assert.throws(
    () => resolveAuthConfig(makeProdEnv({ REVOCATION_LEDGER_REQUIRE_EXISTING: "false" })),
    /REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true/i,
  )
  assert.throws(
    () =>
      resolveAuthConfig(
        makeProdEnv({
          REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
          REVOCATION_LEDGER_ALLOW_BOOTSTRAP: "true",
        }),
      ),
    /cannot be combined/i,
  )

  // Valid production config passes with safe defaults (including requireExistingRevocationLedger=true by default!)
  const prodCfg = resolveAuthConfig(makeProdEnv())
  assert.equal(prodCfg.enabled, true)
  assert.equal(prodCfg.runtimeMode, "production")
  assert.equal(prodCfg.strictHostCheck, true)
  assert.equal(prodCfg.trustProxy, "loopback")
  assert.equal(prodCfg.requireExistingRevocationLedger, true)
  assert.equal(prodCfg.allowRevocationLedgerBootstrap, false)
  assert.equal(prodCfg.appOrigin, PROD_ORIGIN)
  assert.equal(prodCfg.mail.provider, "resend")
  assert.equal(prodCfg.mail.dailyLimit, DEFAULT_RESEND_DAILY_LIMIT)
  assert.equal(prodCfg.mail.monthlyLimit, DEFAULT_RESEND_MONTHLY_LIMIT)

  // Closed-test allows loopback http + mock mail, rejects public https
  const closedCfg = resolveAuthConfig({
    APP_RUNTIME_MODE: "closed-test",
    AUTH_SECRET: dynamicSecret,
    APP_ORIGIN: "http://127.0.0.1:18799",
  })
  assert.equal(closedCfg.runtimeMode, "closed-test")
  assert.equal(closedCfg.mail.provider, "mock")
  assert.equal(closedCfg.trustProxy, "none")
  assert.throws(
    () =>
      resolveAuthConfig({
        APP_RUNTIME_MODE: "closed-test",
        AUTH_SECRET: dynamicSecret,
        APP_ORIGIN: PROD_ORIGIN,
      }),
    /loopback/i,
  )
  assert.equal(isProductionHttpsOrigin(PROD_ORIGIN), true)
  assert.equal(isProductionHttpsOrigin("http://127.0.0.1:3001"), false)
})

test("production revocation ledger enforces explicit bootstrap on empty DB and refuses silent recreation on missing ledger or restored DB", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-prod-ledger-"))
  const dbPath = path.join(dir, "prod.sqlite")
  const ledgerPath = path.join(dir, "prod-ledger.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secret = makeDynamicStrongSecret()
  const synthKey = makeDynamicSynthResendKey()
  const baseProdOpts = {
    nodeEnv: "production",
    runtimeMode: "production",
    enableProductionRuntime: true,
    host: "127.0.0.1",
    port: 0,
    dbPath,
    revocationLedgerPath: ledgerPath,
    authSecret: secret,
    appOrigin: PROD_ORIGIN,
    mailProvider: "resend",
    mailFrom: PROD_FROM,
    resendApiKey: synthKey,
    cleanupIntervalMs: 0,
    mailFetch: async () => new Response(JSON.stringify({ id: "re_ok" }), { status: 200 }),
    mailSleep: async () => {},
  }

  // 1. Steady-state production WITHOUT REVOCATION_LEDGER_ALLOW_BOOTSTRAP refuses missing ledger on fresh DB
  await assert.rejects(() => startServer(baseProdOpts), (err) => err?.code === "LEDGER_MISSING")
  assert.equal(fs.existsSync(ledgerPath), false, "failed startup must not silently create ledger file")

  // 2. Explicit one-time bootstrap on brand-new empty DB creates ledger & binds ledger_sync_state
  const bootServer = await startServer({ ...baseProdOpts, allowRevocationLedgerBootstrap: true })
  assert.equal(fs.existsSync(ledgerPath), true)
  assert.ok(bootServer.replayState?.ledgerId)
  await bootServer.close()

  // 3. Subsequent steady-state production start (WITHOUT bootstrap flag) verifies existing ledger and succeeds!
  const steadyServer = await startServer(baseProdOpts)
  assert.equal(steadyServer.replayState?.ledgerId, bootServer.replayState?.ledgerId)
  await steadyServer.close()

  // 4. Delete ledger while main DB has ledger_sync_state -> BOTH steady-state AND allowBootstrap=true MUST fail closed!
  fs.rmSync(ledgerPath, { force: true })
  fs.rmSync(`${ledgerPath}-wal`, { force: true })
  fs.rmSync(`${ledgerPath}-shm`, { force: true })
  await assert.rejects(() => startServer(baseProdOpts), (err) => err?.code === "LEDGER_MISSING")
  await assert.rejects(
    () => startServer({ ...baseProdOpts, allowRevocationLedgerBootstrap: true }),
    (err) => err?.code === "LEDGER_MISSING",
  )
  assert.equal(fs.existsSync(ledgerPath), false)

  // 5. Even if an older backup lacked ledger_sync_state but contains existing business/user rows -> MUST STILL fail closed!
  const rawDb = new Database(dbPath)
  try {
    rawDb.prepare("DELETE FROM ledger_sync_state").run()
    rawDb
      .prepare(
        `INSERT INTO player_preferences
          (owner, receive_groups, default_my_hand, default_hand, default_rubbers, revision, updated_at)
         VALUES ('restored-user', '["push"]', 'right', 'right', '{}', 1, ?)`,
      )
      .run(Date.now())
  } finally {
    rawDb.close()
  }
  await assert.rejects(
    () => startServer({ ...baseProdOpts, allowRevocationLedgerBootstrap: true }),
    (err) => err?.code === "LEDGER_MISSING",
  )
  assert.equal(fs.existsSync(ledgerPath), false, "must NEVER silently recreate ledger for a non-empty restored DB")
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
    upgraded.migrate()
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

test("Resend free-tier mailer: retries, AbortError->429 conservative quota, long Retry-After no-truncate, serialized concurrent pacing, no redirects, persistent quotas & zero leakage", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-resend-"))
  const dbPath = path.join(dir, "resend.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secret = makeDynamicStrongSecret()
  const synthKey = makeDynamicSynthResendKey()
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
      RESEND_API_KEY: synthKey,
      MAIL_DAILY_LIMIT: "6",
      MAIL_MONTHLY_LIMIT: "7",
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
      at: now(),
      url,
      redirect: init.redirect,
      headers: init.headers,
      body: JSON.parse(init.body),
    })
    const handler = script.shift()
    if (!handler) throw new Error("Unexpected fetch call")
    return handler(url, init)
  }

  let mailer = createResendMailer({
    db: dbHandle.db,
    secret,
    mailConfig,
    expectedOrigin: PROD_ORIGIN,
    fetchImpl,
    now,
    sleep,
    onEvent: (ev) => events.push(JSON.stringify(ev)),
    minRequestIntervalMs: 0,
    maxInlineRetryAfterMs: 3000,
    baseRetryBackoffMs: 10,
  })

  try {
    // 1. Transient 503 + short 429 (Retry-After: 1 <= 3s) -> recovers on 3rd attempt with IDENTICAL Idempotency-Key & redirect: manual!
    script.push(
      async () => new Response(JSON.stringify({ message: "server busy" }), { status: 503 }),
      async () => new Response(JSON.stringify({ message: "rate limited" }), { status: 429, headers: { "Retry-After": "1" } }),
      async () => new Response(JSON.stringify({ id: "re_msg_001" }), { status: 200 }),
    )
    const token1 = `tok-${randomUUID()}`
    const res1 = await mailer.send({
      type: "verify-email",
      to: "player1@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=${token1}`,
      token: token1,
    })
    assert.equal(res1.ok, true)
    assert.equal(fetchCalls.length, 3)
    assert.equal(fetchCalls[0].redirect, "manual")
    const idem1 = fetchCalls[0].headers["Idempotency-Key"]
    assert.equal(fetchCalls[1].headers["Idempotency-Key"], idem1)
    assert.equal(fetchCalls[2].headers["Idempotency-Key"], idem1)
    assert.equal(mailer.getQuotaStatus().dayUsed, 1)

    // 2. Duplicate send deduplicated locally (zero extra fetch / quota)
    const dup1 = await mailer.send({
      type: "verify-email",
      to: "player1@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=${token1}`,
      token: token1,
    })
    assert.equal(dup1.deduplicated, true)
    assert.equal(fetchCalls.length, 3)
    assert.equal(mailer.getQuotaStatus().dayUsed, 1)

    // 3. Long Retry-After (60s > 3s maxInlineRetryAfterMs) MUST NOT truncate & retry early!
    const callsBeforeLong429 = fetchCalls.length
    script.push(
      async () => new Response("rate limit", { status: 429, headers: { "Retry-After": "60" } }),
    )
    const token2 = `tok-${randomUUID()}`
    await assert.rejects(
      () =>
        mailer.send({
          type: "reset-password",
          to: "player2@example.com",
          url: `${PROD_ORIGIN}/#resetToken=${token2}`,
          token: token2,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_RATE_LIMITED" && err.retryAfterSeconds === 60,
    )
    assert.equal(fetchCalls.length, callsBeforeLong429 + 1, "long Retry-After must NOT trigger early inline retry")
    assert.equal(mailer.getQuotaStatus().dayUsed, 1, "definitive 429 without uncertain network error releases quota")

    // 4. Redirect response (302) MUST be blocked immediately without following or retrying!
    const callsBeforeRedir = fetchCalls.length
    script.push(
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.example.net/steal" } }),
    )
    await assert.rejects(
      () =>
        mailer.send({
          type: "reset-password",
          to: "player2@example.com",
          url: `${PROD_ORIGIN}/#resetToken=${token2}`,
          token: token2,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_REDIRECT_BLOCKED",
    )
    assert.equal(fetchCalls.length, callsBeforeRedir + 1, "3xx redirect must fail fast without retrying")
    assert.equal(mailer.getQuotaStatus().dayUsed, 1)

    // 5. CRITICAL REGRESSION: Attempt 1 AbortError (uncertain network outcome) -> Attempt 2 returns 429 (long Retry-After)
    //    MUST CONSERVATIVELY COUNT dayUsed += 1 (NOT release back to 0)!
    script.push(
      async () => {
        const abortErr = new Error("Aborted")
        abortErr.name = "AbortError"
        throw abortErr
      },
      async () => new Response("rate limit", { status: 429, headers: { "Retry-After": "30" } }),
    )
    await assert.rejects(
      () =>
        mailer.send({
          type: "reset-password",
          to: "player2@example.com",
          url: `${PROD_ORIGIN}/#resetToken=${token2}`,
          token: token2,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_RATE_LIMITED",
    )
    assert.equal(
      mailer.getQuotaStatus().dayUsed,
      2,
      "first-attempt AbortError followed by 429 MUST still conservatively consume quota",
    )

    // Failed message remains recoverable on a subsequent resend attempt!
    script.push(async () => new Response(JSON.stringify({ id: "re_msg_002" }), { status: 200 }))
    const recovered2 = await mailer.send({
      type: "reset-password",
      to: "player2@example.com",
      url: `${PROD_ORIGIN}/#resetToken=${token2}`,
      token: token2,
    })
    assert.equal(recovered2.ok, true)
    assert.equal(mailer.getQuotaStatus().dayUsed, 3)

    // 6. CRITICAL REGRESSION: Concurrent paceRequest() MUST serialize requests >= minRequestIntervalMs apart!
    const pacedTimestamps = []
    let pacedClock = Date.UTC(2026, 11, 18, 11, 0, 0)
    const pacedMailer = createResendMailer({
      db: dbHandle.db,
      secret,
      mailConfig,
      expectedOrigin: PROD_ORIGIN,
      fetchImpl: async () => {
        pacedTimestamps.push(pacedClock)
        return new Response(JSON.stringify({ id: `re_paced_${pacedTimestamps.length}` }), { status: 200 })
      },
      now: () => pacedClock,
      sleep: async (ms) => {
        pacedClock += ms
        await Promise.resolve()
      },
      minRequestIntervalMs: 550,
    })
    await Promise.all([
      pacedMailer.send({ type: "verify-email", to: "c1@example.com", url: `${PROD_ORIGIN}/api/auth/verify-email?token=c1`, token: "c1" }),
      pacedMailer.send({ type: "verify-email", to: "c2@example.com", url: `${PROD_ORIGIN}/api/auth/verify-email?token=c2`, token: "c2" }),
      pacedMailer.send({ type: "verify-email", to: "c3@example.com", url: `${PROD_ORIGIN}/api/auth/verify-email?token=c3`, token: "c3" }),
    ])
    assert.equal(pacedTimestamps.length, 3)
    assert.ok(pacedTimestamps[1] - pacedTimestamps[0] >= 550, "2nd concurrent send must wait >= 550ms")
    assert.ok(pacedTimestamps[2] - pacedTimestamps[1] >= 550, "3rd concurrent send must wait >= 550ms")
    assert.equal(pacedMailer.getQuotaStatus().dayUsed, 6)

    // 7. Close & reopen SQLite DB: daily quota (6/6) persists across restarts and blocks next send!
    dbHandle.close()
    dbHandle = openDatabase({ dbPath })
    mailer = createResendMailer({
      db: dbHandle.db,
      secret,
      mailConfig,
      expectedOrigin: PROD_ORIGIN,
      fetchImpl,
      now,
      sleep,
      onEvent: (ev) => events.push(JSON.stringify(ev)),
      minRequestIntervalMs: 0,
    })
    assert.equal(mailer.getQuotaStatus().dayUsed, 6)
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

    // 8. Advance to next UTC day: daily resets, monthly (6/7) allows 1 more, then monthly cap blocks!
    currentNow += 24 * 60 * 60 * 1000
    script.push(async () => new Response(JSON.stringify({ id: "re_msg_007" }), { status: 200 }))
    const day2Res = await mailer.send({
      type: "verify-email",
      to: "day2@example.com",
      url: `${PROD_ORIGIN}/api/auth/verify-email?token=day2-tok-7`,
      token: "day2-tok-7",
    })
    assert.equal(day2Res.ok, true)
    assert.equal(mailer.getQuotaStatus().monthUsed, 7)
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

    // 9. Zero sensitive leakage in SQLite tables & emitted events
    const dbDump = dumpAllSqliteText(dbHandle.sqlite)
    const eventDump = events.join("\n")
    for (const secretVal of [synthKey, token1, token2, "player1@example.com", "player2@example.com", "day2@example.com"]) {
      assert.equal(dbDump.includes(secretVal), false, `SQLite DB must not contain ${secretVal}`)
      assert.equal(eventDump.includes(secretVal), false, `events must not contain ${secretVal}`)
    }
  } finally {
    dbHandle.close()
  }
})

test("production mode end-to-end: Host/Origin/Proxy anti-spoofing, HTTPS Secure & Admin __Secure- cookies, Resend flows & fragment reset links", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-prod-e2e-"))
  const dbPath = path.join(dir, "prod.sqlite")
  const ledgerPath = path.join(dir, "prod-ledger.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const secret = makeDynamicStrongSecret()
  const synthKey = makeDynamicSynthResendKey()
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
      AUTH_SECRET: secret,
      RESEND_API_KEY: synthKey,
      DB_PATH: dbPath,
      REVOCATION_LEDGER_PATH: ledgerPath,
      REVOCATION_LEDGER_ALLOW_BOOTSTRAP: "true",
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

    // 4. Sign-up via Resend -> actionable verification URL -> browser-nav click redirects cleanly
    const reg = await prodReq("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "prod_user_01", name: "生产测试用户", email: "prod-user@example.com", password: "ProdUser!1234" },
    })
    assert.equal(reg.status, 200)
    const userId = reg.json.user.id
    assert.equal(sentEmails.length, 1)
    assert.match(sentEmails[0].html, /验证我的邮箱/)
    const verifyUrlMatch = sentEmails[0].text.match(/https:\/\/tactics\.example\.com\/api\/auth\/verify-email\?[^\s]+/)
    assert.ok(verifyUrlMatch)

    const verifyParsed = new URL(verifyUrlMatch[0])
    const verifyRes = await prodReq(`${verifyParsed.pathname}${verifyParsed.search}`, {
      headers: { Accept: "text/html", "Sec-Fetch-Site": "cross-site" },
    })
    assert.equal(verifyRes.status, 302)
    assert.equal(verifyRes.headers.get("location"), `${PROD_ORIGIN}/?authAction=verify-email&status=success&session=established`)

    const replayVerify = await prodReq(`${verifyParsed.pathname}${verifyParsed.search}`, {
      headers: { Accept: "text/html" },
    })
    assert.equal(replayVerify.status, 302)
    assert.match(replayVerify.headers.get("location") ?? "", /authAction=verify-email&status=error&code=TOKEN_ALREADY_USED/)

    // 5. Resend 429 during optional-email signup degrades gracefully (auto-login + no leak),
    // and Resend 429 on resend returns sanitized 429 + Retry-After (recoverable, no leak)
    const retryJar = makeCookieJar()
    failNextResend = true
    const reg2 = await prodReq("/api/auth/sign-up/username", {
      method: "POST",
      jar: retryJar,
      body: { username: "retry_user_01", name: "限频恢复用户", email: "retry-user@example.com", password: "RetryUser!1234" },
    })
    assert.equal(reg2.status, 200)
    assert.equal(reg2.json.emailVerificationSent, false)
    assert.equal(typeof reg2.json.emailVerificationError, "string")
    assert.equal(reg2.text.includes(synthKey), false)
    assert.ok(retryJar.header().includes("session_token="))

    failNextResend = true
    const resendRateLimited = await prodReq("/api/auth/send-verification-email", {
      method: "POST",
      jar: retryJar,
      body: { email: "retry-user@example.com" },
    })
    assert.equal(resendRateLimited.status, 429)
    assert.equal(resendRateLimited.json.code, "MAIL_RATE_LIMITED")
    assert.ok(Number(resendRateLimited.headers.get("retry-after")) >= 1)
    assert.equal(resendRateLimited.text.includes(synthKey), false)

    const recoverResend = await prodReq("/api/auth/send-verification-email", {
      method: "POST",
      jar: retryJar,
      body: { email: "retry-user@example.com" },
    })
    assert.equal(recoverResend.status, 200)

    // 6. Password reset link uses URL FRAGMENT (`/#resetToken=...`) so proxies/logs/Referer NEVER see plaintext token!
    const resetReq = await prodReq("/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "prod-user@example.com" },
    })
    assert.equal(resetReq.status, 200)
    const resetMail = sentEmails[sentEmails.length - 1]
    const resetUrlMatch = resetMail.text.match(/https:\/\/tactics\.example\.com\/#resetToken=([^\s]+)/)
    assert.ok(resetUrlMatch, "reset-password link must use /#resetToken=... fragment")
    const resetToken = decodeURIComponent(resetUrlMatch[1])

    const legacyResetRedirect = await prodReq(`/api/auth/reset-password/${encodeURIComponent(resetToken)}`)
    assert.equal(legacyResetRedirect.status, 302)
    assert.equal(legacyResetRedirect.headers.get("location"), `${PROD_ORIGIN}/#resetToken=${encodeURIComponent(resetToken)}`)
    assert.equal(legacyResetRedirect.headers.get("referrer-policy"), "no-referrer")

    // Malformed percent-encoding, empty/whitespace, slash-injected, and control-char reset links must return controlled 400 (never 500!)
    for (const badPath of [
      "/api/auth/reset-password/%E0%A4%A",
      "/api/auth/reset-password/%ZZ",
      "/api/auth/reset-password/%",
      "/api/auth/reset-password/%E0%A4%A?callbackURL=%2F",
      "/api/auth/reset-password/%20%20",
      "/api/auth/reset-password/tok%2Fextra",
      "/api/auth/reset-password/tok%00null",
    ]) {
      const badRes = await prodReq(badPath)
      assert.equal(badRes.status, 400, `expected 400 on ${badPath}, got ${badRes.status}`)
      assert.equal(badRes.headers.get("referrer-policy"), "no-referrer")
      assert.equal(badRes.json?.code, "INVALID_TOKEN")
    }
    assert.equal(safeLogs.some((l) => l.includes("unhandled_api_error")), false)

    const doReset = await prodReq("/api/auth/reset-password", {
      method: "POST",
      body: { token: resetToken, newPassword: "ProdUserNew!5678" },
    })
    assert.equal(doReset.status, 200)

    // 7. Restart in steady-state production (WITHOUT bootstrap flag!) with ADMIN_USER_IDS
    authService.close()
    const adminCfg = resolveAuthConfig(
      makeProdEnv({
        AUTH_SECRET: secret,
        RESEND_API_KEY: synthKey,
        DB_PATH: dbPath,
        REVOCATION_LEDGER_PATH: ledgerPath,
        ADMIN_USER_IDS: userId,
        MAIL_MAX_RETRIES: "0",
      }),
      { host: "127.0.0.1", port: 3001, dbPath },
    )
    assert.equal(adminCfg.requireExistingRevocationLedger, true)
    authService = createAuthService({
      db: dbHandle.db,
      authConfig: adminCfg,
      mailFetch,
      mailSleep: async () => {},
      rateLimits: { signIn: { windowMs: 60_000, max: 2 } },
      now,
      onLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })
    app = createApp({
      db: dbHandle.db,
      auth: authService,
      now,
      onAuthLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    // 8. Proxy trust & rate-limit anti-spoofing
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

    assert.equal(
      (await prodReq("/api/routines", { jar: adminJar, headers: { "Sec-Fetch-Site": "same-origin" } })).status,
      200,
    )
    assert.equal(
      (await prodReq("/api/routines", { jar: adminJar, headers: { "Sec-Fetch-Site": "cross-site" } })).status,
      403,
    )

    // Admin TOTP & __Secure-tt_admin_session anti-downgrade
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
    assert.ok(adminCookieRaw)
    assert.match(adminCookieRaw, /Secure/i)
    assert.match(adminCookieRaw, /HttpOnly/i)
    assert.match(adminCookieRaw, /SameSite=Strict/i)
    assert.match(adminCookieRaw, /Path=\/api\/admin/i)

    const rawAdminToken = adminJar.get("__Secure-tt_admin_session")
    const downgradeAttempt = await prodReq("/api/admin/overview", {
      headers: {
        Cookie: `__Secure-better-auth.session_token=${adminJar.get("__Secure-better-auth.session_token")}; tt_admin_session=${rawAdminToken}`,
      },
    })
    assert.equal(downgradeAttempt.status, 403)

    const okOverview = await prodReq("/api/admin/overview", { jar: adminJar })
    assert.equal(okOverview.status, 200)
    assert.equal(okOverview.headers.get("x-frame-options"), "DENY")
    assert.equal(okOverview.headers.get("referrer-policy"), "no-referrer")
    assert.equal(okOverview.headers.get("cross-origin-resource-policy"), "same-origin")
    assert.equal(okOverview.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'")
    assert.equal(okOverview.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")

    // Change email two-step flow over Resend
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
    failNextResend = true
    const finishChangeRes = await prodReq(`${verifyNewParsed.pathname}${verifyNewParsed.search}`, {
      jar: adminJar,
      headers: { Accept: "text/html" },
    })
    assert.equal(finishChangeRes.status, 302)
    assert.match(finishChangeRes.headers.get("location") ?? "", /authAction=change-email&status=success/)

    assert.equal(safeLogs.join("\n").includes(synthKey), false)
    assert.equal(dumpAllSqliteText(dbHandle.sqlite).includes(synthKey), false)
  } finally {
    authService?.close()
    dbHandle.close()
  }
})

test("Batch 9 static release switch safety (spaces, unrelated dirs, symlinks, invalid IDs, Caddy permissions), Caddy bind/redaction adapt, migrate CLI & closed E2E", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-ops-"))
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }))

  // 1. Atomic static frontend release switch with SPACES in paths, unrelated dirs, and symlinks!
  const spacedBase = path.join(tempDir, "my deploy root with spaces")
  const webLink = path.join(spacedBase, "web")
  const releasesDir = path.join(spacedBase, "releases with spaces")
  const outsideTarget = path.join(tempDir, "important outside data")
  fs.mkdirSync(releasesDir, { recursive: true })
  fs.mkdirSync(outsideTarget, { recursive: true })
  fs.writeFileSync(path.join(outsideTarget, "keep.txt"), "precious")

  // Seed unrelated directories (including one with spaces) AND a symlink inside RELEASES_DIR!
  const unrelatedPlain = path.join(releasesDir, "unrelated-manual-dir")
  const unrelatedSpaced = path.join(releasesDir, "my unrelated dir with spaces")
  const symlinkInReleases = path.join(releasesDir, "evil-link")
  fs.mkdirSync(unrelatedPlain, { recursive: true })
  fs.writeFileSync(path.join(unrelatedPlain, "a.txt"), "keep-1")
  fs.mkdirSync(unrelatedSpaced, { recursive: true })
  fs.writeFileSync(path.join(unrelatedSpaced, "b.txt"), "keep-2")
  fs.symlinkSync(outsideTarget, symlinkInReleases)

  const makeFakeDist = (tag) => {
    const d = path.join(tempDir, `src ${tag}`)
    fs.mkdirSync(path.join(d, "web-assets"), { recursive: true })
    fs.writeFileSync(path.join(d, "index.html"), `<html><body>${tag}</body></html>`)
    fs.writeFileSync(path.join(d, "sw.js"), `// ${tag}`)
    fs.writeFileSync(path.join(d, "build-meta.json"), JSON.stringify({ version: tag }))
    fs.writeFileSync(path.join(d, "web-assets", `app-${tag}.js`), `console.log("${tag}")`)
    return d
  }

  const switchScript = path.join(REPO_ROOT, "deploy", "scripts", "switch-web-release.sh")
  const env = {
    ...process.env,
    TT_WEB_LINK: webLink,
    TT_WEB_RELEASES_DIR: releasesDir,
    TT_WEB_KEEP_RELEASES: "2",
  }

  // Initial plain web directory is archived safely (and never auto-pruned because it has no marker)
  fs.mkdirSync(webLink, { recursive: true })
  fs.writeFileSync(path.join(webLink, "legacy.txt"), "old")

  const out1 = JSON.parse(
    execFileSync("sh", [switchScript, "deploy", makeFakeDist("rel-1"), "rel-1"], { env, encoding: "utf8" }),
  )
  assert.equal(out1.ok, true)
  assert.equal(fs.lstatSync(webLink).isSymbolicLink(), true)

  const out2 = JSON.parse(
    execFileSync("sh", [switchScript, "deploy", makeFakeDist("rel-2"), "rel-2"], { env, encoding: "utf8" }),
  )
  assert.equal(out2.release, "rel-2")

  const out3 = JSON.parse(
    execFileSync("sh", [switchScript, "deploy", makeFakeDist("rel-3"), "rel-3"], { env, encoding: "utf8" }),
  )
  assert.equal(out3.release, "rel-3")

  // Verify prune removed ONLY old managed rel-1, while preserving rel-2, rel-3, unrelated dirs, symlink & outside target!
  assert.equal(fs.existsSync(path.join(releasesDir, "rel-1")), false, "oldest managed release beyond KEEP_RELEASES=2 should be pruned")
  assert.equal(fs.existsSync(path.join(releasesDir, "rel-2")), true)
  assert.equal(fs.existsSync(path.join(releasesDir, "rel-3")), true)
  assert.equal(fs.existsSync(path.join(unrelatedPlain, "a.txt")), true, "unrelated directory must never be deleted")
  assert.equal(fs.existsSync(path.join(unrelatedSpaced, "b.txt")), true, "unrelated directory with spaces must never be deleted")
  assert.equal(fs.lstatSync(symlinkInReleases).isSymbolicLink(), true, "symlink inside releases dir must never be deleted")
  assert.equal(fs.existsSync(path.join(outsideTarget, "keep.txt")), true, "symlink target must never be touched")

  // Verify Caddy service user read/traverse permissions (0755 dirs, 0644 files, zero world-write)
  const relDirMode = fs.statSync(path.join(releasesDir, "rel-3")).mode & 0o777
  const relFileMode = fs.statSync(path.join(releasesDir, "rel-3", "index.html")).mode & 0o777
  assert.equal(relDirMode, 0o755)
  assert.equal(relFileMode, 0o644)

  // Rollback switches atomically back to rel-2
  const rbOut = JSON.parse(execFileSync("sh", [switchScript, "rollback"], { env, encoding: "utf8" }))
  assert.equal(rbOut.release, "rel-2")
  assert.match(fs.readFileSync(path.join(webLink, "index.html"), "utf8"), /rel-2/)

  // Reject invalid release IDs (including single dot ".", "..", leading dot, leading dash, space, traversal)
  const goodDist = makeFakeDist("valid-src")
  for (const badId of [".", "..", ".hidden", "-rf", "../escape", "bad space", "a/b"]) {
    assert.throws(
      () => execFileSync("sh", [switchScript, "deploy", goodDist, badId], { env, stdio: "pipe" }),
      `must reject invalid release id: ${badId}`,
    )
  }

  // Reject symlinked source dir, source dir containing a symlink, and rollback to symlink/unmanaged dir
  const symlinkedDist = path.join(tempDir, "symlink-src")
  fs.symlinkSync(goodDist, symlinkedDist)
  assert.throws(() => execFileSync("sh", [switchScript, "deploy", symlinkedDist, "rel-sym"], { env, stdio: "pipe" }))

  const distWithInnerSymlink = makeFakeDist("inner-sym")
  fs.symlinkSync(outsideTarget, path.join(distWithInnerSymlink, "leak-link"))
  assert.throws(() => execFileSync("sh", [switchScript, "deploy", distWithInnerSymlink, "rel-inner-sym"], { env, stdio: "pipe" }))

  assert.throws(() => execFileSync("sh", [switchScript, "rollback", "evil-link"], { env, stdio: "pipe" }))
  assert.throws(() => execFileSync("sh", [switchScript, "rollback", "unrelated-manual-dir"], { env, stdio: "pipe" }))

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
  assert.equal(JSON.stringify(migOut).includes(tempDir), false)

  // 3. Closed E2E verification script passes cleanly in-process
  const closedResult = await runClosedE2EVerification()
  assert.equal(closedResult.ok, true)
  assert.equal(closedResult.mode, "closed-test")

  // 4. Hardened Batch 9 container / Compose / Caddy / env / CI governance checks + live Caddy adapt check when available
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
  assert.equal(/^\s+PORT:\s*"\$\{PORT/m.test(compose), false)
  assert.match(caddyLocal, /^\s*bind 127\.0\.0\.1$/m, "Caddyfile.local MUST explicitly bind 127.0.0.1")
  assert.match(caddyLocal, /header_up X-Real-IP \{remote_host\}/)
  assert.match(caddyProd, /header_up X-Real-IP \{remote_host\}/)
  assert.match(caddyProd, /header_up -X-Forwarded-Host/)
  assert.match(caddyProd, /Referrer-Policy "no-referrer"/)
  assert.match(caddyProd, /request>uri regexp/)
  assert.match(caddyProd, /log default \{/)
  assert.match(caddyProd, /handle_errors/)
  assert.match(caddyProd, /Permissions-Policy/)
  assert.match(caddyProd, /\/build-meta\.json/)
  assert.match(envExample, /^APP_RUNTIME_MODE=development$/m)
  assert.match(envExample, /^ENABLE_PRODUCTION_RUNTIME=false$/m)
  assert.match(envExample, /^RESEND_API_KEY=$/m)
  assert.match(envExample, /^MAIL_DAILY_LIMIT=90$/m)
  assert.match(envExample, /^MAIL_MONTHLY_LIMIT=2700$/m)
  assert.match(workflow, /npm run verify:closed/)
  assert.equal(/ssh\s|scp\s|rsync\s|docker push/i.test(workflow), false)

  const caddyCandidates = [process.env.CADDY_BIN, "/tmp/tt-caddy-local/caddy"].filter(Boolean)
  const caddyBin = caddyCandidates.find((p) => fs.existsSync(p))
  if (caddyBin) {
    const adaptedLocal = JSON.parse(
      execFileSync(caddyBin, ["adapt", "--config", path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.local"), "--adapter", "caddyfile"], {
        env: { ...process.env, CADDY_LISTEN_ADDR: "127.0.0.1:19191" },
        encoding: "utf8",
      }),
    )
    assert.deepEqual(adaptedLocal.apps.http.servers.srv0.listen, ["127.0.0.1:19191"])

    const adaptedProd = JSON.parse(
      execFileSync(
        caddyBin,
        ["adapt", "--config", path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.production.template"), "--adapter", "caddyfile"],
        {
          env: { ...process.env, SITE_DOMAIN: "tactics.example.com" },
          encoding: "utf8",
        },
      ),
    )
    for (const logKey of ["default", "log0"]) {
      const fields = adaptedProd.logging?.logs?.[logKey]?.encoder?.fields
      assert.ok(fields, `production Caddyfile must configure sanitized log filtering on ${logKey}`)
      assert.equal(fields["request>headers>Referer"]?.filter, "delete")
      assert.equal(fields["request>headers>Cookie"]?.filter, "delete")
      assert.equal(fields["resp_headers>Location"]?.filter, "delete")
      assert.equal(fields["request>uri"]?.filter, "regexp")
      const re = new RegExp(fields["request>uri"].regexp, "g")
      const repl = fields["request>uri"].value.replace("${1}", "$1")
      assert.equal(
        "/api/auth/reset-password/secretTok123?callbackURL=%2F".replace(re, repl),
        "/api/auth/reset-password/REDACTED?callbackURL=%2F",
      )
      assert.equal(
        "/api/auth/verify-email?token=verifyTok456&callbackURL=%2F".replace(re, repl),
        "/api/auth/verify-email?token=REDACTED&callbackURL=%2F",
      )
      assert.equal(
        "/?resetToken=legacyResetTok789&foo=1".replace(re, repl),
        "/?resetToken=REDACTED&foo=1",
      )
    }
  }
})

test("file permissions: server startup, standalone migrate, direct run-backup, and backup-cron tighten umask (<=0640) without loosening stricter masks or auto-chmodding legacy files", async (t) => {
  if (process.platform === "win32") return

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b9-perms-"))
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }))

  const modeOf = (targetPath) => fs.statSync(targetPath).mode & 0o777
  const assertFileNoWiderThan = (targetPath, maxMode, label = targetPath) => {
    const actual = modeOf(targetPath)
    const forbiddenBits = ~maxMode & 0o777
    assert.equal(
      actual & forbiddenBits,
      0,
      `${label} expected mode <= 0${maxMode.toString(8)}, got 0${actual.toString(8)}`,
    )
  }

  const runUnderUmask = (umaskStr, args, extraEnv = {}) =>
    execFileSync("sh", ["-c", `umask ${umaskStr} && exec "$@"`, "--", ...args], {
      cwd: path.join(REPO_ROOT, "server"),
      env: { ...process.env, ...extraEnv },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })

  // 1. Standalone migrate.mjs under Docker-like umask 0022 (and loose 0000) creates DB <= 0640 and new dir <= 0750
  for (const [label, mask] of [
    ["0022", "0022"],
    ["0000", "0000"],
  ]) {
    const migDir = path.join(tempDir, `mig-${label}`, "nested-data")
    const migDb = path.join(migDir, "tt-tactics.sqlite")
    const out = JSON.parse(runUnderUmask(mask, [process.execPath, "scripts/migrate.mjs", "--db-path", migDb]))
    assert.equal(out.ok, true)
    assertFileNoWiderThan(migDir, 0o750, `migDir(${mask})`)
    assertFileNoWiderThan(migDb, 0o640, `migDb(${mask})`)
    assert.equal(modeOf(migDb), 0o640, `migDb under umask ${mask} should be 0640`)
  }

  // 2. Live server entrypoint (node src/index.mjs) under umask 0022 creates main DB, ledger, WAL & SHM all <= 0640
  const srvDataDir = path.join(tempDir, "srv-0022", "data")
  const srvDb = path.join(srvDataDir, "tt-tactics.sqlite")
  const srvLedger = path.join(srvDataDir, "revocation-ledger.sqlite")
  const srvChild = spawn(
    "sh",
    ["-c", 'umask 0022 && exec "$@"', "--", process.execPath, "src/index.mjs"],
    {
      cwd: path.join(REPO_ROOT, "server"),
      env: {
        ...process.env,
        NODE_ENV: "development",
        APP_RUNTIME_MODE: "closed-test",
        HOST: "127.0.0.1",
        PORT: "0",
        DB_PATH: srvDb,
        REVOCATION_LEDGER_PATH: srvLedger,
        AUTH_SECRET: makeDynamicStrongSecret(),
        MAIL_PROVIDER: "mock",
        CLEANUP_INTERVAL_MS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  try {
    const origin = await new Promise((resolve, reject) => {
      let stdoutBuf = ""
      let stderrBuf = ""
      const timer = setTimeout(() => {
        reject(new Error(`Server failed to start within timeout. stdout=${stdoutBuf} stderr=${stderrBuf}`))
      }, 10_000)
      srvChild.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8")
        const m = stdoutBuf.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (m) {
          clearTimeout(timer)
          resolve(m[1])
        }
      })
      srvChild.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8")
      })
      srvChild.once("exit", (code) => {
        clearTimeout(timer)
        reject(new Error(`Server exited early with code ${code}. stderr=${stderrBuf}`))
      })
    })

    const healthRes = await fetch(`${origin}/api/health`)
    assert.equal(healthRes.status, 200)

    // Verify DB, revocation ledger, and active WAL/SHM files BEFORE graceful shutdown cleans WAL/SHM
    assertFileNoWiderThan(srvDataDir, 0o750, "srvDataDir")
    for (const base of [srvDb, srvLedger]) {
      assert.equal(fs.existsSync(base), true, `${base} must exist`)
      assert.equal(modeOf(base), 0o640, `${path.basename(base)} must be 0640 under umask 0022`)
      assert.equal(fs.existsSync(`${base}-wal`), true, `${path.basename(base)}-wal must exist while live`)
      assert.equal(fs.existsSync(`${base}-shm`), true, `${path.basename(base)}-shm must exist while live`)
      assertFileNoWiderThan(`${base}-wal`, 0o640, `${path.basename(base)}-wal`)
      assertFileNoWiderThan(`${base}-shm`, 0o640, `${path.basename(base)}-shm`)
    }
  } finally {
    if (srvChild.exitCode === null) {
      await new Promise((resolve) => {
        srvChild.once("exit", resolve)
        srvChild.kill("SIGTERM")
      })
    }
  }

  // 3. Direct `node scripts/run-backup.mjs` under umask 0022 creates backup, manifest, status, and alert files <= 0640
  const bakDir0022 = path.join(tempDir, "bak-0022", "backups")
  const statusPath0022 = path.join(tempDir, "bak-0022", "status", "backup-status.json")
  const alertLog0022 = path.join(tempDir, "bak-0022", "alerts", "alerts.jsonl")
  const alertState0022 = path.join(tempDir, "bak-0022", "alerts", "alert-state.json")

  const bakOk = JSON.parse(
    runUnderUmask("0022", [
      process.execPath,
      "scripts/run-backup.mjs",
      "--db-path",
      srvDb,
      "--backup-dir",
      bakDir0022,
      "--status-path",
      statusPath0022,
      "--alert-log",
      alertLog0022,
      "--alert-state",
      alertState0022,
    ]),
  )
  assert.equal(bakOk.ok, true)
  const bakSqlite = path.join(bakDir0022, bakOk.fileName)
  const bakManifest = `${bakSqlite}.manifest.json`
  assertFileNoWiderThan(bakDir0022, 0o750, "bakDir0022")
  assert.equal(modeOf(bakSqlite), 0o640)
  assert.equal(modeOf(bakManifest), 0o640)
  assert.equal(modeOf(statusPath0022), 0o640)

  // Trigger simulated failure so alert log + alert state files are also created under umask 0022
  assert.throws(() =>
    runUnderUmask("0022", [
      process.execPath,
      "scripts/run-backup.mjs",
      "--db-path",
      srvDb,
      "--backup-dir",
      bakDir0022,
      "--status-path",
      statusPath0022,
      "--alert-log",
      alertLog0022,
      "--alert-state",
      alertState0022,
      "--simulate-failure",
      "perm-test-alert",
    ]),
  )
  assert.equal(fs.existsSync(alertLog0022), true)
  assert.equal(fs.existsSync(alertState0022), true)
  assertFileNoWiderThan(alertLog0022, 0o640, "alertLog0022")
  assertFileNoWiderThan(alertState0022, 0o640, "alertState0022")
  assert.equal(modeOf(statusPath0022), 0o640)

  // 4. deploy/scripts/backup-cron.sh under umask 0022 creates backup, manifest, status <= 0640
  const cronDir0022 = path.join(tempDir, "cron-0022")
  const cronBackups = path.join(cronDir0022, "backups")
  const cronStatus = path.join(cronDir0022, "status", "backup-status.json")
  const cronLock = path.join(cronDir0022, "backup.lock")
  // flock opens its lock before the backup process creates its output directories.
  fs.mkdirSync(cronDir0022, { mode: 0o700 })
  const cronOut = JSON.parse(
    runUnderUmask(
      "0022",
      ["sh", path.join(REPO_ROOT, "deploy", "scripts", "backup-cron.sh")],
      {
        TT_APP_DIR: REPO_ROOT,
        DB_PATH: srvDb,
        BACKUP_DIR: cronBackups,
        BACKUP_STATUS_PATH: cronStatus,
        TT_BACKUP_LOCK: cronLock,
      },
    ),
  )
  assert.equal(cronOut.ok, true)
  assertFileNoWiderThan(path.join(cronBackups, cronOut.fileName), 0o640, "cronBackupSqlite")
  assertFileNoWiderThan(`${path.join(cronBackups, cronOut.fileName)}.manifest.json`, 0o640, "cronBackupManifest")
  assertFileNoWiderThan(cronStatus, 0o640, "cronStatus")
  if (fs.existsSync(cronLock)) {
    assertFileNoWiderThan(cronLock, 0o640, "cronLock")
  }

  // 5. Stricter umask 0077 MUST NEVER be loosened to 0640 across migrate, direct run-backup, and backup-cron.sh
  const strictDir = path.join(tempDir, "strict-0077")
  const strictDb = path.join(strictDir, "data", "tt-tactics.sqlite")
  const strictBackups = path.join(strictDir, "backups")
  const strictStatus = path.join(strictDir, "status", "backup-status.json")
  const strictAlertLog = path.join(strictDir, "alerts", "alerts.jsonl")
  const strictAlertState = path.join(strictDir, "alerts", "alert-state.json")

  runUnderUmask("0077", [process.execPath, "scripts/migrate.mjs", "--db-path", strictDb])
  assert.equal(modeOf(strictDb), 0o600, "strict umask 0077 DB must stay 0600 (never loosened)")
  assert.equal(modeOf(path.dirname(strictDb)), 0o700, "strict umask 0077 dir must stay 0700")

  const strictBakOut = JSON.parse(
    runUnderUmask("0077", [
      process.execPath,
      "scripts/run-backup.mjs",
      "--db-path",
      strictDb,
      "--backup-dir",
      strictBackups,
      "--status-path",
      strictStatus,
      "--alert-log",
      strictAlertLog,
      "--alert-state",
      strictAlertState,
    ]),
  )
  assert.equal(strictBakOut.ok, true)
  assert.equal(modeOf(path.join(strictBackups, strictBakOut.fileName)), 0o600)
  assert.equal(modeOf(`${path.join(strictBackups, strictBakOut.fileName)}.manifest.json`), 0o600)
  assert.equal(modeOf(strictStatus), 0o600)

  const strictCronBackups = path.join(strictDir, "cron-backups")
  const strictCronStatus = path.join(strictDir, "cron-status", "backup-status.json")
  const strictCronOut = JSON.parse(
    runUnderUmask(
      "0077",
      ["sh", path.join(REPO_ROOT, "deploy", "scripts", "backup-cron.sh")],
      {
        TT_APP_DIR: REPO_ROOT,
        DB_PATH: strictDb,
        BACKUP_DIR: strictCronBackups,
        BACKUP_STATUS_PATH: strictCronStatus,
        TT_BACKUP_LOCK: path.join(strictDir, "cron.lock"),
      },
    ),
  )
  assert.equal(strictCronOut.ok, true)
  assert.equal(modeOf(path.join(strictCronBackups, strictCronOut.fileName)), 0o600)
  assert.equal(modeOf(strictCronStatus), 0o600)

  // 6. Pre-existing legacy/stricter files are NEVER auto-recursively chmodded
  const existingStrictFile = path.join(path.dirname(strictDb), "keep-0600.note")
  const existingLegacyFile = path.join(path.dirname(strictDb), "legacy-0644.note")
  fs.writeFileSync(existingStrictFile, "strict\n")
  fs.chmodSync(existingStrictFile, 0o600)
  fs.writeFileSync(existingLegacyFile, "legacy\n")
  fs.chmodSync(existingLegacyFile, 0o644)

  runUnderUmask("0022", [process.execPath, "scripts/migrate.mjs", "--db-path", strictDb])
  assert.equal(modeOf(strictDb), 0o600, "existing 0600 DB must stay 0600 when re-migrated under umask 0022")
  assert.equal(modeOf(existingStrictFile), 0o600, "unrelated 0600 file must not be touched")
  assert.equal(modeOf(existingLegacyFile), 0o644, "legacy file must not be auto-recursively chmodded")
})
