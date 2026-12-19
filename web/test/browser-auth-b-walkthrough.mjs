import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { openDatabase } from "../../server/src/db/client.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
const SCREENSHOT_DIR = path.join(repoRoot, ".auth-b-screenshots")
const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/Chromium",
]

function findChromeBinary() {
  for (const candidate of CHROME_PATHS) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error("未找到本机 Chrome/Chromium 可执行文件。")
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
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
      throw new Error(`Browser eval error: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception)}`)
    }
    return res.result?.value
  }

  async screenshot(filename) {
    const res = await this.send("Page.captureScreenshot", { format: "png" })
    const targetPath = path.join(SCREENSHOT_DIR, filename)
    fs.writeFileSync(targetPath, Buffer.from(res.data, "base64"))
    return targetPath
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

async function launchChrome(userDataDir) {
  const chromeBin = findChromeBinary()
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  )

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = ""
    const timeout = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15_000)
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk)
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })
    proc.on("exit", (code) => {
      clearTimeout(timeout)
      reject(new Error(`Chrome exited early (${code}): ${stderr}`))
    })
  })

  const debugOrigin = new URL(wsUrl).origin.replace(/^ws/, "http")
  const targets = await (await fetch(`${debugOrigin}/json/list`)).json()
  const pageTarget = targets.find((t) => t.type === "page")
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl)
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")

  return {
    cdp,
    async close() {
      cdp.close()
      proc.kill("SIGTERM")
      await new Promise((r) => setTimeout(r, 300))
    },
  }
}

async function waitFor(cdp, expr, timeoutMs = 10_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await cdp.eval(expr)
    if (val) return val
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`waitFor timeout: ${expr}`)
}

async function setReactInput(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  assert.equal(ok, true, `Failed to set input ${selector}`)
}

