import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { startServer } from "../../server/src/index.mjs"
import { INVITE_RANDOM_LENGTH } from "../../server/src/invites.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]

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

function findChromeBinary() {
  for (const candidate of CHROME_PATHS) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error("未找到本机 Chrome/Chromium 可执行文件。")
}

function makePrivateRoutinePayload(id, title, note) {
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
    category: "私密训练",
    note,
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
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })
    proc.once("exit", (code) => {
      clearTimeout(timeout)
      reject(new Error(`Chrome exited early (${code}): ${stderr}`))
    })
  })

  const debugPort = new URL(wsUrl).port
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
  const pageTarget = targets.find((t) => t.type === "page")
  assert.ok(pageTarget?.webSocketDebuggerUrl)
  const client = new CdpClient(pageTarget.webSocketDebuggerUrl)
  await client.send("Page.enable")
  await client.send("Runtime.enable")
  await client.send("Network.enable")

  return {
    client,
    async close() {
      client.close()
      proc.kill("SIGTERM")
      await new Promise((r) => setTimeout(r, 250))
    },
  }
}

async function checkNoHorizontalOverflow(client, label) {
  const metrics = await client.eval(`({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  })`)
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1 && metrics.bodyScrollWidth <= metrics.innerWidth + 1,
    `${label} narrow-screen overflow detected: ${JSON.stringify(metrics)}`,
  )
}

