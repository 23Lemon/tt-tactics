import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { eq } from "drizzle-orm"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { DEFAULT_FAILED_LOGIN_WINDOW_MS, FAILED_LOGIN_ALERT_THRESHOLD, createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { session as sessionTable } from "../src/db/schema.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"

const ORIGIN = "http://127.0.0.1:3001"
const BASE_STEPS = [
  {
    family: "hook",
    spin: "sideUnder",
    zone: "fh-short",
    strength: "medium",
    position: -1,
    pace: "normal",
    distance: 30,
  },
  { tech: "fhPushControl", zone: "bh-long" },
  { tech: "bhRushUnder", zone: "fh-long" },
]

function makeCookieJar() {
  const cookies = new Map()
  return {
    capture(response) {
      const list =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [response.headers.get("set-cookie")].filter(Boolean)
      for (const raw of list) {
        const firstPart = raw.split(";")[0]
        const eqIdx = firstPart.indexOf("=")
        if (eqIdx === -1) continue
        const name = firstPart.slice(0, eqIdx).trim()
        const value = firstPart.slice(eqIdx + 1).trim()
        if (!value || /max-age=0/i.test(raw)) {
          cookies.delete(name)
        } else {
          cookies.set(name, value)
        }
      }
    },
    get(name) {
      return cookies.get(name) ?? ""
    },
    values() {
      return Array.from(cookies.values())
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
  }
}

function createAuthTestHarness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-auth-"))
  const dbPath = path.join(dir, "auth.sqlite")
  const database = openDatabase({ dbPath })
  const secret = options.secret ?? randomBytes(32).toString("hex")
  let currentTime = options.initialNow ?? Date.now()
  const now = () => currentTime
  const logs = []
  const mailer = createLocalMockMailer({
    now,
    onEvent: (event) => logs.push(JSON.stringify(event)),
  })

  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: options.registrationMode ?? "invite-only",
      ADMIN_USER_IDS: (options.adminUserIds ?? []).join(","),
      PASSWORD_RESET_TTL_SECONDS: String(options.passwordResetTtlSeconds ?? 900),
      ADMIN_SESSION_TTL_SECONDS: String(options.adminSessionTtlSeconds ?? 900),
    },
    { host: "127.0.0.1", port: 3001 },
  )

  const authService = createAuthService({
    db: database.db,
    authConfig,
    mailer,
    rateLimits: options.rateLimits ?? {},
    now,
    onLog: (entry) => logs.push(JSON.stringify(entry)),
  })

  const app = createApp({
    db: database.db,
    auth: authService,
    now,
  })

  t.after(() => {
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function req(
    pathname,
    { method = "GET", body, jar = null, headers = {}, omitOrigin = false } = {},
  ) {
    const reqHeaders = new Headers()
    if (!omitOrigin) reqHeaders.set("Origin", ORIGIN)
    if (jar && jar.header()) reqHeaders.set("Cookie", jar.header())
    if (body !== undefined) reqHeaders.set("Content-Type", "application/json")
    for (const [k, v] of Object.entries(headers)) {
      reqHeaders.set(k, v)
    }

    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers: reqHeaders,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (jar) jar.capture(res)
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, json, headers: res.headers, text }
  }

  let signUpSeq = 0
  async function registerAndVerify({ username, name, email, password, inviteCode }) {
    signUpSeq += 1
    const resolvedUsername =
      username ??
      `u_${String(email ?? "player")
        .split("@")[0]
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .slice(0, 15)}_${signUpSeq}`
    const signUpRes = await req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: resolvedUsername, name, email, password, inviteCode },
    })
    assert.equal(signUpRes.status, 200)
    const verifyMail = mailer.latestFor(email, "verify-email")
    assert.ok(verifyMail?.token, "verification email should be captured in memory")
    const verifyRes = await req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`)
    assert.equal(verifyRes.status, 200)
    return { user: signUpRes.json.user, verifyMail }
  }

  return {
    dir,
    dbPath,
    database,
    secret,
    authService,
    app,
    mailer,
    logs,
    req,
    registerAndVerify,
    advanceTime(ms) {
      currentTime += ms
    },
    getNow: now,
  }
}

function dumpAllDatabaseText(sqlite) {
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name)
  const chunks = []
  for (const tableName of tables) {
    const rows = sqlite.prepare(`SELECT * FROM "${tableName}"`).all()
    chunks.push(JSON.stringify(rows))
  }
  return chunks.join("\n")
}

test("incremental migration 0001 upgrades an existing Batch 2 (0000-only) database without data loss", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-mig-"))
  const dbPath = path.join(dir, "legacy-b2.sqlite")
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Seed a database with ONLY 0000_initial_sync.sql and existing routine/preference rows.
  const initialSql = fs.readFileSync(
    new URL("../drizzle/0000_initial_sync.sql", import.meta.url),
    "utf8",
  )
  const rawDb = new Database(dbPath)
  try {
    rawDb.pragma("journal_mode = WAL")
    rawDb.exec(
      "CREATE TABLE `__drizzle_migrations` (`id` SERIAL PRIMARY KEY, `hash` text NOT NULL, `created_at` numeric)",
    )
    for (const statement of initialSql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim()
      if (trimmed) rawDb.exec(trimmed)
    }
    rawDb
      .prepare("INSERT INTO `__drizzle_migrations` (`hash`, `created_at`) VALUES (?, ?)")
      .run("seed-0000", 1765857600000)

    const routineId = randomUUID()
    rawDb
      .prepare(
        "INSERT INTO `routines` (`id`, `owner`, `title`, `mode`, `hand`, `my_hand`, `steps`, `category`, `note`, `reviews`, `status`, `revision`, `updated_at`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        routineId,
        "legacy-owner",
        "既有第2批套路",
        "serve",
        "right",
        "right",
        JSON.stringify(BASE_STEPS),
        "主力",
        "",
        "[]",
        "using",
        2,
        1765857600000,
      )
  } finally {
    rawDb.close()
  }

  // Upgrade via openDatabase (runs 0001_auth_and_security.sql incrementally) and repeat migrate().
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
    for (const expected of [
      "routines",
      "player_preferences",
      "routine_imports",
      "user",
      "session",
      "account",
      "verification",
      "invite_codes",
      "invite_redemptions",
      "consumed_tokens",
      "admin_mfa",
      "admin_recovery_codes",
      "admin_sessions",
      "security_events",
    ]) {
      assert.ok(tables.has(expected), `table ${expected} should exist after incremental migration`)
    }

    const legacyRoutine = upgraded.sqlite
      .prepare("SELECT title, revision FROM routines WHERE owner = ?")
      .get("legacy-owner")
    assert.deepEqual(legacyRoutine, { title: "既有第2批套路", revision: 2 })
  } finally {
    upgraded.close()
  }
})

test("invite-only registration enforces expiry, disable, maxUses concurrency, allows duplicate nicknames, and blocks closed direct email sign-up", async (t) => {
  const h = createAuthTestHarness(t)

  // Missing and bogus invite codes are rejected.
  const noInvite = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "no_invite_01", name: "球友", email: "no-invite@example.test", password: "Password!1234" },
  })
  assert.equal(noInvite.status, 403)

  // Disabled invite is rejected.
  const disabledInvite = h.authService.invites.createInvite({ maxUses: 5, expiresInMs: 60_000 })
  h.authService.invites.disableInvite(disabledInvite.id)
  const disabledRes = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "disabled_inv_01",
      name: "球友",
      email: "disabled@example.test",
      password: "Password!1234",
      inviteCode: disabledInvite.code,
    },
  })
  assert.equal(disabledRes.status, 403)

  // Expired invite is rejected.
  const expiringInvite = h.authService.invites.createInvite({ maxUses: 5, expiresInMs: 5_000 })
  h.advanceTime(6_000)
  const expiredRes = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "expired_inv_01",
      name: "球友",
      email: "expired@example.test",
      password: "Password!1234",
      inviteCode: expiringInvite.code,
    },
  })
  assert.equal(expiredRes.status, 403)

  // Legacy direct email-only sign-up is permanently closed and never consumes a valid invite.
  const singleUse = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000 })
  const closedDirectEmail = await h.req("/api/auth/sign-up/email", {
    method: "POST",
    body: {
      name: "旧直注",
      email: "legacy-direct@example.test",
      password: "Password!1234",
      inviteCode: singleUse.code,
    },
  })
  assert.equal(closedDirectEmail.status, 400)
  assert.equal(closedDirectEmail.json.code, "EMAIL_SIGNUP_DISABLED")
  assert.equal(h.authService.invites.getInviteById(singleUse.id).usedCount, 0)
  assert.equal(h.mailer.latestFor("legacy-direct@example.test", "verify-email"), null)

  // Concurrent race on a single-use invite: strictly 1 succeeds, rest fail with 403.
  const raceResults = await Promise.all(
    [1, 2, 3, 4, 5].map((idx) =>
      h.req("/api/auth/sign-up/username", {
        method: "POST",
        body: {
          username: `race_player_${idx}`,
          name: "重复昵称球友",
          email: `race-${idx}@example.test`,
          password: "Password!1234",
          inviteCode: singleUse.code,
        },
      }),
    ),
  )
  const succeeded = raceResults.filter((r) => r.status === 200)
  const rejected = raceResults.filter((r) => r.status === 403)
  assert.equal(succeeded.length, 1, "only one concurrent signup may consume a maxUses=1 invite")
  assert.equal(rejected.length, 4)
  assert.equal(h.authService.invites.getInviteById(singleUse.id).usedCount, 1)

  // Duplicate nickname with a distinct username succeeds with another valid invite.
  const secondInvite = h.authService.invites.createInvite({ maxUses: 2, expiresInMs: 600_000 })
  const dupNick = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "second_nick_02",
      name: "重复昵称球友",
      email: "second-nick@example.test",
      password: "Password!1234",
      inviteCode: secondInvite.code,
    },
  })
  assert.equal(dupNick.status, 200)
  assert.equal(dupNick.json.user.name, "重复昵称球友")
  assert.notEqual(dupNick.json.user.id, succeeded[0].json.user.id)
})

test("sign-up auto-signs in and unlocks cloud sync immediately; email verification stays real, single-use, and gates password recovery", async (t) => {
  const h = createAuthTestHarness(t)
  const invite = h.authService.invites.createInvite({ maxUses: 3, expiresInMs: 600_000 })

  // Register user A with required username + optional email -> auto-signs in immediately and can sync cloud data while email stays pending/unverified.
  const jarA = makeCookieJar()
  const signUpA = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jarA,
    body: {
      username: "alice_tt_01",
      name: "选手甲",
      email: "alice@example.test",
      password: "AlicePassword!1",
      inviteCode: invite.code,
    },
  })
  assert.equal(signUpA.status, 200)
  assert.equal(signUpA.json.user.username, "alice_tt_01")
  assert.equal(signUpA.json.user.email, null)
  assert.equal(signUpA.json.user.pendingEmail, "alice@example.test")
  assert.equal(signUpA.json.user.emailVerified, false)
  assert.ok(jarA.header().includes("better-auth.session_token="))

  // Cloud sync is immediately usable even before email verification.
  const preVerifyRoutines = await h.req("/api/routines", { jar: jarA })
  assert.equal(preVerifyRoutines.status, 200)

  // Unverified email CANNOT receive password reset email.
  const resetBlocked = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "alice@example.test" },
  })
  assert.equal(resetBlocked.status, 200)
  assert.equal(h.mailer.latestFor("alice@example.test", "reset-password"), null)

  // Verify email via local mock mailer token (single-use) in a fresh browser -> establishes valid session!
  const verifyMail = h.mailer.latestFor("alice@example.test", "verify-email")
  assert.ok(verifyMail?.token)
  const freshVerifyJar = makeCookieJar()
  const verifyRes = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`, {
    jar: freshVerifyJar,
  })
  assert.equal(verifyRes.status, 200)
  assert.ok(freshVerifyJar.header().includes("better-auth.session_token="))

  // Replaying the same verification token is rejected.
  const replayVerify = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`)
  assert.equal(replayVerify.status, 400)

  // Login and sync routines & preferences.
  const signInA = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    jar: jarA,
    body: { email: "alice@example.test", password: "AlicePassword!1" },
  })
  assert.equal(signInA.status, 200)

  const routineId = randomUUID()
  const createRoutine = await h.req("/api/routines", {
    method: "POST",
    jar: jarA,
    body: {
      id: routineId,
      title: "甲的勾手发抢",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "using",
      steps: BASE_STEPS,
    },
  })
  assert.equal(createRoutine.status, 201)

  // Register & verify user B; confirm B cannot see A's routines.
  await h.registerAndVerify({
    name: "选手乙",
    email: "bob@example.test",
    password: "BobPassword!1",
    inviteCode: invite.code,
  })
  const jarB = makeCookieJar()
  const signInB = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    jar: jarB,
    body: { email: "bob@example.test", password: "BobPassword!1" },
  })
  assert.equal(signInB.status, 200)

  const listB = await h.req("/api/routines", { jar: jarB })
  assert.equal(listB.status, 200)
  assert.equal(listB.json.items.length, 0)

  // Logout invalidates session on business routes.
  const signOutA = await h.req("/api/auth/sign-out", { method: "POST", jar: jarA, body: {} })
  assert.equal(signOutA.status, 200)
  const afterSignOut = await h.req("/api/routines", { jar: jarA })
  assert.equal(afterSignOut.status, 401)
})

test("multi-device 30-day sliding renewal, single/other/all revocation, and cross-user isolation", async (t) => {
  const h = createAuthTestHarness(t)
  const invite = h.authService.invites.createInvite({ maxUses: 2, expiresInMs: 600_000 })

  const { user: alice } = await h.registerAndVerify({
    name: "多设备球友",
    email: "multi@example.test",
    password: "MultiPassword!1",
    inviteCode: invite.code,
  })
  await h.registerAndVerify({
    name: "旁观球友",
    email: "other@example.test",
    password: "OtherPassword!1",
    inviteCode: invite.code,
  })

  const jarA = makeCookieJar()
  const jarB = makeCookieJar()
  const jarC = makeCookieJar()
  const jarOther = makeCookieJar()

  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarA,
        headers: { "User-Agent": "DeviceA/1.0" },
        body: { email: "multi@example.test", password: "MultiPassword!1" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarB,
        headers: { "User-Agent": "DeviceB/2.0" },
        body: { email: "multi@example.test", password: "MultiPassword!1" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarC,
        headers: { "User-Agent": "DeviceC/3.0" },
        body: { email: "multi@example.test", password: "MultiPassword!1" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarOther,
        body: { email: "other@example.test", password: "OtherPassword!1" },
      })
    ).status,
    200,
  )

  // New-device login should trigger security alerts for Device B and Device C.
  const deviceAlerts = h.mailer
    .listFor("multi@example.test", "security-alert")
    .filter((m) => m.meta?.event === "new_device_login")
  assert.ok(deviceAlerts.length >= 2, "new device logins must send security alerts")

  // Verify 30-day session sliding renewal by backdating Device A's expires_at by 2 days.
  const listBefore = await h.req("/api/auth/sessions", { jar: jarA })
  assert.equal(listBefore.status, 200)
  assert.ok(listBefore.json.sessions.length >= 3)
  const sessionA = listBefore.json.sessions.find((s) => s.isCurrent)
  assert.ok(sessionA)
  assert.ok(sessionA.token.startsWith("sha256:"), "listed session token must be hashed digest")

  const twoDaysAgoExpiry = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000)
  h.database.db
    .update(sessionTable)
    .set({ expiresAt: twoDaysAgoExpiry })
    .where(eq(sessionTable.id, sessionA.id))
    .run()

  const slideRes = await h.req("/api/routines", { jar: jarA })
  assert.equal(slideRes.status, 200)
  const refreshedRow = h.database.db
    .select({ expiresAt: sessionTable.expiresAt })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionA.id))
    .get()
  assert.ok(
    refreshedRow.expiresAt.getTime() > twoDaysAgoExpiry.getTime() + 24 * 60 * 60 * 1000,
    "30-day sliding renewal should push expiresAt forward",
  )

  // Cross-user revocation attempt must fail (other user cannot revoke Alice's session).
  const crossRevoke = await h.req("/api/auth/revoke-session", {
    method: "POST",
    jar: jarOther,
    body: { sessionId: sessionA.id },
  })
  assert.equal(crossRevoke.status, 200)
  assert.equal(crossRevoke.json.status, false)
  assert.equal((await h.req("/api/routines", { jar: jarA })).status, 200)

  // Single-device revoke (Device B) via opaque token digest.
  const sessionB = listBefore.json.sessions.find((s) => s.userAgent === "DeviceB/2.0")
  const revokeB = await h.req("/api/auth/revoke-session", {
    method: "POST",
    jar: jarA,
    body: { token: sessionB.token },
  })
  assert.equal(revokeB.status, 200)
  assert.equal(revokeB.json.status, true)
  assert.equal((await h.req("/api/routines", { jar: jarB })).status, 401)
  assert.equal((await h.req("/api/routines", { jar: jarA })).status, 200)

  // Revoke other sessions (revokes Device C while keeping Device A alive).
  const revokeOthers = await h.req("/api/auth/revoke-other-sessions", {
    method: "POST",
    jar: jarA,
    body: {},
  })
  assert.equal(revokeOthers.status, 200)
  assert.ok(revokeOthers.json.revokedCount >= 1)
  assert.equal((await h.req("/api/routines", { jar: jarC })).status, 401)
  assert.equal((await h.req("/api/routines", { jar: jarA })).status, 200)

  // Revoke all sessions invalidates Device A too.
  const revokeAll = await h.req("/api/auth/revoke-sessions", {
    method: "POST",
    jar: jarA,
    body: {},
  })
  assert.equal(revokeAll.status, 200)
  assert.equal((await h.req("/api/routines", { jar: jarA })).status, 401)
  assert.equal(h.authService.listUserSessions(alice.id).length, 0)
})

test("password reset is short-lived, single-use, revokes all sessions, and sends security alert", async (t) => {
  const h = createAuthTestHarness(t, { passwordResetTtlSeconds: 300 })
  const invite = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000 })

  await h.registerAndVerify({
    name: "重置测试",
    email: "reset@example.test",
    password: "OldPassword!123",
    inviteCode: invite.code,
  })

  const jarA = makeCookieJar()
  const jarB = makeCookieJar()
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarA,
        body: { email: "reset@example.test", password: "OldPassword!123" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarB,
        body: { email: "reset@example.test", password: "OldPassword!123" },
      })
    ).status,
    200,
  )

  const reqReset = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "reset@example.test", redirectTo: `${ORIGIN}/reset` },
  })
  assert.equal(reqReset.status, 200)

  const resetMail = h.mailer.latestFor("reset@example.test", "reset-password")
  assert.ok(resetMail?.token)

  // Complete password reset.
  const resetRes = await h.req("/api/auth/reset-password", {
    method: "POST",
    body: { token: resetMail.token, newPassword: "NewPassword!456" },
  })
  assert.equal(resetRes.status, 200)

  // Replay of reset token fails (single-use).
  const replayReset = await h.req("/api/auth/reset-password", {
    method: "POST",
    body: { token: resetMail.token, newPassword: "AnotherPassword!789" },
  })
  assert.equal(replayReset.status, 400)

  // Both existing sessions are immediately revoked.
  assert.equal((await h.req("/api/routines", { jar: jarA })).status, 401)
  assert.equal((await h.req("/api/routines", { jar: jarB })).status, 401)

  // Old password fails, new password works.
  const oldLogin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "reset@example.test", password: "OldPassword!123" },
  })
  assert.equal(oldLogin.status, 401)

  const newLogin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "reset@example.test", password: "NewPassword!456" },
  })
  assert.equal(newLogin.status, 200)

  // Security alert was sent.
  const resetAlert = h.mailer
    .listFor("reset@example.test", "security-alert")
    .find((m) => m.meta?.event === "password_reset")
  assert.ok(resetAlert)
})

test("change email requires password verification, two-step confirmation, revokes other sessions, and sends alerts", async (t) => {
  const h = createAuthTestHarness(t)
  const invite = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000 })

  await h.registerAndVerify({
    name: "换绑测试",
    email: "old@example.test",
    password: "ChangePass!123",
    inviteCode: invite.code,
  })

  const jarA = makeCookieJar()
  const jarB = makeCookieJar()
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarA,
        body: { email: "old@example.test", password: "ChangePass!123" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: jarB,
        body: { email: "old@example.test", password: "ChangePass!123" },
      })
    ).status,
    200,
  )

  // Missing or wrong currentPassword is rejected.
  const missingPw = await h.req("/api/auth/change-email", {
    method: "POST",
    jar: jarA,
    body: { newEmail: "new@example.test" },
  })
  assert.equal(missingPw.status, 400)

  const wrongPw = await h.req("/api/auth/change-email", {
    method: "POST",
    jar: jarA,
    body: { currentPassword: "WrongPassword!9", newEmail: "new@example.test" },
  })
  assert.equal(wrongPw.status, 401)

  // Valid currentPassword triggers old-email confirmation step first.
  const reqChange = await h.req("/api/auth/change-email", {
    method: "POST",
    jar: jarA,
    body: { currentPassword: "ChangePass!123", newEmail: "new@example.test" },
  })
  assert.equal(reqChange.status, 200)

  const confirmMail = h.mailer.latestFor("old@example.test", "change-email-confirm")
  assert.ok(confirmMail?.token)
  assert.equal(h.mailer.latestFor("new@example.test", "change-email-verify"), null)

  // Confirm from old email -> triggers verification email to new email.
  const confirmRes = await h.req(
    `/api/auth/verify-email?token=${encodeURIComponent(confirmMail.token)}`,
    { jar: jarA },
  )
  assert.equal(confirmRes.status, 200)

  const newVerifyMail = h.mailer.latestFor("new@example.test", "change-email-verify")
  assert.ok(newVerifyMail?.token)

  // Verify new email -> completes email change, revokes Device B, notifies both old & new emails.
  const finishRes = await h.req(
    `/api/auth/verify-email?token=${encodeURIComponent(newVerifyMail.token)}`,
    { jar: jarA },
  )
  assert.equal(finishRes.status, 200)

  // Replaying completion token fails.
  const replayFinish = await h.req(
    `/api/auth/verify-email?token=${encodeURIComponent(newVerifyMail.token)}`,
    { jar: jarA },
  )
  assert.equal(replayFinish.status, 400)

  // Device B was revoked on email change.
  assert.equal((await h.req("/api/routines", { jar: jarB })).status, 401)

  // Login works with new email and fails with old email.
  const newEmailLogin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "new@example.test", password: "ChangePass!123" },
  })
  assert.equal(newEmailLogin.status, 200)
  const oldEmailLogin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "old@example.test", password: "ChangePass!123" },
  })
  assert.equal(oldEmailLogin.status, 401)

  // Security alerts delivered to BOTH old and new emails.
  assert.ok(
    h.mailer
      .listFor("old@example.test", "security-alert")
      .some((m) => m.meta?.event === "email_changed_old_address"),
  )
  assert.ok(
    h.mailer
      .listFor("new@example.test", "security-alert")
      .some((m) => m.meta?.event === "email_changed_new_address"),
  )
})

test("admin gate enforces server-configured stable userId, mandatory TOTP, single-use recovery code, and short admin session", async (t) => {
  // First create two verified users to get their stable server-generated IDs.
  const seed = createAuthTestHarness(t)
  const invite = seed.authService.invites.createInvite({ maxUses: 2, expiresInMs: 600_000 })
  const { user: adminUser } = await seed.registerAndVerify({
    name: "管理员",
    email: "admin@example.test",
    password: "AdminPassword!1",
    inviteCode: invite.code,
  })
  await seed.registerAndVerify({
    name: "普通球友",
    email: "player@example.test",
    password: "PlayerPassword!1",
    inviteCode: invite.code,
  })

  // Mount app with ONLY adminUser.id configured as server-side adminUserIds.
  let nowMs = Date.now()
  const now = () => nowMs
  const mailer = createLocalMockMailer({ now })
  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: seed.secret,
      APP_ORIGIN: ORIGIN,
      ADMIN_USER_IDS: adminUser.id,
      ADMIN_SESSION_TTL_SECONDS: "300",
    },
    { host: "127.0.0.1", port: 3001 },
  )
  const authService = createAuthService({
    db: seed.database.db,
    authConfig,
    mailer,
    now,
  })
  const app = createApp({ db: seed.database.db, auth: authService, now })

  async function req(pathname, { method = "GET", body, jar = null } = {}) {
    const headers = new Headers({ Origin: ORIGIN })
    if (jar && jar.header()) headers.set("Cookie", jar.header())
    if (body !== undefined) headers.set("Content-Type", "application/json")
    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (jar) jar.capture(res)
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : null }
  }

  const playerJar = makeCookieJar()
  const adminJar = makeCookieJar()
  assert.equal(
    (
      await req("/api/auth/sign-in/email", {
        method: "POST",
        jar: playerJar,
        body: { email: "player@example.test", password: "PlayerPassword!1" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await req("/api/auth/sign-in/email", {
        method: "POST",
        jar: adminJar,
        body: { email: "admin@example.test", password: "AdminPassword!1" },
      })
    ).status,
    200,
  )

  // Non-admin cannot self-promote or access admin MFA/session endpoints.
  const selfPromote = await req("/api/auth/update-user", {
    method: "POST",
    jar: playerJar,
    body: { name: "普通球友", role: "admin", isAdmin: true },
  })
  assert.equal(selfPromote.status, 403)
  assert.equal((await req("/api/admin/session", { jar: playerJar })).status, 403)
  assert.equal(
    (
      await req("/api/admin/mfa/setup", {
        method: "POST",
        jar: playerJar,
        body: { currentPassword: "PlayerPassword!1" },
      })
    ).status,
    403,
  )

  // Configured admin WITHOUT TOTP cannot enter admin scope.
  const beforeTotp = await req("/api/admin/session", { jar: adminJar })
  assert.equal(beforeTotp.status, 403)
  assert.equal(beforeTotp.json.code, "ADMIN_MFA_REQUIRED")

  // Batch 7 admin dashboard routes enforce the same TOTP short-session gate (403 before TOTP).
  const overviewBeforeTotp = await req("/api/admin/overview", { jar: adminJar })
  assert.equal(overviewBeforeTotp.status, 403)
  assert.equal(overviewBeforeTotp.json.code, "ADMIN_MFA_REQUIRED")

  // Admin enrolls TOTP (requires currentPassword) and confirms with valid 6-digit code.
  const setupRes = await req("/api/admin/mfa/setup", {
    method: "POST",
    jar: adminJar,
    body: { currentPassword: "AdminPassword!1" },
  })
  assert.equal(setupRes.status, 200)
  assert.ok(setupRes.json.otpauthUri.startsWith("otpauth://totp/"))
  assert.equal(setupRes.json.recoveryCodes.length, 10)

  const totp = OTPAuth.URI.parse(setupRes.json.otpauthUri)
  const firstCode = totp.generate({ timestamp: nowMs })
  const confirmRes = await req("/api/admin/mfa/confirm", {
    method: "POST",
    jar: adminJar,
    body: { totpCode: firstCode },
  })
  assert.equal(confirmRes.status, 200)

  // Now admin scope succeeds.
  const allowed = await req("/api/admin/session", { jar: adminJar })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.json.admin, true)
  assert.equal(allowed.json.userId, adminUser.id)

  // Replaying the exact same TOTP code in the same 30s step fails.
  const replayTotp = await req("/api/admin/session/verify", {
    method: "POST",
    jar: adminJar,
    body: { totpCode: firstCode },
  })
  assert.equal(replayTotp.status, 401)
  assert.equal(replayTotp.json.code, "TOTP_REPLAYED")

  // Short admin session expires after 300s while regular 30-day session stays active on /api/routines.
  nowMs += 301_000
  const expiredAdmin = await req("/api/admin/session", { jar: adminJar })
  assert.equal(expiredAdmin.status, 403)
  assert.equal((await req("/api/routines", { jar: adminJar })).status, 200)

  // Recovery code works ONCE, second attempt fails, and triggers security alert.
  const recoveryCode = setupRes.json.recoveryCodes[0]
  const useRecovery = await req("/api/admin/session/verify", {
    method: "POST",
    jar: adminJar,
    body: { recoveryCode },
  })
  assert.equal(useRecovery.status, 200)
  assert.equal(useRecovery.json.usedRecoveryCode, true)
  assert.equal((await req("/api/admin/session", { jar: adminJar })).status, 200)

  const reuseRecovery = await req("/api/admin/session/verify", {
    method: "POST",
    jar: adminJar,
    body: { recoveryCode },
  })
  assert.equal(reuseRecovery.status, 401)
  assert.ok(
    mailer
      .listFor("admin@example.test", "security-alert")
      .some((m) => m.meta?.event === "admin_recovery_code_used"),
  )

  // Signing out parent Better Auth session immediately invalidates the short admin session.
  const savedAdminCookie = adminJar.header()
  await req("/api/auth/sign-out", { method: "POST", jar: adminJar, body: {} })
  const afterParentLogout = await app.request(`${ORIGIN}/api/admin/session`, {
    headers: { Origin: ORIGIN, Cookie: savedAdminCookie },
  })
  assert.equal(afterParentLogout.status, 401)

  // Ensure DB stores neither plaintext TOTP secret nor plaintext recovery codes nor plaintext admin session tokens.
  const dbDump = dumpAllDatabaseText(seed.database.sqlite)
  assert.equal(dbDump.includes(totp.secret.base32), false, "plaintext TOTP secret must never be in DB")
  for (const code of setupRes.json.recoveryCodes) {
    assert.equal(dbDump.includes(code), false, "plaintext recovery code must never be in DB")
  }
  const rawAdminCookieVal = adminJar.get("tt_admin_session")
  if (rawAdminCookieVal) {
    assert.equal(dbDump.includes(rawAdminCookieVal), false)
  }
})

test("same-origin checks, rate limits, failed-login alerts, and zero secret leakage in logs or SQLite DB", async (t) => {
  const h = createAuthTestHarness(t, {
    rateLimits: {
      signIn: { windowMs: 60_000, max: 5 },
      passwordResetRequest: { windowMs: 60_000, max: 2 },
    },
  })
  const invite = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000 })

  const { verifyMail } = await h.registerAndVerify({
    name: "安全审计球友",
    email: "audit@example.test",
    password: "AuditPassword!123",
    inviteCode: invite.code,
  })

  // Cross-origin & cross-site requests are rejected with 403.
  const badOrigin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    headers: { Origin: "https://evil.example.com" },
    body: { email: "audit@example.test", password: "AuditPassword!123" },
  })
  assert.equal(badOrigin.status, 403)

  const crossSite = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Sec-Fetch-Site": "cross-site" },
    body: { email: "audit@example.test", password: "AuditPassword!123" },
  })
  assert.equal(crossSite.status, 403)

  // 3 failed login attempts trigger security alert; 6th attempt hits 429 rate limit.
  for (let i = 0; i < 3; i += 1) {
    const failed = await h.req("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "audit@example.test", password: "WrongPassword!000" },
    })
    assert.equal(failed.status, 401)
  }
  assert.ok(
    h.mailer
      .listFor("audit@example.test", "security-alert")
      .some((m) => m.meta?.event === "failed_login_burst"),
    "repeated failed logins must trigger anomaly alert",
  )

  // Login once to create a session cookie, then trigger rate limit.
  const jar = makeCookieJar()
  const okLogin = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    jar,
    body: { email: "audit@example.test", password: "AuditPassword!123" },
  })
  assert.equal(okLogin.status, 200)
  const rawSessionToken = okLogin.json.token
  assert.ok(rawSessionToken)

  // 5th sign-in request succeeds or fails normally; 6th hits 429 with Retry-After.
  await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "audit@example.test", password: "WrongPassword!000" },
  })
  const rateLimited = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "audit@example.test", password: "WrongPassword!000" },
  })
  assert.equal(rateLimited.status, 429)
  assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1)

  // Trigger a password reset token to verify it is hashed in DB & never logged.
  const resetReq = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "audit@example.test", redirectTo: `${ORIGIN}/reset` },
  })
  assert.equal(resetReq.status, 200)
  const resetMail = h.mailer.latestFor("audit@example.test", "reset-password")
  assert.ok(resetMail?.token)

  // No public mock-mailbox endpoint exists.
  for (const probePath of ["/api/auth/mock-mail", "/api/mock-mail", "/api/emails", "/api/debug/mail"]) {
    assert.equal((await h.req(probePath)).status, 404)
  }

  // Zero sensitive secrets/tokens/URLs in captured logs OR in any SQLite table!
  const allLogs = h.logs.join("\n")
  const dbDump = dumpAllDatabaseText(h.database.sqlite)
  const sensitiveArtifacts = [
    invite.code,
    verifyMail.token,
    verifyMail.url,
    resetMail.token,
    resetMail.url,
    rawSessionToken,
    "AuditPassword!123",
  ]

  for (const secretValue of sensitiveArtifacts) {
    assert.equal(allLogs.includes(secretValue), false, "logs must never contain sensitive token/link/secret")
    assert.equal(dbDump.includes(secretValue), false, "SQLite DB must never store plaintext token/link/secret")
  }
})

test("POST /api/auth/sign-out honors X-TT-Expected-Account and refuses to revoke a different active account", async (t) => {
  const h = createAuthTestHarness(t)
  const invite = h.authService.invites.createInvite({ maxUses: 2, expiresInMs: 600_000 })

  await h.registerAndVerify({
    name: "甲",
    email: "signout-a@example.test",
    password: "StrongPassword!123",
    inviteCode: invite.code,
  })
  await h.registerAndVerify({
    name: "乙",
    email: "signout-b@example.test",
    password: "StrongPassword!456",
    inviteCode: invite.code,
  })

  const jar = makeCookieJar()
  const signInA = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    jar,
    body: { email: "signout-a@example.test", password: "StrongPassword!123" },
  })
  assert.equal(signInA.status, 200)
  const userAId = signInA.json.user.id

  // Account B takes over the browser session
  const signInB = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    jar,
    body: { email: "signout-b@example.test", password: "StrongPassword!456" },
  })
  assert.equal(signInB.status, 200)
  const userBId = signInB.json.user.id
  assert.notEqual(userAId, userBId)

  // Stale deferred/cross-tab sign-out for Account A MUST return 409 ACCOUNT_MISMATCH and preserve Account B!
  const staleSignOut = await h.req("/api/auth/sign-out", {
    method: "POST",
    jar,
    headers: { "X-TT-Expected-Account": userAId },
  })
  assert.equal(staleSignOut.status, 409)
  assert.equal(staleSignOut.json.code, "ACCOUNT_MISMATCH")

  // Account B's session is still alive and can access /api/routines!
  const sessionStillB = await h.req("/api/auth/get-session", { jar })
  assert.equal(sessionStillB.status, 200)
  assert.equal(sessionStillB.json.user.id, userBId)

  // Matching X-TT-Expected-Account for B signs B out cleanly
  const okSignOut = await h.req("/api/auth/sign-out", {
    method: "POST",
    jar,
    headers: { "X-TT-Expected-Account": userBId },
  })
  assert.equal(okSignOut.status, 200)
  const afterSignOut = await h.req("/api/auth/get-session", { jar })
  assert.equal(afterSignOut.json, null)
})

test("failed-login anomaly alerts use a 30-minute sliding window, reset on successful login, prune expired entries, and keep rate limits", async (t) => {
  assert.equal(DEFAULT_FAILED_LOGIN_WINDOW_MS, 30 * 60 * 1000)
  assert.equal(FAILED_LOGIN_ALERT_THRESHOLD, 3)

  const h = createAuthTestHarness(t, {
    registrationMode: "open",
    initialNow: 1_800_000_000_000,
    rateLimits: {
      signIn: { windowMs: 15 * 60 * 1000, max: 5 },
    },
  })

  // Create and verify target user + an idle user whose stale bucket must be pruned
  for (const [username, email] of [
    ["window_user", "window@example.test"],
    ["stale_user", "stale@example.test"],
  ]) {
    const su = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username, email, password: "WindowPassword!123" },
    })
    assert.equal(su.status, 200)
    const verifyMail = h.mailer.latestFor(email, "verify-email")
    const vr = await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`)
    assert.equal(vr.status, 200)
  }

  const burstAlerts = () =>
    h.mailer
      .listFor("window@example.test", "security-alert")
      .filter((m) => m.meta?.event === "failed_login_burst")

  // Stale user fails once at t=0
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "stale_user", password: "WrongPassword!000" },
    })).status,
    401,
  )

  // Target user fails at t=0m and t=12m (2 failures < threshold 3)
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })).status,
    401,
  )
  h.advanceTime(12 * 60 * 1000)
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })).status,
    401,
  )
  assert.equal(burstAlerts().length, 0)
  assert.equal(h.authService.getFailedLoginWindowStats().trackedUsers, 2)

  // Advance to t=31m (>30m since t=0m!): stale_user's t=0m entry expires & is pruned,
  // and window_user's t=0m failure slides out, so failing at t=31m makes only 2 active failures ([12m, 31m]) -> NO alert!
  h.advanceTime(19 * 60 * 1000)
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })).status,
    401,
  )
  assert.equal(burstAlerts().length, 0, "cross-window 3rd failure after 1st expired must not fire alert")
  assert.equal(h.authService.getFailedLoginWindowStats().trackedUsers, 1, "expired stale_user bucket must be pruned")

  // Failing at t=35m reaches 3 failures within [5m, 35m] ([12m, 31m, 35m]) -> triggers Alert #1!
  h.advanceTime(4 * 60 * 1000)
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })).status,
    401,
  )
  assert.equal(burstAlerts().length, 1)
  assert.equal(burstAlerts()[0].meta.attempts, 3)

  // Advancing to t=43m (12m slides out, leaving [31m, 35m] already alerted) + 1 failure -> must NOT re-alert on single failure
  h.advanceTime(8 * 60 * 1000)
  assert.equal(
    (await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })).status,
    401,
  )
  assert.equal(burstAlerts().length, 1)

  // Successful login resets the user's failed-login counter immediately
  h.advanceTime(20 * 60 * 1000)
  const okLogin = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    body: { identifier: "window_user", password: "WindowPassword!123" },
  })
  assert.equal(okLogin.status, 200)
  assert.equal(h.authService.getFailedLoginWindowStats().trackedUsers, 0)

  // 2 more failures after successful reset do NOT trigger an alert
  for (let i = 0; i < 2; i += 1) {
    assert.equal(
      (await h.req("/api/auth/sign-in/identifier", {
        method: "POST",
        body: { identifier: "window_user", password: "WrongPassword!000" },
      })).status,
      401,
    )
  }
  assert.equal(burstAlerts().length, 1)

  // Rate limiting still triggers 429 when exceeding max (5 per 15m: 1 okLogin + 2 fails + 2 fails = 5, 6th -> 429)
  for (let i = 0; i < 2; i += 1) {
    await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "window_user", password: "WrongPassword!000" },
    })
  }
  const limited = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    body: { identifier: "window_user", password: "WrongPassword!000" },
  })
  assert.equal(limited.status, 429)

  // After >30m idle, all buckets expire and are cleaned up
  h.advanceTime(31 * 60 * 1000)
  h.authService.pruneExpiredFailedLogins(true)
  assert.equal(h.authService.getFailedLoginWindowStats().trackedUsers, 0)
})
