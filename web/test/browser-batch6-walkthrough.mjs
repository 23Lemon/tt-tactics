import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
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

function makeRoutinePayload(id, title) {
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
    category: "比赛",
    note: "第6批浏览器实测套路",
    steps: buildRoutineSteps(draft),
  }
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

async function runBrowserWalkthrough() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b6-browser-"))
  const chromeProfile = path.join(tempDir, "chrome-profile")
  const dbPath = path.join(tempDir, "b6-browser.sqlite")
  const ledgerPath = path.join(tempDir, "b6-browser-ledger.sqlite")
  const database = openDatabase({ dbPath })
  const secret = randomBytes(32).toString("hex")
  let currentNow = Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

  let backendServer = null
  let previewServer = null
  let authService = null
  let chrome = null

  try {
    // Pick preview origin first using dynamic port via previewServer after backend starts.
    backendServer = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      app: { fetch: () => new Response("init", { status: 503 }) }, // placeholder replaced below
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

    const authConfig = resolveAuthConfig(
      {
        AUTH_SECRET: secret,
        APP_ORIGIN: webOrigin,
        AUTH_REGISTRATION_MODE: "open",
        REVOCATION_LEDGER_PATH: ledgerPath,
      },
      { host: "127.0.0.1", port: backendPort },
    )
    authService = createAuthService({ db: database.db, authConfig, mailer, now })
    const app = createApp({ db: database.db, auth: authService, now })
    backendServer = await startServer({
      host: "127.0.0.1",
      port: backendPort,
      db: database.db,
      auth: authService,
      app,
      now,
    })

    // Seed verified user + one routine directly via backend app so browser signs in cleanly.
    const email = "narrow-b6@local.test"
    const password = "NarrowPass!123"
    const suRes = await app.request(`${webOrigin}/api/auth/sign-up/username`, {
      method: "POST",
      headers: { Origin: webOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "narrow_b6_01", name: "窄屏实测球友", email, password }),
    })
    assert.equal(suRes.status, 200)
    const verifyToken = mailer.latestFor(email, "verify-email").token
    assert.equal((await app.request(`${webOrigin}/api/auth/verify-email?token=${encodeURIComponent(verifyToken)}`)).status, 200)

    const loginRes = await app.request(`${webOrigin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { Origin: webOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    })
    assert.equal(loginRes.status, 200)
    const cookieHeader = (loginRes.headers.getSetCookie?.() ?? [loginRes.headers.get("set-cookie")])
      .filter(Boolean)
      .map((c) => c.split(";")[0])
      .join("; ")

    const routineId = randomUUID()
    const createRes = await app.request(`${webOrigin}/api/routines`, {
      method: "POST",
      headers: { Origin: webOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify(makeRoutinePayload(routineId, "回收站实测勾手发抢")),
    })
    assert.equal(createRes.status, 201)
    const createdItem = (await createRes.json()).item

    // Soft-delete the routine so it sits in the 30-day trash for UI verification.
    const delRes = await app.request(`${webOrigin}/api/routines`, {
      method: "DELETE",
      headers: { Origin: webOrigin, Cookie: cookieHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: createdItem.id,
        revision: createdItem.revision,
        reviewRevision: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      }),
    })
    assert.equal(delRes.status, 200)

    // Launch real headless Chrome in narrow mobile viewport (390x844)!
    chrome = await launchChrome(chromeProfile)
    const { client } = chrome
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })

    await client.send("Page.navigate", { url: webOrigin })
    await waitFor(
      () => client.eval(`Boolean(document.querySelector('.web-account-button'))`),
      { label: "web app boot" },
    )
    await checkNoHorizontalOverflow(client, "home-390px")

    // Sign in through real UI form!
    await client.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(() => client.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal" })
    await client.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), ${JSON.stringify(email)});
      setVal(document.querySelector('input[type="password"]'), ${JSON.stringify(password)});
    })()`)
    await clickButtonByText(client, "登录云端")
    await waitFor(
      () => client.eval(`document.querySelector('.web-account-button')?.getAttribute('data-signed-in') === 'true'`),
      { label: "signed in" },
    )
    await checkNoHorizontalOverflow(client, "signed-in-390px")

    // Open Account Modal -> Open 30-day Trash Modal -> Verify item & narrow-screen overflow -> Restore!
    await client.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(() => client.eval(`document.body.textContent.includes('打开 30 天回收站')`), { label: "account modal" })
    await checkNoHorizontalOverflow(client, "account-modal-390px")
    const nickname = 'input[autocomplete="nickname"]'
    assert.equal(await client.eval(`document.querySelector('${nickname}').value`), "窄屏实测球友")
    await client.eval(`(() => {
      const input = document.querySelector('${nickname}')
      input.closest('details').open = true
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '回归测试球友')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await clickButtonByText(client, "保存昵称")
    await waitFor(() => client.eval(`document.body.textContent.includes('显示昵称已更新')`), { label: "nickname saved" })
    assert.equal(await client.eval(`document.querySelector('${nickname}').value`), "回归测试球友")


    await clickButtonByText(client, "打开 30 天回收站")
    await waitFor(() => client.eval(`document.body.textContent.includes('回收站实测勾手发抢')`), { label: "trash item rendered" })
    await checkNoHorizontalOverflow(client, "trash-modal-390px")

    await clickButtonByText(client, "一键恢复")
    await waitFor(() => client.eval(`document.body.textContent.includes('回收站为空')`), { label: "trash restored" })
    await clickButtonByText(client, "关闭")

    // Open Account Modal -> Open Account Deletion Modal -> Export full JSON -> Re-auth wrong password -> Valid password -> Verify 7-day danger strip -> Cancel deletion!
    await client.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(() => client.eval(`document.body.textContent.includes('导出全部数据 / 注销账号')`), { label: "account modal 2" })
    await clickButtonByText(client, "导出全部数据 / 注销账号")
    await waitFor(() => client.eval(`document.body.textContent.includes('下载完整账号 JSON')`), { label: "deletion modal" })
    await checkNoHorizontalOverflow(client, "deletion-modal-390px")

    await clickButtonByText(client, "下载完整账号 JSON")
    await waitFor(() => client.eval(`document.body.textContent.includes('已导出完整账号 JSON')`), { label: "export receipt" })

    // Fill wrong password first -> verify error shown!
    await client.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(document.querySelector('input[type="password"]'), 'WrongPass!999');
      setVal(document.querySelector('input[type="email"]'), ${JSON.stringify(email)});
      const cb = document.querySelector('.web-confirm-check input[type="checkbox"]');
      if (cb && !cb.checked) cb.click();
    })()`)
    await clickButtonByText(client, "确认进入 7 天注销冷静期")
    await waitFor(() => client.eval(`document.body.textContent.includes('当前密码错误')`), { label: "wrong password error" })

    // Enter correct password -> submit -> verify 7-day cooling-off state & top strip!
    await client.eval(`(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const pw = document.querySelector('input[type="password"]');
      setter.call(pw, ${JSON.stringify(password)});
      pw.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await clickButtonByText(client, "确认进入 7 天注销冷静期")
    await waitFor(() => client.eval(`document.body.textContent.includes('撤销注销申请')`), { label: "pending deletion view" })
    await checkNoHorizontalOverflow(client, "deletion-pending-modal-390px")

    await clickButtonByText(client, "关闭")
    await waitFor(() => client.eval(`document.body.textContent.includes('管理或撤销注销')`), { label: "top cooling-off strip" })
    await checkNoHorizontalOverflow(client, "cooling-off-strip-390px")

    // Click top strip button -> cancel deletion -> strip disappears!
    await clickButtonByText(client, "管理或撤销注销")
    await waitFor(() => client.eval(`document.body.textContent.includes('撤销注销申请')`), { label: "reopen pending deletion" })
    await clickButtonByText(client, "撤销注销申请")
    await waitFor(() => client.eval(`document.body.textContent.includes('已撤销账号注销申请')`), { label: "deletion canceled" })
    await clickButtonByText(client, "取消")
    await waitFor(() => client.eval(`!document.body.textContent.includes('管理或撤销注销')`), { label: "strip gone" })

    // Verify offline guard in real browser (Chrome Network.emulateNetworkConditions offline)!
    await client.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await client.eval(`document.querySelector('.web-account-button').click()`)
    await waitFor(() => client.eval(`document.body.textContent.includes('打开 30 天回收站')`), { label: "account modal offline" })
    await clickButtonByText(client, "打开 30 天回收站")
    await waitFor(
      () => client.eval(`document.body.textContent.includes('离线')`),
      { label: "offline trash guard" },
    )
    await checkNoHorizontalOverflow(client, "offline-trash-390px")

    console.log(
      JSON.stringify({
        ok: true,
        viewport: "390x844",
        checkedFlows: [
          "sign-in",
          "nickname-save-and-session-refresh",
          "30d-trash-list-and-restore",
          "full-json-export",
          "reauth-wrong-password-rejected",
          "7d-deletion-request-and-banner",
          "7d-deletion-cancel",
          "offline-trash-guard",
          "zero-horizontal-overflow-390px",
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

await runBrowserWalkthrough()