async function clickButtonByText(client, text) {
  const clicked = await client.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const target = btns.find((b) => !b.disabled && (b.textContent || '').includes(${JSON.stringify(text)}));
    if (!target) return false;
    target.click();
    return true;
  })()`)
  assert.equal(clicked, true, `Expected clickable button containing "${text}"`)
}

async function setInputValue(client, selector, value) {
  const ok = await client.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  assert.equal(ok, true, `Expected input ${selector}`)
}

async function runBrowserAdminWalkthrough() {
  const distDir = fileURLToPath(new URL("../dist", import.meta.url))
  assert.ok(fs.existsSync(path.join(distDir, "index.html")), "Run npm run build:web first.")

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b7-browser-"))
  const chromeProfile = path.join(tempDir, "chrome-profile")
  const dbPath = path.join(tempDir, "b7-browser.sqlite")
  const ledgerPath = path.join(tempDir, "b7-browser-ledger.sqlite")
  const database = openDatabase({ dbPath })
  const secret = randomBytes(32).toString("hex")
  const now = () => Date.now()
  const mailer = createLocalMockMailer({ now })

  let backendServer = null
  let previewServer = null
  let authService = null
  let chrome = null

  try {
    backendServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      app: { fetch: () => new Response("init", { status: 503 }) },
    })
    const backendPort = backendServer.port
    await backendServer.close()
    backendServer = null

    previewServer = await startWebPreviewServer({
      host: "127.0.0.1",
      port: 0,
      apiOrigin: `http://127.0.0.1:${backendPort}`,
    })
    const webOrigin = previewServer.origin

    // Bootstrap two verified users (admin + regular player with private routine)
    let authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: webOrigin,
        AUTH_REGISTRATION_MODE: "open",
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: backendPort },
    )
    authService = createAuthService({ db: database.db, authConfig, mailer, now })
    let app = createApp({ db: database.db, auth: authService, now })

    let b7SeedSeq = 0
    async function seedUser(name, email, password) {
      b7SeedSeq += 1
      const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${b7SeedSeq}`
      const su = await app.request(`${webOrigin}/api/auth/sign-up/username`, {
        method: "POST",
        headers: { Origin: webOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ username, name, email, password }),
      })
      assert.equal(su.status, 200)
      const token = mailer.latestFor(email, "verify-email").token
      assert.equal((await app.request(`${webOrigin}/api/auth/verify-email?token=${encodeURIComponent(token)}`)).status, 200)
      return (await su.json()).user
    }

    const adminEmail = "browser-admin@local.test"
    const adminPass = "BrowserAdmin!123"
    const playerEmail = "browser-player@local.test"
    const playerPass = "BrowserPlayer!123"
    const PRIVATE_TITLE = "绝密私房发球套路_XYZ99"
    const PRIVATE_NOTE = "绝密个人战术备注_ABC88"

    const adminUser = await seedUser("浏览器管理员", adminEmail, adminPass)
    await seedUser("浏览器普通球友", playerEmail, playerPass)

    // Seed 23 additional bulk users + 22 bulk invites so real UI pagination (> 20 page size) is exercised!
    const bulkUserStmt = database.sqlite.prepare(
      `INSERT INTO user (id, name, email, email_verified, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    )
    const baseBulkTs = Date.now() - 500_000
    for (let i = 1; i <= 23; i += 1) {
      const ts = baseBulkTs + i * 10
      bulkUserStmt.run(`browser-bulk-${String(i).padStart(2, "0")}`, `分页测试球友${i}`, `pageuser${i}@local.test`, ts, ts)
    }
    for (let i = 1; i <= 22; i += 1) {
      authService.invites.createInvite({ label: `历史邀请-${i}`, maxUses: 1, expiresInMs: 86_400_000 })
    }

    // Player creates one private routine so totals are non-zero and privacy audit checks DOM
    const pLogin = await app.request(`${webOrigin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { Origin: webOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ email: playerEmail, password: playerPass }),
    })
    const pCookie = (pLogin.headers.getSetCookie?.() ?? [pLogin.headers.get("set-cookie")])
      .filter(Boolean)
      .map((c) => c.split(";")[0])
      .join("; ")
    assert.equal(
      (
        await app.request(`${webOrigin}/api/routines`, {
          method: "POST",
          headers: { Origin: webOrigin, Cookie: pCookie, "Content-Type": "application/json" },
          body: JSON.stringify(makePrivateRoutinePayload(randomUUID(), PRIVATE_TITLE, PRIVATE_NOTE)),
        })
      ).status,
      201,
    )

    // Remount with ONLY adminUser.id configured as admin
    authService.close()
    authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: webOrigin,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: adminUser.id,
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: backendPort },
    )
    authService = createAuthService({ db: database.db, authConfig, mailer, now })
    app = createApp({ db: database.db, auth: authService, now })
    backendServer = await startServer({
      host: "127.0.0.1",
      port: backendPort,
      db: database.db,
      auth: authService,
      app,
      now,
    })

    // Verify /admin HTTP anti-cache & anti-index headers + /admin/ redirect
    const adminHtmlRes = await fetch(`${webOrigin}/admin`)
    assert.equal(adminHtmlRes.status, 200)
    assert.equal(adminHtmlRes.headers.get("cache-control"), "private, no-store, no-cache, must-revalidate")
    assert.equal(adminHtmlRes.headers.get("x-robots-tag"), "noindex, nofollow, noarchive")
    assert.equal(adminHtmlRes.headers.get("x-frame-options"), "DENY")
    assert.equal(adminHtmlRes.headers.get("referrer-policy"), "no-referrer")

    const slashRedirect = await fetch(`${webOrigin}/admin/`, { redirect: "manual" })
    assert.equal(slashRedirect.status, 308)
    assert.equal(slashRedirect.headers.get("location"), "/admin")

    // Launch real headless Chrome at 390x844 narrow mobile viewport!
    chrome = await launchChrome(chromeProfile)
    const { client } = chrome
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })

    // 1. Guest visits /admin -> sees login gate (no dashboard panels, no overflow)
    await client.send("Page.navigate", { url: `${webOrigin}/admin` })
    await waitFor(() => client.eval(`document.body.textContent.includes('管理员登录')`), { label: "guest admin gate" })
    await checkNoHorizontalOverflow(client, "admin-guest-390px")
    assert.equal(
      await client.eval(`document.querySelector('meta[name="robots"]')?.getAttribute('content')`),
      "noindex, nofollow, noarchive",
    )

    // 2. Regular user signs in on /admin -> 403 forbidden screen -> signs out
    await setInputValue(client, 'input[autocomplete="username"]', playerEmail)
    await setInputValue(client, 'input[type="password"]', playerPass)
    await clickButtonByText(client, "下一步：校验管理员身份")
    await waitFor(() => client.eval(`document.body.textContent.includes('无管理员权限（403）')`), {
      label: "regular user 403 gate",
    })
    await checkNoHorizontalOverflow(client, "admin-403-390px")
    await clickButtonByText(client, "退出当前账号")
    await waitFor(() => client.eval(`document.body.textContent.includes('管理员登录')`), { label: "back to login" })

    // 3. Configured admin signs in -> TOTP first-time setup -> confirm 6-digit TOTP -> enters dashboard!
    await setInputValue(client, 'input[autocomplete="username"]', adminEmail)
    await setInputValue(client, 'input[type="password"]', adminPass)
    await clickButtonByText(client, "下一步：校验管理员身份")
    await waitFor(() => client.eval(`document.body.textContent.includes('首次启用管理员 TOTP')`), {
      label: "mfa setup gate",
    })
    await checkNoHorizontalOverflow(client, "admin-mfa-setup-390px")

    await setInputValue(client, 'input[type="password"]', adminPass)
    await clickButtonByText(client, "生成 TOTP 密钥与恢复码")
    await waitFor(() => client.eval(`document.body.textContent.includes('otpauth://totp/')`), {
      label: "otpauth uri shown",
    })
    const otpauthUri = await client.eval(`document.querySelector('.admin-code-box code')?.textContent?.trim() || ''`)
    assert.ok(otpauthUri.startsWith("otpauth://totp/"))

    // Verify TOTP app-switch usability: switching away to authenticator app (visibility hidden -> visible)
    // while same admin remains logged in MUST preserve otpauthUri so setup can complete!
    await client.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    await new Promise((r) => setTimeout(r, 250))
    const preservedOtpauthUri = await client.eval(`document.querySelector('.admin-code-box code')?.textContent?.trim() || ''`)
    assert.equal(preservedOtpauthUri, otpauthUri, "TOTP setup secret must be preserved across authenticator app switch for same admin")

    await setInputValue(client, 'input[inputmode="numeric"]', generateTotpFromUri(otpauthUri, Date.now()))
    await clickButtonByText(client, "确认启用并进入管理台")

    await waitFor(() => client.eval(`document.body.textContent.includes('活跃与注册概况')`), {
      label: "admin dashboard overview",
    })
    await checkNoHorizontalOverflow(client, "admin-overview-390px")

    // Verify truthful backup unknown + privacy redline (ZERO private title/note in DOM!)
    const overviewText = await client.eval(`document.body.textContent`)
    assert.ok(overviewText.includes("未知（未配置/无记录）"), "unconfigured backup must truthfully display unknown")
    assert.equal(overviewText.includes(PRIVATE_TITLE), false, "private routine title must NEVER appear in admin DOM")
    assert.equal(overviewText.includes(PRIVATE_NOTE), false, "private routine note must NEVER appear in admin DOM")

    // 4. Switch to Users tab -> verify zero per-user routine/review counts, pagination to page 2, disable/enable player
    await clickButtonByText(client, "账号启停")
    await waitFor(() => client.eval(`document.body.textContent.includes('浏览器普通球友')`), { label: "users tab" })
    await checkNoHorizontalOverflow(client, "admin-users-390px")
    const usersTabText = await client.eval(`document.body.textContent`)
    assert.equal(usersTabText.includes(playerEmail), false, "raw email must be masked in admin user list")
    assert.equal(usersTabText.includes("套路数："), false, "per-user routineCount must NEVER be displayed in users tab")
    assert.equal(usersTabText.includes("复盘次数："), false, "per-user reviewCount must NEVER be displayed in users tab")
    assert.ok(usersTabText.includes("第 1 / 2 页"), "users pagination must show 2 pages for 25 users")

    // Navigate to page 2 of users and verify older bulk users are reachable, then navigate back to page 1
    await clickButtonByText(client, "下一页")
    await waitFor(() => client.eval(`document.body.textContent.includes('第 2 / 2 页') && document.body.textContent.includes('分页测试球友1')`), {
      label: "users page 2",
    })
    await checkNoHorizontalOverflow(client, "admin-users-page2-390px")
    await clickButtonByText(client, "上一页")
    await waitFor(() => client.eval(`document.body.textContent.includes('第 1 / 2 页') && document.body.textContent.includes('浏览器普通球友')`), {
      label: "users back to page 1",
    })

    await clickButtonByText(client, "停用账号")
    await waitFor(() => client.eval(`document.body.textContent.includes('确认停用并立即撤会话')`), {
      label: "confirm disable box",
    })
    await clickButtonByText(client, "确认停用并立即撤会话")
    await waitFor(() => client.eval(`document.body.textContent.includes('恢复启用')`), { label: "user disabled" })

    const rejectedAfterDisable = await fetch(`${webOrigin}/api/routines`, {
      headers: { Origin: webOrigin, Cookie: pCookie },
    })
    assert.equal(rejectedAfterDisable.status, 401)

    await clickButtonByText(client, "恢复启用")
    await waitFor(() => client.eval(`document.body.textContent.includes('已恢复启用该账号')`), { label: "user re-enabled" })

    // 5. Switch to Invites tab -> create invite -> verify one-time code shown -> disable invite
    await clickButtonByText(client, "邀请码")
    await waitFor(() => client.eval(`document.body.textContent.includes('生成邀请码')`), { label: "invites tab" })
    await checkNoHorizontalOverflow(client, "admin-invites-390px")

    await setInputValue(client, 'input[placeholder*="球馆内测"]', "窄屏实测邀请码")
    await clickButtonByText(client, "生成邀请码")
    await waitFor(() => client.eval(`document.body.textContent.includes('新邀请码（仅展示一次')`), {
      label: "invite created once",
    })
    const createdInviteCode = await client.eval(`document.querySelector('.admin-code-box code')?.textContent?.trim() || ''`)
    assert.equal(createdInviteCode.length, INVITE_RANDOM_LENGTH)
    await checkNoHorizontalOverflow(client, "admin-invite-created-390px")

    // Verify invites pagination (23 total invites -> 2 pages), navigate to page 2 & back
    assert.ok(
      await client.eval(`document.body.textContent.includes('第 1 / 2 页')`),
      "invites pagination must show 2 pages",
    )
    await clickButtonByText(client, "下一页")
    await waitFor(() => client.eval(`document.body.textContent.includes('第 2 / 2 页')`), { label: "invites page 2" })
    await checkNoHorizontalOverflow(client, "admin-invites-page2-390px")
    await clickButtonByText(client, "上一页")
    await waitFor(() => client.eval(`document.body.textContent.includes('第 1 / 2 页') && document.body.textContent.includes('窄屏实测邀请码')`), {
      label: "invites back to page 1",
    })

    await clickButtonByText(client, "立即停用")
    await waitFor(() => client.eval(`document.body.textContent.includes('已立即停用该邀请码')`), {
      label: "invite disabled",
    })

    // 6. Switch to Registration Settings tab -> change mode to closed -> save
    await clickButtonByText(client, "注册开关")
    await waitFor(() => client.eval(`document.body.textContent.includes('全站注册模式')`), { label: "settings tab" })
    await checkNoHorizontalOverflow(client, "admin-settings-390px")
    await client.eval(`document.querySelector('input[name="registration-mode"][value="closed"]').click()`)
    await clickButtonByText(client, "保存并立即生效")
    await waitFor(() => client.eval(`document.body.textContent.includes('已切换为「closed」并实时生效')`), {
      label: "registration mode updated",
    })

    // 7. Also verify desktop 1280x800 layout cleanly
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await clickButtonByText(client, "概览与监控")
    await waitFor(() => client.eval(`document.body.textContent.includes('活跃与注册概况')`), { label: "desktop overview" })
    await checkNoHorizontalOverflow(client, "admin-overview-1280px")

    // 8. Tab-hide IMMEDIATE lock & wipe + cross-tab parent sign-out revalidation!
    // Generate one more invite so a one-time plaintext code is actively visible on screen,
    // then hide the tab -> must IMMEDIATELY lock & wipe plaintext invite + dashboard!
    await clickButtonByText(client, "邀请码")
    await waitFor(() => client.eval(`document.body.textContent.includes('生成邀请码')`), { label: "invites tab 2" })
    await clickButtonByText(client, "生成邀请码")
    await waitFor(() => client.eval(`document.body.textContent.includes('新邀请码（仅展示一次')`), {
      label: "second invite plaintext visible",
    })
    const secondInviteCode = await client.eval(`document.querySelector('.admin-code-box code')?.textContent?.trim() || ''`)
    assert.equal(secondInviteCode.length, INVITE_RANDOM_LENGTH)

    await client.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    await waitFor(() => client.eval(`document.body.textContent.includes('已自动清敏并锁定')`), {
      label: "immediate lock screen on tab hide",
    })
    const lockedDomText = await client.eval(`document.body.textContent`)
    assert.equal(lockedDomText.includes(secondInviteCode), false, "one-time invite plaintext must be wiped immediately on tab hide")
    assert.equal(lockedDomText.includes("窄屏实测邀请码"), false, "dashboard data must be wiped immediately on tab hide")

    // Simulate another tab revoking/signing out the parent session on the server while this tab is hidden,
    // then return to this tab -> must transition directly to login gate with ZERO stale data!
    authService.revokeAllSessions(adminUser.id)
    await client.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    await waitFor(() => client.eval(`document.body.textContent.includes('管理员登录')`), {
      label: "revalidation after cross-tab signout lands on login gate",
    })
    const afterReturnText = await client.eval(`document.body.textContent`)
    assert.equal(afterReturnText.includes(secondInviteCode), false)
    assert.equal(afterReturnText.includes("活跃与注册概况"), false)

    const leakedStorage = await client.eval(`JSON.stringify({ ls: localStorage, ss: sessionStorage })`)
    assert.equal(leakedStorage.includes("窄屏实测邀请码"), false)
    assert.equal(leakedStorage.includes(createdInviteCode), false)
    assert.equal(leakedStorage.includes(secondInviteCode), false)
    assert.equal(leakedStorage.includes(otpauthUri), false)

    // 9. Verify ZERO third-party requests occurred during entire /admin session!
    const requestUrls = client.events
      .filter((e) => e.method === "Network.requestWillBeSent")
      .map((e) => e.params?.request?.url)
      .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
    for (const url of requestUrls) {
      assert.ok(url.startsWith(webOrigin), `Unexpected third-party request on /admin: ${url}`)
    }

    console.log(
      JSON.stringify({
        ok: true,
        viewports: ["390x844", "1280x800"],
        totalSameOriginRequests: requestUrls.length,
        checkedFlows: [
          "admin-anti-cache-noindex-headers",
          "guest-login-gate",
          "regular-user-403-denial",
          "admin-totp-setup-preserved-across-app-switch",
          "overview-metrics-and-unknown-backup",
          "zero-private-content-and-zero-per-user-counts-in-dom",
          "users-and-invites-pagination",
          "user-disable-immediate-revoke-and-enable",
          "invite-create-once-and-disable",
          "registration-mode-live-switch",
          "tab-hide-immediate-lock-and-wipe",
          "cross-tab-logout-revalidation-on-return",
          "zero-horizontal-overflow-390px-and-1280px",
          "zero-third-party-requests",
        ],
      }),
    )
  } finally {
    await chrome?.close().catch(() => {})
    await previewServer?.close().catch(() => {})
    await backendServer?.close().catch(() => {})
    authService?.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await runBrowserAdminWalkthrough()
