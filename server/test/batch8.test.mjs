import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as OTPAuth from "otpauth"
import {
  ALERT_CATEGORIES,
  createAlertDispatcher,
  createJsonlFileAlertNotifier,
  createMemoryAlertNotifier,
} from "../src/alerts.mjs"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import {
  createDisabledOffsiteAdapter,
  createLocalEncryptedOffsiteAdapter,
  decryptBackupFile,
  encryptBackupFile,
  sha256File,
} from "../src/backup-offsite.mjs"
import {
  BACKUP_FILENAME_PREFIX,
  pruneLocalBackups,
  runSqliteHotBackup,
  verifyBackupIntegrity,
} from "../src/backup-runner.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import { DEFAULT_BACKUP_STATUS_FILENAME, readBackupStatus } from "../src/metrics.mjs"
import { openRevocationLedger, verifyAndReplayRevocationLedger } from "../src/revocation-ledger.mjs"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))
const ORIGIN = "http://127.0.0.1:3001"
const DAY_MS = 24 * 60 * 60 * 1000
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

async function req(app, pathname, { method = "GET", body, jar = null, headers = {} } = {}) {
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
  return { status: res.status, json, headers: res.headers }
}

test("SQLite online hot backup succeeds under WAL mode, verifies integrity, and enforces 7-day local retention", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-hot-backup-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const backupDir = path.join(tempDir, "backups")
  let currentNow = Date.UTC(2026, 11, 1, 2, 0, 0)
  const now = () => currentNow
  const dbHandle = openDatabase({ dbPath })

  try {
    // Seed active WAL writes before taking hot backup.
    dbHandle.sqlite
      .prepare(
        `INSERT INTO player_preferences
          (owner, receive_groups, default_my_hand, default_hand, default_rubbers, revision, updated_at)
         VALUES ('u1', '["push"]', 'right', 'right', '{}', 1, ?)`,
      )
      .run(currentNow)

    const b1 = await runSqliteHotBackup({ dbPath, backupDir, retentionDays: 7, now })
    assert.equal(b1.ok, true)
    assert.equal(b1.verified, true)
    assert.equal(fs.existsSync(b1.filePath), true)
    assert.equal(fs.existsSync(b1.manifestPath), true)
    const verify1 = verifyBackupIntegrity(b1.filePath)
    assert.equal(verify1.ok, true)
    assert.ok(verify1.tables.includes("routines"))
    assert.ok(verify1.tables.includes("player_preferences"))

    // Backup at Day +4 (within 7 days) and Day +9 (so Day 0 backup is >7 days old and pruned, Day +4 is kept).
    currentNow += 4 * DAY_MS
    const b2 = await runSqliteHotBackup({ dbPath, backupDir, retentionDays: 7, now })
    assert.equal(b2.ok, true)

    currentNow += 5 * DAY_MS // Day +9: b1 is 9 days old (>7), b2 is 5 days old (<=7)
    const b3 = await runSqliteHotBackup({ dbPath, backupDir, retentionDays: 7, now })
    assert.equal(b3.ok, true)
    assert.equal(b3.pruneResult.deletedFiles.length, 1)
    assert.equal(b3.pruneResult.deletedFiles[0], b1.fileName)
    assert.equal(fs.existsSync(b1.filePath), false)
    assert.equal(fs.existsSync(b1.manifestPath), false)
    assert.equal(fs.existsSync(b2.filePath), true)
    assert.equal(fs.existsSync(b3.filePath), true)
    assert.equal(b3.statusPayload.retainedCount, 2)

    // Verify direct pruneLocalBackups always keeps at least minKeep=1 even if all are old.
    currentNow += 30 * DAY_MS
    const pruneKeepOne = pruneLocalBackups({ backupDir, retentionDays: 7, minKeep: 1, nowMs: currentNow })
    assert.equal(pruneKeepOne.keptCount, 1)
    assert.equal(pruneKeepOne.deletedFiles.length, 1)
  } finally {
    dbHandle.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("failed latest backup explicitly reports status='failed' even when older successful backup files remain in backupDir", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-fail-status-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const externalStatusPath = path.join(tempDir, "status", "latest.json")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.UTC(2026, 11, 10, 3, 0, 0)
  const now = () => currentNow
  const dbHandle = openDatabase({ dbPath })
  const mailer = createLocalMockMailer({ now })

  try {
    // 1. Run a successful hot backup into backupDir (writes .sqlite + backup-status.json).
    const okRun = await runSqliteHotBackup({ dbPath, backupDir, now })
    assert.equal(okRun.ok, true)
    assert.equal(fs.existsSync(okRun.filePath), true)

    const statusOk = readBackupStatus({ backupDir, now })
    assert.equal(statusOk.status, "ok")
    assert.equal(statusOk.verified, true)
    assert.equal(statusOk.fileName, okRun.fileName)

    // 2. Next day: backup fails with a path-containing error while the old .sqlite file is STILL in backupDir!
    currentNow += DAY_MS
    const failRun = await runSqliteHotBackup({
      dbPath,
      backupDir,
      simulateFailureReason: `写入 ${tempDir}/backups 失败：ENOSPC 磁盘已满`,
      now,
    })
    assert.equal(failRun.ok, false)
    assert.equal(failRun.status, "failed")
    assert.equal(fs.existsSync(okRun.filePath), true, "older successful .sqlite file must remain on disk")

    // 2a. Reading via backupDir ALONE MUST report status="failed" (NOT masked by old .sqlite file!).
    const statusFailedDirOnly = readBackupStatus({ backupDir, now })
    assert.equal(statusFailedDirOnly.status, "failed")
    assert.equal(statusFailedDirOnly.verified, false)
    assert.equal(statusFailedDirOnly.fileName, null)
    assert.equal(statusFailedDirOnly.lastSuccessFileName, okRun.fileName)
    assert.equal(statusFailedDirOnly.lastSuccessAt, okRun.statusPayload.completedAt)
    assert.equal(statusFailedDirOnly.lastAttemptAt, currentNow)
    assert.match(statusFailedDirOnly.message, /ENOSPC 磁盘已满/)
    assert.equal(JSON.stringify(statusFailedDirOnly).includes(tempDir), false, "must never leak host tempDir")

    // 2b. Reading via explicit backupStatusPath + backupDir MUST also report status="failed".
    const failExternal = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: externalStatusPath,
      simulateFailureReason: "只读文件系统拒绝写入",
      now,
    })
    assert.equal(failExternal.ok, false)
    const statusFailedBoth = readBackupStatus({
      backupStatusPath: externalStatusPath,
      backupDir,
      now,
    })
    assert.equal(statusFailedBoth.status, "failed")
    assert.equal(statusFailedBoth.verified, false)
    assert.equal(statusFailedBoth.lastSuccessFileName, okRun.fileName)
    assert.match(statusFailedBoth.message, /只读文件系统拒绝写入/)

    // 2c. Corrupted backup-status.json inside backupDir MUST fail closed to status="error", NEVER fall back to old .sqlite!
    fs.writeFileSync(path.join(backupDir, DEFAULT_BACKUP_STATUS_FILENAME), "{corrupt-json", "utf8")
    const statusCorrupt = readBackupStatus({ backupDir, now })
    assert.equal(statusCorrupt.status, "error")
    assert.equal(statusCorrupt.verified, false)

    // Restore valid failed status and verify live /api/admin/overview reports failed status accurately!
    const failRun2 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      simulateFailureReason: "目标卷权限不足",
      now,
    })
    assert.equal(failRun2.ok, false)

    const baseCfg = resolveAuthConfig(
      { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "open", REVOCATION_LEDGER_PATH: ledgerPath },
      { host: "127.0.0.1", port: 3001 },
    )
    let authService = createAuthService({ db: dbHandle.db, authConfig: baseCfg, mailer, now })
    let app = createApp({ db: dbHandle.db, auth: authService, now, backupDir })
    const reg = await req(app, "/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "b8_mgr_01", name: "管理员", email: "admin-b8@local.test", password: "AdminPass!123" },
    })
    assert.equal(reg.status, 200)
    const adminId = reg.json.user.id
    await req(app, `/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor("admin-b8@local.test", "verify-email").token)}`)
    authService.close()

    const adminCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: adminId,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: adminCfg, mailer, now })
    app = createApp({ db: dbHandle.db, auth: authService, now, backupDir })

    const adminJar = makeJar()
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: adminJar, body: { email: "admin-b8@local.test", password: "AdminPass!123" } })).status, 200)
    const mfaSetup = await req(app, "/api/admin/mfa/setup", { method: "POST", jar: adminJar, body: { currentPassword: "AdminPass!123" } })
    const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)
    assert.equal((await req(app, "/api/admin/mfa/confirm", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)
    currentNow += 31_000
    assert.equal((await req(app, "/api/admin/session/verify", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)

    const ov = await req(app, "/api/admin/overview", { jar: adminJar })
    assert.equal(ov.status, 200)
    assert.equal(ov.json.backup.status, "failed")
    assert.equal(ov.json.backup.verified, false)
    assert.equal(ov.json.backup.lastSuccessFileName, okRun.fileName)
    assert.match(ov.json.backup.message, /目标卷权限不足/)
    assert.equal(JSON.stringify(ov.json.backup).includes(tempDir), false)
    authService.close()
  } finally {
    dbHandle.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("encrypted 30-day offsite backup adapter encrypts/decrypts with AES-256-GCM, prunes >30d, and rejects tampering or wrong key", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-offsite-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const offsiteDir = path.join(tempDir, "offsite-mock")
  const encryptionKey = randomBytes(32).toString("hex")
  const wrongKey = randomBytes(32).toString("hex")
  let currentNow = Date.UTC(2026, 10, 1, 1, 0, 0)
  const now = () => currentNow
  const dbHandle = openDatabase({ dbPath })

  try {
    // Disabled adapter is safe no-op.
    const disabled = createDisabledOffsiteAdapter()
    assert.equal(disabled.enabled, false)
    assert.equal((await disabled.upload({})).status, "disabled")
    assert.deepEqual(await disabled.list(), [])

    // Local encrypted 30-day mock adapter.
    const offsite = createLocalEncryptedOffsiteAdapter({
      dir: offsiteDir,
      encryptionKey,
      retentionDays: 30,
      now,
    })
    assert.equal(offsite.enabled, true)

    const r1 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      offsiteAdapter: offsite,
      offsiteRetentionDays: 30,
      now,
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.offsiteStatus, "ok")
    assert.ok(r1.offsiteResult.remoteKey.endsWith(".enc"))

    // Verify ciphertext is not plaintext SQLite header!
    const encPath = path.join(offsiteDir, r1.offsiteResult.remoteKey)
    const encBytes = fs.readFileSync(encPath)
    assert.equal(encBytes.subarray(0, 5).toString("ascii"), "TTBK1")
    assert.equal(encBytes.includes(Buffer.from("SQLite format 3", "ascii")), false)

    // Download & decrypt matches original SHA-256 and passes SQLite integrity check.
    const restoredFromOffsite = path.join(tempDir, "downloaded.sqlite")
    const dl = await offsite.download({
      remoteKey: r1.offsiteResult.remoteKey,
      destinationPath: restoredFromOffsite,
      expectedBackupId: r1.backupId,
    })
    assert.equal(dl.ok, true)
    assert.equal(dl.plaintextSha256, sha256File(r1.filePath))
    assert.equal(verifyBackupIntegrity(restoredFromOffsite).ok, true)

    // Wrong key fails closed.
    assert.throws(
      () =>
        decryptBackupFile({
          inputPath: encPath,
          outputPath: path.join(tempDir, "wrong-key.sqlite"),
          encryptionKey: wrongKey,
        }),
      /authentication failed/i,
    )

    // Tampered ciphertext fails closed.
    const tamperedEnc = path.join(tempDir, "tampered.enc")
    const mutated = Buffer.from(encBytes)
    mutated[mutated.length - 1] ^= 0xff
    fs.writeFileSync(tamperedEnc, mutated)
    assert.throws(
      () =>
        decryptBackupFile({
          inputPath: tamperedEnc,
          outputPath: path.join(tempDir, "tampered-out.sqlite"),
          encryptionKey,
        }),
      /authentication failed/i,
    )

    // Wrong direct encryptBackupFile short key fails closed.
    assert.throws(
      () =>
        encryptBackupFile({
          inputPath: r1.filePath,
          outputPath: path.join(tempDir, "weak.enc"),
          encryptionKey: "too-short",
          backupId: "x",
        }),
      /at least 32/i,
    )

    // Advance 35 days and run a second backup -> old offsite backup (>30d) is pruned!
    currentNow += 35 * DAY_MS
    const r2 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      offsiteAdapter: offsite,
      offsiteRetentionDays: 30,
      now,
    })
    assert.equal(r2.ok, true)
    const remaining = await offsite.list()
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].remoteKey, r2.offsiteResult.remoteKey)
  } finally {
    dbHandle.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("deduplicated alert dispatcher covers all 6 categories, suppresses repeats, escalates severity, sanitizes secrets/paths, and resolves cleanly", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-alerts-"))
  const statePath = path.join(tempDir, "alert-state.json")
  const logPath = path.join(tempDir, "alerts.jsonl")
  let currentNow = Date.UTC(2026, 11, 15, 0, 0, 0)
  const now = () => currentNow

  try {
    assert.deepEqual(ALERT_CATEGORIES, [
      "downtime",
      "tls_cert",
      "resource_traffic",
      "service_error",
      "deploy_failed",
      "backup_failed",
    ])

    const mem = createMemoryAlertNotifier()
    const dispatcher = createAlertDispatcher({
      notifier: mem,
      statePath,
      defaultCooldownMs: 30 * 60 * 1000,
      now,
    })

    // First emit sends; repeated emit within cooldown is suppressed.
    const e1 = await dispatcher.emit({
      category: "backup_failed",
      fingerprint: "daily-hot-backup",
      severity: "warn",
      title: "热备告警",
      summary: `写入 /srv/tt-tactics/backups 失败`,
      details: { authSecret: "SHOULD_BE_DROPPED", hostPath: "/Users/private/secret.db", code: "ENOSPC" },
    })
    assert.equal(e1.sent, true)
    assert.equal(e1.suppressed, false)
    assert.equal(mem.events.length, 1)
    assert.equal(mem.events[0].details.authSecret, undefined)
    assert.equal(JSON.stringify(mem.events[0]).includes("/srv/tt-tactics"), false)
    assert.equal(JSON.stringify(mem.events[0]).includes("/Users/private"), false)

    currentNow += 5 * 60 * 1000
    const e2 = await dispatcher.emit({
      category: "backup_failed",
      fingerprint: "daily-hot-backup",
      severity: "warn",
      title: "热备告警",
      summary: "再次失败",
    })
    assert.equal(e2.sent, false)
    assert.equal(e2.suppressed, true)
    assert.equal(e2.suppressedCount, 1)
    assert.equal(mem.events.length, 1)

    // Severity escalation (warn -> critical) breaks suppression immediately!
    currentNow += 60 * 1000
    const e3 = await dispatcher.emit({
      category: "backup_failed",
      fingerprint: "daily-hot-backup",
      severity: "critical",
      title: "热备连续失败升级",
      summary: "已连续失败两次",
    })
    assert.equal(e3.sent, true)
    assert.equal(e3.event.previousSuppressedCount, 1)
    assert.equal(mem.events.length, 2)

    // Reload dispatcher from persistent statePath -> still suppresses repeated critical within cooldown!
    const reloaded = createAlertDispatcher({
      notifier: createJsonlFileAlertNotifier({ logPath }),
      statePath,
      defaultCooldownMs: 30 * 60 * 1000,
      now,
    })
    currentNow += 5 * 60 * 1000
    const e4 = await reloaded.emit({
      category: "backup_failed",
      fingerprint: "daily-hot-backup",
      severity: "critical",
      title: "热备连续失败",
      summary: "仍在冷却期",
    })
    assert.equal(e4.sent, false)
    assert.equal(e4.suppressed, true)

    // Resolve sends recovery event once and clears active state.
    const r1 = await reloaded.resolve({
      category: "backup_failed",
      fingerprint: "daily-hot-backup",
      summary: "备份已恢复",
    })
    assert.equal(r1.sent, true)
    assert.equal(r1.resolved, true)
    assert.equal(reloaded.getActiveAlerts().length, 0)
    const r2 = await reloaded.resolve({ category: "backup_failed", fingerprint: "daily-hot-backup" })
    assert.equal(r2.sent, false)

    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n")
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).state, "resolved")

    // Verify all other categories are accepted and invalid categories are rejected.
    for (const cat of ALERT_CATEGORIES) {
      const res = await dispatcher.emit({ category: cat, fingerprint: `fp-${cat}`, title: cat })
      assert.equal(res.sent, true)
    }
    await assert.rejects(
      () => dispatcher.emit({ category: "unknown_category", title: "bad" }),
      /Unsupported alert category/,
    )
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("restoring old hot backup blocks resurrection of deleted accounts, disabled accounts, and normal revoked/signed-out sessions", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-restore-all-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.UTC(2026, 11, 16, 8, 0, 0)
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

  let dbHandle = openDatabase({ dbPath })
  let authService = null

  try {
    const baseCfg = resolveAuthConfig(
      { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "open", REVOCATION_LEDGER_PATH: ledgerPath },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: baseCfg, mailer, now })
    const initApp = createApp({ db: dbHandle.db, auth: authService, now })

    let b8Seq = 0
    async function makeVerified(email, password, name) {
      b8Seq += 1
      const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${b8Seq}`
      const r = await req(initApp, "/api/auth/sign-up/username", { method: "POST", body: { username, name, email, password } })
      assert.equal(r.status, 200)
      await req(initApp, `/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor(email, "verify-email").token)}`)
      return r.json.user.id
    }

    const adminId = await makeVerified("admin-r@local.test", "AdminPass!123", "管理员")
    await makeVerified("deleted-r@local.test", "DeletePass!123", "待注销")
    const disabledId = await makeVerified("disabled-r@local.test", "DisablePass!123", "待停用")
    await makeVerified("normal-r@local.test", "NormalPass!123", "普通用户")
    authService.close()

    const cfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: adminId,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: cfg, mailer, now })
    const app = createApp({ db: dbHandle.db, auth: authService, now })

    const adminJar = makeJar()
    const deletedJar = makeJar()
    const disabledJar = makeJar()
    const normalRevokedJar = makeJar()
    const normalSignOutJar = makeJar()
    const normalKeepJar = makeJar()

    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: adminJar, body: { email: "admin-r@local.test", password: "AdminPass!123" } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: deletedJar, body: { email: "deleted-r@local.test", password: "DeletePass!123" } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: disabledJar, body: { email: "disabled-r@local.test", password: "DisablePass!123" } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: normalRevokedJar, body: { email: "normal-r@local.test", password: "NormalPass!123" } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: normalSignOutJar, body: { email: "normal-r@local.test", password: "NormalPass!123" } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-in/email", { method: "POST", jar: normalKeepJar, body: { email: "normal-r@local.test", password: "NormalPass!123" } })).status, 200)

    const routineId = randomUUID()
    assert.equal((await req(app, "/api/routines", {
      method: "POST",
      jar: normalKeepJar,
      body: { id: routineId, title: "保留套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
    })).status, 201)

    const mfaSetup = await req(app, "/api/admin/mfa/setup", { method: "POST", jar: adminJar, body: { currentPassword: "AdminPass!123" } })
    const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)
    assert.equal((await req(app, "/api/admin/mfa/confirm", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)
    const normalRevokedSessionId = (await req(app, "/api/auth/get-session", { jar: normalRevokedJar })).json.session.id

    // Take hot backup BEFORE deletion, disable, and normal session revocations!
    const backup = await runSqliteHotBackup({ dbPath, backupDir, now })
    assert.equal(backup.ok, true)

    // Post-backup actions:
    // 1. Delete account (request + 7d purge)
    assert.equal((await req(app, "/api/account/deletion/request", { method: "POST", jar: deletedJar, body: { currentPassword: "DeletePass!123", confirmEmail: "deleted-r@local.test" } })).status, 200)
    // 2. Admin disable account
    currentNow += 31_000
    assert.equal((await req(app, "/api/admin/session/verify", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)
    assert.equal((await req(app, `/api/admin/users/${encodeURIComponent(disabledId)}/disable`, { method: "POST", jar: adminJar, body: { reason: "测试停用" } })).status, 200)
    // 3. Normal session revoke + normal sign-out (NO password change)
    assert.equal((await req(app, "/api/auth/revoke-session", { method: "POST", jar: normalKeepJar, body: { sessionId: normalRevokedSessionId } })).status, 200)
    assert.equal((await req(app, "/api/auth/sign-out", { method: "POST", jar: normalSignOutJar, body: {} })).status, 200)
    // Purge expired deletion
    currentNow += 7 * DAY_MS
    assert.equal((await app.runMaintenance()).deletions.purgedCount, 1)

    authService.close()
    dbHandle.close()

    // Restore OLD backup while keeping independent ledger!
    const restoredPath = path.join(tempDir, "restored.sqlite")
    fs.copyFileSync(backup.filePath, restoredPath)
    dbHandle = openDatabase({ dbPath: restoredPath })
    const ledger = openRevocationLedger({
      ledgerPath,
      dbPath: restoredPath,
      secret,
      requireExisting: true,
      now,
    })
    const replay = verifyAndReplayRevocationLedger({ db: dbHandle.db, ledger, now })
    ledger.close()
    assert.equal(replay.actions.accountsPurged, 1)
    assert.equal(replay.actions.accountsDisabled, 1)
    assert.ok(replay.actions.sessionsRevoked >= 3)

    const restoredCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: adminId,
        REVOCATION_LEDGER_PATH: ledgerPath,
        REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: restoredCfg, mailer, now })
    const restoredApp = createApp({ db: dbHandle.db, auth: authService, now })

    // 1. Deleted account does NOT resurrect.
    assert.equal((await req(restoredApp, "/api/routines", { jar: deletedJar })).status, 401)
    assert.equal((await req(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "deleted-r@local.test", password: "DeletePass!123" } })).status, 401)
    // 2. Disabled account does NOT resurrect.
    assert.equal((await req(restoredApp, "/api/routines", { jar: disabledJar })).status, 401)
    const loginDisabled = await req(restoredApp, "/api/auth/sign-in/email", { method: "POST", body: { email: "disabled-r@local.test", password: "DisablePass!123" } })
    assert.equal(loginDisabled.status, 403)
    assert.equal(loginDisabled.json.code, "ACCOUNT_DISABLED")
    // 3. Normal revoked session & normal sign-out do NOT resurrect, while active session survives!
    assert.equal((await req(restoredApp, "/api/routines", { jar: normalRevokedJar })).status, 401)
    assert.equal((await req(restoredApp, "/api/routines", { jar: normalSignOutJar })).status, 401)
    const okList = await req(restoredApp, "/api/routines", { jar: normalKeepJar })
    assert.equal(okList.status, 200)
    assert.equal(okList.json.items.length, 1)
    assert.equal(okList.json.items[0].id, routineId)
  } finally {
    authService?.close()
    dbHandle?.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test("Batch 8 Docker, Compose, Caddy, CI workflow, and release checklist satisfy loopback-only, non-root, and zero-secret governance", () => {
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "server", "Dockerfile"), "utf8")
  const dockerignore = fs.readFileSync(path.join(REPO_ROOT, "server", "Dockerfile.dockerignore"), "utf8")
  const compose = fs.readFileSync(path.join(REPO_ROOT, "deploy", "docker-compose.yml"), "utf8")
  const caddyLocal = fs.readFileSync(path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.local"), "utf8")
  const caddyProd = fs.readFileSync(path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.production.template"), "utf8")
  const envExample = fs.readFileSync(path.join(REPO_ROOT, "deploy", "env", "server.env.example"), "utf8")
  const checklist = fs.readFileSync(path.join(REPO_ROOT, "deploy", "RELEASE-CHECKLIST.md"), "utf8")
  const workflow = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "independent-site-build.yml"), "utf8")

  // Dockerfile: non-root, loopback default, healthcheck, independent status path, copies shared lib/table-tennis.
  const dockerfileActive = dockerfile.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n")
  const composeActive = compose.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n")
  const backupCron = fs.readFileSync(path.join(REPO_ROOT, "deploy", "scripts", "backup-cron.sh"), "utf8")
  assert.match(dockerfile, /^USER node$/m)
  assert.match(dockerfile, /HOST=127\.0\.0\.1/)
  assert.match(dockerfile, /BACKUP_STATUS_PATH=\/srv\/tt-tactics\/backup-status\/backup-status\.json/)
  assert.match(dockerfile, /HEALTHCHECK/)
  assert.match(dockerfile, /lib\/table-tennis\/catalog\.mjs/)
  assert.equal(/0\.0\.0\.0/.test(dockerfileActive), false)
  assert.equal(/0\.0\.0\.0/.test(composeActive), false)
  assert.match(dockerignore, /\.env/)

  // Compose: loopback-only via network_mode: host + HOST=127.0.0.1, read_only, cap_drop ALL, independent :ro status mount.
  assert.match(compose, /network_mode:\s*host/)
  assert.match(compose, /HOST:\s*"127\.0\.0\.1"/)
  assert.match(compose, /BACKUP_STATUS_PATH:\s*"\/srv\/tt-tactics\/backup-status\/backup-status\.json"/)
  assert.match(compose, /read_only:\s*true/)
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /\/srv\/tt-tactics\/backups:ro/)
  assert.match(compose, /\/srv\/tt-tactics\/logs\/backup-status\}:\/srv\/tt-tactics\/backup-status:ro/)
  assert.equal(/ports:\s*\n\s*-\s*"?0\.0\.0\.0/m.test(compose), false)

  // Cron script & env example: independent status path separate from backup volume.
  assert.match(backupCron, /BACKUP_STATUS_DIR="\$\{BACKUP_STATUS_DIR:-\/srv\/tt-tactics\/logs\/backup-status\}"/)
  assert.match(envExample, /^BACKUP_STATUS_PATH=\/srv\/tt-tactics\/backup-status\/backup-status\.json$/m)

  // Caddy local & prod: reverse_proxy /api/*, /admin/* 308 -> /admin, strict admin no-store/noindex/DENY headers.
  for (const cfg of [caddyLocal, caddyProd]) {
    assert.match(cfg, /reverse_proxy/)
    assert.match(cfg, /handle \/admin\/\*/)
    assert.match(cfg, /redir \* \/admin 308/)
    assert.match(cfg, /Cache-Control "private, no-store, no-cache, must-revalidate"/)
    assert.match(cfg, /X-Robots-Tag "noindex, nofollow, noarchive"/)
    assert.match(cfg, /X-Frame-Options "DENY"/)
    assert.match(cfg, /try_files \{path\} \/index\.html/)
  }
  assert.match(caddyLocal, /auto_https off/)
  assert.match(caddyLocal, /admin off/)
  assert.match(caddyProd, /Strict-Transport-Security/)

  // Env example: no real secret values, no production enablement.
  assert.match(envExample, /^AUTH_SECRET=$/m)
  assert.match(envExample, /^HOST=127\.0\.0\.1$/m)
  assert.equal(/^NODE_ENV=production$/m.test(envExample), false)

  // Checklist: covers domain, HTTPS, env vars, external services, manual approval, ledger-safe rollback, & dual-volume limitation.
  assert.match(checklist, /正式域名/)
  assert.match(checklist, /HTTPS/)
  assert.match(checklist, /人工批准/)
  assert.match(checklist, /revocation-ledger\.sqlite/)
  assert.match(checklist, /backup-status/)
  assert.match(checklist, /双卷/)

  // CI workflow: build & test only, zero production deploy/ssh/scp/push.
  assert.match(workflow, /npm run build:web/)
  assert.match(workflow, /npm run verify:restore/)
  assert.match(workflow, /docker build -f server\/Dockerfile/)
  assert.equal(/ssh\s|scp\s|rsync\s|docker push/i.test(workflow), false)
  assert.equal(BACKUP_FILENAME_PREFIX, "tt-tactics-backup-")
})

test("real filesystem failures (chmod 0500/0000, mkdir EACCES, dual-volume EACCES) still update independent status, dispatch alerts, and surface failure in /api/admin/overview", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-real-fs-fail-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const backupDir = path.join(tempDir, "backups-vol")
  const statusDir = path.join(tempDir, "status-vol")
  const independentStatusPath = path.join(statusDir, DEFAULT_BACKUP_STATUS_FILENAME)
  const lockedParent = path.join(tempDir, "locked-parent")
  const uncreatableBackupDir = path.join(lockedParent, "nested-backups")
  const legacyColocatedDir = path.join(tempDir, "legacy-colocated")
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.UTC(2026, 11, 17, 1, 0, 0)
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })
  const dbHandle = openDatabase({ dbPath })
  let authService = null

  try {
    // 1. Seed successful hot backup into backupDir + independent statusDir.
    const alertNotifier = createMemoryAlertNotifier()
    const alertDispatcher = createAlertDispatcher({ notifier: alertNotifier, defaultCooldownMs: 0, now })

    const ok1 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: independentStatusPath,
      alertDispatcher,
      now,
    })
    assert.equal(ok1.ok, true)
    assert.equal(ok1.statusWriteOk, true)
    assert.equal(fs.existsSync(ok1.filePath), true)
    assert.equal(fs.existsSync(independentStatusPath), true)

    // 2. Real OS chmod 0500 on backupDir (read-only backup volume with old .sqlite still present)!
    fs.chmodSync(backupDir, 0o500)
    currentNow += 60_000
    const failChmod0500 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: independentStatusPath,
      alertDispatcher,
      now,
    })
    assert.equal(failChmod0500.ok, false)
    assert.equal(failChmod0500.status, "failed")
    assert.equal(failChmod0500.statusWriteOk, true, "independent status volume must succeed despite backupDir chmod 0500")
    assert.equal(failChmod0500.statusWriteError, null)
    assert.equal(alertNotifier.events.length, 1)
    assert.equal(alertNotifier.events[0].category, "backup_failed")
    assert.equal(alertNotifier.events[0].fingerprint, "sqlite-hot-backup")
    assert.equal(alertNotifier.events[0].details.statusWriteOk, true)

    // Verify readBackupStatus & live /api/admin/overview BOTH report status="failed" (not masked by old .sqlite)!
    const statusAfter0500 = readBackupStatus({
      backupStatusPath: independentStatusPath,
      backupDir,
      now,
    })
    assert.equal(statusAfter0500.status, "failed")
    assert.equal(statusAfter0500.verified, false)
    assert.equal(statusAfter0500.lastSuccessFileName, ok1.fileName)
    assert.equal(JSON.stringify(statusAfter0500).includes(tempDir), false)

    // Wire live admin app reading independent statusPath + backupDir!
    const baseCfg = resolveAuthConfig(
      { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "open", REVOCATION_LEDGER_PATH: ledgerPath },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: baseCfg, mailer, now })
    const bootApp = createApp({ db: dbHandle.db, auth: authService, now })
    const reg = await req(bootApp, "/api/auth/sign-up/username", {
      method: "POST",
      body: { username: "fs_mgr_01", name: "实测管理员", email: "fs-admin@local.test", password: "FsAdmin!123" },
    })
    const adminId = reg.json.user.id
    await req(bootApp, `/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor("fs-admin@local.test", "verify-email").token)}`)
    authService.close()

    const adminCfg = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: ORIGIN,
        AUTH_REGISTRATION_MODE: "open",
        ADMIN_USER_IDS: adminId,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: 3001 },
    )
    authService = createAuthService({ db: dbHandle.db, authConfig: adminCfg, mailer, now })
    const adminApp = createApp({
      db: dbHandle.db,
      auth: authService,
      now,
      backupStatusPath: independentStatusPath,
      backupDir,
    })
    const adminJar = makeJar()
    assert.equal((await req(adminApp, "/api/auth/sign-in/email", { method: "POST", jar: adminJar, body: { email: "fs-admin@local.test", password: "FsAdmin!123" } })).status, 200)
    const mfaSetup = await req(adminApp, "/api/admin/mfa/setup", { method: "POST", jar: adminJar, body: { currentPassword: "FsAdmin!123" } })
    const totp = OTPAuth.URI.parse(mfaSetup.json.otpauthUri)
    assert.equal((await req(adminApp, "/api/admin/mfa/confirm", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)
    currentNow += 31_000
    assert.equal((await req(adminApp, "/api/admin/session/verify", { method: "POST", jar: adminJar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)

    const ov0500 = await req(adminApp, "/api/admin/overview", { jar: adminJar })
    assert.equal(ov0500.status, 200)
    assert.equal(ov0500.json.backup.status, "failed")
    assert.equal(ov0500.json.backup.verified, false)
    assert.equal(ov0500.json.backup.lastSuccessFileName, ok1.fileName)
    assert.equal(JSON.stringify(ov0500.json.backup).includes(tempDir), false)

    // 3. Real OS chmod 0000 on backupDir (list/stat/rmSync all fail with EACCES):
    //    MUST NOT block independent status update or alert dispatch!
    fs.chmodSync(backupDir, 0o000)
    currentNow += 60_000
    const failChmod0000 = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: independentStatusPath,
      alertDispatcher,
      now,
    })
    assert.equal(failChmod0000.ok, false)
    assert.equal(failChmod0000.statusWriteOk, true)
    assert.equal(failChmod0000.statusPayload.retainedCount, null)
    assert.equal(failChmod0000.statusPayload.lastSuccessFileName, ok1.fileName)
    assert.equal(alertNotifier.events.length, 2)

    // 4. Real OS mkdirSync EACCES (parent dir chmod 0500, backupDir doesn't exist yet):
    //    MUST NOT throw uncaught before writing failed status & emitting alert!
    fs.mkdirSync(lockedParent, { recursive: true })
    fs.chmodSync(lockedParent, 0o500)
    const mkdirStatusPath = path.join(statusDir, "mkdir-fail-status.json")
    currentNow += 60_000
    const failMkdir = await runSqliteHotBackup({
      dbPath,
      backupDir: uncreatableBackupDir,
      statusPath: mkdirStatusPath,
      alertDispatcher,
      now,
    })
    assert.equal(failMkdir.ok, false)
    assert.equal(failMkdir.statusWriteOk, true)
    assert.equal(readBackupStatus({ backupStatusPath: mkdirStatusPath, now }).status, "failed")
    assert.equal(alertNotifier.events.length, 3)

    // 5. Dual-volume / legacy co-located chmod 0500 (writeJsonAtomic ITSELF gets EACCES):
    //    MUST NOT swallow alerting! Must return statusWriteOk=false AND emit BOTH backup + status-write alerts!
    const dualNotifier = createMemoryAlertNotifier()
    const dualDispatcher = createAlertDispatcher({ notifier: dualNotifier, defaultCooldownMs: 0, now })
    const legacyOk = await runSqliteHotBackup({
      dbPath,
      backupDir: legacyColocatedDir,
      alertDispatcher: dualDispatcher,
      now,
    })
    assert.equal(legacyOk.ok, true)
    fs.chmodSync(legacyColocatedDir, 0o500)
    currentNow += 60_000
    const legacyFail = await runSqliteHotBackup({
      dbPath,
      backupDir: legacyColocatedDir,
      alertDispatcher: dualDispatcher,
      now,
    })
    assert.equal(legacyFail.ok, false)
    assert.equal(legacyFail.status, "failed")
    assert.equal(legacyFail.statusWriteOk, false)
    assert.ok(legacyFail.statusWriteError)
    assert.equal(dualNotifier.events.length, 2, "must emit both backup_failed and status-write-failed alerts")
    assert.deepEqual(
      dualNotifier.events.map((e) => e.fingerprint),
      ["sqlite-hot-backup", "sqlite-backup-status-write"],
    )
    assert.equal(JSON.stringify(dualNotifier.events).includes(tempDir), false)

    // 6. Status-dir-only chmod 0500 (backup itself succeeds, status write fails):
    //    MUST return ok=false, statusWriteOk=false, and emit sqlite-backup-status-write alert!
    fs.chmodSync(backupDir, 0o700)
    fs.chmodSync(statusDir, 0o500)
    const statusOnlyNotifier = createMemoryAlertNotifier()
    const statusOnlyDispatcher = createAlertDispatcher({ notifier: statusOnlyNotifier, defaultCooldownMs: 0, now })
    currentNow += 60_000
    const statusWriteFail = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: independentStatusPath,
      alertDispatcher: statusOnlyDispatcher,
      now,
    })
    assert.equal(statusWriteFail.ok, false)
    assert.equal(statusWriteFail.statusWriteOk, false)
    assert.equal(statusOnlyNotifier.events.length, 1)
    assert.equal(statusOnlyNotifier.events[0].fingerprint, "sqlite-backup-status-write")
  } finally {
    for (const dir of [backupDir, statusDir, lockedParent, legacyColocatedDir]) {
      try {
        if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700)
      } catch {
        // ignore cleanup chmod error
      }
    }
    authService?.close()
    dbHandle.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
