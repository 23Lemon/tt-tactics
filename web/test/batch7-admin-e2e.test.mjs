import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { createAdminClient } from "../src/admin-client.mjs"
import {
  computePagination,
  isResponseFresh,
  resolveRevalidationDecision,
  resolveVisibilityHideAction,
} from "../src/admin-session-guard.mjs"
import { createAuthClient } from "../src/auth-client.mjs"
import { registerWebServiceWorker } from "../src/pwa.mjs"

const ORIGIN = "http://127.0.0.1:18798"

function generateTotpFromUri(otpauthUri, timestampMs = Date.now()) {
  const secretBase32 = new URL(otpauthUri).searchParams.get("secret") || ""
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  const clean = secretBase32.toUpperCase().replace(/=+$/g, "")
  let bits = 0
  let value = 0
  const bytes = []
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  const counter = BigInt(Math.floor(timestampMs / 30_000))
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(counter)
  const hmac = createHmac("sha1", Buffer.from(bytes)).update(msg).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000
  return String(code).padStart(6, "0")
}

function createCookieFetch(app) {
  const cookies = new Map()
  return async (input, init = {}) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${ORIGIN}${input}` : String(input)
    const headers = new Headers(init.headers ?? {})
    headers.set("Origin", ORIGIN)
    if (cookies.size > 0) {
      headers.set(
        "Cookie",
        Array.from(cookies.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
      )
    }
    const response = await app.request(url, { ...init, headers })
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
    return response
  }
}

test("Batch 7 E2E: web admin client gate, TOTP setup/verify, user disable/enable, invite lifecycle, registration switch, and logout", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-web-b7-"))
  const dbPath = path.join(tempDir, "web-b7.sqlite")
  const ledgerPath = path.join(tempDir, "web-b7.revocations.sqlite")
  const database = openDatabase({ dbPath })
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

  let authService = createAuthService({
    db: database.db,
    authConfig: resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 18798 },
    ),
    mailer,
    now,
  })
  let app = createApp({ db: database.db, auth: authService, now })

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  let seedSeq = 0
  async function seedVerifiedUser(name, email, password) {
    seedSeq += 1
    const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${seedSeq}`
    const su = await app.request(`${ORIGIN}/api/auth/sign-up/username`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ username, name, email, password }),
    })
    assert.equal(su.status, 200)
    const token = mailer.latestFor(email, "verify-email").token
    assert.equal((await app.request(`${ORIGIN}/api/auth/verify-email?token=${encodeURIComponent(token)}`)).status, 200)
    return (await su.json()).user
  }

  const adminUser = await seedVerifiedUser("独立站管理员", "web-admin@example.test", "WebAdmin!12345")
  const normalUser = await seedVerifiedUser("普通用户", "web-player@example.test", "WebPlayer!12345")

  // Remount with ONLY adminUser.id in ADMIN_USER_IDS
  authService.close()
  authService = createAuthService({
    db: database.db,
    authConfig: resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: adminUser.id,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 18798 },
    ),
    mailer,
    now,
  })
  app = createApp({ db: database.db, auth: authService, now })

  // 1. Guest hits admin gate -> unauthenticated
  const guestFetch = createCookieFetch(app)
  const guestAdminClient = createAdminClient({ fetchImpl: guestFetch })
  assert.equal((await guestAdminClient.getAdminSession()).status, "unauthenticated")

  // 2. Normal user hits admin gate -> forbidden
  const playerFetch = createCookieFetch(app)
  const playerAuth = createAuthClient({ fetchImpl: playerFetch })
  const playerAdmin = createAdminClient({ fetchImpl: playerFetch })
  await playerAuth.signIn({ email: "web-player@example.test", password: "WebPlayer!12345" })
  assert.equal((await playerAdmin.getAdminSession({ expectedAccountId: normalUser.id })).status, "forbidden")
  await assert.rejects(() => playerAdmin.getOverview({ expectedAccountId: normalUser.id }), (err) => err.status === 403)

  // 3. Admin signs in -> mfa_setup_required -> setup & confirm TOTP -> authenticated
  const adminFetch = createCookieFetch(app)
  const adminAuth = createAuthClient({ fetchImpl: adminFetch })
  const adminClient = createAdminClient({ fetchImpl: adminFetch })
  await adminAuth.signIn({ email: "web-admin@example.test", password: "WebAdmin!12345" })

  const beforeMfa = await adminClient.getAdminSession({ expectedAccountId: adminUser.id })
  assert.equal(beforeMfa.status, "mfa_setup_required")

  const setup = await adminClient.setupMfa({ currentPassword: "WebAdmin!12345", expectedAccountId: adminUser.id })
  assert.ok(setup.otpauthUri.startsWith("otpauth://totp/"))
  await adminClient.confirmMfa({
    totpCode: generateTotpFromUri(setup.otpauthUri, currentNow),
    expectedAccountId: adminUser.id,
  })

  const authedGate = await adminClient.getAdminSession({ expectedAccountId: adminUser.id })
  assert.equal(authedGate.status, "authenticated")

  // 4. Overview, Users disable/enable, Invites create/list/disable, Registration mode switch
  const overview = await adminClient.getOverview({ expectedAccountId: adminUser.id })
  assert.equal(overview.accounts.totalUsers, 2)
  assert.equal(overview.backup.status, "unknown")
  assert.equal(overview.privacyBoundaries.privateContentAccessible, false)

  const disabled = await adminClient.disableUser(normalUser.id, {
    reason: "测试停用",
    expectedAccountId: adminUser.id,
  })
  assert.equal(disabled.user.disabled, true)
  assert.equal((await playerAuth.getSession()).status, "guest")
  await assert.rejects(
    () => playerAuth.signIn({ email: "web-player@example.test", password: "WebPlayer!12345" }),
    (err) => err.status === 403 && err.code === "ACCOUNT_DISABLED",
  )

  const enabled = await adminClient.enableUser(normalUser.id, { expectedAccountId: adminUser.id })
  assert.equal(enabled.user.disabled, false)
  const reSignedIn = await playerAuth.signIn({ email: "web-player@example.test", password: "WebPlayer!12345" })
  assert.equal(reSignedIn.status, "authenticated")

  const inv = await adminClient.createInvite({
    label: "前端测试邀请码",
    maxUses: 3,
    expiresInHours: 12,
    expectedAccountId: adminUser.id,
  })
  assert.match(inv.invite.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/)
  assert.ok(/[A-Z]/.test(inv.invite.code) && /[0-9]/.test(inv.invite.code))

  const customInv = await adminClient.createInvite({
    label: "自定义邀请码",
    code: "ping88",
    maxUses: 2,
    expiresInHours: 12,
    expectedAccountId: adminUser.id,
  })
  assert.equal(customInv.invite.code, "PING88")
  await assert.rejects(
    () =>
      adminClient.createInvite({
        label: "重复自定义邀请码",
        code: "PING88",
        maxUses: 2,
        expiresInHours: 12,
        expectedAccountId: adminUser.id,
      }),
    (err) => err.status === 409 && err.code === "INVITE_CODE_EXISTS",
  )

  const invList = await adminClient.listInvites({ status: "active", limit: 1, offset: 0, expectedAccountId: adminUser.id })
  assert.equal(invList.items.length, 1)
  assert.equal(invList.totalMatched, 2)
  assert.equal(invList.hasMore, true)

  // Verify user list row contains ZERO per-user routine/review counts (strictly account status metadata)
  const usersPage = await adminClient.listUsers({ limit: 1, offset: 0, expectedAccountId: adminUser.id })
  assert.equal(usersPage.items.length, 1)
  assert.equal(usersPage.totalMatched, 2)
  assert.equal(usersPage.hasMore, true)
  assert.equal(usersPage.items[0].routineCount, undefined)
  assert.equal(usersPage.items[0].trashedRoutineCount, undefined)
  assert.equal(usersPage.items[0].reviewCount, undefined)
  const usersPage2 = await adminClient.listUsers({ limit: 1, offset: 1, expectedAccountId: adminUser.id })
  assert.equal(usersPage2.items.length, 1)
  assert.equal(usersPage2.hasMore, false)
  assert.notEqual(usersPage2.items[0].id, usersPage.items[0].id)

  await adminClient.disableInvite(inv.invite.id, { expectedAccountId: adminUser.id })
  const invDisabled = await adminClient.listInvites({ status: "disabled", expectedAccountId: adminUser.id })
  assert.equal(invDisabled.items.length, 1)

  const regUpdated = await adminClient.setRegistrationMode("closed", { expectedAccountId: adminUser.id })
  assert.equal(regUpdated.registration.mode, "closed")
  await assert.rejects(
    () =>
      guestAdminClient &&
      createAuthClient({ fetchImpl: guestFetch }).signUp({
        name: "关闭期",
        email: "closed-web@example.test",
        password: "ClosedWeb!12345",
      }),
    (err) => err.status === 403 && err.code === "REGISTRATION_CLOSED",
  )

  // 5. Admin logout immediately revokes admin short session
  await adminClient.logoutAdminSession({ expectedAccountId: adminUser.id })
  assert.equal((await adminClient.getAdminSession({ expectedAccountId: adminUser.id })).status, "mfa_verify_required")
})

