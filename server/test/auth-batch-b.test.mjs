import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as OTPAuth from "otpauth"
import {
  classifyLoginIdentifier,
  normalizeUsername,
  validateOptionalEmail,
  validateUsername,
} from "../../lib/auth/username.mjs"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { DEFAULT_MIGRATIONS_FOLDER, openDatabase } from "../src/db/client.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import { renderAuthEmail } from "../src/email-templates.mjs"
import { openRevocationLedger } from "../src/revocation-ledger.mjs"

const ORIGIN = "http://127.0.0.1:18811"

function makeCookieJar() {
  const cookies = new Map()
  return {
    capture(response) {
      const list =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [response.headers.get("set-cookie")].filter(Boolean)
      for (const raw of list) {
        const pair = raw.split(";")[0]
        const idx = pair.indexOf("=")
        if (idx === -1) continue
        const name = pair.slice(0, idx).trim()
        const value = pair.slice(idx + 1).trim()
        if (!value || /max-age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, value)
      }
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
    has(name) {
      return cookies.has(name)
    },
  }
}

function createHarness(t, { registrationMode = "invite-only", rateLimits = {}, adminUserIds = [] } = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-auth-b-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  let currentNow = Date.now()
  const now = () => currentNow

  const buildAuthAndApp = (admins = adminUserIds) => {
    const authConfig = resolveAuthConfig({
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: registrationMode,
      REVOCATION_LEDGER_PATH: ledgerPath,
      ADMIN_USER_IDS: admins.join(","),
    })
    const authService = createAuthService({
      db: database.db,
      authConfig,
      mailer,
      rateLimits: {
        signUp: { max: 100, windowMs: 60_000 },
        signIn: { max: 100, windowMs: 60_000 },
        emailVerification: { max: 100, windowMs: 60_000 },
        passwordResetRequest: { max: 100, windowMs: 60_000 },
        passwordReset: { max: 100, windowMs: 60_000 },
        accountSecurity: { max: 100, windowMs: 60_000 },
        ...rateLimits,
      },
      now,
    })
    const app = createApp({ db: database.db, auth: authService, now })
    return { authService, app }
  }

  let { authService, app } = buildAuthAndApp()

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  async function req(urlPath, { method = "GET", body, jar = null, headers = {} } = {}) {
    const h = new Headers({ Origin: ORIGIN, Host: "127.0.0.1:18811", ...headers })
    if (jar) {
      const cookie = jar.header()
      if (cookie) h.set("Cookie", cookie)
    }
    if (body !== undefined) h.set("Content-Type", "application/json")
    const response = await app.fetch(
      new Request(`${ORIGIN}${urlPath}`, {
        method,
        headers: h,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
    if (jar) jar.capture(response)
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, json, text, headers: response.headers }
  }

  return {
    tempDir,
    dbPath,
    database,
    mailer,
    get authService() {
      return authService
    },
    get app() {
      return app
    },
    advanceMs(ms) {
      currentNow += ms
    },
    remountWithAdmins(admins) {
      authService.close()
      const next = buildAuthAndApp(admins)
      authService = next.authService
      app = next.app
    },
    req,
  }
}

test("shared username validation enforces code-point length, allowed charset, trim, case folding, and reserved names", () => {
  // Valid mixed Chinese/English/digits/_/-
  const ok1 = validateUsername("  直拍_MaLong-01  ")
  assert.equal(ok1.ok, true)
  assert.equal(ok1.username, "直拍_MaLong-01")
  assert.equal(ok1.normalized, "直拍_malong-01")

  // Exact 2 and 24 code-point boundaries (Chinese counts as 1 code point each)
  assert.equal(validateUsername("乒乓").ok, true)
  assert.equal(validateUsername("乒").ok, false)
  assert.equal(validateUsername("乒".repeat(24)).ok, true)
  assert.equal(validateUsername("乒".repeat(25)).ok, false)

  // Forbidden characters: internal space, full-width space, @, dot, emoji
  for (const bad of ["ma long", "球\u3000友", "user@name", "user.name", "球友🏓", "abc!def"]) {
    const res = validateUsername(bad)
    assert.equal(res.ok, false, `expected invalid: ${bad}`)
    assert.equal(res.code, "USERNAME_INVALID_CHARS")
  }

  // Reserved official names (exact, mixed case, separator-obfuscated)
  for (const reserved of ["admin", "ADMIN", "Ad_Min", "管理员", "官方客服", "官方-客服", "system", "root", "tt-tactics"]) {
    const res = validateUsername(reserved)
    assert.equal(res.ok, false, `expected reserved: ${reserved}`)
    assert.equal(res.code, "USERNAME_RESERVED")
  }

  // Optional email & login identifier classification
  assert.deepEqual(validateOptionalEmail(""), { ok: true, email: null })
  assert.deepEqual(validateOptionalEmail("  User@Example.COM "), { ok: true, email: "user@example.com" })
  assert.equal(validateOptionalEmail("not-an-email").ok, false)
  assert.equal(classifyLoginIdentifier("  MaLong_01 ").kind, "username")
  assert.equal(classifyLoginIdentifier("  MaLong_01 ").normalized, "malong_01")
  assert.equal(classifyLoginIdentifier("  User@Example.COM ").kind, "email")
  assert.equal(normalizeUsername("  Test_ABC "), "test_abc")
})

test("incremental migration 0005 upgrades a legacy 0000-0004 database preserving all users, routines, sessions, and foreign keys", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-mig-0005-"))
  const dbPath = path.join(tempDir, "legacy.sqlite")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const secret = randomBytes(32).toString("hex")

  t.after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  // Step 1: Build a legacy 0000..0004 DB manually from migration files (excluding 0005)
  const legacyDir = path.join(tempDir, "legacy-drizzle")
  fs.mkdirSync(path.join(legacyDir, "meta"), { recursive: true })
  for (const file of [
    "0000_initial_sync.sql",
    "0001_auth_and_security.sql",
    "0002_trash_and_account_deletion.sql",
    "0003_admin_panel_and_metrics.sql",
    "0004_mail_delivery_and_quotas.sql",
  ]) {
    fs.copyFileSync(path.join(DEFAULT_MIGRATIONS_FOLDER, file), path.join(legacyDir, file))
  }
  const fullJournal = JSON.parse(
    fs.readFileSync(path.join(DEFAULT_MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  )
  fs.writeFileSync(
    path.join(legacyDir, "meta", "_journal.json"),
    JSON.stringify({ ...fullJournal, entries: fullJournal.entries.filter((e) => e.idx <= 4) }, null, 2),
  )

  const legacyDb = openDatabase({ dbPath, migrationsFolder: legacyDir })
  const legacyUserId = randomUUID()
  const nowMs = Date.now()
  // Insert legacy email-only user, credential account, routine, and preference
  const { hashPassword } = await import("better-auth/crypto")
  const pwHash = await hashPassword("LegacyPass!123")
  legacyDb.sqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
    )
    .run(legacyUserId, "老球友", "legacy@example.test", nowMs, nowMs)
  legacyDb.sqlite
    .prepare(
      "INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)",
    )
    .run(randomUUID(), legacyUserId, legacyUserId, pwHash, nowMs, nowMs)
  legacyDb.sqlite
    .prepare(
      "INSERT INTO routines (id, owner, title, mode, hand, my_hand, steps, category, note, reviews, status, revision, updated_at) VALUES (?, ?, ?, 'serve', 'right', 'right', '[]', '', '旧笔记', '[]', 'using', 1, ?)",
    )
    .run("r-legacy-1", legacyUserId, "旧套路", nowMs)
  legacyDb.close()

  // Step 2: Upgrade with full migrations (including 0005) and verify idempotency + foreign_key_check
  const upgraded = openDatabase({ dbPath })
  upgraded.migrate()
  const fkCheck = upgraded.sqlite.pragma("foreign_key_check")
  assert.equal(fkCheck.length, 0)

  const migratedRow = upgraded.sqlite
    .prepare("SELECT id, name, username, email, email_verified AS emailVerified FROM user WHERE id = ?")
    .get(legacyUserId)
  assert.equal(migratedRow.email, "legacy@example.test")
  assert.equal(migratedRow.username, null)
  assert.equal(migratedRow.emailVerified, 1)

  const routineRow = upgraded.sqlite.prepare("SELECT title, note FROM routines WHERE id = 'r-legacy-1'").get()
  assert.equal(routineRow.title, "旧套路")
  assert.equal(routineRow.note, "旧笔记")

  // Create the independent revocation ledger alongside the legacy DB (as in real Batch 6-9 installs)
  const legacyLedger = openRevocationLedger({ ledgerPath, dbPath, secret })
  legacyLedger.close()

  // Step 3: Legacy email user logs in via /api/auth/sign-in/identifier, sets fixed username once, cannot change again
  const authConfig = resolveAuthConfig({
    AUTH_SECRET: secret,
    APP_ORIGIN: ORIGIN,
    AUTH_REGISTRATION_MODE: "open",
    REVOCATION_LEDGER_PATH: ledgerPath,
  })
  const authService = createAuthService({ db: upgraded.db, authConfig, mailer: createLocalMockMailer() })
  const app = createApp({ db: upgraded.db, auth: authService })
  const jar = makeCookieJar()

  const loginRes = await app.fetch(
    new Request(`${ORIGIN}/api/auth/sign-in/identifier`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "LEGACY@example.test", password: "LegacyPass!123" }),
    }),
  )
  jar.capture(loginRes)
  assert.equal(loginRes.status, 200)

  // Set username once
  const setRes = await app.fetch(
    new Request(`${ORIGIN}/api/auth/set-username`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: jar.header() },
      body: JSON.stringify({ username: "Legacy_Player" }),
    }),
  )
  assert.equal(setRes.status, 200)

  // Second attempt rejected as immutable
  const secondSet = await app.fetch(
    new Request(`${ORIGIN}/api/auth/set-username`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: jar.header() },
      body: JSON.stringify({ username: "Another_Name" }),
    }),
  )
  assert.equal(secondSet.status, 409)
  assert.equal((await secondSet.json()).code, "USERNAME_IMMUTABLE")

  // Now can log in with case-insensitive username and see legacy routine!
  const jar2 = makeCookieJar()
  const loginByUser = await app.fetch(
    new Request(`${ORIGIN}/api/auth/sign-in/identifier`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "legacy_player", password: "LegacyPass!123" }),
    }),
  )
  jar2.capture(loginByUser)
  assert.equal(loginByUser.status, 200)

  const routinesRes = await app.fetch(
    new Request(`${ORIGIN}/api/routines`, {
      headers: { Origin: ORIGIN, Cookie: jar2.header() },
    }),
  )
  assert.equal(routinesRes.status, 200)
  const routinesJson = await routinesRes.json()
  assert.equal(routinesJson.items.length, 1)
  assert.equal(routinesJson.items[0].title, "旧套路")

  authService.close()
  upgraded.close()
})

