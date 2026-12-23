import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url))

test("web/build.mjs emits non-sensitive versioned build-meta.json and preview server serves it with no-cache alongside live email-link redirects", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-web-b9-"))
  const distDir = path.join(tempDir, "dist")
  const dbPath = path.join(tempDir, "b9.sqlite")
  const ledgerPath = path.join(tempDir, "b9.ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  const mailer = createLocalMockMailer()
  let preview = null
  let backend = null

  t.after(async () => {
    await preview?.close().catch(() => {})
    await backend?.close().catch(() => {})
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  // 1. Versioned standalone static build into custom --out-dir
  execFileSync("node", [path.join(REPO_ROOT, "web", "build.mjs"), "--out-dir", distDir], {
    env: {
      ...process.env,
      APP_VERSION: "v0.9.0-test",
      GIT_SHA: "abcdef123456",
    },
    stdio: "pipe",
  })

  const metaPath = path.join(distDir, "build-meta.json")
  assert.equal(fs.existsSync(metaPath), true)
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
  assert.equal(meta.version, "v0.9.0-test")
  assert.equal(meta.gitSha, "abcdef123456")
  assert.ok(typeof meta.buildHash === "string" && meta.buildHash.length === 10)
  assert.ok(meta.assetCount >= 1)
  // Verify build-meta.json is NOT precached inside sw.js
  const swText = fs.readFileSync(path.join(distDir, "sw.js"), "utf8")
  assert.equal(swText.includes("build-meta.json"), false)

  // 2. Start preview server + closed-test backend wired to preview origin
  preview = await startWebPreviewServer({ host: "127.0.0.1", port: 0, apiOrigin: "http://127.0.0.1:3001", distDir })
  const previewPort = preview.port
  await preview.close()
  preview = null

  backend = await startServer({
    runtimeMode: "closed-test",
    host: "127.0.0.1",
    port: 0,
    dbPath,
    revocationLedgerPath: ledgerPath,
    authSecret: secret,
    appOrigin: `http://127.0.0.1:${previewPort}`,
    registrationMode: "open",
    cleanupIntervalMs: 0,
    mailer,
  })
  preview = await startWebPreviewServer({
    host: "127.0.0.1",
    port: previewPort,
    apiOrigin: backend.origin,
    distDir,
  })

  // 3. Check build-meta.json served with Cache-Control: no-cache
  const metaRes = await fetch(`${preview.origin}/build-meta.json`)
  assert.equal(metaRes.status, 200)
  assert.equal(metaRes.headers.get("cache-control"), "no-cache")
  assert.equal((await metaRes.json()).version, "v0.9.0-test")

  // 4. Sign up, verify email via generated standalone action URL (follow 302 -> HTML shell!)
  const signUp = await fetch(`${preview.origin}/api/auth/sign-up/username`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: preview.origin },
    body: JSON.stringify({ username: "link_user_01", name: "链接联测用户", email: "link-user@local.test", password: "LinkUser!1234" }),
  })
  assert.equal(signUp.status, 200)
  const verifyMail = mailer.latestFor("link-user@local.test", "verify-email")
  assert.ok(verifyMail?.url?.startsWith(`${preview.origin}/api/auth/verify-email?`))

  const clickVerify = await fetch(verifyMail.url, {
    headers: { Accept: "text/html" },
    redirect: "manual",
  })
  assert.equal(clickVerify.status, 302)
  const landingLocation = clickVerify.headers.get("location")
  assert.equal(landingLocation, `${preview.origin}/?authAction=verify-email&status=success&session=established`)

  // Opening the redirected standalone landing URL serves index.html (200)
  const landingPage = await fetch(landingLocation)
  assert.equal(landingPage.status, 200)
  assert.match(landingPage.headers.get("content-type") ?? "", /text\/html/)

  // 5. Request password reset -> generated URL points directly to `/#resetToken=...` (fragment never hits server logs/Referer)
  const reqReset = await fetch(`${preview.origin}/api/auth/request-password-reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: preview.origin },
    body: JSON.stringify({ email: "link-user@local.test" }),
  })
  assert.equal(reqReset.status, 200)
  const resetMail = mailer.latestFor("link-user@local.test", "reset-password")
  assert.ok(resetMail?.url?.startsWith(`${preview.origin}/#resetToken=`))
  const resetLanding = await fetch(resetMail.url)
  assert.equal(resetLanding.status, 200)
  assert.match(resetLanding.headers.get("content-type") ?? "", /text\/html/)
})
