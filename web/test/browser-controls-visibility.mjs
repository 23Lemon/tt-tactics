import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]

function findChromeBinary() {
  for (const candidate of CHROME_PATHS) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error("未找到本机 Chrome/Chromium 可执行文件。")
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
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result?.value
  }

  close() {
    this.ws.close()
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(fn, label, timeoutMs = 15_000) {
  const start = Date.now()
  let last = null
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      last = err
    }
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last.message}` : ""}`)
}

async function launchChrome(userDataDir, initialUrl) {
  const chromeBin = findChromeBinary()
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,860",
      initialUrl,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  )

  let stderr = ""
  const debugPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome launch timed out:\n${stderr}`)), 15_000)
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    proc.on("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited prematurely (${code}):\n${stderr}`))
    })
  })

  const targets = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
    const list = await res.json()
    const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
    return page || null
  }, "Chrome DevTools page target")

  const cdp = new CdpClient(targets.webSocketDebuggerUrl)
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("DOM.enable")
  return { proc, cdp }
}

function parseRgb(str) {
  const m = String(str || "").match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i)
  if (!m) return { r: 0, g: 0, b: 0, a: 0 }
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
}

function blend(fg, bg) {
  const a = fg.a
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  }
}

function luminance(c) {
  const chan = [c.r, c.g, c.b].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2]
}