test("username-only and optional-email sign-up auto-login into cloud sync, enforce concurrency uniqueness and invite limits", async (t) => {
  const h = createHarness(t, { registrationMode: "invite-only" })
  const invite = h.authService.invites.createInvite({ maxUses: 5, expiresInMs: 600_000, label: "batch-b" })
  const singleInvite = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000, label: "single" })

  // 1. Password mismatch rejected
  const mismatch = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "球友_Test1",
      password: "Password!123",
      confirmPassword: "Password!999",
      inviteCode: invite.code,
    },
  })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.json.code, "PASSWORD_MISMATCH")

  // 2. Register WITHOUT email -> auto-login & immediately usable cloud sync
  const jarNoEmail = makeCookieJar()
  const regNoEmail = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jarNoEmail,
    body: {
      username: "  横拍_Alpha-1  ",
      password: "Password!123",
      confirmPassword: "Password!123",
      inviteCode: invite.code.toLowerCase(), // 6-char case-insensitive
    },
  })
  assert.equal(regNoEmail.status, 200)
  assert.equal(regNoEmail.json.user.username, "横拍_Alpha-1")
  assert.equal(regNoEmail.json.user.name, "横拍_Alpha-1")
  assert.equal(regNoEmail.json.user.email, null)
  assert.equal(regNoEmail.json.user.emailVerified, false)
  assert.ok(jarNoEmail.header().includes("better-auth.session_token="))

  const cloudCheck = await h.req("/api/routines", { jar: jarNoEmail })
  assert.equal(cloudCheck.status, 200)

  // 3. Case-insensitive duplicate username rejected (and does not consume invite!)
  const dupCase = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "横拍_ALPHA-1",
      password: "Password!123",
      confirmPassword: "Password!123",
      inviteCode: singleInvite.code,
    },
  })
  assert.equal(dupCase.status, 409)
  assert.equal(dupCase.json.code, "USERNAME_TAKEN")

  // 4. Concurrent registration with same username -> exactly 1 wins
  const concurrentResults = await Promise.all([
    h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: "RaceUser_01",
        password: "Password!123",
        confirmPassword: "Password!123",
        inviteCode: invite.code,
      },
    }),
    h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: "raceuser_01",
        password: "Password!123",
        confirmPassword: "Password!123",
        inviteCode: invite.code,
      },
    }),
  ])
  const wins = concurrentResults.filter((r) => r.status === 200)
  const conflicts = concurrentResults.filter((r) => r.status === 409)
  assert.equal(wins.length, 1)
  assert.equal(conflicts.length, 1)

  // 5. Register WITH optional email -> auto-login immediately, email stays pending until verified
  const jarWithEmail = makeCookieJar()
  const regWithEmail = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jarWithEmail,
    body: {
      username: "直拍_Beta-2",
      password: "Password!123",
      confirmPassword: "Password!123",
      inviteCode: singleInvite.code,
      email: "  Beta@Example.TEST ",
    },
  })
  assert.equal(regWithEmail.status, 200)
  assert.equal(regWithEmail.json.user.email, null)
  assert.equal(regWithEmail.json.user.pendingEmail, "beta@example.test")
  assert.equal(regWithEmail.json.user.emailVerified, false)
  assert.equal(regWithEmail.json.emailVerificationSent, true)
  assert.equal((await h.req("/api/routines", { jar: jarWithEmail })).status, 200)

  // Exhausted singleInvite now fails
  const exhausted = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "Another_User",
      password: "Password!123",
      confirmPassword: "Password!123",
      inviteCode: singleInvite.code,
    },
  })
  assert.equal(exhausted.status, 403)
  assert.equal(exhausted.json.code, "INVITE_EXHAUSTED")
})

