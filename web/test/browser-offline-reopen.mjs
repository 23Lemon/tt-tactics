import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startServer } from "../../server/src/index.mjs"
import { startWebPreviewServer } from "../preview.mjs"

const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
]

function findChromeBinary() {
  for (const candidate of CHROME_PATHS) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error("未找到本机 Chrome/Chromium 可执行文件，无法执行真实浏览器联测。")
}

function makeRoutinePayload(id, mode, title) {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const count = mode === "serve" ? 3 : 4
  for (let i = 1; i < count; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return {
    id,
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "发抢",
    note: "真实浏览器离线联测",
    steps: buildRoutineSteps(draft),
  }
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
      } else if (msg.method) {
        const set = this.listeners.get(msg.method)
        if (set) {
          for (const fn of set) fn(msg.params)
        }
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

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set())
    this.listeners.get(method).add(fn)
    return () => this.listeners.get(method)?.delete(fn)
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)
      throw new Error(`Browser eval failed: ${desc}`)
    }
    return res.result?.value
  }

  close() {
    try {
      this.ws.close()
    } catch { /* Ignore. */ }
  }
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 150, label = "condition" } = {}) {
  const start = Date.now()
  let lastError = null
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastError = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`)
}

async function launchHeadlessChrome(userDataDir) {
  const binary = findChromeBinary()
  const proc = spawn(
    binary,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  )

  let stderrBuf = ""
  const debugPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not expose DevTools port. stderr=${stderrBuf}`)), 15_000)
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8")
      const match = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    proc.once("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited early (${code}). stderr=${stderrBuf}`))
    })
  })

  const targets = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
    const list = await res.json()
    return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
  }, { label: "Chrome page target" })

  const cdp = new CdpClient(targets.webSocketDebuggerUrl)
  await cdp.send("Page.enable")
  await cdp.send("Network.enable")
  await cdp.send("Runtime.enable")

  return {
    cdp,
    async close() {
      cdp.close()
      proc.kill("SIGTERM")
      await new Promise((r) => setTimeout(r, 300))
      if (!proc.killed) proc.kill("SIGKILL")
    },
  }
}

