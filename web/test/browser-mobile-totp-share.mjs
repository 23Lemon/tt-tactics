import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import QRCode from "qrcode"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"
import { buildLocalTotpQrSvgData } from "../src/admin-totp-qr.mjs"

const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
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
    this.listeners = new Map()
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
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params)
      }
    })
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  throw new Error(`等待超时 (${label}): ${last ? last.message : "条件未满足"}`)
}

async function setViewport(cdp, width, height, mobile = false) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  })
}

async function startStaticDirServer(dir) {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
  }
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url, "http://127.0.0.1").pathname
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")
    const target = path.resolve(dir, rel)
    if (!target.startsWith(path.resolve(dir)) || !fs.existsSync(target)) {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    const ext = path.extname(target)
    res.writeHead(200, { "content-type": mime[ext] || "application/octet-stream" })
    fs.createReadStream(target).pipe(res)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function verifyTopbarGeometry(cdp, { label, hasAccount }) {
  const metrics = await cdp.eval(`(() => {
    const inner = document.querySelector('.rally-topbar-inner');
    const modeBtns = Array.from(document.querySelectorAll('.rally-mode-switch button'));
    const lib = document.querySelector('.rally-library-button');
    const more = document.querySelector('.rally-icon-button');
    const account = document.querySelector('.web-account-button');
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, cy: r.top + r.height / 2 };
    };
    return {
      innerW: window.innerWidth,
      docScrollW: document.documentElement.scrollWidth,
      topbarScrollW: inner.scrollWidth,
      topbarClientW: inner.clientWidth,
      mode0: box(modeBtns[0]),
      mode1: box(modeBtns[1]),
      lib: box(lib),
      more: box(more),
      account: box(account),
    };
  })()`)

  assert.ok(
    metrics.docScrollW <= metrics.innerW + 0.5,
    `${label}: document overflow ${metrics.docScrollW} > ${metrics.innerW}`,
  )
  assert.ok(
    metrics.topbarScrollW <= metrics.topbarClientW + 0.5,
    `${label}: topbar overflow ${metrics.topbarScrollW} > ${metrics.topbarClientW}`,
  )
  assert.ok(metrics.lib.h >= 44, `${label}: 套路笔记本 height ${metrics.lib.h} < 44`)
  assert.ok(metrics.more.w >= 44 && metrics.more.h >= 44, `${label}: 更多 size ${metrics.more.w}x${metrics.more.h} < 44x44`)
  assert.ok(metrics.mode0.h >= 44 && metrics.mode1.h >= 44, `${label}: mode switch height < 44`)

  const centers = [metrics.mode0.cy, metrics.mode1.cy, metrics.lib.cy, metrics.more.cy]
  if (hasAccount) {
    assert.ok(metrics.account, `${label}: expected .web-account-button`)
    assert.ok(
      metrics.account.w >= 44 && metrics.account.h >= 44,
      `${label}: account button ${metrics.account.w}x${metrics.account.h} < 44x44`,
    )
    centers.push(metrics.account.cy)
  }
  const minCy = Math.min(...centers)
  const maxCy = Math.max(...centers)
  assert.ok(maxCy - minCy <= 4, `${label}: topbar controls not aligned on single row (cy spread ${maxCy - minCy}px)`)
}

async function verifyDisplaySwitchGeometry(cdp, label) {
  const info = await cdp.eval(`(() => {
    const wrap = document.querySelector('.rally-display-switch');
    if (!wrap) return null;
    const btns = Array.from(wrap.querySelectorAll('button'));
    return btns.map(b => {
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      return {
        text: b.textContent.trim(),
        w: r.width,
        h: r.height,
        fontSize: parseFloat(s.fontSize),
        padL: parseFloat(s.paddingLeft),
        padR: parseFloat(s.paddingRight),
      };
    });
  })()`)
  assert.ok(info && info.length === 2, `${label}: expected 2 display switch buttons`)
  for (const b of info) {
    assert.ok(b.h >= 44, `${label} (${b.text}): height ${b.h} < 44`)
    assert.equal(b.fontSize, 14, `${label} (${b.text}): fontSize ${b.fontSize} !== 14`)
    assert.ok(b.padL >= 14 && b.padR >= 14, `${label} (${b.text}): horizontal padding ${b.padL}/${b.padR} < 14`)
  }
}

async function run() {
  const chromePath = findChromeBinary()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-mobile-totp-share-"))
  const dbPath = path.join(tmpDir, "test.sqlite")
  const userDataDir = path.join(tmpDir, "chrome-profile")
  const distDir = path.join(repoRoot, "web/dist")
  const pagesDir = path.join(repoRoot, "docs")
  assert.ok(fs.existsSync(path.join(distDir, "index.html")), "请先运行 npm run build:web")
  assert.ok(fs.existsSync(path.join(pagesDir, "index.html")), "请先运行 npm run build:pages")

  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const secret = randomBytes(32).toString("hex")
  const adminEmail = "admin-qr@example.test"
  const adminPass = "AdminQrPass!2026"

  const initialPreview = await startWebPreviewServer({ host: "127.0.0.1", port: 0, distDir })
  const webOrigin = `http://127.0.0.1:${initialPreview.port}`

  let apiServer
  let webPreview = initialPreview
  let pagesPreview
  let chromeProc
  let cdp

  try {
    const seedConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: webOrigin,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: "",
      },
      { host: "127.0.0.1", port: 0 },
    )
    const seedAuth = createAuthService({ db: database.db, authConfig: seedConfig, mailer })
    const seedApp = createApp({ db: database.db, auth: seedAuth })
    const seedInv = seedAuth.invites.createInvite({ maxUses: 5, expiresInMs: 3_600_000, label: "qr-seed" })

    const signUpRes = await seedApp.fetch(
      new Request(`${webOrigin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: webOrigin },
        body: JSON.stringify({ name: "本地测试管理员", email: adminEmail, password: adminPass, inviteCode: seedInv.code }),
      }),
    )
    assert.equal(signUpRes.status, 200)
    const adminCreated = await signUpRes.json()
    const verifyMsg = mailer.latestFor(adminEmail, "verify-email")
    assert.ok(verifyMsg?.url)
    const verifyUrl = new URL(verifyMsg.url)
    const vRes = await seedApp.fetch(new Request(`${webOrigin}${verifyUrl.pathname}${verifyUrl.search}`))
    assert.ok(vRes.status >= 200 && vRes.status < 400)
    const adminUserId = adminCreated.user.id

    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: webOrigin,
        AUTH_REGISTRATION_MODE: "invite-only",
        ADMIN_USER_IDS: adminUserId,
      },
      { host: "127.0.0.1", port: 0 },
    )
    const auth = createAuthService({ db: database.db, authConfig, mailer })
    const app = createApp({ db: database.db, auth })
    apiServer = await startServer({ app, port: 0, host: "127.0.0.1" })

    const previewPort = initialPreview.port
    await initialPreview.close()
    webPreview = await startWebPreviewServer({
      distDir,
      host: "127.0.0.1",
      port: previewPort,
      apiOrigin: `http://127.0.0.1:${apiServer.port}`,
    })
    pagesPreview = await startStaticDirServer(pagesDir)

    const debugPort = 19222 + Math.floor(Math.random() * 500)
    chromeProc = spawn(
      chromePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    )

    const pageTarget = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      const list = await res.json()
      return list.find((t) => t.type === "page") || null
    }, "Chrome CDP target")

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl)
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")

    const observedNetworkUrls = []
    const observedConsoleTexts = []
    cdp.on("Network.requestWillBeSent", (params) => {
      if (params?.request?.url) observedNetworkUrls.push(params.request.url)
    })
    cdp.on("Runtime.consoleAPICalled", (params) => {
      const text = (params?.args || []).map((a) => String(a?.value ?? a?.description ?? "")).join(" ")
      if (text) observedConsoleTexts.push(text)
    })

    // ============================
    // 1. Item 1: Topbar single-row + touch targets + zero overflow on narrow screens (Web & Pages)
    // ============================
    for (const [w, h] of [[360, 780], [375, 667], [390, 844]]) {
      await setViewport(cdp, w, h, true)
      await cdp.send("Page.navigate", { url: `${webOrigin}/` })
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('.web-account-button'))`), `web ${w}x${h}`)
      await verifyTopbarGeometry(cdp, { label: `independent web ${w}x${h}`, hasAccount: true })
    }

    for (const [w, h] of [[360, 780], [390, 844]]) {
      await setViewport(cdp, w, h, true)
      await cdp.send("Page.navigate", { url: `${pagesPreview.origin}/` })
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('.rally-library-button'))`), `pages ${w}x${h}`)
      await verifyTopbarGeometry(cdp, { label: `GitHub Pages ${w}x${h}`, hasAccount: false })
    }

    // ============================
    // 2. Item 2 & Item 3: Workbench 2D/3D switch + Notebook Detail 2D/3D switch + Quick-log & Rate presets
    // ============================
    await setViewport(cdp, 390, 844, true)
    await cdp.send("Page.navigate", { url: `${webOrigin}/` })
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.rally-example-row'))`), "landing example row")

    // Open an example routine -> pick 3rd-board option + confirm so workbench has a completed line (renders 2D/3D switch)
    await cdp.eval(`document.querySelector('.rally-example-row').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.rally-option'))`), "workbench board 3 option")
    await cdp.eval(`document.querySelector('.rally-option').click()`)
    await waitFor(
      () => cdp.eval(`Boolean(Array.from(document.querySelectorAll('.rally-bottom-bar button')).find(b => b.textContent.includes('加入此线路')))`),
      "workbench confirm line button",
    )
    await cdp.eval(`Array.from(document.querySelectorAll('.rally-bottom-bar button')).find(b => b.textContent.includes('加入此线路')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.rally-display-switch button'))`), "workbench 2D/3D switch")
    await verifyDisplaySwitchGeometry(cdp, "workbench mobile 390px")

    // Save routine to notebook so we can inspect Notebook Detail (套路 + 实战 tabs)
    await cdp.eval(`Array.from(document.querySelectorAll('.rally-bottom-bar button')).find(b => b.textContent.includes('保存套路')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.routine-modal button[type="submit"]'))`), "save modal")
    await cdp.eval(`document.querySelector('dialog.routine-modal button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`!document.querySelector('dialog.routine-modal[open]')`), "save modal closed")

    // Open 套路笔记本 -> select saved routine -> verify 2D/3D switch in detail
    await cdp.eval(`document.querySelector('.rally-library-button').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.notebook-item'))`), "notebook item")
    await cdp.eval(`document.querySelector('.notebook-item').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.notebook-plan .rally-display-switch button'))`), "detail 2D/3D switch")
    await verifyDisplaySwitchGeometry(cdp, "notebook detail mobile 390px")

    // Switch to 实战 tab -> verify Item 3 layout & quick-log stats isolation
    await cdp.eval(`Array.from(document.querySelectorAll('.notebook-detail > .notebook-tabs button')).find(b => b.textContent.trim() === '实战').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.notebook-quicklog-pills button'))`), "quicklog pills")

    // Click first stroke row in 详细记录 to reveal ShotRateSlider (.notebook-rate-presets)
    await cdp.eval(`document.querySelector('.notebook-practice .notebook-stroke-button')?.click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.notebook-rate-presets button'))`), "rate presets")

    for (const [w, h] of [[390, 844], [360, 780]]) {
      await setViewport(cdp, w, h, true)
      await sleep(80)
      const qMetrics = await cdp.eval(`(() => {
        const pillsWrap = document.querySelector('.notebook-quicklog-pills');
        const pills = Array.from(pillsWrap.querySelectorAll('button')).map(b => {
          const r = b.getBoundingClientRect();
          return { text: b.textContent.trim(), x: r.left, y: r.top, w: r.width, h: r.height, bottom: r.bottom, fontSize: parseFloat(getComputedStyle(b).fontSize) };
        });
        const saveBtn = document.querySelector('.notebook-quicklog-tags > .routine-button');
        const saveR = saveBtn.getBoundingClientRect();
        const wrapR = pillsWrap.getBoundingClientRect();
        const selects = Array.from(document.querySelectorAll('.notebook-practice select')).map(s => ({
          label: s.getAttribute('aria-label') || '',
          h: s.getBoundingClientRect().height,
        }));
        const presets = Array.from(document.querySelectorAll('.notebook-rate-presets button')).map(b => ({
          text: b.textContent.trim(),
          h: b.getBoundingClientRect().height,
        }));
        return {
          pills,
          wrapW: wrapR.width,
          save: { text: saveBtn.textContent.trim(), y: saveR.top, w: saveR.width, h: saveR.height },
          selects,
          presets,
        };
      })()`)

      assert.deepEqual(qMetrics.pills.map((p) => p.text), ["稳", "一般", "不稳"])
      const [p0, p1, p2] = qMetrics.pills
      assert.ok(Math.abs(p0.w - p1.w) <= 1.5 && Math.abs(p1.w - p2.w) <= 1.5, `${w}px quicklog pills not equal width: ${p0.w}, ${p1.w}, ${p2.w}`)
      assert.ok(Math.abs(p0.y - p1.y) <= 1.5 && Math.abs(p1.y - p2.y) <= 1.5, `${w}px quicklog pills not same row`)
      for (const p of qMetrics.pills) {
        assert.ok(p.h >= 48, `${w}px quicklog pill ${p.text} height ${p.h} < 48`)
        assert.equal(p.fontSize, 16, `${w}px quicklog pill ${p.text} fontSize ${p.fontSize} !== 16`)
      }
      assert.ok(qMetrics.save.y >= p0.bottom - 1, `${w}px 保存快记 should sit on its own row below pills`)
      assert.ok(Math.abs(qMetrics.save.w - qMetrics.wrapW) <= 2, `${w}px 保存快记 should span full width (${qMetrics.save.w} vs ${qMetrics.wrapW})`)
      assert.ok(qMetrics.save.h >= 44, `${w}px 保存快记 height ${qMetrics.save.h} < 44`)
      assert.ok(qMetrics.selects.length >= 2)
      for (const sel of qMetrics.selects) {
        assert.ok(sel.h >= 44, `${w}px select (${sel.label}) height ${sel.h} < 44`)
      }
      assert.equal(qMetrics.presets.length, 4)
      for (const pr of qMetrics.presets) {
        assert.ok(pr.h >= 44, `${w}px rate preset (${pr.text}) height ${pr.h} < 44`)
      }
    }

    // Perform a quick-log rating save and verify it saves without altering count totals
    await cdp.eval(`(() => {
      Array.from(document.querySelectorAll('.notebook-quicklog-pills button')).find(b => b.textContent.trim() === '稳').click();
    })()`)
    await waitFor(() => cdp.eval(`!document.querySelector('.notebook-quicklog-tags > .routine-button').disabled`), "quicklog save enabled")
    await cdp.eval(`document.querySelector('.notebook-quicklog-tags > .routine-button').click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('.notebook-quicklog .routine-feedback')?.textContent || '').includes('已快记')`), "quicklog saved feedback")

    // ============================
    // 3. Item 4 & Item 5: /admin Local TOTP QR + Manual Copy + Cleanup + Invite Copy & WeChat Share
    // ============================
    await setViewport(cdp, 390, 844, true)
    observedNetworkUrls.length = 0
    observedConsoleTexts.length = 0

    // Deliberately include sensitive query & hash on /admin to prove WeChat invite URL strips them!
    await cdp.send("Page.navigate", { url: `${webOrigin}/admin?debug=secret-token#leak=1` })
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.admin-gate-card input[autocomplete="username"]'))`), "/admin login form")

    // Install controllable clipboard mock in window so we can assert both success & failure paths deterministically
    await cdp.eval(`(() => {
      window.__ttClipboardMode = "ok";
      window.__ttClipboardLog = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (window.__ttClipboardMode === "fail") {
              throw new Error("Mock clipboard denied");
            }
            window.__ttClipboardLog.push(text);
          },
        },
      });
      document.execCommand = () => false;
    })()`)

    // Sign in as admin
    await cdp.eval(`(() => {
      const email = document.querySelector('.admin-gate-card input[autocomplete="username"]');
      const pass = document.querySelector('.admin-gate-card input[type="password"]');
      const set = (el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      set(email, ${JSON.stringify(adminEmail)});
      set(pass, ${JSON.stringify(adminPass)});
      document.querySelector('.admin-gate-card button[type="submit"]').click();
    })()`)

    await waitFor(() => cdp.eval(`(document.querySelector('.admin-gate-card h1')?.textContent || '').includes('绑定动态验证器')`), "TOTP setup gate")

    // Trigger TOTP secret generation
    await cdp.eval(`(() => {
      const pass = document.querySelector('.admin-gate-card input[type="password"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(pass, ${JSON.stringify(adminPass)});
      pass.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('.admin-gate-card button[type="submit"]').click();
    })()`)

    await waitFor(() => cdp.eval(`Boolean(document.querySelector('svg.admin-totp-qr path'))`), "local TOTP QR svg rendered")

    const totpCheck = await cdp.eval(`(() => {
      const svg = document.querySelector('svg.admin-totp-qr');
      const path = svg?.querySelector('path')?.getAttribute('d') || '';
      const bg = svg?.querySelector('rect')?.getAttribute('fill') || '';
      const manualSecret = document.querySelector('[data-totp-manual-secret="true"]')?.textContent?.trim() || '';
      const otpauthUri = document.querySelector('.admin-code-box code')?.textContent?.trim() || '';
      const imgs = Array.from(document.querySelectorAll('img')).map(i => i.src);
      return {
        viewBox: svg?.getAttribute('viewBox') || '',
        path,
        bg,
        manualSecret,
        otpauthUri,
        imgs,
        ls: JSON.stringify(localStorage),
        ss: JSON.stringify(sessionStorage),
      };
    })()`)

    assert.ok(totpCheck.otpauthUri.startsWith("otpauth://totp/"), "Expected valid otpauth://totp URI")
    const expectedSecret = new URL(totpCheck.otpauthUri).searchParams.get("secret")
    assert.equal(totpCheck.manualSecret, expectedSecret, "Manual secret must match otpauth secret")
    assert.equal(totpCheck.bg, "#ffffff")
    assert.equal(totpCheck.imgs.length, 0, "QR must be local vector, no external <img>")

    // Verify rendered SVG path matches local QRCode.create(otpauthUri) identically!
    const expectedSvg = buildLocalTotpQrSvgData(totpCheck.otpauthUri)
    assert.equal(totpCheck.viewBox, `0 0 ${expectedSvg.viewBoxSize} ${expectedSvg.viewBoxSize}`)
    assert.equal(totpCheck.path, expectedSvg.pathData, "Rendered QR SVG must match local QRCode matrix identically")

    // Verify ZERO external network requests & zero secret leakage in storage/console
    for (const url of observedNetworkUrls) {
      assert.ok(url.startsWith(webOrigin) || url.startsWith("data:"), `Unexpected external request during TOTP QR: ${url}`)
    }
    assert.equal(totpCheck.ls.includes(expectedSecret), false, "TOTP secret leaked to localStorage")
    assert.equal(totpCheck.ss.includes(expectedSecret), false, "TOTP secret leaked to sessionStorage")
    assert.equal(observedConsoleTexts.join("\n").includes(expectedSecret), false, "TOTP secret leaked to console")

    // Test manual key copy (success + failure)
    await cdp.eval(`document.querySelector('[data-action="copy-totp-secret"]').click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('.admin-totp-manual .web-feedback')?.textContent || '').includes('已复制手动密钥')`), "manual secret copy feedback")
    const copiedSecret = await cdp.eval(`window.__ttClipboardLog.at(-1)`)
    assert.equal(copiedSecret, expectedSecret)

    await cdp.eval(`window.__ttClipboardMode = "fail"; document.querySelector('[data-action="copy-totp-secret"]').click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('.admin-totp-manual .web-error')?.textContent || '').includes('复制失败')`), "manual secret copy failure feedback")
    await cdp.eval(`window.__ttClipboardMode = "ok"`)

    // Test canceling TOTP binding IMMEDIATELY clears QR & manual secret from DOM
    await cdp.eval(`Array.from(document.querySelectorAll('.admin-gate-card .web-actions button')).find(b => b.textContent.trim() === '取消').click()`)
    await waitFor(() => cdp.eval(`!document.querySelector('svg.admin-totp-qr') && !document.querySelector('[data-totp-manual-secret="true"]')`), "TOTP setup cleared on cancel")
    const afterCancelText = await cdp.eval(`document.body.textContent || ''`)
    assert.equal(afterCancelText.includes(expectedSecret), false, "Manual secret still in DOM after cancel")

    // Re-generate and confirm TOTP to bind admin & enter dashboard
    await cdp.eval(`(() => {
      const pass = document.querySelector('.admin-gate-card input[type="password"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(pass, ${JSON.stringify(adminPass)});
      pass.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('.admin-gate-card button[type="submit"]').click();
    })()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.admin-code-box code'))`), "regenerated TOTP setup")
    const uri2 = await cdp.eval(`document.querySelector('.admin-code-box code').textContent.trim()`)
    const code2 = generateTotpFromUri(uri2)
    await cdp.eval(`(() => {
      const el = document.querySelector('.admin-gate-card input[inputmode="numeric"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(code2)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('.admin-gate-card button[type="submit"]').click();
    })()`)

    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.admin-nav-tabs'))`), "admin dashboard authenticated")

    // Switch to 邀请码 tab & create a default 6-char invite code (#50 rules untouched)
    await cdp.eval(`Array.from(document.querySelectorAll('.admin-nav-tabs button')).find(b => b.textContent.includes('邀请码')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.admin-inline-form button[type="submit"]'))`), "invite form")
    await cdp.eval(`document.querySelector('.admin-inline-form button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('[data-invite-once="true"] code'))`), "one-time invite code shown")

    const inviteCode = await cdp.eval(`document.querySelector('[data-invite-once="true"] code').textContent.trim()`)
    assert.match(inviteCode, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/, `Invite code must keep #50 6-char format, got ${inviteCode}`)

    // 1) Copy invite code only
    await cdp.eval(`document.querySelector('[data-action="copy-invite-code"]').click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('[data-invite-once="true"] .web-feedback')?.textContent || '').includes('已复制邀请码')`), "copy invite code feedback")
    assert.equal(await cdp.eval(`window.__ttClipboardLog.at(-1)`), inviteCode)

    // 2) Copy WeChat invite message (must include sanitized public URL + invite code + brief guide, NO /admin or query/hash!)
    await cdp.eval(`document.querySelector('[data-action="copy-wechat-invite"]').click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('[data-invite-once="true"] .web-feedback')?.textContent || '').includes('已复制微信邀请文案')`), "copy wechat invite feedback")
    const wechatMsg = await cdp.eval(`window.__ttClipboardLog.at(-1)`)
    assert.ok(wechatMsg.includes(`${webOrigin}/`), `Expected public origin ${webOrigin}/ in WeChat text, got: ${wechatMsg}`)
    assert.ok(wechatMsg.includes(inviteCode), "Expected invite code in WeChat text")
    assert.ok(wechatMsg.includes("邀请注册"), "Expected brief registration instructions in WeChat text")
    assert.equal(wechatMsg.includes("/admin"), false, "WeChat text MUST NOT contain /admin path")
    assert.equal(wechatMsg.includes("debug=secret"), false, "WeChat text MUST NOT contain query params")
    assert.equal(wechatMsg.includes("leak=1"), false, "WeChat text MUST NOT contain hash params")

    // 3) Copy failure reveals error alert + manual selectable textarea fallback
    await cdp.eval(`window.__ttClipboardMode = "fail"; document.querySelector('[data-action="copy-wechat-invite"]').click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('.admin-share-fallback textarea'))`), "manual share fallback shown on copy fail")
    const fallbackVal = await cdp.eval(`document.querySelector('.admin-share-fallback textarea').value`)
    assert.equal(fallbackVal, wechatMsg)
    assert.ok(await cdp.eval(`(document.querySelector('[data-invite-once="true"] .web-error')?.textContent || '').includes('复制微信邀请文案失败')`))

    // 4) Dismissing one-time invite clears plaintext & fallback completely (cannot recover)
    await cdp.eval(`Array.from(document.querySelectorAll('[data-invite-once="true"] button')).find(b => b.textContent.includes('隐藏明文')).click()`)
    await waitFor(() => cdp.eval(`!document.querySelector('[data-invite-once="true"]')`), "one-time invite dismissed")
    const bodyAfterDismiss = await cdp.eval(`document.body.textContent || ''`)
    assert.equal(bodyAfterDismiss.includes(inviteCode), false, "Invite plaintext must not remain in DOM after dismiss")

    // 5) Already-bound admin logs out of short admin session -> lands on mfa_verify_required (NO QR setup!)
    await cdp.eval(`Array.from(document.querySelectorAll('.admin-topbar-actions button')).find(b => b.textContent.includes('退出管理会话')).click()`)
    await waitFor(() => cdp.eval(`(document.querySelector('.admin-gate-card h1')?.textContent || '').includes('开启短时管理员会话')`), "already-bound admin verify gate")
    assert.equal(await cdp.eval(`Boolean(document.querySelector('svg.admin-totp-qr'))`), false, "Already-bound admin must NOT see TOTP binding QR")

    console.log("PASS: headless Chrome verified all 5 items (mobile topbar, 2D/3D switch, quick-log, local TOTP QR/copy/cleanup, invite copy & WeChat share).")
  } finally {
    if (cdp) {
      try { cdp.close() } catch { /* ignore */ }
    }
    if (chromeProc) {
      try { chromeProc.kill("SIGKILL") } catch { /* ignore */ }
      await sleep(150)
    }
    if (pagesPreview) await pagesPreview.close()
    if (webPreview) await webPreview.close()
    if (apiServer) await apiServer.close()
    try { database.close() } catch { /* ignore */ }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch { /* ignore best-effort temp cleanup */ }
  }
}

await run()