test("email binding anti-squatting, cross-device auto-session, different-account safety, verified-only reset, and alias-proof rate limit", async (t) => {
  const h = createHarness(t, {
    registrationMode: "open",
    rateLimits: {
      signIn: { max: 4, windowMs: 60_000 },
    },
  })

  // User A registers and claims victim@example.test as unverified pendingEmail
  const jarA = makeCookieJar()
  const regA = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jarA,
    body: {
      username: "UserA_Squat",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "victim@example.test",
    },
  })
  assert.equal(regA.status, 200)
  const mailA = h.mailer.latestFor("victim@example.test", "verify-email")
  assert.ok(mailA?.token)

  // Unverified pending email CANNOT trigger password reset
  const resetUnverified = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "victim@example.test" },
  })
  assert.equal(resetUnverified.status, 200)
  assert.equal(h.mailer.latestFor("victim@example.test", "reset-password"), null)

  // User B (real owner of victim@example.test) is NOT blocked by User A's unverified claim!
  const jarB = makeCookieJar()
  const regB = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jarB,
    body: {
      username: "UserB_Owner",
      password: "Password!123",
      confirmPassword: "Password!123",
    },
  })
  assert.equal(regB.status, 200)

  const bindB = await h.req("/api/auth/bind-email", {
    method: "POST",
    jar: jarB,
    body: { email: "victim@example.test", currentPassword: "Password!123" },
  })
  assert.equal(bindB.status, 200)
  const mailB = h.mailer.latestFor("victim@example.test", "verify-email")
  assert.ok(mailB?.token && mailB.token !== mailA.token)

  // User B opens verification link on a DIFFERENT device (empty cookie jar) -> auto-establishes valid session!
  const crossDeviceJar = makeCookieJar()
  const verifyBUrl = new URL(mailB.url)
  const verifyB = await h.req(`${verifyBUrl.pathname}${verifyBUrl.search}`, {
    jar: crossDeviceJar,
    headers: { Accept: "text/html" },
  })
  assert.equal(verifyB.status, 302)
  assert.match(verifyB.headers.get("location") ?? "", /session=established/)
  const crossSess = await h.req("/api/auth/get-session", { jar: crossDeviceJar })
  assert.equal(crossSess.json.user.id, regB.json.user.id)
  assert.equal(crossSess.json.user.email, "victim@example.test")
  assert.equal(crossSess.json.user.emailVerified, true)

  // User A's stale verification link can NEVER hijack victim@example.test!
  const verifyAUrl = new URL(mailA.url)
  const verifyA = await h.req(`${verifyAUrl.pathname}${verifyAUrl.search}`)
  assert.ok(verifyA.status === 400 || verifyA.status === 409)

  // Different-logged-in-account safety: User A binds a fresh email, then opens link in User B's browser
  const bindA2 = await h.req("/api/auth/bind-email", {
    method: "POST",
    jar: jarA,
    body: { email: "usera-real@example.test", currentPassword: "Password!123" },
  })
  assert.equal(bindA2.status, 200)
  const mailA2 = h.mailer.latestFor("usera-real@example.test", "verify-email")
  const verifyA2Url = new URL(mailA2.url)
  const verifyInB = await h.req(`${verifyA2Url.pathname}${verifyA2Url.search}`, {
    jar: jarB,
    headers: { Accept: "text/html" },
  })
  assert.equal(verifyInB.status, 302)
  assert.match(verifyInB.headers.get("location") ?? "", /session=different-account/)
  // User B's browser session was NOT overwritten!
  const stillB = await h.req("/api/auth/get-session", { jar: jarB })
  assert.equal(stillB.json.user.id, regB.json.user.id)

  // Verified email CAN trigger password reset, revoking old sessions
  const reqReset = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "victim@example.test" },
  })
  assert.equal(reqReset.status, 200)
  const resetMail = h.mailer.latestFor("victim@example.test", "reset-password")
  assert.ok(resetMail?.token)

  const doReset = await h.req("/api/auth/reset-password", {
    method: "POST",
    body: { token: resetMail.token, newPassword: "NewPassword!456" },
  })
  assert.equal(doReset.status, 200)
  // Old sessions of User B are immediately revoked!
  assert.equal((await h.req("/api/routines", { jar: jarB })).status, 401)
  assert.equal((await h.req("/api/routines", { jar: crossDeviceJar })).status, 401)

  // Alias-proof rate limiting: alternating username, uppercase username, email, uppercase email
  // hits the SAME per-account bucket (limit=4 -> 5th request returns 429!)
  const aliases = ["UserB_Owner", "USERB_OWNER", "victim@example.test", "VICTIM@EXAMPLE.TEST", "userb_owner"]
  const statuses = []
  for (const ident of aliases) {
    const r = await h.req("/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: ident, password: "WrongPassword!999" },
    })
    statuses.push(r.status)
  }
  assert.deepEqual(statuses.slice(0, 4), [401, 401, 401, 401])
  assert.equal(statuses[4], 429)
})

