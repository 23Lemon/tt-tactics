import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as OTPAuth from "otpauth"
import { and, eq } from "drizzle-orm"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { mailDeliveryLog, mailQuotaCounters, siteSettings, user as userTable } from "../src/db/schema.mjs"
import { createLocalMockMailer, MailDeliveryError } from "../src/mailer.mjs"
import { createResendMailer } from "../src/resend-mailer.mjs"

const TEST_SECRET = "phase1-test-secret-0123456789abcdef-phase1-test-secret"
const ORIGIN = "http://127.0.0.1:3001"
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))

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
  adminUserIds = [],
  mailer = null,
  nowFn = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-phase1-"))
  const dbPath = path.join(dir, "main.sqlite")
  const ledgerPath = path.join(dir, "ledger.sqlite")
  const database = openDatabase({ dbPath })
  let currentTime = Date.UTC(2026, 11, 20, 12, 0, 0)
  const now = nowFn ?? (() => currentTime)
  const effectiveMailer = mailer ?? createLocalMockMailer({ now })

  const buildStack = (ids = adminUserIds) => {
    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: TEST_SECRET,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: registrationMode,
        ADMIN_USER_IDS: Array.from(ids).join(","),
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001, dbPath },
    )
    const nextAuth = createAuthService({
      db: database.db,
      authConfig,
      mailer: effectiveMailer,
      now,
      rateLimits: {
        signUp: { windowMs: 60_000, max: 500 },
        signIn: { windowMs: 60_000, max: 500 },
        emailVerification: { windowMs: 60_000, max: 500 },
        accountSecurity: { windowMs: 60_000, max: 500 },
        adminMfa: { windowMs: 60_000, max: 500 },
        adminAction: { windowMs: 60_000, max: 500 },
      },
    })
    const nextApp = createApp({ db: database.db, auth: nextAuth, now })
    return { auth: nextAuth, app: nextApp }
  }

  let stack = buildStack(adminUserIds)

  async function req(pathname, { method = "GET", body, jar, headers = {} } = {}) {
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
    const response = await stack.app.request(
      new Request(`${ORIGIN}${pathname}`, { method, headers: reqHeaders, body: payload }),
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
    dir,
    dbPath,
    database,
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
    rebuildWithAdmins(ids) {
      stack.auth.close()
      stack = buildStack(ids)
    },
    setNow(ms) {
      currentTime = ms
    },
    advance(ms) {
      currentTime += ms
    },
    close() {
      stack.auth.close()
      database.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function setupAdmin(h, { username = "admin_p1", password = "AdminPassword!123", email = "admin-p1@example.test" } = {}) {
  const invite = h.auth.invites.createInvite({ label: "admin-init", maxUses: 10, expiresAt: h.now() + 86_400_000 })
  const jar = new CookieJar()
  const signUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar,
    body: { username, password, confirmPassword: password, inviteCode: invite.code, email },
  })
  assert.equal(signUp.status, 200)
  const adminId = signUp.json.user.id
  const verifyMail = h.mailer.latestFor?.(email, "verify-email")
  if (verifyMail?.token) {
    const ver = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`, { jar })
    assert.equal(ver.status, 200)
  }
  h.rebuildWithAdmins([adminId])

  const mfaSetup = await h.req("/api/admin/mfa/setup", {
    method: "POST",
    jar,
    body: { currentPassword: password },
  })
  assert.equal(mfaSetup.status, 200)
  const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)
  const confirm = await h.req("/api/admin/mfa/confirm", {
    method: "POST",
    jar,
    body: { totpCode: totp.generate({ timestamp: h.now() }) },
  })
  assert.equal(confirm.status, 200)
  return { adminId, jar, invite, totp }
}

test("P1-3: REGISTRATION_CLOSED triggered inside Better Auth before-hook returns 403 closed message (not invalid invite)", async () => {
  const h = makeHarness({ registrationMode: "invite-only" })
  try {
    const invite = h.auth.invites.createInvite({ label: "race", maxUses: 5, expiresAt: h.now() + 86_400_000 })

    // Simulate race: mode is invite-only during app.mjs pre-check, then flips to closed before user.create.before runs.
    const origCanUse = h.auth.invites.canUseInvite
    h.auth.invites.canUseInvite = (code) => {
      const pre = origCanUse(code)
      h.db
        .insert(siteSettings)
        .values({ key: "registration_mode", value: "closed", updatedAt: h.now(), updatedBy: "admin" })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: "closed", updatedAt: h.now(), updatedBy: "admin" },
        })
        .run()
      return pre
    }

    const res = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: "race_closed_user",
        password: "Password!123",
        confirmPassword: "Password!123",
        inviteCode: invite.code,
      },
    })
    assert.equal(res.status, 403)
    assert.equal(res.json.code, "REGISTRATION_CLOSED")
    assert.equal(res.json.error, "当前暂停新用户注册。")
    assert.equal(res.json.error.includes("邀请码"), false)

    // Restore open mode -> username without email still registers, auto-logs in, and saves routines to cloud.
    h.auth.invites.canUseInvite = origCanUse
    h.db
      .insert(siteSettings)
      .values({ key: "registration_mode", value: "open", updatedAt: h.now(), updatedBy: "admin" })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: "open", updatedAt: h.now(), updatedBy: "admin" },
      })
      .run()

    const playerJar = new CookieJar()
    const openSignUp = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: playerJar,
      body: {
        username: "nomail_open_ok",
        password: "Password!123",
        confirmPassword: "Password!123",
      },
    })
    assert.equal(openSignUp.status, 200)
    assert.equal(openSignUp.json.user.username, "nomail_open_ok")
    assert.equal(openSignUp.json.user.email, null)

    const listRes = await h.req("/api/routines", { jar: playerJar })
    assert.equal(listRes.status, 200)
    assert.deepEqual(listRes.json.items, [])
  } finally {
    h.close()
  }
})

test("P1-2: admin disableUser/enableUser succeed with admin headers & sanitized feedback even when security alert mail fails", async () => {
  let failAlert = false
  const baseMock = createLocalMockMailer()
  const flakyMailer = {
    provider: "mock",
    async send(message) {
      if (failAlert && message.type === "security-alert") {
        throw new MailDeliveryError(
          "MAIL_QUOTA_EXCEEDED",
          "今日系统邮件发送已达保守保护上限",
          { httpStatus: 429, retryAfterSeconds: 120 },
        )
      }
      return baseMock.send(message)
    },
    latestFor: (...args) => baseMock.latestFor(...args),
  }

  const h = makeHarness({ registrationMode: "invite-only", mailer: flakyMailer })
  try {
    const { jar: adminJar, invite } = await setupAdmin(h)
    const userJar = new CookieJar()
    const reg = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: userJar,
      body: {
        username: "alert_victim",
        password: "Password!123",
        confirmPassword: "Password!123",
        inviteCode: invite.code,
        email: "victim-secret@example.test",
      },
    })
    assert.equal(reg.status, 200)
    const targetId = reg.json.user.id
    const verifyMail = baseMock.latestFor("victim-secret@example.test", "verify-email")
    assert.ok(verifyMail?.token)
    assert.equal(
      (await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`, { jar: userJar })).status,
      200,
    )

    failAlert = true

    const disRes = await h.req(`/api/admin/users/${targetId}/disable`, {
      method: "POST",
      jar: adminJar,
      body: { reason: "合规停用" },
    })
    assert.equal(disRes.status, 200)
    assert.equal(disRes.json.user.disabled, true)
    assert.equal(disRes.json.user.accountStatus, "disabled")
    assert.equal(disRes.json.revokedSessions >= 1, true)
    assert.deepEqual(disRes.json.notification, {
      attempted: true,
      sent: false,
      code: "MAIL_QUOTA_EXCEEDED",
    })
    // Admin response headers strictly preserved!
    assert.equal(disRes.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    assert.equal(disRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
    assert.equal(disRes.headers.get("x-frame-options"), "DENY")
    assert.equal(disRes.headers.get("pragma"), "no-cache")
    // No plaintext email or stack leak in response
    assert.equal(disRes.text.includes("victim-secret@example.test"), false)

    // User session was truly revoked
    const afterDis = await h.req("/api/routines", { jar: userJar })
    assert.equal(afterDis.status, 401)

    // Enable also succeeds despite alert mail failure
    const enRes = await h.req(`/api/admin/users/${targetId}/enable`, {
      method: "POST",
      jar: adminJar,
      body: {},
    })
    assert.equal(enRes.status, 200)
    assert.equal(enRes.json.user.disabled, false)
    assert.equal(enRes.json.user.accountStatus, "active")
    assert.deepEqual(enRes.json.notification, {
      attempted: true,
      sent: false,
      code: "MAIL_QUOTA_EXCEEDED",
    })
    assert.equal(enRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
    assert.equal(enRes.text.includes("victim-secret@example.test"), false)

    // Refreshing users list reflects committed enabled state
    const refreshed = await h.req(`/api/admin/users?q=${targetId}`, { jar: adminJar })
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.json.items[0].disabled, false)
    assert.equal(refreshed.json.items[0].accountStatus, "active")
  } finally {
    h.close()
  }
})