test("Batch 7 security boundaries: SW bypasses /admin, PWA skips registration on /admin, and zero third-party tracking", async () => {
  const swSource = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8")
  assert.match(swSource, /url\.pathname === "\/admin" \|\| url\.pathname\.startsWith\("\/admin\/"\)/)

  let swRegistered = false
  const fakeNav = {
    serviceWorker: {
      register: async () => {
        swRegistered = true
        return {}
      },
    },
  }
  await registerWebServiceWorker({
    nav: fakeNav,
    loc: { hostname: "127.0.0.1", protocol: "http:", pathname: "/admin" },
    enabled: true,
  })
  assert.equal(swRegistered, false, "PWA must NOT register service worker on /admin")

  const filesToAudit = [
    "../index.html",
    "../src/main.jsx",
    "../src/admin-page.jsx",
    "../src/admin-client.mjs",
    "../src/admin-session-guard.mjs",
    "../src/admin-page.css",
  ]
  const thirdPartyPattern = /google-analytics|googletagmanager|gtag|mixpanel|amplitude|posthog|sentry|clarity\.ms|hm\.baidu|umami|plausible|segment\.io|https?:\/\//i
  for (const rel of filesToAudit) {
    const content = fs.readFileSync(new URL(rel, import.meta.url), "utf8")
    assert.equal(
      thirdPartyPattern.test(content),
      false,
      `${rel} must contain zero third-party tracking or external URLs`,
    )
  }
})