async function runBrowserOfflineIntegration() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b5-browser-"))
  const dbPath = path.join(tempDir, "browser-e2e.sqlite")
  const chromeProfileDir = path.join(tempDir, "chrome-profile")
  fs.mkdirSync(chromeProfileDir, { recursive: true })

  const distDir = fileURLToPath(new URL("../dist/", import.meta.url))
  assert.ok(fs.existsSync(path.join(distDir, "sw.js")), "Run npm run build:web before running browser offline test.")

  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const secret = randomBytes(32).toString("hex")

  // Start preview server on ephemeral port first so we know its exact origin for APP_ORIGIN!
  // We start backend first on port 0, wait — preview needs backend port AND backend needs preview origin!
  // Let's pick two free ports cleanly or update preview apiOrigin. Even simpler: start backend on 0 with APP_ORIGIN=http://127.0.0.1:<previewPort>.
  const previewPort = 18800 + Math.floor(Math.random() * 500)
  const previewOrigin = `http://127.0.0.1:${previewPort}`

  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: previewOrigin,
      AUTH_REGISTRATION_MODE: "invite-only",
    },
    { host: "127.0.0.1", port: 0 },
  )
  const authService = createAuthService({ db: database.db, authConfig, mailer })
  const app = createApp({ db: database.db, auth: authService })
  const backend = await startServer({ app, host: "127.0.0.1", port: 0 })
  const preview = await startWebPreviewServer({
    host: "127.0.0.1",
    port: previewPort,
    apiOrigin: `http://127.0.0.1:${backend.port}`,
    distDir,
  })

  const chrome = await launchHeadlessChrome(chromeProfileDir)
  const { cdp } = chrome

  try {
    const invite = authService.invites.createInvite({ maxUses: 5, expiresInMs: 300_000, label: "b5-browser" })

    // Helper to register & verify a user directly against the real backend origin
    let b5SeedSeq = 0
    async function registerUser(name, email, password) {
      b5SeedSeq += 1
      const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${b5SeedSeq}`
      const res = await fetch(`${previewOrigin}/api/auth/sign-up/username`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: previewOrigin },
        body: JSON.stringify({ username, name, email, password, inviteCode: invite.code }),
      })
      assert.equal(res.status, 200, `signUp failed for ${email}`)
      const mail = mailer.latestFor(email, "verify-email")
      assert.ok(mail?.token)
      const verify = await fetch(`${previewOrigin}/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`)
      assert.equal(verify.status, 200)
    }

    await registerUser("浏览器甲", "browser-a@example.test", "StrongPassword!123")
    await registerUser("浏览器乙", "browser-b@example.test", "StrongPassword!456")

    // 1. Navigate to previewOrigin & wait for Service Worker precache
    await cdp.send("Page.navigate", { url: `${previewOrigin}/` })
    await waitFor(() => cdp.eval(`Boolean(document.querySelector(".web-account-button"))`), { label: "initial app render" })

    const swReport = await waitFor(
      () =>
        cdp.eval(`(async () => {
          const reg = await navigator.serviceWorker.ready;
          if (!reg.active || reg.active.state !== "activated") return null;
          const keys = await caches.keys();
          const shellKey = keys.find(k => k.startsWith("tt-tactics-web-shell-"));
          if (!shellKey) return null;
          const cache = await caches.open(shellKey);
          const reqs = (await cache.keys()).map(r => new URL(r.url).pathname);
          const hasJs = reqs.some(p => p.includes("/web-assets/") && p.endsWith(".js"));
          const hasCss = reqs.some(p => p.includes("/web-assets/") && p.endsWith(".css"));
          const hasApi = reqs.some(p => p.startsWith("/api"));
          return hasJs && hasCss ? { shellKey, reqs, hasApi } : null;
        })()`),
      { label: "Service Worker shell precache" },
    )
    assert.equal(swReport.hasApi, false, "Service Worker must never cache /api/*")
    console.log("✔ 1. Service Worker active & precached static shell:", swReport.shellKey, `(${swReport.reqs.length} assets, 0 /api)`)

    // 2. Sign in as Account A through the real UI modal
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-a@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!123");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    const accountA = await waitFor(
      () =>
        cdp.eval(`(() => {
          const btn = document.querySelector(".web-account-button");
          if (btn?.dataset.signedIn !== "true") return null;
          const last = JSON.parse(localStorage.getItem("tt-tactics:web:last-account:v1") || "null");
          return last?.accountId || null;
        })()`),
      { label: "Account A signed in" },
    )

    // Seed 2 routines for Account A via authenticated same-origin fetch inside the browser
    const r1Id = "aa000000-0000-4000-8000-000000000001"
    const r2Id = "aa000000-0000-4000-8000-000000000002"
    const r1Payload = makeRoutinePayload(r1Id, "serve", "主战一三板")
    const r2Payload = makeRoutinePayload(r2Id, "receive", "待删二四板")
    const seedStatus = await cdp.eval(`(async () => {
      const p1 = await fetch("/api/routines", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: ${JSON.stringify(JSON.stringify(r1Payload))}
      });
      const p2 = await fetch("/api/routines", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: ${JSON.stringify(JSON.stringify(r2Payload))}
      });
      return [p1.status, p2.status];
    })()`)
    assert.deepEqual(seedStatus, [201, 201])

    // Open Notebook so Account A's IndexedDB cache populates via real listRoutines()
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(
      () =>
        cdp.eval(`document.body.innerText.includes("主战一三板") && document.body.innerText.includes("待删二四板")`),
      { label: "online notebook lists 2 routines" },
    )
    console.log("✔ 2. Account A signed in online and cached 2 routines into real IndexedDB")

    // 3. GO TRULY OFFLINE and RELOAD the page (real offline reopen!)
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.send("Page.reload", {})
    await waitFor(
      () =>
        cdp.eval(`(() => {
          const strip = document.querySelector(".web-sync-strip");
          const btn = document.querySelector(".web-account-button");
          return btn?.dataset.signedIn === "true" && strip?.textContent?.includes("离线模式");
        })()`),
      { label: "offline reopen restored Account A" },
    )

    // Open Notebook while TRULY OFFLINE and verify cached routines are readable
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(
      () =>
        cdp.eval(`Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]')) && Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r2Id}"]'))`),
      { label: "offline notebook displays cached routines" },
    )

    // Click 主战一三板 -> switch to 实战 tab -> record a quick log review while OFFLINE
    await cdp.eval(`document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("编辑套路")`), { label: "routine detail open" })
    await cdp.eval(`[...document.querySelectorAll('.notebook-tabs button')].find(b => b.textContent.includes('实战')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[aria-label="记一句实战小结"]'))`), { label: "practice tab open" })
    await cdp.eval(`(() => {
      const input = document.querySelector('input[aria-label="记一句实战小结"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "真实浏览器离线实战第一条");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await cdp.eval(`document.querySelector('form.notebook-quicklog-note button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`document.body.innerText.includes("真实浏览器离线实战第一条") && document.querySelector(".web-sync-strip")?.textContent?.includes("1 条实战待联网补传")`),
      { label: "offline review queued and displayed" },
    )

    // 4. RELOAD A SECOND TIME WHILE STILL OFFLINE -> verify queued review survives offline reload!
    await cdp.send("Page.reload", {})
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-sync-strip")?.textContent?.includes("1 条实战待联网补传")`),
      { label: "offline queue survived second offline reload" },
    ).catch(async (err) => {
      const diag = await cdp.eval(`({
        href: location.href,
        onLine: navigator.onLine,
        strip: document.querySelector(".web-sync-strip")?.textContent || null,
        body: document.body?.innerText?.slice(0, 300) || null,
        lastAcc: localStorage.getItem("tt-tactics:web:last-account:v1")
      })`).catch(() => "eval-failed")
      throw new Error(`${err.message} | diag=${JSON.stringify(diag)}`)
    })
    console.log("✔ 3. Real offline reopen loaded SW shell + Account A cache + persisted queued review across reloads")

    // 5. RESTORE NETWORK -> verify auto-flush uploads queued review & SQLite has exact 1 review!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.eval(`window.dispatchEvent(new Event("online"))`)
    await waitFor(
      () =>
        cdp.eval(`!document.querySelector(".web-queue-count") && !document.querySelector(".web-sync-strip")`),
      { label: "auto-flush cleared queue after reconnect" },
    )

    // Verify directly in browser via real API that server has exact 1 review on r1
    const r1ReviewsOnline = await cdp.eval(`(async () => {
      const res = await fetch("/api/routines", { credentials: "same-origin" });
      const data = await res.json();
      const item = data.items.find(i => i.id === "${r1Id}");
      return item?.reviews || [];
    })()`)
    assert.equal(r1ReviewsOnline.length, 1)
    assert.equal(r1ReviewsOnline[0].summary, "真实浏览器离线实战第一条")
    console.log("✔ 4. Reconnect auto-flushed queued review to SQLite with zero duplicates")

    // 6. SOURCE-DELETED RECOVERY IN REAL BROWSER
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('[data-routine-id="${r2Id}"]'))`), { label: "r2 visible offline" })
    await cdp.eval(`document.querySelector('[data-routine-id="${r2Id}"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("编辑套路")`), { label: "r2 detail open" })
    await cdp.eval(`[...document.querySelectorAll('.notebook-tabs button')].find(b => b.textContent.includes('实战')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[aria-label="记一句实战小结"]'))`), { label: "r2 practice tab" })
    await cdp.eval(`(() => {
      const input = document.querySelector('input[aria-label="记一句实战小结"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "待删套路离线实战");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await cdp.eval(`document.querySelector('form.notebook-quicklog-note button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("待删套路离线实战")`), { label: "r2 offline review queued" })

    // Delete r2 directly in SQLite (simulating another device deleting it while offline)
    const { routines: routinesTable } = await import("../../server/src/db/schema.mjs")
    const { eq } = await import("drizzle-orm")
    database.db.delete(routinesTable).where(eq(routinesTable.id, r2Id)).run()

    // Close notebook and restore network -> flush hits 404 ROUTINE_NOT_FOUND -> source-deleted recovery UI appears!
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.eval(`window.dispatchEvent(new Event("online"))`)
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-sync-strip")?.textContent?.includes("远端源套路已删除")`),
      { label: "source-deleted strip displayed" },
    )
    await cdp.eval(`document.querySelector(".web-sync-strip button").click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("恢复并另存为新套路")`), { label: "recovery modal open" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("恢复并另存为新套路")).click()`)
    await waitFor(() => cdp.eval(`!document.body.innerText.includes("远端源套路已删除（")`), { label: "source-deleted recovered" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "关闭")?.click()`)

    const restoredCheck = await cdp.eval(`(async () => {
      const res = await fetch("/api/routines", { credentials: "same-origin" });
      const data = await res.json();
      const restored = data.items.find(i => i.title === "待删二四板");
      return restored?.reviews?.map(r => r.summary) || [];
    })()`)
    assert.deepEqual(restoredCheck, ["待删套路离线实战"])
    console.log("✔ 5. Source-deleted 404 triggered recovery modal and restored routine + review atomically")

    // 7. SESSION EXPIRY -> ACCOUNT B ISOLATION -> ACCOUNT A RE-LOGIN AUTO-RESUME
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('[data-routine-id="${r1Id}"]'))`), { label: "r1 visible for expiry test" })
    await cdp.eval(`document.querySelector('[data-routine-id="${r1Id}"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("编辑套路")`), { label: "r1 detail open" })
    await cdp.eval(`[...document.querySelectorAll('.notebook-tabs button')].find(b => b.textContent.includes('实战')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[aria-label="记一句实战小结"]'))`), { label: "r1 practice tab" })
    await cdp.eval(`(() => {
      const input = document.querySelector('input[aria-label="记一句实战小结"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "过期保护真实浏览器实战");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await cdp.eval(`document.querySelector('form.notebook-quicklog-note button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("过期保护真实浏览器实战")`), { label: "expiry review queued" })
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)

    // Revoke all sessions for Account A on server (simulating session expiry!)
    authService.revokeOtherSessions(accountA, "")

    // Reconnect and reload -> app detects expired session, isolates Account A queue, shows expired notice!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.send("Page.reload", {})
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false" && document.querySelector(".web-sync-strip")?.textContent?.includes("会话已过期") && document.querySelector(".web-sync-strip")?.textContent?.includes("1 条待传实战已锁定保留")`),
      { label: "session expired state with locked queue count displayed" },
    )

    // Sign in as Account B -> verify zero leakage of Account A's routines or queue
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal for B" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-b@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!456");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.textContent?.includes("浏览器乙")`),
      { label: "Account B signed in" },
    )
    assert.equal(await cdp.eval(`Boolean(document.querySelector(".web-queue-count"))`), false, "Account B must see 0 of Account A's queue")

    // Logout Account B via 3-option modal
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录（切回游客）")`), { label: "Account B modal" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("退出登录（切回游客）")).click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录前确认") && !document.querySelector('form.web-modal-body button[type="submit"]')?.disabled`), { label: "Logout modal ready for B" })
    await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false"`), { label: "Account B signed out" })

    // Re-login as original Account A -> locked queue auto-resumes and uploads to SQLite!
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal for A re-login" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-a@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!123");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`(async () => {
          const res = await fetch("/api/routines", { credentials: "same-origin" });
          if (!res.ok) return false;
          const data = await res.json();
          const item = data.items.find(i => i.id === "${r1Id}");
          return item?.reviews?.some(r => r.summary === "过期保护真实浏览器实战") || false;
        })()`),
      { label: "Account A re-login auto-flushed locked review" },
    )
    console.log("✔ 6. Session expiry isolated Account A queue from Account B and auto-resumed upon Account A re-login")

    // 7. BLOCKER 3 BROWSER REGRESSION: Known-expired sessionExpiresAt locks offline reopen AND deferred sign-out never revokes Account B!
    const lastMetaCheck = await cdp.eval(`(() => {
      const raw = localStorage.getItem("tt-tactics:web:last-account:v1") || "";
      const parsed = JSON.parse(raw);
      return { hasExpiry: typeof parsed.sessionExpiresAt === "number" && parsed.sessionExpiresAt > Date.now(), hasTokenKey: raw.includes("token") };
    })()`)
    assert.equal(lastMetaCheck.hasExpiry, true, "last-account must persist numeric future sessionExpiresAt")
    assert.equal(lastMetaCheck.hasTokenKey, false, "last-account must NEVER persist session tokens")

    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]'))`), { label: "r1 visible for offline expiry lock" })
    await cdp.eval(`document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("编辑套路")`), { label: "r1 detail for offline expiry lock" })
    await cdp.eval(`[...document.querySelectorAll('.notebook-tabs button')].find(b => b.textContent.includes('实战')).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[aria-label="记一句实战小结"]'))`), { label: "r1 practice tab for offline expiry lock" })
    await cdp.eval(`(() => {
      const input = document.querySelector('input[aria-label="记一句实战小结"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "离线到期锁定实战");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await cdp.eval(`document.querySelector('form.notebook-quicklog-note button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("离线到期锁定实战")`), { label: "offline expiry review queued" })
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)

    // Advance sessionExpiresAt into the past (simulating clock passing session.expiresAt while offline!) and reload STILL OFFLINE
    await cdp.eval(`(() => {
      const last = JSON.parse(localStorage.getItem("tt-tactics:web:last-account:v1"));
      last.sessionExpiresAt = Date.now() - 60_000;
      localStorage.setItem("tt-tactics:web:last-account:v1", JSON.stringify(last));
    })()`)
    await cdp.send("Page.reload", {})
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false" && document.querySelector(".web-sync-strip")?.textContent?.includes("会话已过期") && document.querySelector(".web-sync-strip")?.textContent?.includes("1 条待传实战已锁定保留")`),
      { label: "known-expired offline session locked out and kept pending review" },
    )
    // Verify Notebook cannot read Account A's cached routines while locked out offline
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector("dialog.notebook-dialog"))`), { label: "locked offline notebook open" })
    assert.equal(await cdp.eval(`document.querySelector("dialog.notebook-dialog").innerText.includes("主战一三板")`), false, "Expired offline session MUST NOT expose Account A cached routines")
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)

    // Revoke Account A's session on server as well (matching real expiry), then reconnect -> Account B signs in + stale pending-signout for A -> reload online -> Account B MUST NOT be logged out!
    authService.revokeOtherSessions(accountA, "")
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal for B deferred check" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-b@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!456");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.textContent?.includes("浏览器乙")`), { label: "Account B signed in for deferred test" })

    // Inject stale deferred offline sign-out for Account A and reload -> Account B MUST remain authenticated!
    await cdp.eval(`localStorage.setItem("tt-tactics:web:pending-signout:v1", JSON.stringify({ accountId: "${accountA}", at: Date.now() }))`)
    await cdp.send("Page.reload", {})
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.textContent?.includes("浏览器乙") && localStorage.getItem("tt-tactics:web:pending-signout:v1") === null`),
      { label: "deferred sign-out for A preserved Account B session" },
    )

    // Sign out B cleanly, re-login A -> verify A's locked offline review auto-flushes!
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录（切回游客）")`), { label: "B modal before A re-login" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("退出登录（切回游客）")).click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录前确认") && !document.querySelector('form.web-modal-body button[type="submit"]')?.disabled`), { label: "B logout modal ready" })
    await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false"`), { label: "B signed out" })

    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal for A after expiry lock" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-a@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!123");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`(async () => {
          const res = await fetch("/api/routines", { credentials: "same-origin" });
          if (!res.ok) return false;
          const data = await res.json();
          const item = data.items.find(i => i.id === "${r1Id}");
          return item?.reviews?.some(r => r.summary === "离线到期锁定实战") || false;
        })()`),
      { label: "Account A re-login flushed offline-expired review" },
    )
    console.log("✔ 7. Known-expired offline session locked reads, deferred sign-out preserved Account B, and Account A re-login resumed queue")

    // 8. BLOCKER 1 BROWSER REGRESSION: Cross-tab addition aborts no-changes default DISCARD + Two-step EXPORT requires download & explicit checkbox confirmation before cleanup!
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录（切回游客）")`), { label: "Account A modal for guarded logout" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("退出登录（切回游客）")).click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录前确认") && !document.querySelector('form.web-modal-body button[type="submit"]')?.disabled`), { label: "Logout modal ready (no-changes default DISCARD)" })

    // Simulate another tab inserting a complete unsaved draft for Account A while LogoutModal is open!
    const completeDraftJson = JSON.stringify({
      draft: {
        mode: "serve",
        myHand: "right",
        hand: "right",
        rubbers: { me: { fh: "inverted", bh: "inverted" }, opponent: { fh: "inverted", bh: "inverted" } },
        setup: { family: "hook", spin: "sideUnder", strength: "medium", speed: "medium", stance: 0, distance: 30, zone: "fh-short" },
        steps: r1Payload.steps,
        otherRoutes: [],
        active: 2,
        routeIndex: 0,
      },
      updatedAt: Date.now(),
    })
    await cdp.eval(`localStorage.setItem("tt-tactics:draft:v1:web:user:${accountA}:serve", ${JSON.stringify(completeDraftJson)})`)

    // Clicking submit on default DISCARD MUST abort with LOCAL_STATE_CHANGED and NOT delete Account A's data!
    await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`document.body.innerText.includes("检测到本机账号数据刚刚发生变动") && document.querySelector(".web-account-button")?.dataset.signedIn === "true"`),
      { label: "cross-tab draft addition aborted DISCARD logout" },
    )

    // Switch to EXPORT mode -> verify submit is disabled before Step 1 download -> click Step 1 -> verify DB still exists -> check Step 2 checkbox -> complete logout!
    await cdp.eval(`document.querySelector('input[name="logout-mode"][value="export_then_logout"]').click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("第一步：下载 JSON 备份文件")`), { label: "two-step export UI visible" })
    assert.equal(await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').disabled`), true, "Export logout submit MUST be disabled before download + confirmation")

    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("第一步：下载 JSON 备份文件")).click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector(".web-confirm-check input"))`), { label: "step 2 confirmation checkbox visible" })
    // After download ONLY, Account A MUST still be signed in AND submit still disabled until checkbox is checked!
    assert.equal(await cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn`), "true")
    assert.equal(await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').disabled`), true, "Export logout submit MUST stay disabled until user checks confirmation")

    await cdp.eval(`document.querySelector(".web-confirm-check input").click()`)
    await waitFor(() => cdp.eval(`!document.querySelector('form.web-modal-body button[type="submit"]').disabled`), { label: "export submit enabled after confirmation" })
    await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false"`), { label: "Account A logged out after two-step export confirmation" })

    const cleanupCheck = await cdp.eval(`(async () => {
      const dbName = "tt-tactics:web:account:" + encodeURIComponent("${accountA}") + ":v1";
      const dbs = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
      const stillExists = dbs.some(d => d.name === dbName);
      const lastAcc = localStorage.getItem("tt-tactics:web:last-account:v1");
      const draftServe = localStorage.getItem("tt-tactics:draft:v1:web:user:${accountA}:serve");
      const draftReceive = localStorage.getItem("tt-tactics:draft:v1:web:user:${accountA}:receive");
      return { stillExists, lastAcc, draftServe, draftReceive };
    })()`)
    assert.equal(cleanupCheck.stillExists, false, "Account A IndexedDB should be deleted on logout")
    assert.equal(cleanupCheck.lastAcc, null)
    assert.equal(cleanupCheck.draftServe, null)
    assert.equal(cleanupCheck.draftReceive, null)
    console.log("✔ 8. Cross-tab addition blocked DISCARD logout, two-step EXPORT required download + explicit confirmation, and final logout purged Account A completely")

    // 9. ROUND-2 BROWSER REGRESSION A: Open offline page stays open past sessionExpiresAt -> auto-locks WITHOUT reload or click!
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "login modal for A round-2" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-a@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!123");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "true"`), { label: "Account A signed in for round-2" })
    // Populate Account A IndexedDB cache
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]'))`), { label: "r1 cached for round-2" })
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)

    // Go offline, set sessionExpiresAt to now + 2200ms, reload offline ONCE, open Notebook, then DO NOT touch or reload!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.eval(`(() => {
      const last = JSON.parse(localStorage.getItem("tt-tactics:web:last-account:v1"));
      last.sessionExpiresAt = Date.now() + 2200;
      localStorage.setItem("tt-tactics:web:last-account:v1", JSON.stringify(last));
    })()`)
    await cdp.send("Page.reload", {})
    await waitFor(
      () => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "true" && document.querySelector(".web-sync-strip")?.textContent?.includes("离线模式")`),
      { label: "offline reopen valid before short expiry" },
    )
    // Open Notebook so cached routine is visibly open on screen!
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]'))`), { label: "r1 visibly open on offline page" })

    // Wait passively (no clicks, no reload!) -> live timer MUST auto-lock the open page once sessionExpiresAt elapses!
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false" && !document.body.innerText.includes("主战一三板") && document.querySelector(".web-sync-strip")?.textContent?.includes("会话已过期")`),
      { timeoutMs: 10_000, label: "open offline page auto-locked when sessionExpiresAt elapsed" },
    )
    console.log("✔ 9. Open offline page automatically locked and cleared cached UI as soon as sessionExpiresAt elapsed")

    // 10. ROUND-2 BROWSER REGRESSION B: Slow /api/auth/sign-out during SYNC logout + concurrent sibling-tab write into IndexedDB & draft -> preserves new data, locks account, blocks offline reopen, and resumes on re-login!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.send("Page.reload", {})
    await waitFor(() => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "true"`), { label: "Account A online for slow signOut test" })
    await cdp.eval(`document.querySelector(".rally-library-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('dialog.notebook-dialog [data-routine-id="${r1Id}"]'))`), { label: "r1 cached before slow signOut" })
    await cdp.eval(`document.querySelector('dialog.notebook-dialog .routine-icon-button')?.click()`)

    // Wrap window.fetch to delay /api/auth/sign-out response AFTER server revokes cookie, and during that delay
    // simulate a sibling tab inserting a new offline review into Account A's real IndexedDB + writing a new draft!
    const slowRaceRoundId = "71000000-0000-4000-8000-000000000009"
    await cdp.eval(`(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await origFetch(input, init);
        const url = typeof input === "string" ? input : input?.url || "";
        if (url.includes("/api/auth/sign-out")) {
          const dbName = "tt-tactics:web:account:" + encodeURIComponent("${accountA}") + ":v1";
          await new Promise((resolve, reject) => {
            const openReq = indexedDB.open(dbName, 1);
            openReq.onsuccess = () => {
              const db = openReq.result;
              const tx = db.transaction("queue", "readwrite");
              tx.objectStore("queue").put({
                queueId: "round:${slowRaceRoundId}",
                kind: "append_round",
                accountId: "${accountA}",
                routineId: "${r1Id}",
                roundId: "${slowRaceRoundId}",
                round: { id: "${slowRaceRoundId}", recordedAt: Date.now(), summary: "慢登出浏览器竞态新增实战", entries: [] },
                routineSnapshot: null,
                status: "pending",
                submittedOnce: false,
                submittedFingerprint: null,
                attempts: 0,
                nextRetryAt: 0,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                lastError: null,
                lastStatus: null
              });
              tx.oncomplete = () => { db.close(); resolve(); };
              tx.onerror = () => { db.close(); reject(tx.error); };
            };
            openReq.onerror = () => reject(openReq.error);
          });
          localStorage.setItem("tt-tactics:draft:v1:web:user:${accountA}:serve", ${JSON.stringify(completeDraftJson)});
          await new Promise(r => setTimeout(r, 350));
          window.fetch = origFetch;
        }
        return res;
      };
    })()`)

    // Trigger SYNC logout in LogoutModal
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录（切回游客）")`), { label: "Account A modal for slow SYNC logout" })
    await cdp.eval(`[...document.querySelectorAll("button")].find(b => b.textContent.includes("退出登录（切回游客）")).click()`)
    await waitFor(() => cdp.eval(`document.body.innerText.includes("退出登录前确认") && !document.querySelector('form.web-modal-body button[type="submit"]')?.disabled`), { label: "LogoutModal ready for slow SYNC" })
    await cdp.eval(`document.querySelector('input[name="logout-mode"][value="sync_then_logout"]').click()`)
    await cdp.eval(`document.querySelector('form.web-modal-body button[type="submit"]').click()`)

    // Must detect change after server sign-out, lock Account A, preserve queue + draft, and forbid offline reopen!
    await waitFor(
      () =>
        cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false" && document.querySelector(".web-sync-strip")?.textContent?.includes("会话已过期") && document.querySelector(".web-sync-strip")?.textContent?.includes("1 条待传实战已锁定保留")`),
      { label: "slow SYNC logout locked Account A and preserved concurrent review" },
    )
    const slowPreserved = await cdp.eval(`(async () => {
      const last = JSON.parse(localStorage.getItem("tt-tactics:web:last-account:v1") || "null");
      const draftExists = Boolean(localStorage.getItem("tt-tactics:draft:v1:web:user:${accountA}:serve"));
      const dbName = "tt-tactics:web:account:" + encodeURIComponent("${accountA}") + ":v1";
      const queue = await new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("queue", "readonly");
          const all = tx.objectStore("queue").getAll();
          all.onsuccess = () => { db.close(); resolve(all.result); };
          all.onerror = () => { db.close(); reject(all.error); };
        };
        req.onerror = () => reject(req.error);
      });
      return { last, draftExists, queue };
    })()`)
    assert.equal(slowPreserved.last?.expired, true, "last-account MUST be marked expired")
    assert.equal(slowPreserved.last?.active, false, "last-account MUST NOT remain active")
    assert.equal(slowPreserved.draftExists, true, "Sibling tab draft MUST survive slow SYNC signOut")
    assert.equal(slowPreserved.queue.length, 1, "Sibling tab queued review MUST survive slow SYNC signOut")
    assert.equal(slowPreserved.queue[0].status, "auth_paused")

    // Go offline and reload -> MUST remain locked (forbids offline reopen of revoked session!)
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
    await cdp.send("Page.reload", {})
    await waitFor(
      () => cdp.eval(`document.querySelector(".web-account-button")?.dataset.signedIn === "false" && document.querySelector(".web-sync-strip")?.textContent?.includes("1 条待传实战已锁定保留")`),
      { label: "offline reopen forbidden after locked slow signOut" },
    )

    // Go online and re-login Account A -> preserved sibling-tab review auto-flushes to SQLite!
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await cdp.eval(`document.querySelector(".web-account-button").click()`)
    await waitFor(() => cdp.eval(`Boolean(document.querySelector('input[autocomplete="username"]'))`), { label: "re-login modal after slow signOut" })
    await cdp.eval(`(() => {
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setVal(document.querySelector('input[autocomplete="username"]'), "browser-a@example.test");
      setVal(document.querySelector('input[type="password"]'), "StrongPassword!123");
    })()`)
    await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
    await waitFor(
      () =>
        cdp.eval(`(async () => {
          const res = await fetch("/api/routines", { credentials: "same-origin" });
          if (!res.ok) return false;
          const data = await res.json();
          const item = data.items.find(i => i.id === "${r1Id}");
          return item?.reviews?.some(r => r.id === "${slowRaceRoundId}") || false;
        })()`),
      { label: "re-login flushed preserved review from slow signOut race" },
    )
    console.log("✔ 10. Slow SYNC signOut preserved sibling-tab IndexedDB review & draft, locked offline reopen, and auto-flushed upon re-login")
    console.log("ALL REAL BROWSER OFFLINE REOPEN INTEGRATION CHECKS PASSED!")
  } finally {
    await chrome.close()
    await preview.close()
    await backend.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await runBrowserOfflineIntegration()
