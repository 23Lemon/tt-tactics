import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as OTPAuth from "otpauth"
import { createAlertDispatcher, createMemoryAlertNotifier } from "../src/alerts.mjs"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { runSqliteHotBackup } from "../src/backup-runner.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import {
  RevocationLedgerError,
  openRevocationLedger,
  verifyAndReplayRevocationLedger,
} from "../src/revocation-ledger.mjs"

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

function makeJar() {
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
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    },
  }
}

async function call(app, pathname, { method = "GET", body, jar = null, headers = {} } = {}) {
  const h = new Headers({ Origin: ORIGIN, ...headers })
  if (jar?.header()) h.set("Cookie", jar.header())
  if (body !== undefined) h.set("Content-Type", "application/json")
  const res = await app.request(`${ORIGIN}${pathname}`, {
    method,
    headers: h,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  jar?.capture(res)
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, json }
}

let restoreUserSeq = 0
async function registerVerifiedUser(app, mailer, { username, name, email, password }) {
  restoreUserSeq += 1
  const resolvedUsername =
    username ?? `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${restoreUserSeq}`
  const reg = await call(app, "/api/auth/sign-up/username", {
    method: "POST",
    body: { username: resolvedUsername, name, email, password },
  })
  assert.equal(reg.status, 200, `sign-up failed for ${email}`)
  const token = mailer.latestFor(email, "verify-email").token
  const ver = await call(app, `/api/auth/verify-email?token=${encodeURIComponent(token)}`)
  assert.equal(ver.status, 200, `verify-email failed for ${email}`)
  return reg.json.user.id
}

async function runWalkthrough() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-restore-walkthrough-"))
  const mainDbPath = path.join(tempDir, "main.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const ledgerPath = path.join(tempDir, "independent-ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })
  const alertNotifier = createMemoryAlertNotifier()
  const alertDispatcher = createAlertDispatcher({ notifier: alertNotifier, now })

  let dbHandle = null
  let authService = null

  try {
    dbHandle = openDatabase({ dbPath: mainDbPath })
    const initialAuthCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: initialAuthCfg, mailer, now })
    const app = createApp({ db: dbHandle.db, auth: authService, now, backupDir })

    // 1. Register & verify 4 distinct users covering every anti-resurrection category:
    //    - Account A: 7-day deletion purge (注销)
    //    - Account B: surviving admin (password reset + recovery code + admin session logout)
    //    - Account C: admin-disabled account (停用)
    //    - Account D: surviving normal user (normal single-session revoke + normal sign-out, password unchanged)
    await registerVerifiedUser(app, mailer, {
      name: "注销演练甲",
      email: "delete-a@local.test",
      password: "PasswordA!123",
    })
    const userBId = await registerVerifiedUser(app, mailer, {
      name: "管理演练乙",
      email: "survive-b@local.test",
      password: "PasswordB!123",
    })
    const userCId = await registerVerifiedUser(app, mailer, {
      name: "停用演练丙",
      email: "disable-c@local.test",
      password: "PasswordC!123",
    })
    await registerVerifiedUser(app, mailer, {
      name: "普通会话演练丁",
      email: "session-d@local.test",
      password: "PasswordD!123",
    })

    // Re-bind with userB configured as server admin.
    authService.close()
    const adminAuthCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: userBId,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: adminAuthCfg, mailer, now })
    const app2 = createApp({ db: dbHandle.db, auth: authService, now, backupDir })

    const jarA = makeJar()
    const jarB1 = makeJar()
    const jarB2 = makeJar()
    const jarC = makeJar()
    const jarDRevokedSingle = makeJar()
    const jarDSignedOut = makeJar()
    const jarDKeptActive = makeJar()

    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarA, body: { email: "delete-a@local.test", password: "PasswordA!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarB1, body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarB2, body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarC, body: { email: "disable-c@local.test", password: "PasswordC!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarDRevokedSingle, body: { email: "session-d@local.test", password: "PasswordD!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarDSignedOut, body: { email: "session-d@local.test", password: "PasswordD!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarDKeptActive, body: { email: "session-d@local.test", password: "PasswordD!123" } })).status, 200)

    // Create routines before hot backup.
    const routineBId = randomUUID()
    const routineDId = randomUUID()
    assert.equal((await call(app2, "/api/routines", {
      method: "POST",
      jar: jarA,
      body: { id: randomUUID(), title: "甲的套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
    })).status, 201)
    assert.equal((await call(app2, "/api/routines", {
      method: "POST",
      jar: jarB1,
      body: { id: routineBId, title: "乙的存活套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
    })).status, 201)
    assert.equal((await call(app2, "/api/routines", {
      method: "POST",
      jar: jarDKeptActive,
      body: { id: routineDId, title: "丁的存活套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
    })).status, 201)

    // Setup admin TOTP for B and issue a password reset token BEFORE hot backup.
    const setupMfa = await call(app2, "/api/admin/mfa/setup", {
      method: "POST",
      jar: jarB1,
      body: { currentPassword: "PasswordB!123" },
    })
    assert.equal(setupMfa.status, 200)
    const totp = OTPAuth.URI.parse(setupMfa.json.otpauthUri)
    const confirmMfa = await call(app2, "/api/admin/mfa/confirm", {
      method: "POST",
      jar: jarB1,
      body: { totpCode: totp.generate({ timestamp: now() }) },
    })
    assert.equal(confirmMfa.status, 200)
    const recoveryCodeToConsume = setupMfa.json.recoveryCodes[0]

    assert.equal((await call(app2, "/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "survive-b@local.test", redirectTo: `${ORIGIN}/reset` },
    })).status, 200)
    const preBackupResetToken = mailer.latestFor("survive-b@local.test", "reset-password").token

    // Capture session id of jarDRevokedSingle before backup so we can revoke it cleanly after backup.
    const dSingleSess = await call(app2, "/api/auth/get-session", { jar: jarDRevokedSingle })
    assert.equal(dSingleSess.status, 200)
    const dRevokeSessionId = dSingleSess.json.session.id
    assert.ok(dRevokeSessionId)

    // 2. Take real SQLite online consistent hot backup via Batch 8 backup runner BEFORE revocations!
    const backup1 = await runSqliteHotBackup({
      dbPath: mainDbPath,
      backupDir,
      alertDispatcher,
      now,
    })
    assert.equal(backup1.ok, true)
    assert.equal(backup1.verified, true)
    const hotBackupPath = backup1.filePath

    // 3. Perform post-backup mutations across ALL categories:
    // 3a. Account A: export JSON, request deletion, advance 7 days, purge! (注销)
    const expA = await call(app2, "/api/account/export", { jar: jarA })
    assert.equal(expA.status, 200)
    assert.equal(expA.json.summary.activeRoutineCount, 1)

    const delReqA = await call(app2, "/api/account/deletion/request", {
      method: "POST",
      jar: jarA,
      body: { currentPassword: "PasswordA!123", confirmEmail: "delete-a@local.test" },
    })
    assert.equal(delReqA.status, 200)

    // 3b. Account C: admin disables Account C! (停用)
    currentNow += 60_000
    const verifyAdmin = await call(app2, "/api/admin/session/verify", {
      method: "POST",
      jar: jarB1,
      body: { recoveryCode: recoveryCodeToConsume },
    })
    assert.equal(verifyAdmin.status, 200)
    const disableC = await call(app2, `/api/admin/users/${encodeURIComponent(userCId)}/disable`, {
      method: "POST",
      jar: jarB1,
      body: { reason: "恢复演练停用测试" },
    })
    assert.equal(disableC.status, 200)
    assert.equal((await call(app2, "/api/routines", { jar: jarC })).status, 401)

    // 3c. Account D (normal user, password NOT changed): revoke jarDRevokedSingle via /api/auth/revoke-session
    //     AND sign out jarDSignedOut via /api/auth/sign-out while keeping jarDKeptActive alive! (普通撤销会话)
    const revokeDSingle = await call(app2, "/api/auth/revoke-session", {
      method: "POST",
      jar: jarDKeptActive,
      body: { sessionId: dRevokeSessionId },
    })
    assert.equal(revokeDSingle.status, 200)
    assert.equal(revokeDSingle.json.status, true)
    const signOutD = await call(app2, "/api/auth/sign-out", {
      method: "POST",
      jar: jarDSignedOut,
      body: {},
    })
    assert.equal(signOutD.status, 200)
    assert.equal((await call(app2, "/api/routines", { jar: jarDRevokedSingle })).status, 401)
    assert.equal((await call(app2, "/api/routines", { jar: jarDSignedOut })).status, 401)
    assert.equal((await call(app2, "/api/routines", { jar: jarDKeptActive })).status, 200)

    // 3d. Advance 7 days to purge Account A, then log out admin session & reset Account B password.
    currentNow += 7 * 24 * 60 * 60 * 1000
    const maint = await app2.runMaintenance()
    assert.equal(maint.deletions.purgedCount, 1)

    const adminLogout = await call(app2, "/api/admin/session/logout", { method: "POST", jar: jarB1 })
    assert.equal(adminLogout.status, 200)
    const resetB = await call(app2, "/api/auth/reset-password", {
      method: "POST",
      body: { token: preBackupResetToken, newPassword: "PasswordB!New456" },
    })
    assert.equal(resetB.status, 200)

    // 3e. Also test backup failure while older successful backup file remains in backupDir!
    currentNow += 60_000
    const failedBackup = await runSqliteHotBackup({
      dbPath: mainDbPath,
      backupDir,
      alertDispatcher,
      simulateFailureReason: "模拟磁盘已满导致热备失败",
      now,
    })
    assert.equal(failedBackup.ok, false)
    assert.equal(failedBackup.status, "failed")
    assert.equal(fs.existsSync(hotBackupPath), true, "older successful backup file must remain intact")

    // Close original DB & auth handles.
    authService.close()
    dbHandle.close()
    authService = null
    dbHandle = null

    // 4. Simulate disaster rollback: replace Main DB with the EARLIER hot backup while keeping the independent ledger!
    const restoredDbPath = path.join(tempDir, "restored-main.sqlite")
    fs.copyFileSync(hotBackupPath, restoredDbPath)

    // 4a. Negative check: missing ledger fails closed!
    let missingBlocked = false
    try {
      openRevocationLedger({
        ledgerPath: path.join(tempDir, "missing-ledger.sqlite"),
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      })
    } catch (error) {
      missingBlocked = error instanceof RevocationLedgerError && error.code === "LEDGER_MISSING"
    }
    assert.equal(missingBlocked, true, "missing ledger must fail closed")

    // 4b. Negative check: corrupted/tampered ledger fails closed!
    const tamperedLedgerPath = path.join(tempDir, "tampered-ledger.sqlite")
    fs.copyFileSync(ledgerPath, tamperedLedgerPath)
    const tamperDb = new Database(tamperedLedgerPath)
    tamperDb.prepare("UPDATE revocation_entries SET kind = 'session_revoked' WHERE seq = 1").run()
    tamperDb.close()
    let tamperedBlocked = false
    try {
      openRevocationLedger({
        ledgerPath: tamperedLedgerPath,
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      })
    } catch (error) {
      tamperedBlocked = error instanceof RevocationLedgerError && error.code === "LEDGER_CORRUPTED"
    }
    assert.equal(tamperedBlocked, true, "tampered ledger must fail closed")

    // 5. Verify & replay intact independent ledger onto rolled-back hot backup BEFORE opening access!
    dbHandle = openDatabase({ dbPath: restoredDbPath })
    const replayLedger = openRevocationLedger({
      ledgerPath,
      dbPath: restoredDbPath,
      secret,
      requireExisting: true,
      now,
    })
    const replay1 = verifyAndReplayRevocationLedger({ db: dbHandle.db, ledger: replayLedger, now })
    const replay2 = verifyAndReplayRevocationLedger({ db: dbHandle.db, ledger: replayLedger, now })
    replayLedger.close()

    assert.equal(replay1.actions.accountsPurged, 1)
    assert.equal(replay1.actions.accountsDisabled, 1)
    assert.equal(replay1.actions.passwordsRevoked, 1)
    assert.ok(replay1.actions.sessionsRevoked >= 5, `expected >= 5 revoked sessions, got ${replay1.actions.sessionsRevoked}`)
    assert.equal(replay1.actions.recoveryCodesConsumed, 1)
    assert.equal(replay1.actions.verificationsRevoked, 1)
    // Repeated replay is 100% idempotent (0 duplicate mutations).
    assert.equal(replay2.actions.accountsPurged, 0)
    assert.equal(replay2.actions.accountsDisabled, 0)
    assert.equal(replay2.actions.passwordsRevoked, 0)
    assert.equal(replay2.actions.sessionsRevoked, 0)
    assert.equal(replay2.actions.recoveryCodesConsumed, 0)

    // 6. Open service ONLY after replay and verify ZERO resurrection across ALL categories!
    const restoredCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: userBId,
        REVOCATION_LEDGER_PATH: ledgerPath,
        REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: restoredCfg, mailer, now })
    const restoredApp = createApp({ db: dbHandle.db, auth: authService, now, backupDir })

    // 6a. Account A (deleted / 注销) is permanently dead.
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarA })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "delete-a@local.test", password: "PasswordA!123" } })).status, 401)

    // 6b. Account C (disabled / 停用) remains disabled & pre-backup session is dead!
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarC })).status, 401)
    const signInC = await call(restoredApp, "/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "disable-c@local.test", password: "PasswordC!123" },
    })
    assert.equal(signInC.status, 403)
    assert.equal(signInC.json.code, "ACCOUNT_DISABLED")

    // 6c. Account D (normal revoked session & normal sign-out / 普通撤销会话) do NOT resurrect,
    //     while unrevoked jarDKeptActive STILL WORKS and keeps its routine!
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarDRevokedSingle })).status, 401)
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarDSignedOut })).status, 401)
    const listD = await call(restoredApp, "/api/routines", { jar: jarDKeptActive })
    assert.equal(listD.status, 200)
    assert.equal(listD.json.items.length, 1)
    assert.equal(listD.json.items[0].id, routineDId)

    // 6d. Surviving Account B's old password, old sessions, old reset token, and old recovery code are all revoked.
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarB1 })).status, 401)
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarB2 })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/reset-password", { method: "POST", body: { token: preBackupResetToken, newPassword: "Hijack!9999" } })).status, 400)

    // 6e. Recover Account B via fresh password reset, verify admin overview explicitly shows failed backup
    //     despite older successful backup file still existing in backupDir, and verify re-enabling Account C
    //     does NOT resurrect Account C's pre-disable session!
    assert.equal((await call(restoredApp, "/api/auth/request-password-reset", { method: "POST", body: { email: "survive-b@local.test" } })).status, 200)
    const freshToken = mailer.latestFor("survive-b@local.test", "reset-password").token
    assert.notEqual(freshToken, preBackupResetToken)
    assert.equal((await call(restoredApp, "/api/auth/reset-password", { method: "POST", body: { token: freshToken, newPassword: "RecoveredB!789" } })).status, 200)

    const jarBRecovered = makeJar()
    assert.equal((await call(restoredApp, "/api/auth/sign-in/email", { method: "POST", jar: jarBRecovered, body: { email: "survive-b@local.test", password: "RecoveredB!789" } })).status, 200)
    const listB = await call(restoredApp, "/api/routines", { jar: jarBRecovered })
    assert.equal(listB.status, 200)
    assert.equal(listB.json.items.length, 1)
    assert.equal(listB.json.items[0].id, routineBId)

    // Consumed recovery code stays unusable after recovery!
    const reuseRec = await call(restoredApp, "/api/admin/session/verify", {
      method: "POST",
      jar: jarBRecovered,
      body: { recoveryCode: recoveryCodeToConsume },
    })
    assert.equal(reuseRec.status, 401)

    // Verify admin via TOTP, check failed backup visibility despite stale good file, and check re-enable Account C!
    const verifyTotpAfterRestore = await call(restoredApp, "/api/admin/session/verify", {
      method: "POST",
      jar: jarBRecovered,
      body: { totpCode: totp.generate({ timestamp: now() }) },
    })
    assert.equal(verifyTotpAfterRestore.status, 200)

    const overviewAfterFailure = await call(restoredApp, "/api/admin/overview", { jar: jarBRecovered })
    assert.equal(overviewAfterFailure.status, 200)
    assert.equal(overviewAfterFailure.json.backup.status, "failed")
    assert.equal(overviewAfterFailure.json.backup.verified, false)
    assert.equal(overviewAfterFailure.json.backup.lastSuccessFileName, backup1.fileName)
    assert.match(overviewAfterFailure.json.backup.message, /模拟磁盘已满导致热备失败/)

    const enableC = await call(restoredApp, `/api/admin/users/${encodeURIComponent(userCId)}/enable`, {
      method: "POST",
      jar: jarBRecovered,
      body: {},
    })
    assert.equal(enableC.status, 200)
    // Pre-disable session jarC MUST STILL NOT resurrect even after Account C is re-enabled!
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarC })).status, 401)

    console.log(
      JSON.stringify({
        ok: true,
        missingLedgerBlocked: missingBlocked,
        tamperedLedgerBlocked: tamperedBlocked,
        deletedAccountNonResurrection: true,
        disabledAccountNonResurrection: true,
        normalRevokedSessionNonResurrection: true,
        normalSignOutNonResurrection: true,
        unrevokedSessionPreserved: true,
        failedBackupVisibleOverStaleSuccessFile: true,
        firstReplayActions: replay1.actions,
        secondReplayActions: replay2.actions,
        survivingRoutinePreserved: true,
      }),
    )
  } finally {
    authService?.close()
    dbHandle?.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await runWalkthrough()
