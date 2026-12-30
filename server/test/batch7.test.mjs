import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import { verifyAndReplayRevocationLedger } from "../src/revocation-ledger.mjs"

const ORIGIN = "http://127.0.0.1:3001"
const EMPTY_REVIEW_REV = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"

function makeCookieJar() {
  const cookies = new Map()
  return {
    capture(response) {
      const setCookies =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : response.headers.get("set-cookie")
            ? [response.headers.get("set-cookie")]
            : []
      for (const raw of setCookies) {
        const pair = raw.split(";")[0]
        const eqIdx = pair.indexOf("=")
        if (eqIdx === -1) continue
        const name = pair.slice(0, eqIdx).trim()
        const value = pair.slice(eqIdx + 1).trim()
        if (!value || /Max-Age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, value)
      }
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
    get(name) {
      return cookies.get(name) ?? ""
    },
    set(name, value) {
      cookies.set(name, value)
    },
  }
}

function makeSampleRoutine({ id = randomUUID(), mode = "serve", title = "勾手发抢", note = "私人笔记" } = {}) {
  const base = [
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
  return {
    id,
    title,
    mode,
    myHand: "right",
    hand: "right",
    status: "using",
    category: "私密分类",
    note,
    steps: mode === "serve" ? base : [...base, { tech: "fhBlock", zone: "bh-long" }],
  }
}

function makeSampleRound({ id = randomUUID(), summary = "私人复盘小结内容" } = {}) {
  return {
    id,
    recordedAt: 1735689600000,
    summary,
    entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 3 }],
  }
}

function dumpAllDatabaseText(sqlite) {
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
  const chunks = []
  for (const { name } of tables) {
    const rows = sqlite.prepare(`SELECT * FROM "${name}"`).all()
    chunks.push(JSON.stringify(rows))
  }
  return chunks.join("\n")
}

function createBatch7Harness(
  t,
  {
    registrationMode = "invite-only",
    adminUserIds = [],
    adminSessionTtlSeconds = 300,
    accountDeletionGraceSeconds = 7 * 24 * 60 * 60,
    backupStatusPath = null,
    backupDir = null,
    rateLimits = {
      signUp: { windowMs: 60_000, max: 100 },
      signIn: { windowMs: 60_000, max: 100 },
      adminMfa: { windowMs: 60_000, max: 100 },
      adminAction: { windowMs: 60_000, max: 100 },
      accountSecurity: { windowMs: 60_000, max: 100 },
    },
  } = {},
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b7-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "revocations.sqlite")
  const database = openDatabase({ dbPath })
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

  const buildStack = (ids = adminUserIds, overrides = {}) => {
    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: overrides.registrationMode ?? registrationMode,
        ADMIN_USER_IDS: Array.from(ids).join(","),
        ADMIN_SESSION_TTL_SECONDS: String(overrides.adminSessionTtlSeconds ?? adminSessionTtlSeconds),
        ACCOUNT_DELETION_GRACE_SECONDS: String(accountDeletionGraceSeconds),
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    const authService = createAuthService({
      db: database.db,
      authConfig,
      mailer,
      rateLimits,
      now,
    })
    const app = createApp({
      db: database.db,
      auth: authService,
      now,
      backupStatusPath: overrides.backupStatusPath !== undefined ? overrides.backupStatusPath : backupStatusPath,
      backupDir: overrides.backupDir !== undefined ? overrides.backupDir : backupDir,
    })
    return { authService, app }
  }

  let { authService, app } = buildStack(adminUserIds)

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  async function req(
    pathname,
    { method = "GET", body, jar = null, headers: extraHeaders = {}, omitOrigin = false } = {},
    targetApp = app,
  ) {
    const headers = new Headers(extraHeaders)
    if (!omitOrigin && !headers.has("Origin") && !headers.has("Referer")) {
      headers.set("Origin", ORIGIN)
    }
    if (jar && jar.header()) headers.set("Cookie", jar.header())
    if (body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json")
    }
    const res = await targetApp.request(`${ORIGIN}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    })
    if (jar) jar.capture(res)
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch { /* non-json */ }
    return { status: res.status, headers: res.headers, json, text }
  }

  let b7Seq = 0
  async function registerUser({ username, name, email, password, inviteCode, verify = true }) {
    b7Seq += 1
    const resolvedUsername =
      username ??
      `u_${String(email ?? "b7")
        .split("@")[0]
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .slice(0, 15)}_${b7Seq}`
    const su = await req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: resolvedUsername, name, email, password, ...(inviteCode ? { inviteCode } : {}) },
    })
    assert.equal(su.status, 200, `sign-up failed for ${email}: ${JSON.stringify(su.json)}`)
    const verifyMail = mailer.latestFor(email, "verify-email")
    assert.ok(verifyMail?.token)
    if (verify) {
      const vr = await req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`)
      assert.equal(vr.status, 200)
    }
    return { user: su.json.user, verifyMail }
  }

  async function signIn(email, password, jar = makeCookieJar()) {
    const res = await req("/api/auth/sign-in/email", {
      method: "POST",
      jar,
      body: { email, password },
    })
    return { res, jar }
  }

  async function enrollAdminTotp(adminJar, password) {
    const setupRes = await req("/api/admin/mfa/setup", {
      method: "POST",
      jar: adminJar,
      body: { currentPassword: password },
    })
    assert.equal(setupRes.status, 200)
    const totp = OTPAuth.URI.parse(setupRes.json.otpauthUri)
    const code = totp.generate({ timestamp: currentNow })
    const confirmRes = await req("/api/admin/mfa/confirm", {
      method: "POST",
      jar: adminJar,
      body: { totpCode: code },
    })
    assert.equal(confirmRes.status, 200)
    return { totp, recoveryCodes: setupRes.json.recoveryCodes }
  }

  return {
    tempDir,
    dbPath,
    ledgerPath,
    database,
    secret,
    mailer,
    get authService() {
      return authService
    },
    get app() {
      return app
    },
    getNow: () => currentNow,
    advanceMs(ms) {
      currentNow += ms
    },
    remountWithAdmins(ids, overrides = {}) {
      authService.close()
      const rebuilt = buildStack(ids, overrides)
      authService = rebuilt.authService
      app = rebuilt.app
      return rebuilt
    },
    req,
    registerUser,
    signIn,
    enrollAdminTotp,
  }
}

