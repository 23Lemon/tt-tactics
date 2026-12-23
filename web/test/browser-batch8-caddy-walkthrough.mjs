import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createAlertDispatcher, createMemoryAlertNotifier } from "../../server/src/alerts.mjs"
import { runSqliteHotBackup } from "../../server/src/backup-runner.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))
const CADDYFILE_LOCAL = path.join(REPO_ROOT, "deploy", "caddy", "Caddyfile.local")
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist")

const CHROME_PATHS = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean)

function findChromeBinary() {
  for (const candidate of CHROME_PATHS) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error("未找到本机 Chrome/Chromium 可执行文件，可通过 CHROME_BIN 指定。")
}

function findCaddyBinary() {
  const candidates = [
    process.env.CADDY_BIN,
    "/tmp/tt-caddy-local/caddy",
    "/opt/homebrew/bin/caddy",
    "/usr/local/bin/caddy",
    "/usr/bin/caddy",
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  try {
    const resolved = execFileSync("which", ["caddy"], { encoding: "utf8" }).trim()
    if (resolved && fs.existsSync(resolved)) return resolved
  } catch {
    // not in PATH
  }
  throw new Error("未找到本机 caddy 可执行文件，请安装或通过 CADDY_BIN=/path/to/caddy 指定临时本地工具。")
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
    note: "Caddy 同源联测套路",
    steps: buildRoutineSteps(draft),
  }
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
    this.events = []
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve())
      this.ws.addEventListener("error", (err) => reject(err))
    })
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      } else if (msg.method) {
        this.events.push(msg)
      }
    })
  }

  async send(method, params = {}) {
    await this.ready
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS error")
    }
    return res.result?.value
  }

  close() {
    this.ws.close()
  }
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 120, label = "condition" } = {}) {
  const start = Date.now()
  let lastErr
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`)
}

async function launchChrome(userDataDir) {
  const chromePath = findChromeBinary()
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  )

  let stderr = ""
  const wsUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15_000)
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk)
      const match = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })
    proc.once("exit", (code) => {
      clearTimeout(timeout)
      reject(new Error(`Chrome exited prematurely (${code}): ${stderr}`))
    })
  })

  return { proc, wsUrl, chromePath }
}

async function startLocalCaddy({ caddyBin, listenAddr, webDistDir, apiUpstream, dataDir }) {
  const env = {
    ...process.env,
    CADDY_LISTEN_ADDR: listenAddr,
    WEB_DIST_DIR: JSON.stringify(webDistDir),
    API_UPSTREAM: apiUpstream,
    XDG_DATA_HOME: path.join(dataDir, "xdg-data"),
    XDG_CONFIG_HOME: path.join(dataDir, "xdg-config"),
  }
  // Validate Caddyfile first!
  execFileSync(caddyBin, ["validate", "--config", CADDYFILE_LOCAL, "--adapter", "caddyfile"], {
    env,
    stdio: "pipe",
  })

  const proc = spawn(caddyBin, ["run", "--config", CADDYFILE_LOCAL, "--adapter", "caddyfile"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })

  let stderr = ""
  proc.stderr.on("data", (chunk) => {
    stderr += String(chunk)
  })

  const origin = `http://${listenAddr}`
  await waitFor(
    async () => {
      if (proc.exitCode !== null) {
        throw new Error(`Caddy exited early (${proc.exitCode}): ${stderr}`)
      }
      const res = await fetch(`${origin}/api/health`)
      return res.status === 200
    },
    { timeoutMs: 10_000, label: "Caddy health endpoint" },
  )

  return {
    origin,
    async close() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM")
        await new Promise((r) => setTimeout(r, 300))
        if (proc.exitCode === null) proc.kill("SIGKILL")
      }
    },
  }
}