test("P2-1: admin separates account status and email status consistently across summary/filter/search and reports real/unavailable mailQuota", async () => {
  const h = makeHarness({ registrationMode: "open" })
  try {
    const { jar: adminJar } = await setupAdmin(h, {
      username: "admin_p21",
      email: "admin-p21@example.test",
    })

    // 1. Active + Unbound email
    const uUnbound = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "active_unbound", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(uUnbound.status, 200)

    // 2. Active + Pending email
    const uPending = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: "active_pending",
        password: "Password!123",
        confirmPassword: "Password!123",
        email: "pending-search-hit@example.test",
      },
    })
    assert.equal(uPending.status, 200)

    // 3. Disabled + Unbound email
    const uDisabled = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "disabled_unbound", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(uDisabled.status, 200)
    assert.equal(
      (await h.req(`/api/admin/users/${uDisabled.json.user.id}/disable`, { method: "POST", jar: adminJar, body: {} }))
        .status,
      200,
    )

    // 4. Pending deletion + Unbound email
    const delJar = new CookieJar()
    const uDel = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: delJar,
      body: { username: "deleting_unbound", password: "Password!123", confirmPassword: "Password!123" },
    })
    assert.equal(uDel.status, 200)
    assert.equal(
      (
        await h.req("/api/account/deletion/request", {
          method: "POST",
          jar: delJar,
          body: { currentPassword: "Password!123", confirmIdentifier: "deleting_unbound" },
        })
      ).status,
      200,
    )

    const allUsers = await h.req("/api/admin/users", { jar: adminJar })
    assert.equal(allUsers.status, 200)
    // Total = 5: admin (active, verified), active_unbound (active, unbound), active_pending (active, pending),
    // disabled_unbound (disabled, unbound), deleting_unbound (pending_deletion, unbound)
    assert.deepEqual(allUsers.json.summary, {
      total: 5,
      active: 3,
      disabled: 1,
      pendingDeletion: 1,
      emailVerified: 1,
      emailPending: 1,
      emailUnbound: 3,
    })

    // Overview accounts match listUsers summary 1-to-1!
    const ov = await h.req("/api/admin/overview", { jar: adminJar })
    assert.equal(ov.status, 200)
    assert.equal(ov.json.accounts.totalUsers, 5)
    assert.equal(ov.json.accounts.activeUsers, 3)
    assert.equal(ov.json.accounts.disabledUsers, 1)
    assert.equal(ov.json.accounts.pendingDeletionUsers, 1)
    assert.equal(ov.json.accounts.verifiedUsers, 1)
    assert.equal(ov.json.accounts.pendingEmailUsers, 1)
    assert.equal(ov.json.accounts.unboundEmailUsers, 3)

    // Mock mailer -> mailQuota clearly reports unavailable (mock_provider) without leaking secrets
    assert.equal(ov.json.mailQuota.available, false)
    assert.equal(ov.json.mailQuota.status, "unavailable")
    assert.equal(ov.json.mailQuota.reason, "mock_provider")

    // Filters match summary counts
    assert.equal((await h.req("/api/admin/users?status=active", { jar: adminJar })).json.totalMatched, 3)
    assert.equal((await h.req("/api/admin/users?status=disabled", { jar: adminJar })).json.totalMatched, 1)
    assert.equal((await h.req("/api/admin/users?status=pending_deletion", { jar: adminJar })).json.totalMatched, 1)
    assert.equal((await h.req("/api/admin/users?emailStatus=verified", { jar: adminJar })).json.totalMatched, 1)
    assert.equal((await h.req("/api/admin/users?emailStatus=pending", { jar: adminJar })).json.totalMatched, 1)
    assert.equal((await h.req("/api/admin/users?emailStatus=unbound", { jar: adminJar })).json.totalMatched, 3)
    // Combined filter: active + unbound => only active_unbound (1)
    const activeUnbound = await h.req("/api/admin/users?status=active&emailStatus=unbound", { jar: adminJar })
    assert.equal(activeUnbound.json.totalMatched, 1)
    assert.equal(activeUnbound.json.items[0].username, "active_unbound")
    assert.equal(activeUnbound.json.items[0].accountStatus, "active")
    assert.equal(activeUnbound.json.items[0].emailStatus, "unbound")

    // Search by pending_email works and response ONLY exposes masked pendingEmail!
    const searchPending = await h.req("/api/admin/users?q=pending-search-hit", { jar: adminJar })
    assert.equal(searchPending.status, 200)
    assert.equal(searchPending.json.totalMatched, 1)
    assert.equal(searchPending.json.items[0].username, "active_pending")
    assert.equal(searchPending.json.items[0].pendingEmailMasked, "pe***@example.test")
    assert.equal(searchPending.text.includes("pending-search-hit@example.test"), false)

    // Real Resend mailer quota visibility & read-error degradation in /api/admin/overview
    const resendMailer = createResendMailer({
      db: h.db,
      secret: TEST_SECRET,
      mailConfig: {
        provider: "resend",
        apiKey: "re_phase1_real_like_key_9876543210",
        from: "TT Lab <noreply@example.com>",
        dailyLimit: 90,
        monthlyLimit: 2700,
      },
      expectedOrigin: ORIGIN,
      now: h.now,
      minRequestIntervalMs: 0,
      fetchImpl: async () => new Response(JSON.stringify({ id: "msg_p21_1" }), { status: 200 }),
    })
    await resendMailer.send({
      type: "security-alert",
      to: "quota-check@example.test",
      subject: "test",
      text: "hello",
      meta: { event: "quota_test" },
    })
    h.auth.mailer = resendMailer
    const ovReal = await h.req("/api/admin/overview", { jar: adminJar })
    assert.equal(ovReal.status, 200)
    assert.equal(ovReal.json.mailQuota.available, true)
    assert.equal(ovReal.json.mailQuota.status, "available")
    assert.equal(ovReal.json.mailQuota.provider, "resend")
    assert.equal(ovReal.json.mailQuota.daySent, 1)
    assert.equal(ovReal.json.mailQuota.dayReserved, 0)
    assert.equal(ovReal.json.mailQuota.dayUsed, 1)
    assert.equal(ovReal.json.mailQuota.dayLimit, 90)
    assert.equal(ovReal.json.mailQuota.monthUsed, 1)
    assert.equal(ovReal.json.mailQuota.monthLimit, 2700)
    assert.equal(ovReal.text.includes("re_phase1_real_like_key"), false)
    assert.equal(ovReal.text.includes("quota-check@example.test"), false)

    // Quota reader throws -> overview degrades cleanly to unavailable without leaking raw error
    h.auth.mailer = {
      provider: "resend",
      getQuotaStatus() {
        throw new Error("SENSITIVE_SQLITE_PATH_/srv/secret/main.sqlite")
      },
    }
    const ovErr = await h.req("/api/admin/overview", { jar: adminJar })
    assert.equal(ovErr.status, 200)
    assert.equal(ovErr.json.mailQuota.available, false)
    assert.equal(ovErr.json.mailQuota.reason, "read_error")
    assert.equal(ovErr.text.includes("SENSITIVE_SQLITE_PATH"), false)
  } finally {
    h.close()
  }
})