test("incremental migration 0003 upgrades an existing Batch 6 (0000+0001+0002) database cleanly without data loss", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-mig0003-"))
  const dbPath = path.join(tempDir, "legacy-b6.sqlite")
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }))

  // Create a Batch 6 database manually (0000 + 0001 + 0002 only)
  const drizzleDir = fileURLToPath(new URL("../drizzle", import.meta.url))
  const journal = JSON.parse(fs.readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8"))
  const legacyDir = path.join(tempDir, "drizzle-b6")
  fs.mkdirSync(path.join(legacyDir, "meta"), { recursive: true })
  for (const tag of ["0000_initial_sync", "0001_auth_and_security", "0002_trash_and_account_deletion"]) {
    fs.copyFileSync(path.join(drizzleDir, `${tag}.sql`), path.join(legacyDir, `${tag}.sql`))
  }
  fs.writeFileSync(
    path.join(legacyDir, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries: journal.entries.slice(0, 3) }),
  )

  const legacyDb = openDatabase({ dbPath, migrationsFolder: legacyDir })
  legacyDb.sqlite
    .prepare(
      `INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
       VALUES ('u-legacy', '老用户', 'legacy@example.test', 1, 1700000000000, 1700000000000)`,
    )
    .run()
  legacyDb.close()

  // Upgrade with full migrations folder including 0003
  const upgraded = openDatabase({ dbPath })
  t.after(() => upgraded.close())

  const tables = new Set(
    upgraded.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name),
  )
  for (const expectedTable of [
    "account_controls",
    "site_settings",
    "daily_active_users",
    "feature_usage_daily",
    "admin_audit_logs",
  ]) {
    assert.ok(tables.has(expectedTable), `missing migrated table ${expectedTable}`)
  }

  const keptUser = upgraded.sqlite.prepare("SELECT id, name FROM user WHERE id = 'u-legacy'").get()
  assert.deepEqual(keptUser, { id: "u-legacy", name: "老用户" })

  // Idempotent re-migration
  upgraded.migrate()
})

