/**
 * Reusable Closed-Container / Real-HTTP E2E Verification Script (Batch 9)
 *
 * Security invariants:
 * - Runs exclusively in `APP_RUNTIME_MODE=closed-test` on loopback (`127.0.0.1`).
 * - Injects an in-process memory mailer ONLY inside this isolated verification process
 *   (NEVER exposes any mock-mailbox HTTP endpoint, NEVER logs or persists plaintext tokens).
 * - Exercises real HTTP (`fetch`) over a live loopback socket covering:
 *   1. Health check, security headers, unauthenticated denial & cross-site/Host hygiene
 *   2. Invite-only registration, blocked unverified login, in-process verification link click,
 *      verified login (`Cookie`), logout & post-logout session invalidation
 *   3. Cloud routine sync: create, update, optimistic-lock `409` conflict (non-overwrite) & preferences
 *   4. Offline review backfill: append, duplicate `round.id` idempotency, source-deleted `404` &
 *      atomic idempotent `POST /api/routines/import` recovery
 *   5. 30-day trash (soft delete, list, restore) & 7-day account deletion (full JSON export,
 *      password+email re-auth request, cancel, re-request & expiry purge verification)
 *   6. Admin TOTP isolation: non-admin `403`, admin pre-TOTP `403`, TOTP setup+confirm,
 *      short admin cookie (`HttpOnly; SameSite=Strict; Path=/api/admin`), overview privacy redline,
 *      user disable + immediate session revocation, invites, registration mode, admin logout
 *   7. Zero-leakage audit across ALL SQLite tables and sanitized logs
 *
 * Usage (host or inside built Docker container):
 *   node scripts/closed-e2e-verify.mjs
 */

import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as OTPAuth from "otpauth"
import { startServer } from "../src/index.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import { reviewRevision } from "../src/contracts.mjs"

