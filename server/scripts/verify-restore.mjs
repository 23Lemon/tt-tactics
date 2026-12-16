import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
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

async function runWalkthrough() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-restore-walkthrough-"))
  const mainDbPath = path.join(tempDir, "main.sqlite")
  const hotBackupPath = path.join(tempDir, "hot-backup.sqlite")
  const ledgerPath = path.join(tempDir, "independent-ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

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
    const app = createApp({ db: dbHandle.db, auth: authService, now })

    // 1. Register & verify Account A (to be deleted) and Account B (surviving admin).
    const regA = await call(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: { name: "注销演练甲", email: "delete-a@local.test", password: "PasswordA!123" },
    })
    assert.equal(regA.status, 200)
    await call(app, `/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor("delete-a@local.test", "verify-email").token)}`)

    const regB = await call(app, "/api/auth/sign-up/email", {
      method: "POST",
      body: { name: "存活演练乙", email: "survive-b@local.test", password: "PasswordB!123" },
    })
    assert.equal(regB.status, 200)
    const userBId = regB.json.user.id
    await call(app, `/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor("survive-b@local.test", "verify-email").token)}`)

    // Re-bind with userB configured as server admin so we can test admin recovery code & admin session revocation too.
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
    const app2 = createApp({ db: dbHandle.db, auth: authService, now })

    const jarA = makeJar()
    const jarB1 = makeJar()
    const jarB2 = makeJar()
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarA, body: { email: "delete-a@local.test", password: "PasswordA!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarB1, body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 200)
    assert.equal((await call(app2, "/api/auth/sign-in/email", { method: "POST", jar: jarB2, body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 200)

    // Create routines for A and B.
    const routineBId = randomUUID()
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

    // Setup admin TOTP for B and issue a password reset token for B BEFORE hot backup.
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

    // 2. Take real SQLite online consistent hot backup (.backup API) BEFORE revocations & account deletion!
    await dbHandle.sqlite.backup(hotBackupPath)

    // 3. Perform post-backup revocations & Account A 7-day deletion purge.
    // 3a. Account A: export JSON, request deletion, advance 7 days, purge!
    const expA = await call(app2, "/api/account/export", { jar: jarA })
    assert.equal(expA.status, 200)
    assert.equal(expA.json.summary.activeRoutineCount, 1)

    const delReqA = await call(app2, "/api/account/deletion/request", {
      method: "POST",
      jar: jarA,
      body: { currentPassword: "PasswordA!123", confirmEmail: "delete-a@local.test" },
    })
    assert.equal(delReqA.status, 200)
    currentNow += 7 * 24 * 60 * 60 * 1000
    const maint = await app2.runMaintenance()
    assert.equal(maint.deletions.purgedCount, 1)

    // 3b. Surviving Account B: consume recovery code, logout admin session, revoke jarB2, consume reset token (changes password & revokes sessions)!
    const verifyRec = await call(app2, "/api/admin/session/verify", {
      method: "POST",
      jar: jarB1,
      body: { recoveryCode: recoveryCodeToConsume },
    })
    assert.equal(verifyRec.status, 200)
    const adminLogout = await call(app2, "/api/admin/session/logout", { method: "POST", jar: jarB1 })
    assert.equal(adminLogout.status, 200)
    const resetB = await call(app2, "/api/auth/reset-password", {
      method: "POST",
      body: { token: preBackupResetToken, newPassword: "PasswordB!New456" },
    })
    assert.equal(resetB.status, 200)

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
    assert.equal(replay1.actions.passwordsRevoked, 1)
    assert.ok(replay1.actions.sessionsRevoked >= 2)
    assert.equal(replay1.actions.recoveryCodesConsumed, 1)
    assert.equal(replay1.actions.verificationsRevoked, 1)
    // Repeated replay is 100% idempotent (0 duplicate mutations).
    assert.equal(replay2.actions.accountsPurged, 0)
    assert.equal(replay2.actions.passwordsRevoked, 0)
    assert.equal(replay2.actions.sessionsRevoked, 0)
    assert.equal(replay2.actions.recoveryCodesConsumed, 0)

    // 6. Open service ONLY after replay and verify zero resurrection!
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
    const restoredApp = createApp({ db: dbHandle.db, auth: authService, now })

    // Account A is permanently dead.
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarA })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "delete-a@local.test", password: "PasswordA!123" } })).status, 401)

    // Surviving Account B's old password, old sessions, old reset token, and old recovery code are all revoked.
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarB1 })).status, 401)
    assert.equal((await call(restoredApp, "/api/routines", { jar: jarB2 })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "survive-b@local.test", password: "PasswordB!123" } })).status, 401)
    assert.equal((await call(restoredApp, "/api/auth/reset-password", { method: "POST", body: { token: preBackupResetToken, newPassword: "Hijack!9999" } })).status, 400)

    // Surviving Account B can recover via a fresh password reset and still retains their routine!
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

    console.log(
      JSON.stringify({
        ok: true,
        missingLedgerBlocked: missingBlocked,
        tamperedLedgerBlocked: tamperedBlocked,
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