test("admin permission matrix, parent-session binding, CSRF/cross-site blocks, and no-store/noindex headers across ALL admin endpoints", async (t) => {
  const h = createBatch7Harness(t, { registrationMode: "open", adminSessionTtlSeconds: 180 })
  const { user: adminUser } = await h.registerUser({
    name: "系统管理员",
    email: "admin@example.test",
    password: "AdminPassword!123",
  })
  const { user: regularUser } = await h.registerUser({
    name: "普通球友",
    email: "player@example.test",
    password: "PlayerPassword!123",
  })
  await h.registerUser({
    name: "未验证球友",
    email: "unverified@example.test",
    password: "UnverifiedPass!123",
    verify: false,
  })

  h.remountWithAdmins([adminUser.id])

  const playerJar = (await h.signIn("player@example.test", "PlayerPassword!123")).jar
  const adminJar1 = (await h.signIn("admin@example.test", "AdminPassword!123")).jar
  const adminJar2 = (await h.signIn("admin@example.test", "AdminPassword!123")).jar

  const protectedAdminEndpoints = [
    ["GET", "/api/admin/overview"],
    ["GET", "/api/admin/users"],
    ["POST", `/api/admin/users/${regularUser.id}/disable`, { reason: "test" }],
    ["POST", `/api/admin/users/${regularUser.id}/enable`, {}],
    ["GET", "/api/admin/invites"],
    ["POST", "/api/admin/invites", { label: "test", maxUses: 1, expiresInHours: 24 }],
    ["POST", "/api/admin/invites/nonexistent/disable", {}],
    ["GET", "/api/admin/settings"],
    ["PUT", "/api/admin/settings/registration", { mode: "closed" }],
  ]

  function assertStrictAdminHeaders(headers, label) {
    assert.equal(headers.get("cache-control"), "private, no-store, no-cache, must-revalidate", `${label} cache-control`)
    assert.equal(headers.get("pragma"), "no-cache", `${label} pragma`)
    assert.equal(headers.get("expires"), "0", `${label} expires`)
    assert.equal(headers.get("x-frame-options"), "DENY", `${label} x-frame-options`)
    assert.equal(headers.get("referrer-policy"), "no-referrer", `${label} referrer-policy`)
    assert.equal(headers.get("x-robots-tag"), "noindex, nofollow, noarchive", `${label} x-robots-tag`)
    assert.equal(headers.get("x-content-type-options"), "nosniff", `${label} nosniff`)
  }

  // 1. Guest -> 401 on every admin endpoint
  for (const [method, endpoint, body] of protectedAdminEndpoints) {
    const res = await h.req(endpoint, { method, body })
    assert.equal(res.status, 401, `guest ${method} ${endpoint}`)
    assertStrictAdminHeaders(res.headers, `guest ${endpoint}`)
  }

  // 2. Regular verified user -> 403 ADMIN_FORBIDDEN (no mfaEnabled hint!)
  const regularSess = await h.req("/api/admin/session", { jar: playerJar })
  assert.equal(regularSess.status, 403)
  assert.equal(regularSess.json.code, "ADMIN_FORBIDDEN")
  assert.equal(regularSess.json.mfaEnabled, undefined)
  for (const [method, endpoint, body] of protectedAdminEndpoints) {
    const res = await h.req(endpoint, { method, body, jar: playerJar })
    assert.equal(res.status, 403, `regular user ${method} ${endpoint}`)
    assert.equal(res.json.code, "ADMIN_FORBIDDEN")
    assertStrictAdminHeaders(res.headers, `regular ${endpoint}`)
  }

  // 3. Configured admin WITHOUT TOTP enabled -> 403 ADMIN_MFA_REQUIRED (mfaEnabled: false)
  const beforeSetup = await h.req("/api/admin/session", { jar: adminJar1 })
  assert.equal(beforeSetup.status, 403)
  assert.equal(beforeSetup.json.code, "ADMIN_MFA_REQUIRED")
  assert.equal(beforeSetup.json.mfaEnabled, false)
  for (const [method, endpoint, body] of protectedAdminEndpoints) {
    const res = await h.req(endpoint, { method, body, jar: adminJar1 })
    assert.equal(res.status, 403, `admin no-TOTP ${method} ${endpoint}`)
    assert.equal(res.json.code, "ADMIN_MFA_REQUIRED")
  }

  // 4. Enroll TOTP on adminJar1 -> adminJar1 passes; adminJar2 (different parent session) STILL blocked!
  const { totp } = await h.enrollAdminTotp(adminJar1, "AdminPassword!123")
  const okOverview = await h.req("/api/admin/overview", { jar: adminJar1 })
  assert.equal(okOverview.status, 200)
  assertStrictAdminHeaders(okOverview.headers, "authed overview")

  const jar2Status = await h.req("/api/admin/session", { jar: adminJar2 })
  assert.equal(jar2Status.status, 403)
  assert.equal(jar2Status.json.code, "ADMIN_MFA_REQUIRED")
  assert.equal(jar2Status.json.mfaEnabled, true)

  // 5. Stealing/copying tt_admin_session cookie from adminJar1 into adminJar2 (different parent session) MUST FAIL!
  const stolenToken = adminJar1.get("tt_admin_session")
  assert.ok(stolenToken)
  adminJar2.set("tt_admin_session", stolenToken)
  const crossParentRes = await h.req("/api/admin/overview", { jar: adminJar2 })
  assert.equal(crossParentRes.status, 403, "admin cookie must be strictly bound to its parent authSessionId")
  assert.equal(crossParentRes.json.code, "ADMIN_MFA_REQUIRED")

  // 6. Cross-site / CSRF protections on BOTH GET and POST/PUT admin endpoints
  const crossSiteGet = await h.req("/api/admin/overview", {
    jar: adminJar1,
    headers: { "Sec-Fetch-Site": "cross-site" },
  })
  assert.equal(crossSiteGet.status, 403)

  const evilOriginGet = await h.req("/api/admin/users", {
    jar: adminJar1,
    headers: { Origin: "https://evil.example.com" },
  })
  assert.equal(evilOriginGet.status, 403)

  const missingOriginPost = await h.req("/api/admin/settings/registration", {
    method: "PUT",
    jar: adminJar1,
    omitOrigin: true,
    body: { mode: "closed" },
  })
  assert.equal(missingOriginPost.status, 403)

  // 7. Forbidden non-existent admin endpoints (impersonation / private routines) return 404 with admin no-store headers
  for (const forbiddenPath of [
    "/api/admin/impersonate",
    "/api/admin/login-as",
    "/api/admin/routines",
    `/api/admin/users/${regularUser.id}/routines`,
    `/api/admin/users/${regularUser.id}/notes`,
    `/api/admin/users/${regularUser.id}/reviews`,
  ]) {
    const res = await h.req(forbiddenPath, { jar: adminJar1 })
    assert.equal(res.status, 404, `${forbiddenPath} must not exist`)
    assertStrictAdminHeaders(res.headers, forbiddenPath)
  }

  // 8. Admin short session expiration revokes access while parent session remains valid
  h.advanceMs(181_000)
  assert.equal((await h.req("/api/admin/overview", { jar: adminJar1 })).status, 403)
  assert.equal((await h.req("/api/routines", { jar: adminJar1 })).status, 200)

  // Re-verify with next TOTP step -> works again, then revoking parent session kills admin access immediately
  const nextCode = totp.generate({ timestamp: h.getNow() })
  assert.equal(
    (
      await h.req("/api/admin/session/verify", {
        method: "POST",
        jar: adminJar1,
        body: { totpCode: nextCode },
      })
    ).status,
    200,
  )
  assert.equal((await h.req("/api/admin/overview", { jar: adminJar1 })).status, 200)

  const savedCookieHeader = adminJar1.header()
  await h.req("/api/auth/sign-out", { method: "POST", jar: adminJar1, body: {} })
  const afterSignOut = await h.req("/api/admin/overview", {
    headers: { Cookie: savedCookieHeader },
  })
  assert.equal(afterSignOut.status, 401)
})