function contrastRatio(c1, c2) {
  const l1 = luminance(c1)
  const l2 = luminance(c2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

async function inspectControl(cdp, selector) {
  return cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    let bg = cs.backgroundColor;
    let p = el.parentElement;
    let effectiveParentBg = "rgb(255, 255, 255)";
    while (p) {
      const pcs = getComputedStyle(p);
      if (pcs.backgroundColor && !/rgba\\(0,\\s*0,\\s*0,\\s*0\\)/.test(pcs.backgroundColor) && pcs.backgroundColor !== "transparent") {
        effectiveParentBg = pcs.backgroundColor;
        break;
      }
      p = p.parentElement;
    }
    return {
      text: (el.textContent || el.value || el.getAttribute("placeholder") || "").trim().slice(0, 40),
      disabled: Boolean(el.disabled),
      hovered: el.matches(":hover"),
      focused: document.activeElement === el,
      color: cs.color,
      backgroundColor: bg,
      parentBg: effectiveParentBg,
      borderTopWidth: parseFloat(cs.borderTopWidth) || 0,
      borderTopStyle: cs.borderTopStyle,
      borderTopColor: cs.borderTopColor,
      opacity: parseFloat(cs.opacity),
      width: rect.width,
      height: rect.height,
      outlineStyle: cs.outlineStyle,
      outlineWidth: parseFloat(cs.outlineWidth) || 0,
    };
  })()`)
}

function assertVisibleControl(info, label, { expectBorder = true, minTextContrast = 4.5, minBorderContrast = 2.8, expectFilledBg = false } = {}) {
  assert.ok(info, `${label}: element must exist`)
  assert.ok(info.width > 0 && info.height >= 36, `${label}: unexpected dimensions ${info.width}x${info.height}`)
  assert.equal(info.hovered, false, `${label}: must be verified in NON-HOVER resting state`)
  assert.equal(info.focused, false, `${label}: must be verified in NON-FOCUS resting state`)
  assert.equal(info.opacity, 1, `${label}: opacity should be 1 (got ${info.opacity})`)

  const parentBg = parseRgb(info.parentBg)
  const rawBg = parseRgb(info.backgroundColor)
  const effectiveBg = rawBg.a > 0 ? blend(rawBg, parentBg) : parentBg
  const fg = blend(parseRgb(info.color), effectiveBg)
  const textContrast = contrastRatio(fg, effectiveBg)
  assert.ok(
    textContrast >= minTextContrast,
    `${label}: text contrast ${textContrast.toFixed(2)} < ${minTextContrast} (color=${info.color}, bg=${info.backgroundColor}, parentBg=${info.parentBg})`,
  )

  if (expectFilledBg) {
    assert.ok(rawBg.a >= 0.95, `${label}: filled primary control must have opaque background (got ${info.backgroundColor})`)
    const bgVsParent = contrastRatio(effectiveBg, parentBg)
    assert.ok(
      bgVsParent >= 1.2,
      `${label}: filled background must be distinct from parent surface (${bgVsParent.toFixed(2)}, bg=${info.backgroundColor}, parent=${info.parentBg})`,
    )
  }

  if (expectBorder) {
    assert.ok(
      info.borderTopWidth >= 1 && info.borderTopStyle !== "none",
      `${label}: expected visible border (got ${info.borderTopWidth}px ${info.borderTopStyle})`,
    )
    const borderRgb = blend(parseRgb(info.borderTopColor), parentBg)
    const borderContrast = contrastRatio(borderRgb, parentBg)
    assert.ok(
      borderContrast >= minBorderContrast,
      `${label}: border contrast ${borderContrast.toFixed(2)} < ${minBorderContrast} (border=${info.borderTopColor}, parent=${info.parentBg})`,
    )
  }
}

async function setColorScheme(cdp, scheme) {
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: scheme }],
  })
}

async function setViewport(cdp, width, height, mobile = false) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  })
}

async function main() {
  const distDir = fileURLToPath(new URL("../dist/", import.meta.url))
  assert.ok(fs.existsSync(path.join(distDir, "index.html")), "Run npm run build:web before running headless visibility check.")

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-controls-vis-"))
  const chromeDir = path.join(tmpDir, "chrome-profile")
  fs.mkdirSync(chromeDir, { recursive: true })

  const database = openDatabase({ dbPath: path.join(tmpDir, "app.sqlite") })
  const secret = randomBytes(32).toString("hex")
  const mailer = createLocalMockMailer()
  const adminEmail = "admin-vis@example.test"
  const adminPass = "AdminVisPass!2026"
  const playerEmail = "player-vis@example.test"
  const playerPass = "PlayerVisPass!2026"

  const preview = await startWebPreviewServer({ host: "127.0.0.1", port: 0, distDir })
  const origin = `http://127.0.0.1:${preview.port}`

  let backend = null
  let browser = null

  try {
    // 1. Seed a verified admin user + invite + verified normal user directly through real auth service
    const seedConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: origin,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: "",
      },
      { host: "127.0.0.1", port: 0 },
    )
    const seedAuth = createAuthService({ db: database.db, authConfig: seedConfig, mailer })
    const seedApp = createApp({ db: database.db, auth: seedAuth })
    const seedInv = seedAuth.invites.createInvite({ maxUses: 5, expiresInMs: 3_600_000, label: "vis-seed" })

    let visSeedSeq = 0
    async function seedSignUp(name, email, password) {
      visSeedSeq += 1
      const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${visSeedSeq}`
      const res = await seedApp.fetch(
        new Request(`${origin}/api/auth/sign-up/username`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ username, name, email, password, inviteCode: seedInv.code }),
        }),
      )
      assert.equal(res.status, 200)
      const data = await res.json()
      const verifyMsg = mailer.latestFor(email, "verify-email")
      assert.ok(verifyMsg?.url, "Expected mock verification URL")
      const verifyUrl = new URL(verifyMsg.url)
      const vRes = await seedApp.fetch(new Request(`${origin}${verifyUrl.pathname}${verifyUrl.search}`))
      assert.ok(vRes.status >= 200 && vRes.status < 400)
      return data.user
    }

    const adminUser = await seedSignUp("测试管理员", adminEmail, adminPass)
    await seedSignUp("测试球友", playerEmail, playerPass)

    // Start real backend with adminUser configured as admin
    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: origin,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: adminUser.id,
      },
      { host: "127.0.0.1", port: 0 },
    )
    const authService = createAuthService({ db: database.db, authConfig, mailer })
    const app = createApp({ db: database.db, auth: authService })
    backend = await startServer({ host: "127.0.0.1", port: 0, app })

    // Rebind preview proxy target to the live backend
    await preview.close()
    const livePreview = await startWebPreviewServer({
      host: "127.0.0.1",
      port: preview.port,
      distDir,
      apiOrigin: `http://127.0.0.1:${backend.port}`,
    })

    try {
      browser = await launchChrome(chromeDir, `${origin}/admin`)
      const { cdp } = browser

      // ============================
      // SCENARIO 1: Desktop /admin login gate (light & dark, resting non-hover/non-focus)
      // ============================
      await setViewport(cdp, 1280, 860, false)
      await waitFor(
        () => cdp.eval(`Boolean(document.querySelector('.admin-gate-card button[type="submit"]'))`),
        "/admin login gate",
      )
      await cdp.eval(`document.activeElement?.blur?.()`)

      for (const scheme of ["light", "dark"]) {
        await setColorScheme(cdp, scheme)
        await sleep(80)
        const submitBtn = await inspectControl(cdp, '.admin-gate-card button[type="submit"]')
        const backBtn = await inspectControl(cdp, ".admin-gate-card a.rally-button")
        const emailInput = await inspectControl(cdp, '.admin-gate-card input[autocomplete="username"]')
        const passInput = await inspectControl(cdp, '.admin-gate-card input[type="password"]')

        assertVisibleControl(submitBtn, `desktop /admin login primary (${scheme})`, { expectFilledBg: true, minTextContrast: 7.0 })
        assertVisibleControl(backBtn, `desktop /admin login back (${scheme})`, { minTextContrast: 7.0 })
        assertVisibleControl(emailInput, `desktop /admin login email input (${scheme})`, { minTextContrast: 7.0 })
        assertVisibleControl(passInput, `desktop /admin login password input (${scheme})`, { minTextContrast: 7.0 })
      }
      await setColorScheme(cdp, "light")

      // Sign in as admin to reach first-time TOTP binding gate
      await cdp.eval(`(() => {
        const setVal = (el, v) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setVal(document.querySelector('.admin-gate-card input[autocomplete="username"]'), ${JSON.stringify(adminEmail)});
        setVal(document.querySelector('.admin-gate-card input[type="password"]'), ${JSON.stringify(adminPass)});
        document.querySelector('.admin-gate-card button[type="submit"]').click();
      })()`)

      // ============================
      // SCENARIO 2: Desktop /admin first-time TOTP binding gate (password box + primary button)
      // ============================
      await waitFor(
        () => cdp.eval(`(document.querySelector('.admin-gate-card h1')?.textContent || '').includes('绑定动态验证器')`),
        "/admin TOTP setup gate",
      )
      await cdp.eval(`document.activeElement?.blur?.()`)

      for (const scheme of ["light", "dark"]) {
        await setColorScheme(cdp, scheme)
        await sleep(80)
        const setupPassInput = await inspectControl(cdp, '.admin-gate-card input[type="password"]')
        const setupSubmitBtn = await inspectControl(cdp, '.admin-gate-card button[type="submit"]')
        assertVisibleControl(setupPassInput, `desktop /admin TOTP password input (${scheme})`, { minTextContrast: 7.0 })
        assertVisibleControl(setupSubmitBtn, `desktop /admin TOTP generate primary button (${scheme})`, { expectFilledBg: true, minTextContrast: 7.0 })
      }
      await setColorScheme(cdp, "light")

      // Submit password to reveal otpauth + step 2 TOTP confirm controls
      await cdp.eval(`(() => {
        const el = document.querySelector('.admin-gate-card input[type="password"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(adminPass)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('.admin-gate-card button[type="submit"]').click();
      })()`)

      await waitFor(
        () => cdp.eval(`Boolean(document.querySelector('.admin-code-box code'))`),
        "/admin TOTP setup step 2",
      )
      await cdp.eval(`document.activeElement?.blur?.()`)
      const totpInput = await inspectControl(cdp, '.admin-gate-card input[inputmode="numeric"]')
      const confirmBtn = await inspectControl(cdp, '.admin-gate-card button[type="submit"]')
      const cancelBtn = await inspectControl(cdp, '.admin-gate-card button[type="button"].rally-button')
      assertVisibleControl(totpInput, "desktop /admin TOTP code input", { minTextContrast: 7.0 })
      assertVisibleControl(confirmBtn, "desktop /admin TOTP confirm primary button", { expectFilledBg: true, minTextContrast: 7.0 })
      assertVisibleControl(cancelBtn, "desktop /admin TOTP cancel button", { minTextContrast: 7.0 })

      // Complete TOTP confirmation to enter dashboard & check danger button cascade
      const otpauthUri = await cdp.eval(`document.querySelector('.admin-code-box code').textContent.trim()`)
      const code = generateTotpFromUri(otpauthUri)
      await cdp.eval(`(() => {
        const el = document.querySelector('.admin-gate-card input[inputmode="numeric"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(code)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('.admin-gate-card button[type="submit"]').click();
      })()`)

      await waitFor(
        () => cdp.eval(`Boolean(document.querySelector('.admin-nav-tabs'))`),
        "/admin authenticated dashboard",
      )
      // Open Invites tab and verify primary button + danger button (web-danger-btn NOT overridden by .rally-button!)
      await cdp.eval(`Array.from(document.querySelectorAll('.admin-nav-tabs button')).find(b => b.textContent.includes('邀请码')).click()`)
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('.rally-button.web-danger-btn'))`), "admin invites danger button")
      await cdp.eval(`document.activeElement?.blur?.()`)
      const dangerBtn = await inspectControl(cdp, ".rally-button.web-danger-btn")
      assertVisibleControl(dangerBtn, "desktop /admin invite danger button", { minTextContrast: 4.5 })
      // Verify danger button actually got red danger text, NOT overwritten dark green/ink!
      const dangerRgb = parseRgb(dangerBtn.color)
      assert.ok(dangerRgb.r > 130 && dangerRgb.r > dangerRgb.g + 50, `Expected danger red ink, got ${dangerBtn.color}`)

      // ============================
      // SCENARIO 3: Mobile narrow (390x844) invite registration modal (light & dark, non-hover/non-focus)
      // ============================
      // Clear cookies so we start as guest on /
      await cdp.send("Network.clearBrowserCookies")
      await setViewport(cdp, 390, 844, true)
      await cdp.send("Page.navigate", { url: `${origin}/` })
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('.web-account-button'))`), "mobile / account button")

      await cdp.eval(`document.querySelector('.web-account-button').click()`)
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.modal .web-tabs'))`), "mobile account modal")
      await cdp.eval(`Array.from(document.querySelectorAll('dialog.modal .web-tabs button')).find(b => b.textContent.includes('注册')).click()`)
      await waitFor(() => cdp.eval(`document.querySelectorAll('dialog.modal .web-field input').length === 5`), "mobile invite register inputs")
      await cdp.eval(`document.activeElement?.blur?.()`)

      for (const scheme of ["light", "dark"]) {
        await setColorScheme(cdp, scheme)
        await sleep(80)
        for (let idx = 1; idx <= 5; idx += 1) {
          const inp = await inspectControl(cdp, `dialog.modal .web-form .web-field:nth-of-type(${idx}) input`)
          assertVisibleControl(inp, `mobile invite register input #${idx} (${scheme})`, { minTextContrast: 7.0 })
        }
        const regCancel = await inspectControl(cdp, 'dialog.modal .web-actions button[type="button"]')
        const regSubmitDisabled = await inspectControl(cdp, 'dialog.modal .web-actions button[type="submit"]')
        assertVisibleControl(regCancel, `mobile invite register cancel (${scheme})`, { minTextContrast: 7.0 })
        assert.equal(regSubmitDisabled.disabled, true, "submit button should start disabled before filling")
        assertVisibleControl(regSubmitDisabled, `mobile invite register disabled primary (${scheme})`, { expectFilledBg: true, minTextContrast: 4.5 })
      }
      await setColorScheme(cdp, "light")

      // Fill required fields -> submit button becomes enabled -> verify high-contrast filled green button!
      await cdp.eval(`(() => {
        const inputs = document.querySelectorAll('dialog.modal .web-form .web-field input');
        const setVal = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setVal(inputs[0], "测试小球友");
        setVal(inputs[1], "StrongPass!2026");
        setVal(inputs[2], "StrongPass!2026");
        setVal(inputs[3], ${JSON.stringify(seedInv.code)});
        setVal(inputs[4], "new-vis@example.test");
        document.activeElement?.blur?.();
      })()`)
      await sleep(240)
      const regSubmitEnabled = await inspectControl(cdp, 'dialog.modal .web-actions button[type="submit"]')
      assert.equal(regSubmitEnabled.disabled, false, "submit button should now be enabled")
      assertVisibleControl(regSubmitEnabled, "mobile invite register enabled primary", { expectFilledBg: true, minTextContrast: 7.0 })

      // ============================
      // SCENARIO 4: Mobile narrow (390x844) signed-in logout confirmation modal (primary button + option borders)
      // ============================
      await cdp.eval(`Array.from(document.querySelectorAll('dialog.modal .web-tabs button')).find(b => b.textContent.trim() === '登录').click()`)
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.modal input[autocomplete="username"]'))`), "mobile login tab")
      await cdp.eval(`(() => {
        const setVal = (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        setVal(document.querySelector('dialog.modal input[autocomplete="username"]'), ${JSON.stringify(playerEmail)});
        setVal(document.querySelector('dialog.modal input[autocomplete="current-password"]'), ${JSON.stringify(playerPass)});
        document.querySelector('dialog.modal button[type="submit"]').click();
      })()`)

      await waitFor(
        () => cdp.eval(`document.querySelector('.web-account-button')?.getAttribute('data-signed-in') === 'true'`),
        "mobile signed-in state",
      )
      // Open Account Modal -> Click Logout -> Opens Logout Confirm Modal
      await cdp.eval(`document.querySelector('.web-account-button').click()`)
      await waitFor(
        () => cdp.eval(`Array.from(document.querySelectorAll('dialog.modal button')).some(b => b.textContent.includes('退出登录'))`),
        "signed-in account modal",
      )
      await cdp.eval(`Array.from(document.querySelectorAll('dialog.modal button')).find(b => b.textContent.includes('退出登录')).click()`)
      await waitFor(
        () => cdp.eval(`document.querySelectorAll('dialog.modal .web-migration-option').length === 3`),
        "logout confirmation modal options",
      )
      await cdp.eval(`document.activeElement?.blur?.()`)

      for (const scheme of ["light", "dark"]) {
        await setColorScheme(cdp, scheme)
        await sleep(80)
        for (let idx = 1; idx <= 3; idx += 1) {
          const opt = await inspectControl(cdp, `dialog.modal .web-migration-option:nth-of-type(${idx})`)
          assertVisibleControl(opt, `mobile logout option #${idx} (${scheme})`, { minTextContrast: 7.0 })
        }
        const logoutCancel = await inspectControl(cdp, 'dialog.modal .web-actions button[type="button"]')
        const logoutPrimary = await inspectControl(cdp, 'dialog.modal .web-actions button[type="submit"]')
        assertVisibleControl(logoutCancel, `mobile logout cancel (${scheme})`, { minTextContrast: 7.0 })
        assertVisibleControl(logoutPrimary, `mobile logout primary (${scheme})`, { expectFilledBg: true, minTextContrast: 7.0 })
      }

      // Keyboard focus check on logout primary button via Tab/focus
      await setColorScheme(cdp, "light")
      await cdp.eval(`document.querySelector('dialog.modal .web-actions button[type="submit"]').focus()`)
      const focusInfo = await cdp.eval(`(() => {
        const el = document.querySelector('dialog.modal .web-actions button[type="submit"]');
        const cs = getComputedStyle(el);
        return { focused: document.activeElement === el, outlineWidth: parseFloat(cs.outlineWidth) || 0, outlineStyle: cs.outlineStyle };
      })()`)
      assert.equal(focusInfo.focused, true)

      // Check narrow-screen zero horizontal overflow on modal & page
      const overflowCheck = await cdp.eval(`(() => ({
        docScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        modalWidth: document.querySelector('dialog.modal').getBoundingClientRect().width,
      }))()`)
      assert.ok(
        overflowCheck.docScrollWidth <= overflowCheck.viewportWidth + 1,
        `Unexpected horizontal overflow: scrollWidth=${overflowCheck.docScrollWidth} > viewport=${overflowCheck.viewportWidth}`,
      )
      assert.ok(overflowCheck.modalWidth <= overflowCheck.viewportWidth, `Modal wider than viewport: ${overflowCheck.modalWidth}`)

      console.log("PASS: Real headless Chrome verified non-hover/non-focus visibility, borders, and contrast in day & night modes across desktop /admin login, TOTP binding, admin danger button, mobile invite register (disabled+enabled), and mobile logout confirmation.")
    } finally {
      if (browser) {
        browser.cdp.close()
        const exited = new Promise((resolve) => browser.proc.once("exit", resolve))
        browser.proc.kill("SIGTERM")
        await Promise.race([exited, sleep(3000)])
      }
      await livePreview.close()
    }
  } finally {
    if (backend) await backend.close()
    database.close()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Ignore transient temp cleanup lock
    }
  }
}

await main()
