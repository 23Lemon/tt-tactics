import assert from "node:assert/strict"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createAlertDispatcher, createMemoryAlertNotifier } from "../../server/src/alerts.mjs"
import { runSqliteHotBackup } from "../../server/src/backup-runner.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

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

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function makeCookieJar() {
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

function makeSampleRoutine(id, title) {
  let draft = updateServe(createDraft("serve"), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  for (let i = 1; i < 3; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return {
    id,
    title,
    mode: "serve",
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "发球",
    note: "",
    steps: buildRoutineSteps(draft),
  }
}

test("Batch 8 full-stack ops E2E: same-origin proxy, login Origin/Cookie, and real chmod 0500 backupDir failure visible via independent statusPath in /api/admin/overview", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-web-b8-e2e-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const statusDir = path.join(tempDir, "backup-status")
  const backupStatusPath = path.join(statusDir, "backup-status.json")
  const distDir = path.join(tempDir, "dist")
  fs.mkdirSync(distDir, { recursive: true })
  fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><body>stub</body></html>")

  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })
  const alertNotifier = createMemoryAlertNotifier()
  const alertDispatcher = createAlertDispatcher({ notifier: alertNotifier, now })

  let apiServer = null
  let proxyServer = null

  try {
    // 1. Bootstrap admin user on loopback API first so we know stable userId.
    apiServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      registrationMode: "open",
      mailer,
      now,
      backupDir,
      backupStatusPath,
    })

    const reg = await fetch(`${apiServer.origin}/api/auth/sign-up/username`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: apiServer.origin },
      body: JSON.stringify({ username: "ops_mgr_01", name: "运维管理员", email: "ops-admin@local.test", password: "OpsPassword!123" }),
    })
    assert.equal(reg.status, 200)
    const adminId = (await reg.json()).user.id
    const verifyTok = mailer.latestFor("ops-admin@local.test", "verify-email").token
    assert.equal((await fetch(`${apiServer.origin}/api/auth/verify-email?token=${encodeURIComponent(verifyTok)}`)).status, 200)
    await apiServer.close()
    apiServer = null

    // 2. Start preview same-origin proxy on a free loopback port & loopback backend bound to proxy origin!
    const proxyPort = await getFreeLoopbackPort()
    const expectedProxyOrigin = `http://127.0.0.1:${proxyPort}`

    apiServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      appOrigin: expectedProxyOrigin,
      registrationMode: "open",
      adminUserIds: [adminId],
      mailer,
      now,
      backupDir,
      backupStatusPath,
    })
    proxyServer = await startWebPreviewServer({
      host: "127.0.0.1",
      port: proxyPort,
      apiOrigin: apiServer.origin,
      distDir,
    })
    const origin = proxyServer.origin

    // Verify /api/health & /admin headers through same-origin proxy.
    const health = await fetch(`${origin}/api/health`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: "ok" })
    const adminPageRes = await fetch(`${origin}/admin`)
    assert.equal(adminPageRes.status, 200)
    assert.equal(adminPageRes.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    assert.equal(adminPageRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")

    // Verify cross-origin login is rejected (403) while matching Origin succeeds & sets Cookie!
    const badOriginRes = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ email: "ops-admin@local.test", password: "OpsPassword!123" }),
    })
    assert.equal(badOriginRes.status, 403)

    const jar = makeCookieJar()
    const loginRes = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ email: "ops-admin@local.test", password: "OpsPassword!123" }),
    })
    assert.equal(loginRes.status, 200)
    jar.capture(loginRes)
    assert.ok(jar.header().includes("better-auth.session_token="))

    // Save a cloud routine through same-origin proxy using Cookie.
    const routineId = randomUUID()
    const createRes = await fetch(`${origin}/api/routines`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, Cookie: jar.header() },
      body: JSON.stringify(makeSampleRoutine(routineId, "第8批同源套路")),
    })
    assert.equal(createRes.status, 201)

    // Setup admin TOTP & verify admin session.
    const mfaSetupRes = await fetch(`${origin}/api/admin/mfa/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, Cookie: jar.header() },
      body: JSON.stringify({ currentPassword: "OpsPassword!123" }),
    })
    assert.equal(mfaSetupRes.status, 200)
    const mfaSetup = await mfaSetupRes.json()
    assert.equal(
      (
        await fetch(`${origin}/api/admin/mfa/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin, Cookie: jar.header() },
          body: JSON.stringify({ totpCode: generateTotpFromUri(mfaSetup.otpauthUri, now()) }),
        })
      ).status,
      200,
    )
    currentNow += 31_000
    const verifyAdminRes = await fetch(`${origin}/api/admin/session/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, Cookie: jar.header() },
      body: JSON.stringify({ totpCode: generateTotpFromUri(mfaSetup.otpauthUri, now()) }),
    })
    assert.equal(verifyAdminRes.status, 200)
    jar.capture(verifyAdminRes)

    // 3. Hot backup succeeds -> /api/admin/overview reports ok + verified via independent statusPath.
    const okBackup = await runSqliteHotBackup({ dbPath, backupDir, statusPath: backupStatusPath, alertDispatcher, now })
    assert.equal(okBackup.ok, true)
    assert.equal(okBackup.statusWriteOk, true)
    const ovOk = await (
      await fetch(`${origin}/api/admin/overview`, { headers: { Cookie: jar.header() } })
    ).json()
    assert.equal(ovOk.backup.status, "ok")
    assert.equal(ovOk.backup.verified, true)
    assert.equal(ovOk.backup.fileName, okBackup.fileName)

    // 4. Real OS chmod 0500 on backupDir while old successful .sqlite file STILL exists in backupDir!
    //    Independent statusPath receives status="failed" and alertDispatcher emits backup_failed.
    fs.chmodSync(backupDir, 0o500)
    currentNow += 60_000
    const failedBackup = await runSqliteHotBackup({
      dbPath,
      backupDir,
      statusPath: backupStatusPath,
      alertDispatcher,
      now,
    })
    assert.equal(failedBackup.ok, false)
    assert.equal(failedBackup.statusWriteOk, true)
    assert.equal(fs.existsSync(okBackup.filePath), true)
    assert.equal(alertNotifier.events.length, 1)
    assert.equal(alertNotifier.events[0].category, "backup_failed")

    const ovFailed = await (
      await fetch(`${origin}/api/admin/overview`, { headers: { Cookie: jar.header() } })
    ).json()
    assert.equal(ovFailed.backup.status, "failed")
    assert.equal(ovFailed.backup.verified, false)
    assert.equal(ovFailed.backup.lastSuccessFileName, okBackup.fileName)
    assert.ok(ovFailed.backup.errorSummary)
    assert.equal(JSON.stringify(ovFailed.backup).includes(tempDir), false)
  } finally {
    try {
      if (fs.existsSync(backupDir)) fs.chmodSync(backupDir, 0o700)
    } catch {
      // ignore cleanup chmod error
    }
    await proxyServer?.close()
    await apiServer?.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