test("account disable/enable immediately revokes sessions, prevents backup resurrection via Batch 6 ledger, and respects 7-day deletion", async (t) => {
  const h = createBatch7Harness(t, {
    registrationMode: "open",
    accountDeletionGraceSeconds: 7 * 24 * 60 * 60,
  })
  const { user: adminUser } = await h.registerUser({
    name: "管理员",
    email: "admin-ctrl@example.test",
    password: "AdminPassword!123",
  })
  const { user: playerA } = await h.registerUser({
    name: "球友甲",
    email: "playera@example.test",
    password: "PlayerAPass!123",
  })
  const { user: playerB } = await h.registerUser({
    name: "球友乙",
    email: "playerb@example.test",
    password: "PlayerBPass!123",
  })

  h.remountWithAdmins([adminUser.id])
  const adminJar = (await h.signIn("admin-ctrl@example.test", "AdminPassword!123")).jar
  const { totp: adminTotp } = await h.enrollAdminTotp(adminJar, "AdminPassword!123")

  // Player A logs in on 2 devices; Player B requests 7-day deletion cooling-off
  const jarA1 = (await h.signIn("playera@example.test", "PlayerAPass!123")).jar
  const jarA2 = (await h.signIn("playera@example.test", "PlayerAPass!123")).jar
  const jarB = (await h.signIn("playerb@example.test", "PlayerBPass!123")).jar
  assert.equal((await h.req("/api/routines", { jar: jarA1 })).status, 200)
  assert.equal((await h.req("/api/routines", { jar: jarA2 })).status, 200)

  const reqDelB = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: jarB,
    body: { currentPassword: "PlayerBPass!123", confirmEmail: "playerb@example.test" },
  })
  assert.equal(reqDelB.status, 200)

  // Admin cannot disable self
  const selfDisable = await h.req(`/api/admin/users/${adminUser.id}/disable`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "self" },
  })
  assert.equal(selfDisable.status, 400)
  assert.equal(selfDisable.json.code, "CANNOT_DISABLE_SELF")

  // Take SQLite online hot backup BEFORE disabling Player A (while jarA1 & jarA2 are active!)
  const preDisableBackup = path.join(h.tempDir, "backup-pre-disable.sqlite")
  await h.database.sqlite.backup(preDisableBackup)

  // Admin disables Player A
  const disableRes = await h.req(`/api/admin/users/${playerA.id}/disable`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "异常滥用" },
  })
  assert.equal(disableRes.status, 200)
  assert.equal(disableRes.json.user.disabled, true)
  assert.equal(disableRes.json.user.status, "disabled")
  assert.ok(disableRes.json.revokedSessions >= 2)

  // Both existing sessions of Player A are IMMEDIATELY rejected
  assert.equal((await h.req("/api/routines", { jar: jarA1 })).status, 401)
  assert.equal((await h.req("/api/routines", { jar: jarA2 })).status, 401)

  // Player A cannot sign in again while disabled
  const blockedLogin = await h.signIn("playera@example.test", "PlayerAPass!123")
  assert.equal(blockedLogin.res.status, 403)
  assert.equal(blockedLogin.res.json.code, "ACCOUNT_DISABLED")

  // Password reset request for disabled account returns silent 200 and sends NO reset email
  const resetCountBefore = h.mailer.listFor("playera@example.test", "reset-password").length
  const resetReq = await h.req("/api/auth/request-password-reset", {
    method: "POST",
    body: { email: "playera@example.test", redirectTo: `${ORIGIN}/reset` },
  })
  assert.equal(resetReq.status, 200)
  assert.equal(h.mailer.listFor("playera@example.test", "reset-password").length, resetCountBefore)

  // HOT-BACKUP ROLLBACK ANTI-RESURRECTION TEST 1:
  // Restore pre-disable backup (where Player A was active with jarA1 & jarA2) + replay independent ledger!
  const restoredPath1 = path.join(h.tempDir, "restored-disabled.sqlite")
  fs.copyFileSync(preDisableBackup, restoredPath1)
  const restoredDb1 = openDatabase({ dbPath: restoredPath1 })
  t.after(() => restoredDb1.close())

  const replay1 = verifyAndReplayRevocationLedger({
    db: restoredDb1.db,
    ledger: h.authService.ledger,
    now: h.getNow,
  })
  assert.equal(replay1.actions.accountsDisabled, 1)
  assert.ok(replay1.actions.sessionsRevoked >= 2)

  // Mount app on restored DB -> Player A STILL disabled & old jarA1 STILL dead!
  const restoredAuth1 = createAuthService({
    db: restoredDb1.db,
    authConfig: h.authService.config,
    mailer: h.mailer,
    now: h.getNow,
    revocationLedger: h.authService.ledger,
    skipInitialReplay: true,
  })
  const restoredApp1 = createApp({ db: restoredDb1.db, auth: restoredAuth1, now: h.getNow })
  assert.equal((await h.req("/api/routines", { jar: jarA1 }, restoredApp1)).status, 401)
  const restoredLogin1 = await h.req(
    "/api/auth/sign-in/email",
    { method: "POST", body: { email: "playera@example.test", password: "PlayerAPass!123" } },
    restoredApp1,
  )
  assert.equal(restoredLogin1.status, 403)
  assert.equal(restoredLogin1.json.code, "ACCOUNT_DISABLED")

  // Take a disabled-state hot backup, then Admin RE-ENABLES Player A!
  const disabledBackup = path.join(h.tempDir, "backup-disabled.sqlite")
  await h.database.sqlite.backup(disabledBackup)

  const enableRes = await h.req(`/api/admin/users/${playerA.id}/enable`, {
    method: "POST",
    jar: adminJar,
    body: {},
  })
  assert.equal(enableRes.status, 200)
  assert.equal(enableRes.json.user.disabled, false)
  assert.equal(enableRes.json.user.status, "active")

  // Old revoked session jarA1 MUST NOT resurrect even after re-enabling!
  assert.equal((await h.req("/api/routines", { jar: jarA1 })).status, 401)
  // Fresh login succeeds!
  const freshLogin = await h.signIn("playera@example.test", "PlayerAPass!123")
  assert.equal(freshLogin.res.status, 200)
  assert.equal((await h.req("/api/routines", { jar: freshLogin.jar })).status, 200)

  // HOT-BACKUP ROLLBACK ANTI-RESURRECTION TEST 2:
  // Restore disabled-state backup -> replay ledger -> Player A is restored to ENABLED (latest state), while jarA1 stays dead!
  const restoredPath2 = path.join(h.tempDir, "restored-enabled.sqlite")
  fs.copyFileSync(disabledBackup, restoredPath2)
  const restoredDb2 = openDatabase({ dbPath: restoredPath2 })
  t.after(() => restoredDb2.close())
  const replay2 = verifyAndReplayRevocationLedger({
    db: restoredDb2.db,
    ledger: h.authService.ledger,
    now: h.getNow,
  })
  assert.equal(replay2.actions.accountsEnabled, 1)
  const replay2Again = verifyAndReplayRevocationLedger({
    db: restoredDb2.db,
    ledger: h.authService.ledger,
    now: h.getNow,
  })
  assert.equal(replay2Again.actions.accountsEnabled, 0, "replay must be idempotent")

  // BATCH 6 DELETION COMPATIBILITY:
  // Disable Player B during 7-day cooling-off -> advance past 7 days -> cleanup purges Player B permanently ->
  // Admin CANNOT re-enable permanently deleted Player B (410 ACCOUNT_DELETED)!
  const disableB = await h.req(`/api/admin/users/${playerB.id}/disable`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "冷静期停用" },
  })
  assert.equal(disableB.status, 200)
  assert.equal(disableB.json.user.deletionStatus, "pending")

  h.advanceMs(7 * 24 * 60 * 60 * 1000 + 5_000)
  const maint = await h.app.runMaintenance()
  assert.equal(maint.deletions.purgedCount, 1)

  // Re-verify admin TOTP after 7-day time jump and confirm API rejects enabling/disabling purged user with 410!
  const freshAdminJar = (await h.signIn("admin-ctrl@example.test", "AdminPassword!123")).jar
  const verifyAfterJump = await h.req("/api/admin/session/verify", {
    method: "POST",
    jar: freshAdminJar,
    body: { totpCode: adminTotp.generate({ timestamp: h.getNow() }) },
  })
  assert.equal(verifyAfterJump.status, 200)
  const enablePurged = await h.req(`/api/admin/users/${playerB.id}/enable`, {
    method: "POST",
    jar: freshAdminJar,
    body: {},
  })
  assert.equal(enablePurged.status, 410)
  assert.equal(enablePurged.json.code, "ACCOUNT_DELETED")
  assert.equal(h.authService.ledger.isAccountDeleted(playerB.id), true)
  assert.equal(h.authService.ledger.getLatestAccountControlState(playerB.id).state, "deleted")

  // Replaying pre-disable backup where Player B existed MUST permanently purge Player B (deletion ALWAYS wins!)
  const restoredPath3 = path.join(h.tempDir, "restored-deleted-wins.sqlite")
  fs.copyFileSync(preDisableBackup, restoredPath3)
  const restoredDb3 = openDatabase({ dbPath: restoredPath3 })
  t.after(() => restoredDb3.close())
  const replay3 = verifyAndReplayRevocationLedger({
    db: restoredDb3.db,
    ledger: h.authService.ledger,
    now: h.getNow,
  })
  assert.equal(replay3.actions.accountsPurged, 1)
  assert.equal(restoredDb3.sqlite.prepare("SELECT id FROM user WHERE id = ?").get(playerB.id), undefined)
  assert.equal(freshAdminJar.header().length > 0, true)
})