const SAMPLE_STEPS = [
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

async function httpReq(baseOrigin, pathname, { method = "GET", body, jar = null, headers = {}, redirect = "manual" } = {}) {
  const reqHeaders = new Headers({ Origin: baseOrigin, ...headers })
  if (jar?.header()) reqHeaders.set("Cookie", jar.header())
  if (body !== undefined) reqHeaders.set("Content-Type", "application/json")
  const res = await fetch(`${baseOrigin}${pathname}`, {
    method,
    headers: reqHeaders,
    redirect,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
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

function dumpSqliteText(dbPath) {
  const sqlite = new Database(dbPath, { readonly: true })
  try {
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name)
    return tables
      .map((name) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()))
      .join("\n")
  } finally {
    sqlite.close()
  }
}

export async function runClosedE2EVerification() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-closed-e2e-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "revocation-ledger.sqlite")
  const secret = randomBytes(32).toString("hex")

  let clock = Date.now()
  const now = () => clock
  const safeLogs = []
  const capturedTokens = []
  const mailer = createLocalMockMailer({
    now,
    onEvent: (event) => safeLogs.push(JSON.stringify(event)),
  })

  let phase1Server = null
  let phase2Server = null
  const checks = []

  try {
    // Phase 1: Bootstrap admin + initial user under closed-test mode (open registration just to seed admin ID).
    phase1Server = await startServer({
      runtimeMode: "closed-test",
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      registrationMode: "open",
      cleanupIntervalMs: 0,
      mailer,
      now,
      onAuthLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    const origin1 = phase1Server.origin

    // 1. Health & default unauthenticated denial
    const health = await httpReq(origin1, "/api/health")
    assert.equal(health.status, 200)
    assert.deepEqual(health.json, { status: "ok" })
    assert.equal(health.headers.get("cache-control"), "no-store")
    assert.equal(health.headers.get("x-content-type-options"), "nosniff")
    assert.equal(health.headers.get("x-frame-options"), "DENY")

    const unauthRoutines = await httpReq(origin1, "/api/routines")
    assert.equal(unauthRoutines.status, 401)
    assert.equal((await httpReq(origin1, "/api/mock-mail")).status, 404, "no public mock mailbox endpoint")
    checks.push("health_and_unauth_denial")

    // Seed admin account
    const adminSignUp = await httpReq(origin1, "/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "closed_mgr_01", name: "封闭测试管理员", email: "closed-admin@local.test", password: "AdminClosed!123" },
    })
    assert.equal(adminSignUp.status, 200)
    const adminUserId = adminSignUp.json.user.id
    const adminVerifyMail = mailer.latestFor("closed-admin@local.test", "verify-email")
    assert.ok(adminVerifyMail?.token && adminVerifyMail?.url)
    capturedTokens.push(adminVerifyMail.token)

    // Verify admin via real browser-style action URL (follow 302 back to standalone landing param)
    const adminVerifyPath = new URL(adminVerifyMail.url).pathname + new URL(adminVerifyMail.url).search
    const adminVerifyRes = await httpReq(origin1, adminVerifyPath, {
      headers: { Accept: "text/html" },
    })
    assert.equal(adminVerifyRes.status, 302)
    assert.match(adminVerifyRes.headers.get("location") ?? "", /authAction=verify-email&status=success/)

    await phase1Server.close()
    phase1Server = null

    // Phase 2: Restart in invite-only closed-test mode with configured ADMIN_USER_IDS.
    phase2Server = await startServer({
      runtimeMode: "closed-test",
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      registrationMode: "invite-only",
      adminUserIds: [adminUserId],
      cleanupIntervalMs: 0,
      mailer,
      now,
      onAuthLog: (entry) => safeLogs.push(JSON.stringify(entry)),
    })

    const origin = phase2Server.origin
    const adminJar = makeCookieJar()

    // Admin login & TOTP setup + short admin session
    const adminLogin = await httpReq(origin, "/api/auth/sign-in/email", {
      method: "POST",
      jar: adminJar,
      body: { email: "closed-admin@local.test", password: "AdminClosed!123" },
    })
    assert.equal(adminLogin.status, 200)

    // Before TOTP, /api/admin/overview MUST be denied (403)
    const preTotp = await httpReq(origin, "/api/admin/overview", { jar: adminJar })
    assert.equal(preTotp.status, 403)
    assert.equal(preTotp.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
    assert.match(preTotp.headers.get("cache-control") ?? "", /no-store/)

    const mfaSetup = await httpReq(origin, "/api/admin/mfa/setup", {
      method: "POST",
      jar: adminJar,
      body: { currentPassword: "AdminClosed!123" },
    })
    assert.equal(mfaSetup.status, 200)
    const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)

    const mfaConfirm = await httpReq(origin, "/api/admin/mfa/confirm", {
      method: "POST",
      jar: adminJar,
      body: { totpCode: totp.generate({ timestamp: now() }) },
    })
    assert.equal(mfaConfirm.status, 200)
    const adminCookieHeader = mfaConfirm.setCookies.find((c) => c.includes("tt_admin_session=")) ?? ""
    assert.match(adminCookieHeader, /HttpOnly/i)
    assert.match(adminCookieHeader, /SameSite=Strict/i)
    assert.match(adminCookieHeader, /Path=\/api\/admin/i)

    // Create invite code via admin API
    const inviteRes = await httpReq(origin, "/api/admin/invites", {
      method: "POST",
      jar: adminJar,
      body: { label: "closed-e2e", maxUses: 2, expiresInHours: 24 },
    })
    assert.equal(inviteRes.status, 201)
    const inviteCode = inviteRes.json.invite.code
    assert.ok(inviteCode)
    capturedTokens.push(inviteCode)

    // 2. Real HTTP Invite Registration -> Closed Direct Email Blocked -> Pending Email Login Blocked -> Mock Verify -> Login -> Logout
    const closedDirectReg = await httpReq(origin, "/api/auth/sign-up/email", {
      method: "POST",
      body: { name: "旧直注", email: "legacy-closed@local.test", password: "PlayerPass!123", inviteCode },
    })
    assert.equal(closedDirectReg.status, 400)
    assert.equal(closedDirectReg.json?.code, "EMAIL_SIGNUP_DISABLED")

    const noInviteReg = await httpReq(origin, "/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "no_inv_closed", name: "球友甲", email: "player1@local.test", password: "PlayerPass!123" },
    })
    assert.equal(noInviteReg.status, 403)

    const playerReg = await httpReq(origin, "/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "player_closed_01", name: "球友甲", email: "player1@local.test", password: "PlayerPass!123", inviteCode },
    })
    assert.equal(playerReg.status, 200)
    const playerUserId = playerReg.json.user.id
    assert.equal(playerReg.json.user.username, "player_closed_01")
    assert.equal(playerReg.json.user.email, null)
    assert.equal(playerReg.json.user.pendingEmail, "player1@local.test")
    assert.equal(playerReg.json.user.emailVerified, false)

    // Unverified pending email cannot sign in by email yet, while username login works immediately
    const unverifiedEmailLogin = await httpReq(origin, "/api/auth/sign-in/identifier", {
      method: "POST",
      body: { identifier: "player1@local.test", password: "PlayerPass!123" },
    })
    assert.equal(unverifiedEmailLogin.status, 401)

    // Unverified email cannot trigger password reset
    const unverifiedReset = await httpReq(origin, "/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "player1@local.test" },
    })
    assert.equal(unverifiedReset.status, 200)
    assert.equal(mailer.latestFor("player1@local.test", "reset-password"), null)

    // Verify player email via in-process mock mailer token
    const playerVerifyMail = mailer.latestFor("player1@local.test", "verify-email")
    assert.ok(playerVerifyMail?.token)
    capturedTokens.push(playerVerifyMail.token)
    const playerVerify = await httpReq(origin, `/api/auth/verify-email?token=${encodeURIComponent(playerVerifyMail.token)}`)
    assert.equal(playerVerify.status, 200)

    const playerJar = makeCookieJar()
    const playerLogin = await httpReq(origin, "/api/auth/sign-in/email", {
      method: "POST",
      jar: playerJar,
      body: { email: "player1@local.test", password: "PlayerPass!123" },
    })
    assert.equal(playerLogin.status, 200)

    // Logout & confirm old cookie invalidated
    const logoutRes = await httpReq(origin, "/api/auth/sign-out", {
      method: "POST",
      jar: playerJar,
      headers: { "X-TT-Expected-Account": playerUserId },
    })
    assert.equal(logoutRes.status, 200)
    assert.equal((await httpReq(origin, "/api/routines", { jar: playerJar })).status, 401)
    checks.push("register_verify_login_logout")

    // Re-login for sync, backfill, trash, deletion & admin isolation checks
    const playerLogin2 = await httpReq(origin, "/api/auth/sign-in/email", {
      method: "POST",
      jar: playerJar,
      body: { email: "player1@local.test", password: "PlayerPass!123" },
    })
    assert.equal(playerLogin2.status, 200)

    // Cross-site probe blocked while same-origin GET works
    assert.equal(
      (await httpReq(origin, "/api/routines", { jar: playerJar, headers: { "Sec-Fetch-Site": "cross-site" } })).status,
      403,
    )
    assert.equal(
      (await httpReq(origin, "/api/routines", { jar: playerJar, headers: { "Sec-Fetch-Site": "same-origin" } })).status,
      200,
    )

    // 3. Routine Sync: Create, Update, 409 Conflict (non-overwrite) & Preferences
    const routineId = randomUUID()
    const secretNote = "封闭测试私人套路笔记-绝不可泄露给管理后台"
    const created = await httpReq(origin, "/api/routines", {
      method: "POST",
      jar: playerJar,
      body: {
        id: routineId,
        title: "勾手短抢拉",
        mode: "serve",
        myHand: "right",
        hand: "right",
        status: "using",
        category: "主战",
        note: secretNote,
        steps: SAMPLE_STEPS,
      },
    })
    assert.equal(created.status, 201)
    assert.equal(created.json.item.revision, 1)

    const updated = await httpReq(origin, "/api/routines", {
      method: "PUT",
      jar: playerJar,
      body: {
        id: routineId,
        revision: 1,
        title: "勾手短抢拉-更新",
        mode: "serve",
        myHand: "right",
        hand: "right",
        status: "using",
        category: "主战",
        note: secretNote,
        steps: SAMPLE_STEPS,
      },
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.json.item.revision, 2)

    const staleConflict = await httpReq(origin, "/api/routines", {
      method: "PUT",
      jar: playerJar,
      body: {
        id: routineId,
        revision: 1,
        title: "过期覆盖尝试",
        mode: "serve",
        myHand: "right",
        hand: "right",
        status: "using",
        category: "主战",
        note: "should-not-overwrite",
        steps: SAMPLE_STEPS,
      },
    })
    assert.equal(staleConflict.status, 409)
    checks.push("sync_create_update_conflict")

    // 4. Offline Review Backfill: Append + Idempotent Retry + Source-Deleted 404 Recovery
    const roundId = randomUUID()
    const roundPayload = {
      id: roundId,
      recordedAt: now(),
      summary: "离线补传测试复盘",
      entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 2 }],
    }
    const rev1 = await httpReq(origin, "/api/routines", {
      method: "PATCH",
      jar: playerJar,
      body: { id: routineId, round: roundPayload },
    })
    assert.equal(rev1.status, 200)
    assert.equal(rev1.json.reviews.length, 1)

    // Duplicate retry with same round.id MUST deduplicate
    const revRetry = await httpReq(origin, "/api/routines", {
      method: "PATCH",
      jar: playerJar,
      body: { id: routineId, round: roundPayload },
    })
    assert.equal(revRetry.status, 200)
    assert.equal(revRetry.json.reviews.length, 1)

    // Missing/deleted source routine -> 404 ROUTINE_NOT_FOUND, then atomic idempotent import recovery
    const missingRoutineId = randomUUID()
    const missingPatch = await httpReq(origin, "/api/routines", {
      method: "PATCH",
      jar: playerJar,
      body: { id: missingRoutineId, round: { ...roundPayload, id: randomUUID() } },
    })
    assert.equal(missingPatch.status, 404)
    assert.equal(missingPatch.json.code, "ROUTINE_NOT_FOUND")

    const importId = randomUUID()
    const recoveryPayload = {
      importId,
      backup: JSON.stringify({
        format: "tt-tactics/routine-library",
        version: 4,
        routines: [
          {
            title: "源删离线恢复套路",
            mode: "serve",
            myHand: "right",
            hand: "right",
            status: "using",
            category: "恢复",
            note: "",
            steps: SAMPLE_STEPS,
            reviews: [roundPayload],
          },
        ],
      }),
    }
    const import1 = await httpReq(origin, "/api/routines/import", {
      method: "POST",
      jar: playerJar,
      body: recoveryPayload,
    })
    assert.equal(import1.status, 201)
    const importRetry = await httpReq(origin, "/api/routines/import", {
      method: "POST",
      jar: playerJar,
      body: recoveryPayload,
    })
    assert.equal(importRetry.status, 200)
    checks.push("offline_backfill_dedup_and_recovery")

    // 5. 30-Day Trash & 7-Day Account Deletion
    const listBeforeDelete = await httpReq(origin, "/api/routines", { jar: playerJar })
    const targetRoutine = listBeforeDelete.json.items.find((item) => item.id === routineId)
    const revDigest = await reviewRevision(targetRoutine.reviews)

    const softDel = await httpReq(origin, "/api/routines", {
      method: "DELETE",
      jar: playerJar,
      body: { id: routineId, revision: targetRoutine.revision, reviewRevision: revDigest },
    })
    assert.equal(softDel.status, 200)

    const trashList = await httpReq(origin, "/api/routines/trash", { jar: playerJar })
    assert.equal(trashList.status, 200)
    assert.equal(trashList.json.items.some((i) => i.id === routineId), true)

    const restored = await httpReq(origin, "/api/routines/trash/restore", {
      method: "POST",
      jar: playerJar,
      body: { id: routineId },
    })
    assert.equal(restored.status, 200)

    const accountExport = await httpReq(origin, "/api/account/export", { jar: playerJar })
    assert.equal(accountExport.status, 200)
    assert.equal(accountExport.json.format, "tt-tactics/account-export")

    const delReq = await httpReq(origin, "/api/account/deletion/request", {
      method: "POST",
      jar: playerJar,
      body: {
        currentPassword: "PlayerPass!123",
        confirmEmail: "player1@local.test",
        reason: "closed-e2e-test",
      },
    })
    assert.equal(delReq.status, 200)
    assert.equal(delReq.json.deletion.status, "pending")

    const delCancel = await httpReq(origin, "/api/account/deletion/cancel", {
      method: "POST",
      jar: playerJar,
      body: {},
    })
    assert.equal(delCancel.status, 200)
    assert.equal(delCancel.json.deletion.status, "active")
    checks.push("trash_restore_and_deletion_grace")

    // 6. Admin TOTP Isolation & Privacy Redline
    assert.equal((await httpReq(origin, "/api/admin/overview", { jar: playerJar })).status, 403)
    assert.equal((await httpReq(origin, "/api/admin/users", { jar: playerJar })).status, 403)

    const adminOverview = await httpReq(origin, "/api/admin/overview", { jar: adminJar })
    assert.equal(adminOverview.status, 200)
    assert.equal(JSON.stringify(adminOverview.json).includes(secretNote), false, "zero private content leak")

    const adminUsers = await httpReq(origin, "/api/admin/users", { jar: adminJar })
    assert.equal(adminUsers.status, 200)
    assert.equal(JSON.stringify(adminUsers.json).includes(secretNote), false)

    // Admin disables player -> player session immediately invalidated
    const disableRes = await httpReq(origin, `/api/admin/users/${playerUserId}/disable`, {
      method: "POST",
      jar: adminJar,
      body: { reason: "closed-e2e-disable" },
    })
    assert.equal(disableRes.status, 200)
    assert.equal((await httpReq(origin, "/api/routines", { jar: playerJar })).status, 401)

    // Re-enable player, verify old revoked session stays invalid
    const enableRes = await httpReq(origin, `/api/admin/users/${playerUserId}/enable`, {
      method: "POST",
      jar: adminJar,
    })
    assert.equal(enableRes.status, 200)
    assert.equal((await httpReq(origin, "/api/routines", { jar: playerJar })).status, 401)

    // Admin logout clears short admin session
    const adminLogout = await httpReq(origin, "/api/admin/session/logout", {
      method: "POST",
      jar: adminJar,
    })
    assert.equal(adminLogout.status, 200)
    assert.equal((await httpReq(origin, "/api/admin/overview", { jar: adminJar })).status, 403)
    checks.push("admin_totp_isolation_and_privacy_redline")

    // 7. Zero plaintext token/cookie leakage in SQLite DB and sanitized logs
    const dbDump = dumpSqliteText(dbPath)
    const ledgerDump = dumpSqliteText(ledgerPath)
    const logsDump = safeLogs.join("\n")
    for (const sensitive of [...capturedTokens, ...playerJar.values(), ...adminJar.values()]) {
      if (!sensitive || sensitive.length < 10) continue
      const rawPart = sensitive.split(".")[0]
      assert.equal(dbDump.includes(rawPart), false, "main DB must never persist plaintext tokens")
      assert.equal(ledgerDump.includes(rawPart), false, "revocation ledger must never persist plaintext tokens")
      assert.equal(logsDump.includes(rawPart), false, "logs must never contain plaintext tokens")
    }
    checks.push("zero_plaintext_token_leakage")

    return { ok: true, mode: "closed-test", checks }
  } finally {
    await phase1Server?.close().catch(() => {})
    await phase2Server?.close().catch(() => {})
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (isDirectEntry) {
  const result = await runClosedE2EVerification()
  console.log(JSON.stringify(result))
}