test("P2-4: resend-mailer stale pending reconciliation handles crash/restart, cross-day/month, concurrency CAS, unknown outcome, and orphaned reservedCount", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-p24-"))
  const dbPath = path.join(dir, "main.sqlite")
  const database = openDatabase({ dbPath })
  try {
    let clock = Date.UTC(2026, 11, 10, 23, 59, 50) // 2026-12-10 23:59:50 UTC
    const events = []
    const mailConfig = {
      provider: "resend",
      apiKey: "re_p24_reconcile_key_0123456789abcdef",
      from: "TT Lab <noreply@example.com>",
      dailyLimit: 3,
      monthlyLimit: 5,
      timeoutMs: 1000,
      maxRetries: 0,
    }

    // 1. Simulate crashed process leaving a pending row + reservedCount=1 right before UTC midnight
    let releaseHungFetch
    const hungFetchStarted = new Promise((resolve) => {
      releaseHungFetch = resolve
    })
    let finishHungFetch
    const hungFetch = () =>
      new Promise((resolve) => {
        releaseHungFetch()
        finishHungFetch = resolve
      })

    const mailer1 = createResendMailer({
      db: database.db,
      secret: TEST_SECRET,
      mailConfig,
      expectedOrigin: ORIGIN,
      now: () => clock,
      sleep: async () => {},
      minRequestIntervalMs: 0,
      stalePendingWindowMs: 5_000,
      fetchImpl: hungFetch,
      onEvent: (e) => events.push(e),
    })

    const stalledSendPromise = mailer1.send({
      type: "verify-email",
      to: "crash@example.test",
      token: "tok-crash-1",
      url: `${ORIGIN}/api/auth/verify-email?token=tok-crash-1`,
    })
    await hungFetchStarted

    // While in-flight: reservedCount = 1, sentCount = 0, same-key returns MAIL_IN_FLIGHT
    const midStatus = mailer1.getQuotaStatus()
    assert.equal(midStatus.dayReserved, 1)
    assert.equal(midStatus.daySent, 0)
    assert.equal(midStatus.monthReserved, 1)
    await assert.rejects(
      () =>
        mailer1.send({
          type: "verify-email",
          to: "crash@example.test",
          token: "tok-crash-1",
          url: `${ORIGIN}/api/auth/verify-email?token=tok-crash-1`,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_IN_FLIGHT",
    )

    // 2. Cross-day (same month) restart after stalePendingWindowMs: 2026-12-11 00:00:05 UTC
    clock = Date.UTC(2026, 11, 11, 0, 0, 5)
    let sendCalls = 0
    const mailer2 = createResendMailer({
      db: database.db,
      secret: TEST_SECRET,
      mailConfig,
      expectedOrigin: ORIGIN,
      now: () => clock,
      sleep: async () => {},
      minRequestIntervalMs: 0,
      stalePendingWindowMs: 5_000,
      fetchImpl: async () => {
        sendCalls += 1
        return new Response(JSON.stringify({ id: `msg_${sendCalls}` }), { status: 200 })
      },
      onEvent: (e) => events.push(e),
    })

    // Startup reconciled stale pending row from 2026-12-10 into conservative sentCount!
    const day10Row = database.db
      .select()
      .from(mailQuotaCounters)
      .where(and(eq(mailQuotaCounters.periodType, "day"), eq(mailQuotaCounters.periodKey, "2026-12-10")))
      .get()
    assert.equal(day10Row.reservedCount, 0)
    assert.equal(day10Row.sentCount, 1)

    const statusDay11 = mailer2.getQuotaStatus()
    assert.equal(statusDay11.dayKey, "2026-12-11")
    assert.equal(statusDay11.dayUsed, 0)
    assert.equal(statusDay11.monthKey, "2026-12")
    assert.equal(statusDay11.monthReserved, 0)
    assert.equal(statusDay11.monthSent, 1, "cross-day same-month preserves conservative monthly count")
    assert.equal(statusDay11.monthUsed, 1)
    assert.equal(statusDay11.uncertainCount, 1)
    assert.ok(events.some((e) => e.status === "stale_pending_reconciled" && e.origDayKey === "2026-12-10"))

    // 3. Replaying the EXACT same idempotencyKey must NOT duplicate or re-consume quota!
    await assert.rejects(
      () =>
        mailer2.send({
          type: "verify-email",
          to: "crash@example.test",
          token: "tok-crash-1",
          url: `${ORIGIN}/api/auth/verify-email?token=tok-crash-1`,
        }),
      (err) => err instanceof MailDeliveryError && err.code === "MAIL_DELIVERY_UNCERTAIN",
    )
    assert.equal(sendCalls, 0)
    assert.equal(mailer2.getQuotaStatus().monthUsed, 1)

    // 4. Concurrency CAS: Start active Worker B on day 11, then stalled Worker A wakes up late and succeeds!
    // Worker A must NOT corrupt Worker B's reservedCount or double-increment sentCount!
    let releaseWorkerB
    const workerBStarted = new Promise((resolve) => {
      releaseWorkerB = resolve
    })
    let finishWorkerB
    const mailerB = createResendMailer({
      db: database.db,
      secret: TEST_SECRET,
      mailConfig,
      expectedOrigin: ORIGIN,
      now: () => clock,
      sleep: async () => {},
      minRequestIntervalMs: 0,
      stalePendingWindowMs: 5_000,
      fetchImpl: () =>
        new Promise((resolve) => {
          releaseWorkerB()
          finishWorkerB = resolve
        }),
      onEvent: (e) => events.push(e),
    })

    const workerBPromise = mailerB.send({
      type: "verify-email",
      to: "active-b@example.test",
      token: "tok-b-1",
      url: `${ORIGIN}/api/auth/verify-email?token=tok-b-1`,
    })
    await workerBStarted
    assert.equal(mailer2.getQuotaStatus().dayReserved, 1)
    assert.equal(mailer2.getQuotaStatus().monthReserved, 1)
    assert.equal(mailer2.getQuotaStatus().monthSent, 1)

    // Stalled Worker A wakes up late and returns 200 OK
    finishHungFetch(new Response(JSON.stringify({ id: "msg_late_a" }), { status: 200 }))
    const lateARes = await stalledSendPromise
    assert.equal(lateARes.ok, true)

    // Worker B's reservation MUST still be 1, and monthSent MUST still be 1 (no double-count, no theft)!
    const afterLateA = mailer2.getQuotaStatus()
    assert.equal(afterLateA.dayReserved, 1)
    assert.equal(afterLateA.monthReserved, 1)
    assert.equal(afterLateA.monthSent, 1)
    assert.equal(afterLateA.uncertainCount, 0, "late confirmed 200 resolves uncertain row to sent without double-counting")

    // Now Worker B finishes normally
    finishWorkerB(new Response(JSON.stringify({ id: "msg_b_1" }), { status: 200 }))
    await workerBPromise
    const afterB = mailer2.getQuotaStatus()
    assert.equal(afterB.dayReserved, 0)
    assert.equal(afterB.daySent, 1)
    assert.equal(afterB.monthReserved, 0)
    assert.equal(afterB.monthSent, 2)

    // 5. Cross-month boundary + orphaned reserved_count recovery
    database.db
      .insert(mailQuotaCounters)
      .values({ periodType: "month", periodKey: "2026-12", sentCount: 2, reservedCount: 2, updatedAt: clock })
      .onConflictDoUpdate({
        target: [mailQuotaCounters.periodType, mailQuotaCounters.periodKey],
        set: { reservedCount: 2, updatedAt: clock },
      })
      .run()
    clock = Date.UTC(2027, 0, 1, 0, 5, 0) // 2027-01-01 00:05:00 UTC
    const rec = mailer2.reconcileStalePending()
    assert.equal(rec.orphanedReconciledCount, 2)
    const decRow = database.db
      .select()
      .from(mailQuotaCounters)
      .where(and(eq(mailQuotaCounters.periodType, "month"), eq(mailQuotaCounters.periodKey, "2026-12")))
      .get()
    assert.equal(decRow.reservedCount, 0)
    assert.equal(decRow.sentCount, 4)
    const janStatus = mailer2.getQuotaStatus()
    assert.equal(janStatus.monthKey, "2027-01")
    assert.equal(janStatus.monthUsed, 0)
  } finally {
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("P2-7: two-step change-email Step 2 concurrent target email conflict maps unique constraint to 409 business hint without leaking privacy", async () => {
  const h = makeHarness({ registrationMode: "open" })
  try {
    // Account A registers and verifies email A
    const jarA = new CookieJar()
    const regA = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: jarA,
      body: {
        username: "changer_a",
        password: "Password!123",
        confirmPassword: "Password!123",
        email: "old-a@example.test",
      },
    })
    assert.equal(regA.status, 200)
    const verifyA = h.mailer.latestFor("old-a@example.test", "verify-email")
    assert.equal(
      (await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyA.token)}`, { jar: jarA })).status,
      200,
    )

    // Account A starts two-step email change to target-race@example.test (not yet taken!)
    const startChange = await h.req("/api/auth/change-email", {
      method: "POST",
      jar: jarA,
      body: { currentPassword: "Password!123", newEmail: "target-race@example.test" },
    })
    assert.equal(startChange.status, 200)
    const confirmMail = h.mailer.latestFor("old-a@example.test", "change-email-confirm")
    assert.ok(confirmMail?.token)

    // Step 1 confirm on old email -> issues Step 2 verification link to target-race@example.test
    const step1 = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(confirmMail.token)}`, { jar: jarA })
    assert.equal(step1.status, 200)
    const step2Mail = h.mailer.latestFor("target-race@example.test", "change-email-verify")
    assert.ok(step2Mail?.token)

    // Concurrently, Account B claims & verifies target-race@example.test before Account A finishes Step 2!
    const jarB = new CookieJar()
    const regB = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      jar: jarB,
      body: {
        username: "winner_b",
        password: "Password!123",
        confirmPassword: "Password!123",
        email: "target-race@example.test",
      },
    })
    assert.equal(regB.status, 200)
    const verifyB = h.mailer.latestFor("target-race@example.test", "verify-email")
    assert.equal(
      (await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyB.token)}`, { jar: jarB })).status,
      200,
    )

    // Account A now clicks Step 2 (API JSON request) -> 409 EMAIL_CHANGE_CONFLICT, no 500, no SQLite/other-user leak!
    const step2Json = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(step2Mail.token)}`, { jar: jarA })
    assert.equal(step2Json.status, 409)
    assert.equal(step2Json.json.code, "EMAIL_CHANGE_CONFLICT")
    assert.match(step2Json.json.error, /原绑定邮箱保持不变/)
    assert.equal(/UNIQUE|SQLITE|winner_b/i.test(step2Json.text), false)

    // Browser navigation click -> redirects cleanly to /?authAction=change-email&status=error&code=EMAIL_CHANGE_CONFLICT
    const step2Nav = await h.req(
      `/api/auth/verify-email?token=${encodeURIComponent(step2Mail.token)}&callbackURL=${encodeURIComponent(`${ORIGIN}/?authAction=change-email&status=success`)}`,
      { jar: jarA, headers: { Accept: "text/html" } },
    )
    assert.equal(step2Nav.status, 302)
    const loc = new URL(step2Nav.headers.get("location"))
    assert.equal(loc.searchParams.get("authAction"), "change-email")
    assert.equal(loc.searchParams.get("status"), "error")
    assert.equal(loc.searchParams.get("code"), "EMAIL_CHANGE_CONFLICT")

    // Account A's original email & session remain intact; Account B keeps target-race@example.test
    const sessA = await h.req("/api/auth/get-session", { jar: jarA })
    assert.equal(sessA.status, 200)
    assert.equal(sessA.json.user.email, "old-a@example.test")
    const userBRow = h.db.select().from(userTable).where(eq(userTable.username, "winner_b")).get()
    assert.equal(userBRow.email, "target-race@example.test")
  } finally {
    h.close()
  }
})