test("no-email admin TOTP, admin user listing/disable, and no-email account deletion work cleanly", async (t) => {
  const h = createHarness(t, { registrationMode: "open" })

  // Register admin user WITHOUT email
  const adminJar = makeCookieJar()
  const regAdmin = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: adminJar,
    body: {
      username: "AdminBoss_01",
      password: "AdminPassword!123",
      confirmPassword: "AdminPassword!123",
    },
  })
  assert.equal(regAdmin.status, 200)
  const adminId = regAdmin.json.user.id

  // Register normal user WITHOUT email
  const playerJar = makeCookieJar()
  const regPlayer = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: playerJar,
    body: {
      username: "NoMailPlayer_02",
      password: "PlayerPassword!123",
      confirmPassword: "PlayerPassword!123",
    },
  })
  assert.equal(regPlayer.status, 200)
  const playerId = regPlayer.json.user.id

  // Configure admin & setup TOTP without email
  h.remountWithAdmins([adminId])
  const setup = await h.req("/api/admin/mfa/setup", {
    method: "POST",
    jar: adminJar,
    body: { currentPassword: "AdminPassword!123" },
  })
  assert.equal(setup.status, 200)
  assert.ok(setup.json.otpauthUri)
  const secretBase32 = new URL(setup.json.otpauthUri).searchParams.get("secret")
  assert.ok(secretBase32)

  const totp = new OTPAuth.TOTP({
    issuer: "TT-Tactics",
    label: "AdminBoss_01",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  })
  const enable = await h.req("/api/admin/mfa/confirm", {
    method: "POST",
    jar: adminJar,
    body: { totpCode: totp.generate() },
  })
  assert.equal(enable.status, 200)
  // Advance 30s so next TOTP step is distinct (replay protection!) and elevate admin session
  h.advanceMs(31_000)
  const elevate = await h.req("/api/admin/session/verify", {
    method: "POST",
    jar: adminJar,
    body: { totpCode: totp.generate({ timestamp: Date.now() + 31_000 }) },
  })
  assert.equal(elevate.status, 200)

  // Admin lists & searches no-email user by username
  const usersRes = await h.req("/api/admin/users?q=nomailplayer_02", { jar: adminJar })
  assert.equal(usersRes.status, 200)
  assert.equal(usersRes.json.items.length, 1)
  assert.equal(usersRes.json.items[0].username, "NoMailPlayer_02")
  assert.equal(usersRes.json.items[0].emailMasked, "")

  // Admin disables and re-enables no-email user without crashing mailer
  const dis = await h.req(`/api/admin/users/${playerId}/disable`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "test-disable" },
  })
  assert.equal(dis.status, 200)
  assert.equal((await h.req("/api/routines", { jar: playerJar })).status, 401)

  const en = await h.req(`/api/admin/users/${playerId}/enable`, {
    method: "POST",
    jar: adminJar,
    body: {},
  })
  assert.equal(en.status, 200)

  // Player re-logs in, exports account (has username), and requests/cancels deletion using username confirmation
  const playerJar2 = makeCookieJar()
  const reLogin = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    jar: playerJar2,
    body: { identifier: "nomailplayer_02", password: "PlayerPassword!123" },
  })
  assert.equal(reLogin.status, 200)

  const exp = await h.req("/api/account/export", { jar: playerJar2 })
  assert.equal(exp.status, 200)
  assert.equal(exp.json.account.username, "NoMailPlayer_02")

  const delReq = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: playerJar2,
    body: {
      currentPassword: "PlayerPassword!123",
      confirmIdentifier: "nomailplayer_02",
    },
  })
  assert.equal(delReq.status, 200)
  assert.equal(delReq.json.deletion.status, "pending")

  const delCancel = await h.req("/api/account/deletion/cancel", {
    method: "POST",
    jar: playerJar2,
    body: {},
  })
  assert.equal(delCancel.status, 200)
  assert.equal(delCancel.json.deletion.status, "active")

  // Admin email verification in fresh browser NEVER grants admin TOTP session
  const bindAdminMail = await h.req("/api/auth/bind-email", {
    method: "POST",
    jar: adminJar,
    body: { email: "admin-boss@example.test", currentPassword: "AdminPassword!123" },
  })
  assert.equal(bindAdminMail.status, 200)
  const adminVerifyMail = h.mailer.latestFor("admin-boss@example.test", "verify-email")
  const freshAdminBrowser = makeCookieJar()
  const adminVerifyUrl = new URL(adminVerifyMail.url)
  const adminVerifyRes = await h.req(`${adminVerifyUrl.pathname}${adminVerifyUrl.search}`, {
    jar: freshAdminBrowser,
    headers: { Accept: "text/html" },
  })
  assert.equal(adminVerifyRes.status, 302)
  assert.match(adminVerifyRes.headers.get("location") ?? "", /session=established/)
  // Regular session established, but /api/admin/overview STILL blocked without TOTP!
  assert.equal((await h.req("/api/routines", { jar: freshAdminBrowser })).status, 200)
  assert.equal((await h.req("/api/admin/overview", { jar: freshAdminBrowser })).status, 403)
})