test("Batch 7 admin session guard: hide locks/wipes dashboard, preserves TOTP app-switch for same admin, rejects stale async, and paginates", () => {
  // 1. Authenticated dashboard hidden -> immediately lock & wipe everything + abort in-flight
  const hideAuthed = resolveVisibilityHideAction({ gateStatus: "authenticated", eventType: "visibilitychange" })
  assert.equal(hideAuthed.action, "lock_and_wipe")
  assert.equal(hideAuthed.nextGateStatus, "revalidating")
  assert.equal(hideAuthed.wipeDashboard, true)
  assert.equal(hideAuthed.wipeSetupSecret, true)
  assert.equal(hideAuthed.abortInFlight, true)

  // 2. TOTP setup/verify tab-switch to authenticator app -> preserves TOTP secret/input (not wiped on hidden)
  const hideSetup = resolveVisibilityHideAction({ gateStatus: "mfa_setup_required", eventType: "visibilitychange" })
  assert.equal(hideSetup.action, "preserve_for_totp_switch")
  assert.equal(hideSetup.wipeSetupSecret, false)
  const hideVerify = resolveVisibilityHideAction({ gateStatus: "mfa_verify_required", eventType: "visibilitychange" })
  assert.equal(hideVerify.action, "preserve_for_totp_switch")
  assert.equal(hideVerify.wipeSetupSecret, false)

  // 3. pagehide (leaving page) ALWAYS locks & wipes including setupSecret
  const pageHideSetup = resolveVisibilityHideAction({ gateStatus: "mfa_setup_required", eventType: "pagehide" })
  assert.equal(pageHideSetup.action, "lock_and_wipe")
  assert.equal(pageHideSetup.wipeSetupSecret, true)

  // 4. Revalidation on return: preserves MFA form ONLY if exact same admin stays in same MFA step
  const sameAdminMfaReturn = resolveRevalidationDecision({
    prevGateStatus: "mfa_setup_required",
    prevUserId: "admin-1",
    nextSession: { status: "authenticated", user: { id: "admin-1" } },
    nextAdminCheck: { status: "mfa_setup_required" },
  })
  assert.equal(sameAdminMfaReturn.preserveMfaForm, true)
  assert.equal(sameAdminMfaReturn.wipeSetupSecret, false)

  const switchedUserReturn = resolveRevalidationDecision({
    prevGateStatus: "mfa_setup_required",
    prevUserId: "admin-1",
    nextSession: { status: "authenticated", user: { id: "player-2" } },
    nextAdminCheck: { status: "forbidden" },
  })
  assert.equal(switchedUserReturn.preserveMfaForm, false)
  assert.equal(switchedUserReturn.wipeSetupSecret, true)
  assert.equal(switchedUserReturn.wipeDashboard, true)

  const signedOutReturn = resolveRevalidationDecision({
    prevGateStatus: "mfa_verify_required",
    prevUserId: "admin-1",
    nextSession: { status: "guest", user: null },
    nextAdminCheck: { status: "unauthenticated" },
  })
  assert.equal(signedOutReturn.preserveMfaForm, false)
  assert.equal(signedOutReturn.wipeSetupSecret, true)

  // 5. Stale async response rejection
  assert.equal(
    isResponseFresh({ requestSeq: 3, currentSeq: 3, requestAccountId: "a", activeAccountId: "a", gateLocked: false }),
    true,
  )
  assert.equal(
    isResponseFresh({ requestSeq: 2, currentSeq: 3, requestAccountId: "a", activeAccountId: "a", gateLocked: false }),
    false,
  )
  assert.equal(
    isResponseFresh({ requestSeq: 3, currentSeq: 3, requestAccountId: "a", activeAccountId: "a", gateLocked: true }),
    false,
  )
  assert.equal(
    isResponseFresh({ requestSeq: 3, currentSeq: 3, requestAccountId: "a", activeAccountId: "b", gateLocked: false }),
    false,
  )

  // 6. Pagination calculations
  const p1 = computePagination({ totalMatched: 45, limit: 20, offset: 0 })
  assert.deepEqual(p1, {
    page: 1,
    totalPages: 3,
    totalMatched: 45,
    limit: 20,
    offset: 0,
    hasPrev: false,
    hasNext: true,
    prevOffset: 0,
    nextOffset: 20,
  })
  const p3 = computePagination({ totalMatched: 45, limit: 20, offset: 40 })
  assert.equal(p3.page, 3)
  assert.equal(p3.hasPrev, true)
  assert.equal(p3.hasNext, false)
  assert.equal(p3.prevOffset, 20)
})