test("invite code create/query/disable and 3 registration modes (invite-only, open, closed) take effect immediately and persist", async (t) => {
  const h = createBatch7Harness(t, { registrationMode: "invite-only" })
  const bootstrapInvite = h.authService.invites.createInvite({ maxUses: 1, expiresInMs: 600_000 })
  const { user: adminUser } = await h.registerUser({
    name: "管理员",
    email: "admin-inv@example.test",
    password: "AdminPassword!123",
    inviteCode: bootstrapInvite.code,
  })
  h.remountWithAdmins([adminUser.id])
  const adminJar = (await h.signIn("admin-inv@example.test", "AdminPassword!123")).jar
  await h.enrollAdminTotp(adminJar, "AdminPassword!123")

  // 1. Default mode is invite-only: signup without invite is rejected
  const noInviteRes = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "noinv_b7_01", name: "无码球友", email: "noinv@example.test", password: "StrongPassword!123" },
  })
  assert.equal(noInviteRes.status, 403)

  // 2. Admin creates an invite code (plaintext returned ONCE; NEVER stored in SQLite!)
  const createInv = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "球馆第一批", maxUses: 2, expiresInHours: 48 },
  })
  assert.equal(createInv.status, 201)
  const createdCode = createInv.json.invite.code
  const createdId = createInv.json.invite.id
  assert.match(createdCode, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/)
  assert.ok(/[A-Z]/.test(createdCode) && /[0-9]/.test(createdCode))

  const dbDump = dumpAllDatabaseText(h.database.sqlite)
  assert.equal(dbDump.includes(createdCode), false, "plaintext invite code must NEVER be stored in DB")

  // Query list returns metadata only (no plaintext code, no codeHash)
  const listRes = await h.req("/api/admin/invites?status=active", { jar: adminJar })
  assert.equal(listRes.status, 200)
  const foundInv = listRes.json.items.find((i) => i.id === createdId)
  assert.ok(foundInv)
  assert.equal(foundInv.label, "球馆第一批")
  assert.equal(foundInv.maxUses, 2)
  assert.equal(foundInv.usedCount, 0)
  assert.equal(foundInv.code, undefined)
  assert.equal(foundInv.codeHash, undefined)

  // First signup with created invite succeeds
  await h.registerUser({
    name: "内测一号",
    email: "beta1@example.test",
    password: "BetaPassword!123",
    inviteCode: createdCode,
  })

  // Admin disables the invite -> second signup with the same code IMMEDIATELY fails!
  const disableInv = await h.req(`/api/admin/invites/${createdId}/disable`, {
    method: "POST",
    jar: adminJar,
    body: {},
  })
  assert.equal(disableInv.status, 200)
  assert.equal(disableInv.json.invite.status, "disabled")

  const blockedByDisabledInv = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "beta2_b7",
      name: "内测二号",
      email: "beta2@example.test",
      password: "BetaPassword!123",
      inviteCode: createdCode,
    },
  })
  assert.equal(blockedByDisabledInv.status, 403)
  assert.equal(blockedByDisabledInv.json.code, "INVITE_DISABLED")

  // 3. Switch registration mode to OPEN -> immediate signup WITHOUT invite succeeds!
  const toOpen = await h.req("/api/admin/settings/registration", {
    method: "PUT",
    jar: adminJar,
    body: { mode: "open" },
  })
  assert.equal(toOpen.status, 200)
  assert.equal(toOpen.json.registration.mode, "open")

  const openSignUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "open_user_b7", name: "开放注册球友", email: "openuser@example.test", password: "OpenPassword!123" },
  })
  assert.equal(openSignUp.status, 200)

  // 4. Switch registration mode to CLOSED -> even a brand new active invite is immediately rejected!
  const activeInv2 = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "关闭前邀请码", maxUses: 3, expiresInHours: 24 },
  })
  assert.equal(activeInv2.status, 201)

  const toClosed = await h.req("/api/admin/settings/registration", {
    method: "PUT",
    jar: adminJar,
    body: { mode: "closed" },
  })
  assert.equal(toClosed.status, 200)
  assert.equal(toClosed.json.registration.mode, "closed")

  const closedSignUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "closed_user_b7",
      name: "关闭期球友",
      email: "closeduser@example.test",
      password: "ClosedPassword!123",
      inviteCode: activeInv2.json.invite.code,
    },
  })
  assert.equal(closedSignUp.status, 403)
  assert.equal(closedSignUp.json.code, "REGISTRATION_CLOSED")

  // 5. Persistence across server remount/restart (env says open, DB setting says closed -> DB wins!)
  h.remountWithAdmins([adminUser.id], { registrationMode: "open" })
  const persistedClosed = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "restart_user_b7", name: "重启后注册", email: "afterrestart@example.test", password: "AfterPassword!123" },
  })
  assert.equal(persistedClosed.status, 403)
  assert.equal(persistedClosed.json.code, "REGISTRATION_CLOSED")
})