test("Round 1 regressions: pending-email login hint, bind-email currentPassword + target rate limit, stale verification links rejected after verify/reset, closed direct email sign-up, legacy email anti-squatting, and verify-email template copy", async (t) => {
  const h = createHarness(t, {
    registrationMode: "open",
    rateLimits: {
      emailVerification: { max: 3, windowMs: 60_000 },
    },
  })

  // 1. Verify email template wording: accurate recovery/security purpose + self-action/auto-login warning
  const rendered = renderAuthEmail(
    {
      type: "verify-email",
      to: "check@example.test",
      url: `${ORIGIN}/api/auth/verify-email?token=abc`,
      meta: { ttlSeconds: 1800 },
    },
    { expectedOrigin: ORIGIN },
  )
  assert.doesNotMatch(rendered.subject, /启用云端同步/)
  assert.doesNotMatch(rendered.text, /验证通过后即可启用套路与实战复盘云端同步/)
  assert.match(rendered.text, /找回/)
  assert.match(rendered.text, /仅在确认是本人操作时点击/)
  assert.match(rendered.text, /自动登录/)

  // 2. Pending email login fails with uniform anti-enumeration hint (same as nonexistent email)
  const jar1 = makeCookieJar()
  const reg1 = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: jar1,
    body: {
      username: "PendingHint_01",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "pending-hint@example.test",
    },
  })
  assert.equal(reg1.status, 200)

  const loginPending = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    body: { identifier: "pending-hint@example.test", password: "Password!123" },
  })
  const loginNonexistent = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    body: { identifier: "nobody@example.test", password: "Password!123" },
  })
  assert.equal(loginPending.status, 401)
  assert.equal(loginNonexistent.status, 401)
  assert.equal(loginPending.json.message, loginNonexistent.json.message)
  assert.match(loginPending.json.message, /如该邮箱尚未完成验证，请改用注册用户名登录/)

  // 3. Stale bind-email verification link: send 2 links -> click #1 -> reset password -> click #2 MUST fail & issue NO session
  const resend1 = await h.req("/api/auth/send-verification-email", {
    method: "POST",
    jar: jar1,
    body: { email: "pending-hint@example.test" },
  })
  assert.equal(resend1.status, 200)
  const verifyMails = h.mailer.listFor("pending-hint@example.test", "verify-email")
  assert.equal(verifyMails.length, 2)
  const [link1, link2] = verifyMails.map((m) => new URL(m.url))

  const click1 = await h.req(`${link1.pathname}${link1.search}`, { jar: makeCookieJar() })
  assert.equal(click1.status, 302)

  // After verification, email login succeeds!
  const loginVerified = await h.req("/api/auth/sign-in/identifier", {
    method: "POST",
    body: { identifier: "pending-hint@example.test", password: "Password!123" },
  })
  assert.equal(loginVerified.status, 200)

  // Reset password (revokes all sessions), then click stale 2nd verification link -> MUST be rejected with NO cookie!
  await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "pending-hint@example.test" },
  })
  const resetMail = h.mailer.latestFor("pending-hint@example.test", "reset-password")
  assert.ok(resetMail?.token)
  assert.equal(
    (
      await h.req("/api/auth/reset-password", {
        method: "POST",
        body: { token: resetMail.token, newPassword: "ResetPass!456" },
      })
    ).status,
    200,
  )

  const staleJar = makeCookieJar()
  const clickStale2 = await h.req(`${link2.pathname}${link2.search}`, { jar: staleJar })
  assert.equal(clickStale2.status, 400)
  assert.equal(clickStale2.json.code, "TOKEN_ALREADY_USED")
  assert.equal(staleJar.header(), "")

  // 4. Legacy direct email sign-up is permanently closed; pre-0005 legacy verify-email links stay single-use
  const hLegacy = createHarness(t, { registrationMode: "open" })
  const closedDirectRes = await hLegacy.req("/api/auth/sign-up/email", {
    method: "POST",
    body: { name: "旧路径", email: "closed-direct@example.test", password: "LegacyPass!123" },
  })
  assert.equal(closedDirectRes.status, 400)
  assert.equal(closedDirectRes.json.code, "EMAIL_SIGNUP_DISABLED")
  assert.equal(hLegacy.mailer.latestFor("closed-direct@example.test", "verify-email"), null)

  const { hashPassword } = await import("better-auth/crypto")
  async function seedPre0005EmailOnlyUser({ name, email, password, emailVerified = 0 }) {
    const id = randomUUID()
    const ts = Date.now()
    const pwHash = await hashPassword(password)
    hLegacy.database.sqlite
      .prepare(
        "INSERT INTO user (id, name, username, username_normalized, email, pending_email, email_verified, created_at, updated_at) VALUES (?, ?, NULL, NULL, ?, NULL, ?, ?, ?)",
      )
      .run(id, name, email.toLowerCase(), emailVerified ? 1 : 0, ts, ts)
    hLegacy.database.sqlite
      .prepare(
        "INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)",
      )
      .run(randomUUID(), id, id, pwHash, ts, ts)
    return id
  }

  await seedPre0005EmailOnlyUser({
    name: "旧路径",
    email: "legacy-stale@example.test",
    password: "LegacyPass!123",
    emailVerified: 0,
  })
  const legacyJar = makeCookieJar()
  assert.equal(
    (
      await hLegacy.req("/api/auth/sign-in/identifier", {
        method: "POST",
        jar: legacyJar,
        body: { identifier: "legacy-stale@example.test", password: "LegacyPass!123" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await hLegacy.req("/api/auth/send-verification-email", {
        method: "POST",
        jar: legacyJar,
        body: { email: "legacy-stale@example.test" },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await hLegacy.req("/api/auth/send-verification-email", {
        method: "POST",
        jar: legacyJar,
        body: { email: "legacy-stale@example.test" },
      })
    ).status,
    200,
  )
  const legacyMails = hLegacy.mailer.listFor("legacy-stale@example.test", "verify-email")
  assert.equal(legacyMails.length, 2)
  const [leg1, leg2] = legacyMails.map((m) => new URL(m.url))
  assert.equal((await hLegacy.req(`${leg1.pathname}${leg1.search}`, { jar: makeCookieJar() })).status, 302)

  const staleLegacyJar = makeCookieJar()
  const clickStaleLegacy = await hLegacy.req(`${leg2.pathname}${leg2.search}`, { jar: staleLegacyJar })
  assert.equal(clickStaleLegacy.status, 400)
  assert.equal(clickStaleLegacy.json.code, "TOKEN_ALREADY_USED")
  assert.equal(staleLegacyJar.header(), "")

  // 5. Legacy no-username unverified account's user.email is PROTECTED (never cleared/transferred on conflict!)
  const legacyUnvId = await seedPre0005EmailOnlyUser({
    name: "旧未验球友",
    email: "legacy-protected@example.test",
    password: "LegacyUser!123",
    emailVerified: 0,
  })
  // Seed a routine belonging to this legacy unverified account to prove data is preserved
  hLegacy.database.sqlite
    .prepare(
      "INSERT INTO routines (id, owner, title, mode, hand, my_hand, steps, category, note, reviews, status, revision, updated_at) VALUES (?, ?, ?, 'serve', 'right', 'right', '[]', '', '旧未验笔记', '[]', 'using', 1, ?)",
    )
    .run("r-legacy-unv-1", legacyUnvId, "旧未验套路", Date.now())

  // New user CANNOT register with optional email that already exists as a legacy user.email
  const conflictSignUp = await hLegacy.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "ConflictReg_01",
      password: "RealPassword!123",
      confirmPassword: "RealPassword!123",
      email: "legacy-protected@example.test",
    },
  })
  assert.equal(conflictSignUp.status, 409)
  assert.equal(conflictSignUp.json.code, "EMAIL_ALREADY_IN_USE")

  const newUserJar = makeCookieJar()
  const newUserReg = await hLegacy.req("/api/auth/sign-up/username", {
    method: "POST",
    jar: newUserJar,
    body: {
      username: "NewUser_99",
      password: "RealPassword!123",
      confirmPassword: "RealPassword!123",
    },
  })
  assert.equal(newUserReg.status, 200)
  // Missing password rejected on bind-email
  assert.equal(
    (
      await hLegacy.req("/api/auth/bind-email", {
        method: "POST",
        jar: newUserJar,
        body: { email: "fresh-bind@example.test" },
      })
    ).status,
    400,
  )
  // Wrong password rejected on bind-email
  assert.equal(
    (
      await hLegacy.req("/api/auth/bind-email", {
        method: "POST",
        jar: newUserJar,
        body: { email: "fresh-bind@example.test", currentPassword: "WrongPassword!999" },
      })
    ).status,
    401,
  )
  // bind-email to legacy unverified account's user.email rejected with 409 EMAIL_ALREADY_IN_USE
  const conflictBind = await hLegacy.req("/api/auth/bind-email", {
    method: "POST",
    jar: newUserJar,
    body: { email: "legacy-protected@example.test", currentPassword: "RealPassword!123" },
  })
  assert.equal(conflictBind.status, 409)
  assert.equal(conflictBind.json.code, "EMAIL_ALREADY_IN_USE")

  // Simulate race condition: new user already had a pending bind-email link for race@example.test,
  // THEN a legacy row occupies race@example.test before click -> completion MUST reject 409, issue NO session,
  // and NEVER clear legacy user.email or unrelated pendingEmail!
  assert.equal(
    (
      await hLegacy.req("/api/auth/bind-email", {
        method: "POST",
        jar: newUserJar,
        body: { email: "race-protected@example.test", currentPassword: "RealPassword!123" },
      })
    ).status,
    200,
  )
  const raceMail = hLegacy.mailer.latestFor("race-protected@example.test", "verify-email")
  const raceUrl = new URL(raceMail.url)
  await seedPre0005EmailOnlyUser({
    name: "竞态旧号",
    email: "race-protected@example.test",
    password: "RaceLegacy!123",
    emailVerified: 0,
  })
  const raceClickJar = makeCookieJar()
  const raceClick = await hLegacy.req(`${raceUrl.pathname}${raceUrl.search}`, { jar: raceClickJar })
  assert.equal(raceClick.status, 409)
  assert.equal(raceClick.json.code, "EMAIL_ALREADY_IN_USE")
  assert.equal(raceClickJar.header(), "")

  // Legacy no-username unverified account STILL logs in by original email+password, keeps its routine,
  // can resend verification email, and can complete its own verification cleanly!
  const legacyLoginJar = makeCookieJar()
  const legacyLogin = await hLegacy.req("/api/auth/sign-in/identifier", {
    method: "POST",
    jar: legacyLoginJar,
    body: { identifier: "legacy-protected@example.test", password: "LegacyUser!123" },
  })
  assert.equal(legacyLogin.status, 200)
  const legacyRoutines = await hLegacy.req("/api/routines", { jar: legacyLoginJar })
  assert.equal(legacyRoutines.status, 200)
  assert.equal(legacyRoutines.json.items.length, 1)
  assert.equal(legacyRoutines.json.items[0].title, "旧未验套路")

  const legacyResend = await hLegacy.req("/api/auth/send-verification-email", {
    method: "POST",
    jar: legacyLoginJar,
    body: { email: "legacy-protected@example.test" },
  })
  assert.equal(legacyResend.status, 200)
  const legacyVerifyMail = hLegacy.mailer.latestFor("legacy-protected@example.test", "verify-email")
  const legacyVerifyUrl = new URL(legacyVerifyMail.url)
  const legacySelfVerify = await hLegacy.req(`${legacyVerifyUrl.pathname}${legacyVerifyUrl.search}`, {
    jar: legacyLoginJar,
  })
  assert.equal(legacySelfVerify.status, 302)
  const legacyVerifiedSess = await hLegacy.req("/api/auth/get-session", { jar: legacyLoginJar })
  assert.equal(legacyVerifiedSess.json.user.email, "legacy-protected@example.test")
  assert.equal(legacyVerifiedSess.json.user.emailVerified, true)

  // 6. Target-email rate limiting across distinct accounts/sessions blocks inbox spam (429)
  const spamUserJar = makeCookieJar()
  assert.equal(
    (
      await h.req("/api/auth/sign-up/username", {
        method: "POST",
        jar: spamUserJar,
        body: {
          username: "Spammer_01",
          password: "Password!123",
          confirmPassword: "Password!123",
        },
      })
    ).status,
    200,
  )
  // Target pending-hint@example.test already received 2 verification mails (signup + resend);
  // 1 more attempt hits limit=3, next attempt MUST return 429!
  const spamTarget1 = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "Spammer_02",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "target-rl@example.test",
    },
  })
  assert.equal(spamTarget1.status, 200)
  const spamTarget2 = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "Spammer_03",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "target-rl@example.test",
    },
  })
  assert.equal(spamTarget2.status, 200)
  const spamTarget3 = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "Spammer_04",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "target-rl@example.test",
    },
  })
  assert.equal(spamTarget3.status, 200)
  const spamTarget4 = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "Spammer_05",
      password: "Password!123",
      confirmPassword: "Password!123",
      email: "target-rl@example.test",
    },
  })
  assert.equal(spamTarget4.status, 429)
  assert.equal(spamTarget4.json.code, "RATE_LIMITED")
})
