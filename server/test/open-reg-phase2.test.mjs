import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { eq } from "drizzle-orm"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import {
  DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_MAX,
  DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_WINDOW_SECONDS,
  DEFAULT_SIGNUP_RATE_LIMIT_IP_MAX,
  DEFAULT_SIGNUP_RATE_LIMIT_IP_WINDOW_SECONDS,
  resolveAuthConfig,
} from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { user as userTable } from "../src/db/schema.mjs"
import { createLocalMockMailer, MailDeliveryError } from "../src/mailer.mjs"

const TEST_SECRET = "phase2-test-secret-0123456789abcdef-phase2-test-secret"
const ORIGIN = "http://127.0.0.1:3001"

class CookieJar {
  constructor() {
    this.cookies = new Map()
  }
  storeFrom(response) {
    const setCookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : response.headers.get("set-cookie")
          ? [response.headers.get("set-cookie")]
          : []
    for (const raw of setCookies) {
      const first = raw.split(";")[0]
      const idx = first.indexOf("=")
      if (idx === -1) continue
      const name = first.slice(0, idx).trim()
      const value = first.slice(idx + 1).trim()
      if (!value || /max-age=0/i.test(raw)) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }
  header() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ")
  }
}

function makeHarness({
  registrationMode = "invite-only",
  envOverrides = {},
  rateLimits = undefined,
  mailer = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-phase2-"))
  const dbPath = path.join(dir, "main.sqlite")
  const ledgerPath = path.join(dir, "ledger.sqlite")
  const database = openDatabase({ dbPath })
  let currentTime = Date.UTC(2026, 11, 21, 10, 0, 0)
  const now = () => currentTime
  const effectiveMailer = mailer ?? createLocalMockMailer({ now })

  const buildStack = (adminIds = []) => {
    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: TEST_SECRET,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: registrationMode,
        ADMIN_USER_IDS: Array.from(adminIds).join(","),
        REVOCATION_LEDGER_PATH: ledgerPath,
        ...envOverrides,
      },
      { host: "127.0.0.1", port: 3001, dbPath },
    )
    const auth = createAuthService({
      db: database.db,
      authConfig,
      mailer: effectiveMailer,
      now,
      ...(rateLimits ? { rateLimits } : {}),
    })
    const app = createApp({ db: database.db, auth, now })
    return { auth, app }
  }

  let stack = buildStack([])

  async function req(pathname, { method = "GET", body, jar, headers = {}, remoteAddress = "127.0.0.1" } = {}) {
    const reqHeaders = new Headers(headers)
    if (jar) {
      const cookie = jar.header()
      if (cookie) reqHeaders.set("Cookie", cookie)
    }
    if (method !== "GET" && method !== "HEAD" && !reqHeaders.has("Origin")) {
      reqHeaders.set("Origin", ORIGIN)
    }
    let payload
    if (body !== undefined) {
      reqHeaders.set("Content-Type", "application/json")
      payload = JSON.stringify(body)
    }
    const response = await stack.app.fetch(
      new Request(`${ORIGIN}${pathname}`, { method, headers: reqHeaders, body: payload }),
      { incoming: { socket: { remoteAddress } } },
    )
    if (jar) jar.storeFrom(response)
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, headers: response.headers, json, text }
  }

  return {
    db: database.db,
    get auth() {
      return stack.auth
    },
    get app() {
      return stack.app
    },
    mailer: effectiveMailer,
    req,
    now,
    advance(ms) {
      currentTime += ms
    },
    rebuildWithAdmins(ids) {
      stack.auth.close()
      stack = buildStack(ids)
    },
    close() {
      stack.auth.close()
      database.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("P1-1: GET /api/auth/registration-policy returns minimal no-store mode, reflects live switches, blocks cross-site, and fails closed on DB error", async () => {
  const h = makeHarness({
    registrationMode: "invite-only",
    rateLimits: { signUp: { windowMs: 60_000, max: 100 }, signUpGlobal: { windowMs: 60_000, max: 100 } },
  })
  try {
    // 1. Public unauthenticated read returns strictly { mode } with strict no-store headers
    const p1 = await h.req("/api/auth/registration-policy")
    assert.equal(p1.status, 200)
    assert.deepEqual(p1.json, { mode: "invite-only" })
    assert.equal(p1.headers.get("cache-control"), "no-store, no-cache, must-revalidate")
    assert.equal(p1.headers.get("pragma"), "no-cache")
    assert.equal(p1.headers.get("expires"), "0")

    // Cross-site probe blocked
    const crossSite = await h.req("/api/auth/registration-policy", {
      headers: { "Sec-Fetch-Site": "cross-site" },
    })
    assert.equal(crossSite.status, 403)

    // 2. Setup admin & switch modes live: open -> closed -> invite-only
    const invite = h.auth.invites.createInvite({ label: "admin", maxUses: 5, expiresAt: h.now() + 86_400_000 })
    const adminJar = new CookieJar()
    const regAdmin = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: adminJar,
      body: {
        username: "admin_p11",
        password: "AdminPassword!123",
        confirmPassword: "AdminPassword!123",
        inviteCode: invite.code,
        email: "admin-p11@example.test",
      },
    })
    assert.equal(regAdmin.status, 200)
    const verifyMail = h.mailer.latestFor("admin-p11@example.test", "verify-email")
    assert.equal((await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`, { jar: adminJar })).status, 200)
    h.rebuildWithAdmins([regAdmin.json.user.id])

    const mfaSetup = await h.req("/api/admin/mfa/setup", {
      method: "POST",
      jar: adminJar,
      body: { currentPassword: "AdminPassword!123" },
    })
    const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)
    assert.equal(
      (await h.req("/api/admin/mfa/confirm", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: h.now() }) } })).status,
      200,
    )

    // Switch to open -> public policy returns open & signup works without invite code
    assert.equal(
      (await h.req("/api/admin/settings/registration", { method: "PUT", jar: adminJar, body: { mode: "open" } })).status,
      200,
    )
    assert.deepEqual((await h.req("/api/auth/registration-policy")).json, { mode: "open" })

    const openUserJar = new CookieJar()
    const openSignUp = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: openUserJar,
      body: { username: "open_guest_01", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(openSignUp.status, 200)

    // Switch to closed -> policy returns closed, signup returns 403 REGISTRATION_CLOSED, sign-in & password reset still work!
    assert.equal(
      (await h.req("/api/admin/settings/registration", { method: "PUT", jar: adminJar, body: { mode: "closed" } })).status,
      200,
    )
    assert.deepEqual((await h.req("/api/auth/registration-policy")).json, { mode: "closed" })

    const closedSignUp = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "blocked_closed", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(closedSignUp.status, 403)
    assert.equal(closedSignUp.json.code, "REGISTRATION_CLOSED")

    const signInWhileClosed = await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "open_guest_01", password: "Password!123" },
    })
    assert.equal(signInWhileClosed.status, 200)

    const resetWhileClosed = await h.req("/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "admin-p11@example.test" },
    })
    assert.equal(resetWhileClosed.status, 200)

    // DB read error -> registration-policy fails closed with 503 AUTH_STORAGE_UNAVAILABLE
    h.db.$client.exec("DROP TABLE site_settings")
    const failClosed = await h.req("/api/auth/registration-policy")
    assert.equal(failClosed.status, 503)
    assert.equal(failClosed.json.code, "AUTH_STORAGE_UNAVAILABLE")
  } finally {
    h.close()
  }
})

test("P2-2: signup rate limit defaults to 30/15m per IP + configurable global protection with accurate wait hints and failure protection", async () => {
  // 1. Default config verification
  const defaultCfg = resolveAuthConfig({
    AUTH_SECRET: TEST_SECRET,
    APP_ORIGIN: ORIGIN,
  })
  assert.equal(DEFAULT_SIGNUP_RATE_LIMIT_IP_WINDOW_SECONDS, 900)
  assert.equal(DEFAULT_SIGNUP_RATE_LIMIT_IP_MAX, 30)
  assert.equal(DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_WINDOW_SECONDS, 900)
  assert.equal(DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_MAX, 180)
  assert.deepEqual(defaultCfg.rateLimits.signUp, { windowMs: 900_000, max: 30 })
  assert.deepEqual(defaultCfg.rateLimits.signUpGlobal, { windowMs: 900_000, max: 180 })

  // Invalid config: global < ip rejected
  assert.throws(
    () =>
      resolveAuthConfig({
        AUTH_SECRET: TEST_SECRET,
        APP_ORIGIN: ORIGIN,
        RATE_LIMIT_SIGNUP_IP_MAX: "50",
        RATE_LIMIT_SIGNUP_GLOBAL_MAX: "20",
      }),
    /RATE_LIMIT_SIGNUP_GLOBAL_MAX/,
  )

  // 2. Runtime enforcement: per-IP cap (2/15m) + global cap (3/15m) across distinct X-Real-IPs
  const h = makeHarness({
    registrationMode: "open",
    envOverrides: {
      TRUST_PROXY: "loopback",
      RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS: "900",
      RATE_LIMIT_SIGNUP_IP_MAX: "2",
      RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS: "900",
      RATE_LIMIT_SIGNUP_GLOBAL_MAX: "3",
    },
  })
  try {
    // IP A: 2 attempts allowed
    for (let i = 1; i <= 2; i += 1) {
      const ok = await h.req("/api/auth/sign-up/username", {
        method: "POST",
        headers: { "X-Real-IP": "198.51.100.10" },
        body: { username: `ipa_user_${i}`, password: "Password!123", confirmPassword: "Password!123" },
      })
      assert.equal(ok.status, 200)
    }

    // Advance 90 seconds -> 3rd attempt from IP A hits per-IP 429 with accurate wait hint (13 分 30 秒)
    h.advance(90_000)
    const ipBlocked = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      headers: { "X-Real-IP": "198.51.100.10" },
      body: { username: "ipa_user_3", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(ipBlocked.status, 429)
    assert.equal(ipBlocked.json.code, "RATE_LIMITED")
    assert.equal(ipBlocked.json.retryAfterSeconds, 810)
    assert.equal(ipBlocked.headers.get("retry-after"), "810")
    assert.match(ipBlocked.json.error, /13 分 30 秒/)

    // IP B: 1st attempt succeeds (global count reaches 3)
    const ipBOk = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      headers: { "X-Real-IP": "198.51.100.20" },
      body: { username: "ipb_user_1", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(ipBOk.status, 200)

    // IP C: 1st attempt hits site-wide global protection (429 SIGNUP_GLOBAL_RATE_LIMITED) with accurate wait hint!
    const globalBlocked = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      headers: { "X-Real-IP": "198.51.100.30" },
      body: { username: "ipc_user_1", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(globalBlocked.status, 429)
    assert.equal(globalBlocked.json.code, "SIGNUP_GLOBAL_RATE_LIMITED")
    assert.equal(globalBlocked.json.retryAfterSeconds, 810)
    assert.equal(globalBlocked.headers.get("retry-after"), "810")
    assert.match(globalBlocked.json.error, /全站保护/)
    assert.match(globalBlocked.json.error, /13 分 30 秒/)
  } finally {
    h.close()
  }
})

test("P2-3: bindPendingEmail preserves pending_email on mail failure, reports pendingEmailSaved, enforces X-TT-Expected-Account, and supports resend/update", async () => {
  let failBindMail = true
  const baseMock = createLocalMockMailer()
  const controlledMailer = {
    provider: "mock",
    async send(message) {
      if (failBindMail && message.type === "verify-email") {
        throw new MailDeliveryError(
          "MAIL_RATE_LIMITED",
          "邮件发送频率受限，请稍后重试。",
          { httpStatus: 429, retryAfterSeconds: 45 },
        )
      }
      return baseMock.send(message)
    },
    latestFor: (...args) => baseMock.latestFor(...args),
  }

  const h = makeHarness({
    registrationMode: "open",
    mailer: controlledMailer,
    rateLimits: {
      signUp: { windowMs: 60_000, max: 100 },
      signUpGlobal: { windowMs: 60_000, max: 100 },
      emailVerification: { windowMs: 60_000, max: 100 },
    },
  })
  try {
    const jarA = new CookieJar()
    const regA = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: jarA,
      body: { username: "bind_fail_user", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(regA.status, 200)
    const userAId = regA.json.user.id

    // Mismatched X-TT-Expected-Account is rejected 409 without mutating DB!
    const mismatch = await h.req("/api/auth/bind-email", {
      method: "POST",
      jar: jarA,
      headers: { "X-TT-Expected-Account": "wrong-account-id" },
      body: { email: "should-not-save@example.test", currentPassword: "Password!123" },
    })
    assert.equal(mismatch.status, 409)
    assert.equal(mismatch.json.code, "ACCOUNT_MISMATCH")
    assert.equal(
      h.db.select().from(userTable).where(eq(userTable.id, userAId)).get().pendingEmail,
      null,
    )

    // Bind email while mailer fails -> pending_email IS persisted & response explicitly reports pendingEmailSaved=true!
    const bindFail = await h.req("/api/auth/bind-email", {
      method: "POST",
      jar: jarA,
      headers: { "X-TT-Expected-Account": userAId },
      body: { email: "saved-pending@example.test", currentPassword: "Password!123" },
    })
    assert.equal(bindFail.status, 429)
    assert.equal(bindFail.json.code, "MAIL_RATE_LIMITED")
    assert.equal(bindFail.json.pendingEmailSaved, true)
    assert.equal(bindFail.json.pendingEmail, "saved-pending@example.test")
    assert.equal(bindFail.json.retryAfterSeconds, 45)
    assert.equal(bindFail.headers.get("retry-after"), "45")
    assert.match(bindFail.json.error, /已保存.*验证邮件发送失败/)

    // Live session immediately reflects persisted pendingEmail!
    const sess = await h.req("/api/auth/get-session", { jar: jarA })
    assert.equal(sess.status, 200)
    assert.equal(sess.json.user.pendingEmail, "saved-pending@example.test")
    assert.equal(sess.json.user.emailVerified, false)

    // Resend with mismatched account header blocked 409
    const resendMismatch = await h.req("/api/auth/send-verification-email", {
      method: "POST",
      jar: jarA,
      headers: { "X-TT-Expected-Account": "wrong-account-id" },
      body: { email: "saved-pending@example.test" },
    })
    assert.equal(resendMismatch.status, 409)
    assert.equal(resendMismatch.json.code, "ACCOUNT_MISMATCH")

    // Mailer recovers -> resend succeeds & verification completes cleanly!
    failBindMail = false
    const resendOk = await h.req("/api/auth/send-verification-email", {
      method: "POST",
      jar: jarA,
      headers: { "X-TT-Expected-Account": userAId },
      body: { email: "saved-pending@example.test" },
    })
    assert.equal(resendOk.status, 200)
    const mail = baseMock.latestFor("saved-pending@example.test", "verify-email")
    assert.ok(mail?.token)

    const verifyOk = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`, { jar: jarA })
    assert.equal(verifyOk.status, 200)
    const sessAfter = await h.req("/api/auth/get-session", { jar: jarA })
    assert.equal(sessAfter.json.user.email, "saved-pending@example.test")
    assert.equal(sessAfter.json.user.emailVerified, true)
    assert.equal(sessAfter.json.user.pendingEmail, null)
  } finally {
    h.close()
  }
})