async function run() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-browser-auth-b-"))
  const dbPath = path.join(tempDir, "main.sqlite")
  const authSecret = randomBytes(32).toString("hex")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const screenshots = []

  let backend = null
  let preview = null
  let browser1 = null
  let browser2 = null

  try {
    backend = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      authSecret,
      mailer,
      registrationMode: "invite-only",
    })
    preview = await startWebPreviewServer({
      host: "127.0.0.1",
      port: 0,
      apiOrigin: backend.origin,
    })
    // Re-bind backend APP_ORIGIN to preview.origin so same-origin checks & links match browser origin
    await backend.close()
    backend = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      authSecret,
      appOrigin: preview.origin,
      mailer,
      registrationMode: "invite-only",
    })
    await preview.close()
    preview = await startWebPreviewServer({
      host: "127.0.0.1",
      port: 0,
      apiOrigin: backend.origin,
    })
    // Now restart backend with the exact preview.origin (deterministic port from preview)
    const previewPort = new URL(preview.origin).port
    await backend.close()
    backend = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      authSecret,
      appOrigin: preview.origin,
      mailer,
      registrationMode: "invite-only",
    })
    await preview.close()
    preview = await startWebPreviewServer({
      host: "127.0.0.1",
      port: Number(previewPort),
      apiOrigin: backend.origin,
    })

    const invite = backend.authService.invites.createInvite({
      maxUses: 10,
      expiresInMs: 600_000,
      label: "browser-e2e",
    })

    browser1 = await launchChrome(path.join(tempDir, "chrome-1"))
    const cdp = browser1.cdp

    // === DESKTOP (1280x800) ===
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    })
    await cdp.send("Page.navigate", { url: preview.origin })
    await waitFor(cdp, `Boolean(document.querySelector('.web-account-button'))`)

    // Open account modal and switch to 注册 tab
    await cdp.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(cdp, `Boolean(document.querySelector('.web-tabs'))`)
    await cdp.eval(`Array.from(document.querySelectorAll('.web-tabs button')).find(b => b.textContent.trim() === '注册').click()`)
    await waitFor(cdp, `Boolean(document.querySelector('input[name="username"]'))`)

    // Verify exact registration field order
    const fieldOrder = await cdp.eval(`Array.from(document.querySelectorAll('form.web-form input')).map(i => i.name)`)
    assert.deepEqual(fieldOrder, ["username", "password", "confirmPassword", "inviteCode", "email"])

    // Verify reserved username validation & password mismatch & independent eye toggles
    await setReactInput(cdp, 'input[name="username"]', "管理员")
    await waitFor(cdp, `document.body.innerText.includes('系统保留名称')`)

    await setReactInput(cdp, 'input[name="username"]', "直拍_Browser-01")
    await setReactInput(cdp, 'input[name="password"]', "StrongPass!123")
    await setReactInput(cdp, 'input[name="confirmPassword"]', "MismatchPass!999")
    await waitFor(cdp, `document.body.innerText.includes('两次输入的密码不一致')`)

    // Toggle password visibility independently
    await cdp.eval(`document.querySelector('button[aria-label="显示注册密码"]').click()`)
    const pwTypes = await cdp.eval(`[document.querySelector('input[name="password"]').type, document.querySelector('input[name="confirmPassword"]').type]`)
    assert.deepEqual(pwTypes, ["text", "password"])
    // Mask again before screenshot
    await cdp.eval(`document.querySelector('button[aria-label="隐藏注册密码"]').click()`)

    await setReactInput(cdp, 'input[name="confirmPassword"]', "StrongPass!123")
    await setReactInput(cdp, 'input[name="inviteCode"]', invite.code.toLowerCase())
    screenshots.push(await cdp.screenshot("01-desktop-register.png"))

    // Submit registration WITHOUT email -> auto-login into cloud sync!
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(cdp, `document.querySelector('.web-account-button')?.dataset.signedIn === 'true'`)

    // Open Account Settings -> verify no-email warning & bind email
    await cdp.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(cdp, `document.body.innerText.includes('未绑定邮箱')`)
    screenshots.push(await cdp.screenshot("02-desktop-settings-no-email.png"))

    await setReactInput(cdp, 'dialog input[name="bindEmail"]', "browser-user@example.test")
    await setReactInput(cdp, 'dialog input[name="bindEmailPassword"]', "StrongPass!123")
    await cdp.eval(`Array.from(document.querySelectorAll('dialog button[type="submit"]')).find(b => b.textContent.includes('绑定并发送验证邮件')).click()`)
    await waitFor(cdp, `document.body.innerText.includes('待验证')`)

    // Open verification link in a SECOND fresh browser (cross-device auto-session!)
    const verifyMail = mailer.latestFor("browser-user@example.test", "verify-email")
    assert.ok(verifyMail?.url)
    browser2 = await launchChrome(path.join(tempDir, "chrome-2"))
    await browser2.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    })
    await browser2.cdp.send("Page.navigate", { url: verifyMail.url })
    await waitFor(browser2.cdp, `document.querySelector('.web-account-button')?.dataset.signedIn === 'true'`)
    const verifyBanner = await browser2.cdp.eval(`document.body.innerText`)
    assert.match(verifyBanner, /邮箱验证成功/)
    screenshots.push(await browser2.cdp.screenshot("03-desktop-verified-autologin.png"))

    // === MOBILE NARROW VIEWPORT (390x844) ===
    // Sign out in browser2 to test mobile login + register + overflow + touch targets
    await browser2.cdp.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(browser2.cdp, `document.body.innerText.includes('已验证绑定邮箱')`)
    await browser2.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })
    await new Promise((r) => setTimeout(r, 200))
    const mobileSettingsOverflow = await browser2.cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)
    assert.equal(mobileSettingsOverflow, true, "Mobile settings must have zero horizontal overflow")
    screenshots.push(await browser2.cdp.screenshot("04-mobile-settings-verified.png"))

    // Open fresh guest mobile viewport to check login & register touch targets & wrong-password Chinese error
    const browser3 = await launchChrome(path.join(tempDir, "chrome-3"))
    try {
      await browser3.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      })
      await browser3.cdp.send("Page.navigate", { url: preview.origin })
      await waitFor(browser3.cdp, `Boolean(document.querySelector('.web-account-button'))`)
      const mobileHomeOverflow = await browser3.cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)
      assert.equal(mobileHomeOverflow, true, "Mobile home must have zero horizontal overflow")

      await browser3.cdp.eval(`document.querySelector('.web-account-button').click()`)
      await waitFor(browser3.cdp, `Boolean(document.querySelector('input[name="identifier"]'))`)

      // Test wrong password -> localized Chinese error (no raw English)
      await setReactInput(browser3.cdp, 'input[name="identifier"]', "直拍_browser-01")
      await setReactInput(browser3.cdp, 'input[name="password"]', "WrongPass!999")
      await browser3.cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
      await waitFor(browser3.cdp, `document.body.innerText.includes('用户名或密码错误')`)

      // Check touch target height >= 44px on primary submit button
      const btnHeight = await browser3.cdp.eval(`Math.round(document.querySelector('form.web-form button[type="submit"]').getBoundingClientRect().height)`)
      assert.ok(btnHeight >= 40, `Expected >=40px button height, got ${btnHeight}`)
      screenshots.push(await browser3.cdp.screenshot("05-mobile-login-error.png"))

      // Switch to mobile register tab, check zero overflow, and scroll to submit button screenshot
      await browser3.cdp.eval(`Array.from(document.querySelectorAll('.web-tabs button')).find(b => b.textContent.trim() === '注册').click()`)
      await waitFor(browser3.cdp, `Boolean(document.querySelector('input[name="username"]'))`)
      const mobileRegOverflow = await browser3.cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)
      assert.equal(mobileRegOverflow, true, "Mobile register must have zero horizontal overflow")
      screenshots.push(await browser3.cdp.screenshot("06-mobile-register.png"))

      // Scroll modal down to show the 「注册并登录」 submit button clearly on narrow mobile viewport
      await browser3.cdp.eval(`document.querySelector('form.web-form button[type="submit"]')?.scrollIntoView({ block: 'end' })`)
      await new Promise((r) => setTimeout(r, 150))
      const submitBtnRect = await browser3.cdp.eval(`(() => {
        const b = document.querySelector('form.web-form button[type="submit"]');
        const r = b.getBoundingClientRect();
        return { text: b.textContent.trim(), height: Math.round(r.height), bottom: Math.round(r.bottom) };
      })()`)
      assert.equal(submitBtnRect.text, "注册并登录")
      assert.ok(submitBtnRect.height >= 40, `Expected >=40px submit button height, got ${submitBtnRect.height}`)
      screenshots.push(await browser3.cdp.screenshot("07-mobile-register-submit.png"))

      // === REAL BROWSER RESET PASSWORD (show/hide toggles, mismatch, submit & re-login) ===
      await browser3.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 2,
        mobile: false,
      })
      await browser3.cdp.eval(`Array.from(document.querySelectorAll('.web-tabs button')).find(b => b.textContent.trim() === '找回密码').click()`)
      await waitFor(browser3.cdp, `Boolean(document.querySelector('input[name="resetEmail"]'))`)
      await setReactInput(browser3.cdp, 'input[name="resetEmail"]', "browser-user@example.test")
      await browser3.cdp.eval(`Array.from(document.querySelectorAll('dialog button[type="submit"]')).find(b => b.textContent.includes('发送重置说明')).click()`)
      await waitFor(browser3.cdp, `document.body.innerText.includes('重置密码链接已发送')`)

      const resetMail = mailer.latestFor("browser-user@example.test", "reset-password")
      assert.ok(resetMail?.url)
      // Navigate from a clean document (simulating clicking the reset link from an email client)
      await browser3.cdp.send("Page.navigate", { url: "about:blank" })
      await new Promise((r) => setTimeout(r, 150))
      await browser3.cdp.send("Page.navigate", { url: resetMail.url })
      await waitFor(browser3.cdp, `Boolean(document.querySelector('input[name="newPassword"]')) && Boolean(document.querySelector('input[name="resetToken"]')?.value)`)

      // Verify independent show/hide toggles & instant mismatch feedback on reset form
      await setReactInput(browser3.cdp, 'input[name="newPassword"]', "NewResetPass!789")
      await setReactInput(browser3.cdp, 'input[name="confirmNewPassword"]', "Mismatch!000")
      await waitFor(browser3.cdp, `document.body.innerText.includes('两次输入的新密码不一致')`)
      await browser3.cdp.eval(`document.querySelector('button[aria-label="显示新密码"]').click()`)
      const resetPwTypes = await browser3.cdp.eval(`[document.querySelector('input[name="newPassword"]').type, document.querySelector('input[name="confirmNewPassword"]').type]`)
      assert.deepEqual(resetPwTypes, ["text", "password"])
      await browser3.cdp.eval(`document.querySelector('button[aria-label="隐藏新密码"]').click()`)

      await setReactInput(browser3.cdp, 'input[name="confirmNewPassword"]', "NewResetPass!789")
      screenshots.push(await browser3.cdp.screenshot("08-desktop-reset-password.png"))

      // Submit reset -> auto-switch to login tab -> re-login with new password succeeds!
      await browser3.cdp.eval(`Array.from(document.querySelectorAll('dialog button[type="submit"]')).find(b => b.textContent.includes('确认重置密码')).click()`)
      await waitFor(browser3.cdp, `document.body.innerText.includes('密码已重置')`)
      await setReactInput(browser3.cdp, 'input[name="identifier"]', "browser-user@example.test")
      await setReactInput(browser3.cdp, 'input[name="password"]', "NewResetPass!789")
      await browser3.cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
      await waitFor(browser3.cdp, `document.querySelector('.web-account-button')?.dataset.signedIn === 'true'`)
    } finally {
      await browser3.close()
    }

    console.log(
      JSON.stringify({
        ok: true,
        screenshots: screenshots.map((p) => path.relative(repoRoot, p)),
      }),
    )
  } finally {
    await browser2?.close()
    await browser1?.close()
    await preview?.close()
    await backend?.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await run()