test("P3-Dockerfile: unused routine-card.mjs removed and all copied/imported lib/*.mjs transitive dependencies are complete", () => {
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "server", "Dockerfile"), "utf8")
  assert.equal(dockerfile.includes("routine-card.mjs"), false, "unused routine-card.mjs should not be copied into server image")

  const copied = new Set([...dockerfile.matchAll(/COPY --chown=node:node (lib\/[^\s]+)/g)].map((m) => m[1]))
  const importRe = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g

  // Every copied lib file's relative transitive imports must also be copied
  for (const relFile of copied) {
    const absFile = path.join(REPO_ROOT, relFile)
    assert.equal(fs.existsSync(absFile), true, `copied file exists: ${relFile}`)
    const src = fs.readFileSync(absFile, "utf8")
    for (const m of src.matchAll(importRe)) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(absFile), m[1]))
      assert.equal(copied.has(target), true, `transitive import missing from Dockerfile: ${relFile} -> ${target}`)
    }
  }

  // Every lib file transitively imported by server/src and server/scripts must be copied
  const queue = []
  for (const dir of ["server/src", "server/scripts"]) {
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (ent.name.endsWith(".mjs")) queue.push(p)
      }
    }
    walk(path.join(REPO_ROOT, dir))
  }
  const visited = new Set()
  while (queue.length) {
    const file = queue.pop()
    if (visited.has(file)) continue
    visited.add(file)
    const rel = path.relative(REPO_ROOT, file)
    if (rel.startsWith("lib/")) {
      assert.equal(copied.has(rel), true, `server transitive lib import missing from Dockerfile: ${rel}`)
    }
    const src = fs.readFileSync(file, "utf8")
    for (const m of src.matchAll(importRe)) {
      const target = path.resolve(path.dirname(file), m[1])
      if (fs.existsSync(target) && fs.statSync(target).isFile()) queue.push(target)
    }
  }
})