test("aggregate-only stats, real performance metrics, truthful backup status, and strict privacy-redline zero-leak audit", async (t) => {
  const h = createBatch7Harness(t, { registrationMode: "open" })
  const { user: adminUser } = await h.registerUser({
    name: "指标管理员",
    email: "admin-metrics@example.test",
    password: "AdminPassword!123",
  })
  const { user: player } = await h.registerUser({
    name: "隐私测试球友",
    email: "private-player@example.test",
    password: "PrivatePassword!123",
  })

  h.remountWithAdmins([adminUser.id])
  const adminJar = (await h.signIn("admin-metrics@example.test", "AdminPassword!123")).jar
  await h.enrollAdminTotp(adminJar, "AdminPassword!123")

  // Check initial overview before any non-admin API traffic after remount -> truthful null performance & unknown backup!
  // Wait: adminJar signed in via /api/auth/sign-in/email (1 request). Let's also check a fresh app with 0 requests!
  const freshApp = createApp({ db: h.database.db, auth: h.authService, now: h.getNow })
  const freshOverview = await h.req("/api/admin/overview", { jar: adminJar }, freshApp)
  assert.equal(freshOverview.status, 200)
  assert.equal(freshOverview.json.performance.windowRequestCount, 0)
  assert.equal(freshOverview.json.performance.serverErrorRate, null)
  assert.equal(freshOverview.json.performance.avgLatencyMs, null)
  assert.equal(freshOverview.json.performance.p95LatencyMs, null)
  assert.equal(freshOverview.json.backup.status, "unknown")
  assert.equal(freshOverview.json.backup.configured, false)
  assert.equal(freshOverview.json.backup.lastBackupAt, null)

  // Now player signs in and creates private routines, reviews, trash, preferences, and export with unmistakable sentinels!
  const SENTINEL_TITLE_1 = "PRIVATE_SENTINEL_TITLE_ALPHA_98765"
  const SENTINEL_NOTE_1 = "PRIVATE_SENTINEL_NOTE_BETA_54321"
  const SENTINEL_SUMMARY = "PRIVATE_SENTINEL_REVIEW_GAMMA_11223"
  const SENTINEL_TITLE_2 = "PRIVATE_SENTINEL_TRASHED_DELTA_44556"

  const playerJar = (await h.signIn("private-player@example.test", "PrivatePassword!123")).jar
  const r1 = makeSampleRoutine({ mode: "serve", title: SENTINEL_TITLE_1, note: SENTINEL_NOTE_1 })
  const r2 = makeSampleRoutine({ mode: "receive", title: SENTINEL_TITLE_2, note: "回收站私人备注" })

  assert.equal((await h.req("/api/routines", { method: "POST", jar: playerJar, body: r1 })).status, 201)
  assert.equal((await h.req("/api/routines", { method: "POST", jar: playerJar, body: r2 })).status, 201)
  assert.equal(
    (
      await h.req("/api/routines", {
        method: "PATCH",
        jar: playerJar,
        body: { id: r1.id, round: makeSampleRound({ summary: SENTINEL_SUMMARY }) },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/routines", {
        method: "DELETE",
        jar: playerJar,
        body: { id: r2.id, revision: 1, reviewRevision: EMPTY_REVIEW_REV },
      })
    ).status,
    200,
  )
  assert.equal(
    (
      await h.req("/api/preferences", {
        method: "PUT",
        jar: playerJar,
        body: { revision: 0, groups: ["push"] },
      })
    ).status,
    200,
  )
  assert.equal((await h.req("/api/account/export", { jar: playerJar })).status, 200)

  // Trigger a 404 non-admin request to exercise clientErrorRate
  assert.equal((await h.req("/api/does-not-exist", { jar: playerJar })).status, 404)

  const overview = await h.req("/api/admin/overview", { jar: adminJar })
  assert.equal(overview.status, 200)
  assert.equal(overview.json.activity.dau >= 1, true)
  assert.equal(overview.json.activity.wau >= overview.json.activity.dau, true)
  assert.equal(overview.json.activity.mau >= overview.json.activity.wau, true)
  assert.equal(overview.json.accounts.totalUsers, 2)
  assert.equal(overview.json.accounts.verifiedUsers, 2)
  assert.equal(overview.json.accounts.registrationsLast24h, 2)

  assert.equal(overview.json.contentTotals.activeRoutineCount, 1)
  assert.equal(overview.json.contentTotals.trashedRoutineCount, 1)
  assert.equal(overview.json.contentTotals.totalRoutineCount, 2)
  assert.equal(overview.json.contentTotals.serveRoutineCount, 1)
  assert.equal(overview.json.contentTotals.receiveRoutineCount, 0)
  assert.equal(overview.json.contentTotals.activeReviewCount, 1)
  assert.equal(overview.json.contentTotals.totalReviewCount, 1)
  assert.equal(overview.json.contentTotals.preferencesConfiguredCount, 1)

  const featureMap = new Map(overview.json.featureUsage.items.map((i) => [i.key, i.totalCount]))
  assert.equal(featureMap.get("routine_create"), 2)
  assert.equal(featureMap.get("review_append"), 1)
  assert.equal(featureMap.get("routine_trash"), 1)
  assert.equal(featureMap.get("preferences_update"), 1)
  assert.equal(featureMap.get("account_export"), 1)

  assert.ok(overview.json.performance.windowRequestCount >= 7)
  assert.equal(overview.json.performance.error5xxCount, 0)
  assert.ok(overview.json.performance.error4xxCount >= 1)
  assert.equal(typeof overview.json.performance.avgLatencyMs, "number")
  assert.equal(typeof overview.json.performance.p95LatencyMs, "number")
  assert.deepEqual(overview.json.privacyBoundaries, {
    aggregateOnly: true,
    privateContentAccessible: false,
    impersonationSupported: false,
    thirdPartyTracking: false,
  })

  // Users list returns strictly whitelisted account-status metadata ONLY (zero per-user routine/review counts!)
  const ALLOWED_USER_FIELDS = [
    "accountStatus",
    "activeSessionCount",
    "createdAt",
    "deletionScheduledPurgeAt",
    "deletionStatus",
    "disabled",
    "disabledAt",
    "disabledReason",
    "emailMasked",
    "emailStatus",
    "emailVerified",
    "id",
    "isAdmin",
    "name",
    "pendingEmailMasked",
    "status",
    "username",
  ]
  const ALLOWED_INVITE_FIELDS = [
    "createdAt",
    "disabledAt",
    "expiresAt",
    "id",
    "label",
    "maxUses",
    "remainingUses",
    "status",
    "updatedAt",
    "usedCount",
  ]
  const usersRes = await h.req("/api/admin/users", { jar: adminJar })
  assert.equal(usersRes.status, 200)
  const playerRow = usersRes.json.items.find((u) => u.id === player.id)
  assert.ok(playerRow)
  assert.deepEqual(Object.keys(playerRow).sort(), ALLOWED_USER_FIELDS)
  assert.equal(playerRow.emailMasked, "pr***@example.test")
  assert.equal(playerRow.email, undefined)
  assert.equal(playerRow.routineCount, undefined)
  assert.equal(playerRow.trashedRoutineCount, undefined)
  assert.equal(playerRow.reviewCount, undefined)

  const invitesRes = await h.req("/api/admin/invites", { jar: adminJar })
  for (const invRow of invitesRes.json.items) {
    assert.deepEqual(Object.keys(invRow).sort(), ALLOWED_INVITE_FIELDS)
  }
  const settingsRes = await h.req("/api/admin/settings", { jar: adminJar })

  // DEEP PRIVACY REDLINE AUDIT: NONE of the admin API payloads may contain any private user text or secrets!
  const allAdminPayloads = JSON.stringify([overview.json, usersRes.json, invitesRes.json, settingsRes.json])
  for (const forbidden of [
    SENTINEL_TITLE_1,
    SENTINEL_NOTE_1,
    SENTINEL_SUMMARY,
    SENTINEL_TITLE_2,
    "私密分类",
    "回收站私人备注",
    "private-player@example.test",
    "admin-metrics@example.test",
    "PrivatePassword!123",
    "AdminPassword!123",
    "codeHash",
    "secretEnc",
  ]) {
    assert.equal(
      allAdminPayloads.includes(forbidden),
      false,
      `PRIVACY VIOLATION: admin response leaked "${forbidden}"`,
    )
  }

  // Truthful backup status tests (missing file -> unknown; valid JSON -> ok/failed; backupDir -> ok; NEVER leak host path!)
  const statusFile = path.join(h.tempDir, "backup-status.json")
  const appMissingStatus = createApp({ db: h.database.db, auth: h.authService, now: h.getNow, backupStatusPath: statusFile })
  const ovMissing = await h.req("/api/admin/overview", { jar: adminJar }, appMissingStatus)
  assert.equal(ovMissing.json.backup.status, "unknown")
  assert.equal(ovMissing.json.backup.configured, true)
  assert.equal(JSON.stringify(ovMissing.json.backup).includes(h.tempDir), false)

  fs.writeFileSync(
    statusFile,
    JSON.stringify({
      status: "ok",
      completedAt: h.getNow() - 120_000,
      sizeBytes: 65536,
      verified: true,
      fileName: "/srv/tt-tactics/backups/tt-2026-12-17.sqlite",
    }),
  )
  const ovOkStatus = await h.req("/api/admin/overview", { jar: adminJar }, appMissingStatus)
  assert.equal(ovOkStatus.json.backup.status, "ok")
  assert.equal(ovOkStatus.json.backup.verified, true)
  assert.equal(ovOkStatus.json.backup.fileSizeBytes, 65536)
  assert.equal(ovOkStatus.json.backup.fileName, "tt-2026-12-17.sqlite")
  assert.equal(JSON.stringify(ovOkStatus.json.backup).includes("/srv/tt-tactics"), false)

  fs.writeFileSync(statusFile, JSON.stringify({ status: "failed", errorSummary: "磁盘空间不足" }))
  const ovFailedStatus = await h.req("/api/admin/overview", { jar: adminJar }, appMissingStatus)
  assert.equal(ovFailedStatus.json.backup.status, "failed")
  assert.match(ovFailedStatus.json.backup.message, /磁盘空间不足/)

  const backupDirPath = path.join(h.tempDir, "backups")
  fs.mkdirSync(backupDirPath)
  fs.writeFileSync(path.join(backupDirPath, "hot-20261217.sqlite"), "dummy-sqlite-bytes")
  const appBackupDir = createApp({ db: h.database.db, auth: h.authService, now: h.getNow, backupDir: backupDirPath })
  const ovDir = await h.req("/api/admin/overview", { jar: adminJar }, appBackupDir)
  assert.equal(ovDir.json.backup.status, "ok")
  assert.equal(ovDir.json.backup.fileName, "hot-20261217.sqlite")
  assert.equal(ovDir.json.backup.verified, null)
  assert.equal(JSON.stringify(ovDir.json.backup).includes(h.tempDir), false)
})