async function setReactInputValue(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
    if (setter) setter.call(el, ${JSON.stringify(value)})
    else el.value = ${JSON.stringify(value)}
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    return true
  })()`)
  assert.equal(ok, true, `input not found: ${selector}`)
}

async function runWalkthrough() {
  assert.equal(fs.existsSync(path.join(WEB_DIST_DIR, "index.html")), true, "请先运行 npm run build:web 构建 web/dist/")
  const caddyBin = findCaddyBinary()
  const caddyVersion = execFileSync(caddyBin, ["version"], { encoding: "utf8" }).trim()

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-b8-caddy-chrome-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const ledgerPath = path.join(tempDir, "ledger.sqlite")
  const backupDir = path.join(tempDir, "backups")
  const statusDir = path.join(tempDir, "backup-status")
  const backupStatusPath = path.join(statusDir, "backup-status.json")
  const chromeProfileDir = path.join(tempDir, "chrome-profile")
  const caddyDataDir = path.join(tempDir, "caddy-home")
  fs.mkdirSync(chromeProfileDir, { recursive: true })
  fs.mkdirSync(caddyDataDir, { recursive: true })

  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })
  const alertNotifier = createMemoryAlertNotifier()
  const alertDispatcher = createAlertDispatcher({ notifier: alertNotifier, now })

  let apiServer = null
  let caddyHandle = null
  let chrome = null
  let cdp = null

  try {
    const caddyPort = await getFreeLoopbackPort()
    const caddyListenAddr = `127.0.0.1:${caddyPort}`
    const caddyOrigin = `http://${caddyListenAddr}`

    // 1. Seed verified user + verified admin user via loopback API, then restart with ADMIN_USER_IDS bound to Caddy origin.
    apiServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      appOrigin: caddyOrigin,
      registrationMode: "open",
      mailer,
      now,
      backupDir,
      backupStatusPath,
    })

    let b8SeedSeq = 0
    async function seedUser(name, email, password) {
      b8SeedSeq += 1
      const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${b8SeedSeq}`
      const r = await fetch(`${apiServer.origin}/api/auth/sign-up/username`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: caddyOrigin },
        body: JSON.stringify({ username, name, email, password }),
      })
      assert.equal(r.status, 200)
      const userId = (await r.json()).user.id
      const tok = mailer.latestFor(email, "verify-email").token
      const v = await fetch(`${apiServer.origin}/api/auth/verify-email?token=${encodeURIComponent(tok)}`)
      assert.equal(v.status, 200)
      return userId
    }

    const adminUserId = await seedUser("本地运维管理员", "caddy-admin@local.test", "AdminCaddy!123")
    await seedUser("本地联测球友", "caddy-player@local.test", "PlayerCaddy!123")
    await apiServer.close()
    apiServer = null

    apiServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      dbPath,
      revocationLedgerPath: ledgerPath,
      authSecret: secret,
      appOrigin: caddyOrigin,
      registrationMode: "open",
      adminUserIds: [adminUserId],
      mailer,
      now,
      backupDir,
      backupStatusPath,
    })

    const apiUpstream = `127.0.0.1:${apiServer.port}`
    caddyHandle = await startLocalCaddy({
      caddyBin,
      listenAddr: caddyListenAddr,
      webDistDir: WEB_DIST_DIR,
      apiUpstream,
      dataDir: caddyDataDir,
    })

    // 2. Verify Caddy routing & security headers directly before opening browser.
    const healthRes = await fetch(`${caddyOrigin}/api/health`)
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.headers.get("cache-control"), "no-store")
    assert.deepEqual(await healthRes.json(), { status: "ok" })

    const adminSubRes = await fetch(`${caddyOrigin}/admin/sub-check`, { redirect: "manual" })
    assert.equal(adminSubRes.status, 308)
    assert.equal(adminSubRes.headers.get("location"), "/admin")
    assert.equal(adminSubRes.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    assert.equal(adminSubRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
    assert.equal(adminSubRes.headers.get("x-frame-options"), "DENY")

    const adminShellRes = await fetch(`${caddyOrigin}/admin`)
    assert.equal(adminShellRes.status, 200)
    assert.equal(adminShellRes.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    assert.equal(adminShellRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")

    const badMethodStatic = await fetch(`${caddyOrigin}/index.html`, { method: "POST" })
    assert.equal(badMethodStatic.status, 405)

    // 3. Launch real headless Chrome and navigate to Caddy static frontend!
    chrome = await launchChrome(chromeProfileDir)
    const browserWs = new CdpClient(chrome.wsUrl)
    const targets = await browserWs.send("Target.getTargets")
    const pageTarget = targets.targetInfos.find((t) => t.type === "page")
    assert.ok(pageTarget, "Chrome page target missing")
    const pageWsUrl = chrome.wsUrl.replace(/\/devtools\/browser\/.*$/, `/devtools/page/${pageTarget.targetId}`)
    browserWs.close()

    cdp = new CdpClient(pageWsUrl)
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    })

    // Track real network requests & responses (order-independent across requestWillBeSent / ExtraInfo)
    const requestRecords = new Map()
    const observed = {
      signInOrigin: null,
      signInStatus: null,
      signInSetCookiePresent: false,
      getSessionCookieSent: false,
      routinesPostOrigin: null,
      routinesPostCookieSent: false,
    }

    function inspectRecord(rec) {
      if (!rec.url) return
      const lower = rec.headers
      if (rec.url.endsWith("/api/auth/sign-in/identifier") && rec.method === "POST") {
        if (lower.origin) observed.signInOrigin = lower.origin
        if (rec.status) observed.signInStatus = rec.status
        if (rec.setCookie && rec.setCookie.includes("better-auth.session_token=")) {
          observed.signInSetCookiePresent = true
        }
      }
      if (rec.url.includes("/api/auth/get-session") && lower.cookie?.includes("better-auth.session_token=")) {
        observed.getSessionCookieSent = true
      }
      if (rec.url.endsWith("/api/routines") && rec.method === "POST") {
        if (lower.origin) observed.routinesPostOrigin = lower.origin
        if (lower.cookie?.includes("better-auth.session_token=")) observed.routinesPostCookieSent = true
      }
    }

    function getRec(requestId) {
      let rec = requestRecords.get(requestId)
      if (!rec) {
        rec = { url: "", method: "", headers: {}, status: null, setCookie: "" }
        requestRecords.set(requestId, rec)
      }
      return rec
    }

    cdp.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.method === "Network.requestWillBeSent") {
        const rec = getRec(msg.params.requestId)
        rec.url = msg.params.request.url
        rec.method = msg.params.request.method
        for (const [k, v] of Object.entries(msg.params.request.headers || {})) {
          rec.headers[k.toLowerCase()] = String(v)
        }
        inspectRecord(rec)
      } else if (msg.method === "Network.requestWillBeSentExtraInfo") {
        const rec = getRec(msg.params.requestId)
        for (const [k, v] of Object.entries(msg.params.headers || {})) {
          rec.headers[k.toLowerCase()] = String(v)
        }
        inspectRecord(rec)
      } else if (msg.method === "Network.responseReceived") {
        const rec = getRec(msg.params.requestId)
        rec.status = msg.params.response.status
        inspectRecord(rec)
      } else if (msg.method === "Network.responseReceivedExtraInfo") {
        const rec = getRec(msg.params.requestId)
        for (const [k, v] of Object.entries(msg.params.headers || {})) {
          if (k.toLowerCase() === "set-cookie") {
            rec.setCookie = `${rec.setCookie}\n${String(v)}`
          }
        }
        inspectRecord(rec)
      }
    })

    // 4. Open static frontend root via Caddy and complete REAL browser login (player account)!
    await cdp.send("Page.navigate", { url: `${caddyOrigin}/` })
    await waitFor(
      () => cdp.eval(`Boolean(document.querySelector(".web-account-button"))`),
      { label: "root workbench account button" },
    )

    // Open auth modal and submit player credentials in real browser UI.
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), {
      label: "login email input",
    })
    await setReactInputValue(cdp, 'input[autocomplete="username"]', "caddy-player@local.test")
    await setReactInputValue(cdp, 'input[type="password"]', "PlayerCaddy!123")
    await cdp.eval(`(() => {
      const form = document.querySelector("form")
      form.requestSubmit()
    })()`)

    await waitFor(
      () => cdp.eval(`document.querySelector(".web-account-button")?.getAttribute("data-signed-in") === "true"`),
      { label: "browser signed-in state via Caddy" },
    )

    // Verify browser holds real HttpOnly session cookie (inaccessible to document.cookie, present in CDP cookies!).
    const browserCookies = await cdp.send("Network.getCookies", { urls: [caddyOrigin] })
    const sessionCookie = browserCookies.cookies.find((c) => c.name === "better-auth.session_token")
    assert.ok(sessionCookie, "Chrome must hold better-auth.session_token cookie from Caddy origin")
    assert.equal(sessionCookie.httpOnly, true, "Session cookie must be HttpOnly")
    assert.equal(await cdp.eval(`document.cookie.includes("better-auth.session_token")`), false, "HttpOnly cookie must not leak to JS")

    // Verify cloud routine write + reload persistence via real browser fetch through Caddy (same-origin Origin + Cookie).
    const browserRoutineId = randomUUID()
    const payload = makeSampleRoutine(browserRoutineId, "Caddy真浏览器套路")
    const browserWriteStatus = await cdp.eval(`(async () => {
      const res = await fetch("/api/routines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(${JSON.stringify(payload)}),
      })
      return res.status
    })()`)
    assert.equal(browserWriteStatus, 201)

    await cdp.send("Page.reload", { ignoreCache: true })
    await waitFor(
      () =>
        cdp.eval(`(async () => {
          const r = await fetch("/api/routines")
          if (!r.ok) return false
          const data = await r.json()
          return Array.isArray(data.items) && data.items.some((it) => it.id === ${JSON.stringify(browserRoutineId)})
        })()`),
      { label: "cloud routine persists after browser reload via Caddy" },
    )

    assert.equal(observed.signInOrigin, caddyOrigin, "Browser POST /api/auth/sign-in/identifier must send Caddy Origin")
    assert.equal(observed.signInStatus, 200)
    assert.equal(observed.signInSetCookiePresent, true, "Caddy must forward Set-Cookie to Chrome")
    assert.equal(observed.getSessionCookieSent, true, "Chrome must send Cookie back through Caddy")
    assert.equal(observed.routinesPostOrigin, caddyOrigin)
    assert.equal(observed.routinesPostCookieSent, true)

    // Sign out player before admin check.
    const playerSignOutStatus = await cdp.eval(`(async () => {
      const res = await fetch("/api/auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      return res.status
    })()`)
    assert.equal(playerSignOutStatus, 200)

    // 5. Run a successful hot backup first (independent statusPath), then open /admin in real Chrome through Caddy!
    const okBackup = await runSqliteHotBackup({ dbPath, backupDir, statusPath: backupStatusPath, alertDispatcher, now })
    assert.equal(okBackup.ok, true)
    assert.equal(okBackup.statusWriteOk, true)

    await cdp.send("Page.navigate", { url: `${caddyOrigin}/admin` })
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), {
      label: "admin login gate",
    })
    await setReactInputValue(cdp, 'input[autocomplete="username"]', "caddy-admin@local.test")
    await setReactInputValue(cdp, 'input[type="password"]', "AdminCaddy!123")
    await cdp.eval(`document.querySelector("form").requestSubmit()`)

    // Complete TOTP setup in real Chrome UI (wait for login transition to TOTP setup screen first).
    await waitFor(
      () =>
        cdp.eval(`(() => {
          const text = document.body.innerText || ""
          return text.includes("生成 TOTP 密钥与恢复码") && Boolean(document.querySelector('input[autocomplete="current-password"]'))
        })()`),
      { label: "admin TOTP setup screen" },
    )
    await setReactInputValue(cdp, 'input[autocomplete="current-password"]', "AdminCaddy!123")
    await cdp.eval(`document.querySelector("form").requestSubmit()`)

    const otpauthUri = await waitFor(
      () =>
        cdp.eval(`(() => {
          const codes = Array.from(document.querySelectorAll("code")).map((el) => el.textContent || "")
          return codes.find((t) => t.startsWith("otpauth://")) || ""
        })()`),
      { label: "otpauth URI display" },
    )
    const code1 = generateTotpFromUri(otpauthUri, now())
    await setReactInputValue(cdp, 'input[inputmode="numeric"]', code1)
    await cdp.eval(`document.querySelector("form").requestSubmit()`)

    // Enter TOTP verify screen (advance 31s so second code is fresh step).
    currentNow += 31_000
    await waitFor(
      () =>
        cdp.eval(`(() => {
          const text = document.body.innerText || ""
          return text.includes("开启短时管理员会话") || text.includes("私有管理台")
        })()`),
      { label: "admin verify or dashboard" },
    )
    const needsVerify = await cdp.eval(`(document.body.innerText || "").includes("开启短时管理员会话")`)
    if (needsVerify) {
      const code2 = generateTotpFromUri(otpauthUri, now())
      await setReactInputValue(cdp, 'input[autocomplete="one-time-code"]', code2)
      await cdp.eval(`document.querySelector("form").requestSubmit()`)
    }

    // Confirm /admin shows successful verified hot backup first!
    await waitFor(
      () =>
        cdp.eval(`(() => {
          const text = document.body.innerText || ""
          return text.includes("已检测到热备") && text.includes(${JSON.stringify(okBackup.fileName)})
        })()`),
      { label: "admin dashboard shows initial successful hot backup" },
    )

    // 6. Real OS chmod 0500 on backupDir while old successful .sqlite file STILL exists in backupDir!
    //    Verify independent statusPath updates to status="failed", alert fires, and real Chrome /admin UI renders 备份失败!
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
    assert.equal(fs.existsSync(okBackup.filePath), true, "old successful backup file must still exist")
    assert.equal(alertNotifier.events.length, 1)
    assert.equal(alertNotifier.events[0].category, "backup_failed")

    // Refresh in real Chrome and verify /admin explicitly renders 备份失败 + error reason + old file separation!
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((b) => /刷新/.test(b.textContent || ""))
      btn.click()
    })()`)

    const adminFailureUi = await waitFor(
      () =>
        cdp.eval(`(() => {
          const text = document.body.innerText || ""
          if (!text.includes("备份失败")) return null
          return {
            hasFailedBadge: text.includes("备份失败"),
            hasErrorReason: text.includes("最近一次热备失败："),
            hasOldFileHint: text.includes("旧成功文件") && text.includes(${JSON.stringify(okBackup.fileName)}),
            masksAsOk: text.includes("已检测到热备"),
            showsVerifiedBadge: text.includes("已校验"),
            leaksHostPath: text.includes(${JSON.stringify(tempDir)}),
          }
        })()`),
      { label: "admin UI explicitly shows real chmod 0500 backup failure despite old success file" },
    )
    assert.equal(adminFailureUi.hasFailedBadge, true)
    assert.equal(adminFailureUi.hasErrorReason, true)
    assert.equal(adminFailureUi.hasOldFileHint, true)
    assert.equal(adminFailureUi.masksAsOk, false)
    assert.equal(adminFailureUi.showsVerifiedBadge, false)
    assert.equal(adminFailureUi.leaksHostPath, false)

    console.log(
      JSON.stringify({
        ok: true,
        caddyVersion,
        caddyOrigin,
        apiUpstream,
        browserLoginObserved: observed,
        sessionCookieHttpOnly: sessionCookie.httpOnly,
        cloudRoutineReloadVerified: true,
        realChmod0500AlertEmitted: alertNotifier.events.length === 1,
        adminBackupFailureUi: adminFailureUi,
      }),
    )
  } finally {
    try {
      if (fs.existsSync(backupDir)) fs.chmodSync(backupDir, 0o700)
    } catch {
      // ignore cleanup chmod error
    }
    cdp?.close()
    if (chrome?.proc && chrome.proc.exitCode === null) {
      chrome.proc.kill("SIGTERM")
    }
    await caddyHandle?.close()
    await apiServer?.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await runWalkthrough()