test("admin user and invite lists support full pagination beyond 50 users and 100 invites", async (t) => {
  const h = createBatch7Harness(t, { registrationMode: "open" })
  const { user: adminUser } = await h.registerUser({
    name: "分页管理员",
    email: "admin-page@example.test",
    password: "AdminPassword!123",
  })
  h.remountWithAdmins([adminUser.id])
  const adminJar = (await h.signIn("admin-page@example.test", "AdminPassword!123")).jar
  await h.enrollAdminTotp(adminJar, "AdminPassword!123")

  // Seed 55 additional users directly into SQLite (total = 56 > default 50 limit)
  const insertUserStmt = h.database.sqlite.prepare(
    `INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
  )
  const baseTs = h.getNow() - 100_000
  for (let i = 1; i <= 55; i += 1) {
    const ts = baseTs + i * 10
    insertUserStmt.run(`bulk-user-${String(i).padStart(3, "0")}`, `批量球友${i}`, `bulk${i}@example.test`, ts, ts)
  }

  // Page 1 (first 50) & Page 2 (remaining 6, including oldest bulk-user-001!)
  const page1Users = await h.req("/api/admin/users?limit=50&offset=0", { jar: adminJar })
  assert.equal(page1Users.status, 200)
  assert.equal(page1Users.json.items.length, 50)
  assert.equal(page1Users.json.totalMatched, 56)
  assert.equal(page1Users.json.limit, 50)
  assert.equal(page1Users.json.offset, 0)
  assert.equal(page1Users.json.hasMore, true)

  const page2Users = await h.req("/api/admin/users?limit=50&offset=50", { jar: adminJar })
  assert.equal(page2Users.status, 200)
  assert.equal(page2Users.json.items.length, 6)
  assert.equal(page2Users.json.totalMatched, 56)
  assert.equal(page2Users.json.offset, 50)
  assert.equal(page2Users.json.hasMore, false)

  const oldestUser = page2Users.json.items.find((u) => u.id === "bulk-user-001")
  assert.ok(oldestUser, "oldest user beyond top 50 must be reachable via offset pagination")
  const disableOldest = await h.req(`/api/admin/users/${oldestUser.id}/disable`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "分页停用测试" },
  })
  assert.equal(disableOldest.status, 200)
  assert.equal(disableOldest.json.user.disabled, true)

  // Seed 105 invite codes (total > 100)
  for (let i = 1; i <= 105; i += 1) {
    h.authService.invites.createInvite({ label: `批量邀请-${i}`, maxUses: 1, expiresInMs: 86_400_000 })
  }

  const page1Invites = await h.req("/api/admin/invites?limit=100&offset=0", { jar: adminJar })
  assert.equal(page1Invites.status, 200)
  assert.equal(page1Invites.json.items.length, 100)
  assert.equal(page1Invites.json.totalMatched, 105)
  assert.equal(page1Invites.json.offset, 0)
  assert.equal(page1Invites.json.hasMore, true)

  const page2Invites = await h.req("/api/admin/invites?limit=100&offset=100", { jar: adminJar })
  assert.equal(page2Invites.status, 200)
  assert.equal(page2Invites.json.items.length, 5)
  assert.equal(page2Invites.json.totalMatched, 105)
  assert.equal(page2Invites.json.offset, 100)
  assert.equal(page2Invites.json.hasMore, false)

  // Ensure no overlap between page 1 and page 2, and page 2 invite can be disabled cleanly!
  const p1Ids = new Set(page1Invites.json.items.map((i) => i.id))
  for (const item of page2Invites.json.items) {
    assert.equal(p1Ids.has(item.id), false)
  }
  const targetPage2Invite = page2Invites.json.items[0]
  const disablePage2Inv = await h.req(`/api/admin/invites/${targetPage2Invite.id}/disable`, {
    method: "POST",
    jar: adminJar,
    body: {},
  })
  assert.equal(disablePage2Inv.status, 200)
  assert.equal(disablePage2Inv.json.invite.status, "disabled")
})

test("auth.mjs getRegistrationMode and isAccountDisabled fail closed on DB read errors while preserving normal unset config fallback", async (t) => {
  const h = createBatch7Harness(t, { registrationMode: "open" })

  // 1. Normal unset state: site_settings has no row -> falls back to authConfig.registrationMode ("open")
  assert.equal(h.authService.getRegistrationMode(), "open")
  const { user: player } = await h.registerUser({
    name: "正常球友",
    email: "failclosed-player@example.test",
    password: "FailClosed!123",
  })
  const playerJar = (await h.signIn("failclosed-player@example.test", "FailClosed!123")).jar
  assert.equal((await h.req("/api/routines", { jar: playerJar })).status, 200)

  // 2. Corrupted registration_mode value in site_settings -> fail closed (503 AUTH_STORAGE_UNAVAILABLE), NEVER fall back to open!
  h.database.sqlite
    .prepare(
      `INSERT INTO site_settings (key, value, updated_at, updated_by)
       VALUES ('registration_mode', 'corrupted-mode', ?, 'test')`,
    )
    .run(h.getNow())
  const corruptedRegSignup = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "corrupt_reg_01", name: "异常配置注册", email: "corrupt-reg@example.test", password: "StrongPassword!123" },
  })
  assert.equal(corruptedRegSignup.status, 503)
  assert.equal(corruptedRegSignup.json.code, "AUTH_STORAGE_UNAVAILABLE")

  // 3. DB read error on site_settings (table missing/broken) -> fail closed (503 AUTH_STORAGE_UNAVAILABLE), NEVER allow open signup!
  h.database.sqlite.exec("DROP TABLE site_settings")
  const brokenSiteSettingsSignup = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "broken_reg_01", name: "断库注册", email: "broken-reg@example.test", password: "StrongPassword!123" },
  })
  assert.equal(brokenSiteSettingsSignup.status, 503)
  assert.equal(brokenSiteSettingsSignup.json.code, "AUTH_STORAGE_UNAVAILABLE")

  // 4. DB read error on account_controls -> fail closed (503 AUTH_STORAGE_UNAVAILABLE) on sign-in, active session API, and reset!
  h.database.sqlite.exec("DROP TABLE account_controls")

  const brokenSignIn = await h.req("/api/auth/sign-in/email", {
    method: "POST",
    body: { email: "failclosed-player@example.test", password: "FailClosed!123" },
  })
  assert.equal(brokenSignIn.status, 503)
  assert.equal(brokenSignIn.json.code, "AUTH_STORAGE_UNAVAILABLE")

  const brokenSessionApi = await h.req("/api/routines", { jar: playerJar })
  assert.equal(brokenSessionApi.status, 503)
  assert.equal(brokenSessionApi.json.code, "AUTH_STORAGE_UNAVAILABLE")

  const brokenGetSession = await h.req("/api/auth/get-session", { jar: playerJar })
  assert.equal(brokenGetSession.status, 503)
  assert.equal(brokenGetSession.json.code, "AUTH_STORAGE_UNAVAILABLE")

  assert.throws(() => h.authService.isAccountDisabled(player.id), (err) => err?.code === "AUTH_STORAGE_UNAVAILABLE")
})
