import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { exportRoutine, exportRoutineLibrary, format, importRoutine, importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { startServer } from "../../server/src/index.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { startWebPreviewServer } from "../preview.mjs"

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

const EVIDENCE_DIR = process.env.TT_PLAYER_C_EVIDENCE_DIR
  ? path.resolve(process.env.TT_PLAYER_C_EVIDENCE_DIR)
  : fs.mkdtempSync(path.join(os.tmpdir(), "tt-player-c-evidence-"))
fs.mkdirSync(EVIDENCE_DIR, { recursive: true })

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

  async waitFor(predicateExpr, timeoutMs = 12_000, label = "condition") {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const ok = await this.eval(predicateExpr)
      if (ok) return ok
      await new Promise((r) => setTimeout(r, 120))
    }
    const bodyText = await this.eval(`document.body.innerText.slice(0, 600)`)
    throw new Error(`Timeout waiting for ${label}. Page text:\n${bodyText}`)
  }

  async navigate(url) {
    await this.send("Page.navigate", { url })
    await this.waitFor(`document.readyState === "complete" && !!document.querySelector(".rally-topbar")`, 15_000, `navigate ${url}`)
    await new Promise((r) => setTimeout(r, 250))
  }

  async setViewport(width, height, mobile = width < 600) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile,
    })
    await new Promise((r) => setTimeout(r, 150))
  }

  async setOffline(offline, latency = 0) {
    await this.send("Network.enable")
    await this.send("Network.emulateNetworkConditions", {
      offline,
      latency,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    })
  }

  async screenshot(filename) {
    const res = await this.send("Page.captureScreenshot", { format: "png" })
    const targetPath = path.join(EVIDENCE_DIR, filename)
    fs.writeFileSync(targetPath, Buffer.from(res.data, "base64"))
    return targetPath
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

async function launchBrowser(userDataDir) {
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
  return { proc, cdp }
}

async function clickButtonByText(cdp, text, scopeSelector = "body") {
  await cdp.waitFor(`(() => {
    const root = document.querySelector(${JSON.stringify(scopeSelector)})
    const btns = [...(root?.querySelectorAll("button, [role=menuitem]") ?? [])]
    const target = btns.find(b => !b.disabled && b.getClientRects().length && !b.closest("[hidden]") && b.textContent.replace(/\\s+/g, " ").trim().includes(${JSON.stringify(text)}))
    if (!target) return false
    target.click()
    return true
  })()`, 8000, `button "${text}" in ${scopeSelector}`)
  await new Promise((r) => setTimeout(r, 150))
}

async function setReactValue(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    return true
  })()`)
  assert.equal(ok, true, `Expected element ${selector}`)
  await new Promise((r) => setTimeout(r, 80))
}

async function signUpInUi(cdp, { username, password, inviteCode }) {
  await cdp.eval(`document.querySelector(".web-account-button").click()`)
  await cdp.waitFor(`!!document.querySelector("dialog[open], .modal")`, 8000, "account modal open")
  await clickButtonByText(cdp, "注册", ".web-tabs")
  await setReactValue(cdp, 'input[name="username"]', username)
  await setReactValue(cdp, 'input[name="password"]', password)
  await setReactValue(cdp, 'input[name="confirmPassword"]', password)
  await setReactValue(cdp, 'input[name="inviteCode"]', inviteCode)
  await cdp.eval(`document.querySelector('form.web-form button[type="submit"]').click()`)
  await cdp.waitFor(`document.querySelector(".web-account-button")?.dataset.signedIn === "true"`, 12_000, `signed up ${username}`)
  await new Promise((r) => setTimeout(r, 300))
}

async function signInInUi(cdp, { identifier, password }) {
  await cdp.eval(`document.querySelector(".web-account-button").click()`)
  await cdp.waitFor(`!!document.querySelector('input[autocomplete="username"]')`, 8000, "signin form")
  await setReactValue(cdp, 'input[autocomplete="username"]', identifier)
  await setReactValue(cdp, 'input[autocomplete="current-password"]', password)
  await clickButtonByText(cdp, "登录云端", "form.web-form")
  await cdp.waitFor(`document.querySelector(".web-account-button")?.dataset.signedIn === "true"`, 12_000, "signin complete")
  await new Promise((r) => setTimeout(r, 400))
}

async function signOutInUi(cdp) {
  await cdp.eval(`document.querySelector(".web-account-button").click()`)
  await cdp.waitFor(`document.body.innerText.includes("退出登录")`, 8000, "logout button")
  await clickButtonByText(cdp, "退出登录")
  await cdp.waitFor(`document.body.innerText.includes("确认退出", "dialog[open]")`, 8000, "logout modal")
  await cdp.eval(`document.querySelector("dialog[open] button[type=submit]").click()`)
  await cdp.waitFor(`document.querySelector(".web-account-button")?.dataset.signedIn === "false"`, 12_000, "signed out")
  await new Promise((r) => setTimeout(r, 300))
}

async function getPlayersBarText(cdp) {
  return cdp.eval(`(document.querySelector(".rally-court-players")?.textContent || "").replace(/\\s+/g, " ").trim()`)
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-player-c-srv-"))
  const dbPath = path.join(workDir, "main.sqlite")
  const ledgerPath = path.join(workDir, "ledger.sqlite")
  const profile1 = path.join(workDir, "chrome-device-1")
  const profile2 = path.join(workDir, "chrome-device-2")
  const authSecret = randomBytes(32).toString("hex")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()

  const probeBackend = await startServer({
    host: "127.0.0.1",
    port: 0,
    db: database.db,
    revocationLedgerPath: ledgerPath,
    authSecret,
    mailer,
    registrationMode: "invite-only",
  })
  const backendPort = Number(new URL(probeBackend.origin).port)
  const preview = await startWebPreviewServer({
    host: "127.0.0.1",
    port: 0,
    apiOrigin: probeBackend.origin,
  })
  await probeBackend.close()

  const srv = await startServer({
    host: "127.0.0.1",
    port: backendPort,
    db: database.db,
    revocationLedgerPath: ledgerPath,
    authSecret,
    appOrigin: preview.origin,
    mailer,
    registrationMode: "invite-only",
  })

  const results = {}
  const screenshots = []
  let b1, b2

  try {
    const invite = srv.authService.invites.createInvite({ maxUses: 10, expiresInMs: 600_000, label: "player-c-browser" })

    b1 = await launchBrowser(profile1)
    b2 = await launchBrowser(profile2)
    const d1 = b1.cdp
    const d2 = b2.cdp

    await d1.setViewport(1280, 800, false)
    await d2.setViewport(1280, 800, false)

    // 1. 新账号右手双反
    await d1.navigate(preview.origin)
    await signUpInUi(d1, { username: "playerA", password: "Password123!", inviteCode: invite.code })
    const bar1 = await getPlayersBarText(d1)
    assert.match(bar1, /我方.*右手/, `Scenario 1 expected right hand: ${bar1}`)
    assert.match(bar1, /对手.*右手/, `Scenario 1 expected opponent right hand: ${bar1}`)
    results["1_new_account_right_dual_inverted"] = { pass: true, bar: bar1 }

    // 2. 左手异胶保存刷新重开
    await d1.eval(`document.querySelector(".web-account-button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "account player profile card")
    await d1.waitFor('document.querySelector(".web-player-profile-effective")?.textContent.includes("双反")', 8000, "default profile loaded")
    const effectiveInit = await d1.eval(`document.querySelector(".web-player-profile-effective").textContent`)
    assert.match(effectiveInit, /右手 · 双反/)
    await clickButtonByText(d1, "左手", '[data-testid="account-player-profile"]')
    await setReactValue(d1, 'select[aria-label="我的默认正手胶皮"]', "short")
    await setReactValue(d1, 'select[aria-label="我的默认反手胶皮"]', "longOx")
    await clickButtonByText(d1, "保存我的球员设置", '[data-testid="account-player-profile"]')
    await d1.waitFor(`document.querySelector(".web-player-profile-effective").textContent.includes("左手 · 正手正胶 / 反手长胶单胶皮")`, 8000, "saved profile")
    screenshots.push(await d1.screenshot("01-desktop-account-player-profile.png"))
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)
    await d1.navigate(preview.origin)
    const bar2 = await getPlayersBarText(d1)
    assert.match(bar2, /左手/, `Scenario 2 expected left hand after reload: ${bar2}`)
    assert.match(bar2, /正胶/, `Scenario 2 expected short pips after reload: ${bar2}`)
    assert.match(bar2, /长胶/, `Scenario 2 expected long pips after reload: ${bar2}`)
    assert.match(bar2, /对手.*右手/, `Scenario 2 opponent stays right: ${bar2}`)
    results["2_left_mixed_rubbers_persist_reload"] = { pass: true, bar: bar2 }

    // 3. 保存套路新建 (create serve routine -> save -> new blank uses personal defaults)
    await clickButtonByText(d1, "勾手侧下发正手短")
    await d1.waitFor('!!document.querySelector(".rally-example-banner")', 8000, "example overview")
    await clickButtonByText(d1, "保存套路")
    await d1.waitFor(`document.body.innerText.includes("套路名称")`, 8000, "save dialog")
    await setReactValue(d1, 'input[aria-label="套路名称"]', "历史左手异胶套路")
    await clickButtonByText(d1, "保存", "dialog[open], .modal")
    await d1.waitFor(`document.querySelector(".rally-toast")?.textContent.includes("已保存")`, 8000, "saved toast")
    assert.equal(await d1.eval('!!document.querySelector(".rally-example-banner")'), false)
    const bar3 = await getPlayersBarText(d1)
    assert.match(bar3, /左手.*正胶.*长胶/, `Scenario 3 new blank after save keeps personal default: ${bar3}`)
    results["3_save_routine_then_new_uses_defaults"] = { pass: true, bar: bar3 }

    // 4. 发接发切换
    await clickButtonByText(d1, "我接发", ".rally-mode-switch")
    await d1.waitFor(`document.body.innerText.includes("对手发球")`, 8000, "receive mode")
    const bar4 = await getPlayersBarText(d1)
    assert.match(bar4, /左手.*正胶.*长胶/, `Scenario 4 blank receive uses personal default: ${bar4}`)
    results["4_switch_serve_receive_blank_uses_defaults"] = { pass: true, bar: bar4 }

    // 5. 退出重登
    await signOutInUi(d1)
    await signInInUi(d1, { identifier: "playerA", password: "Password123!" })
    const bar5 = await getPlayersBarText(d1)
    assert.match(bar5, /左手.*正胶.*长胶/, `Scenario 5 relogin restores cloud defaults: ${bar5}`)
    results["5_logout_relogin_restores_defaults"] = { pass: true, bar: bar5 }

    // 6. 两个独立浏览器上下文同账号云同步
    await d2.navigate(preview.origin)
    await signInInUi(d2, { identifier: "playerA", password: "Password123!" })
    const bar6Init = await getPlayersBarText(d2)
    assert.match(bar6Init, /左手.*正胶.*长胶/, `Scenario 6 device 2 loads cloud defaults: ${bar6Init}`)
    await d2.eval(`document.querySelector(".web-account-button").click()`)
    await d2.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "d2 profile")
    await clickButtonByText(d2, "右手", '[data-testid="account-player-profile"]')
    await setReactValue(d2, 'select[aria-label="我的默认正手胶皮"]', "raw")
    await setReactValue(d2, 'select[aria-label="我的默认反手胶皮"]', "hardAnti")
    await clickButtonByText(d2, "保存我的球员设置", '[data-testid="account-player-profile"]')
    await d2.waitFor(`document.querySelector(".web-player-profile-effective").textContent.includes("右手 · 正手生胶 / 反手硬防弧")`, 8000, "d2 saved")
    await d1.navigate(preview.origin)
    const bar6Synced = await getPlayersBarText(d1)
    assert.match(bar6Synced, /右手.*生胶.*硬防弧/, `Scenario 6 device 1 synced from device 2: ${bar6Synced}`)
    results["6_two_browsers_cloud_sync"] = { pass: true, device2Initial: bar6Init, device1Synced: bar6Synced }

    // 7. A/B 轮换隔离
    await signOutInUi(d1)
    await signUpInUi(d1, { username: "playerB", password: "Password123!", inviteCode: invite.code })
    const bar7BInit = await getPlayersBarText(d1)
    assert.match(bar7BInit, /我方.*右手/, `Scenario 7 Account B starts clean right: ${bar7BInit}`)
    assert.ok(!bar7BInit.includes("硬防弧"), `Scenario 7 Account B must NOT inherit Account A rubbers: ${bar7BInit}`)
    await signOutInUi(d1)
    await signInInUi(d1, { identifier: "playerA", password: "Password123!" })
    const bar7AReturn = await getPlayersBarText(d1)
    assert.match(bar7AReturn, /右手.*生胶.*硬防弧/, `Scenario 7 Account A retains its own defaults: ${bar7AReturn}`)
    results["7_account_a_b_isolation"] = { pass: true, accountB: bar7BInit, accountA: bar7AReturn }

    // 8. 游客设置登录退出保护 (on Device 2)
    await signOutInUi(d2)
    await d2.navigate(preview.origin)
    await d2.eval(`document.querySelector(".rally-court-players button").click()`)
    await d2.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "guest workbench settings")
    await clickButtonByText(d2, "左手", "fieldset")
    await setReactValue(d2, 'select[aria-label="我方反手胶皮"]', "longSponge")
    await clickButtonByText(d2, "保存为我的默认设置", '[data-testid="workbench-player-defaults"]')
    await d2.waitFor(`document.querySelector('[data-testid="workbench-player-defaults"]').textContent.includes("左手 · 正手反胶 / 反手长胶带海绵")`, 8000, "guest default saved")
    await d2.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)
    await signInInUi(d2, { identifier: "playerA", password: "Password123!" })
    const bar8SignedIn = await getPlayersBarText(d2)
    assert.match(bar8SignedIn, /右手.*生胶.*硬防弧/, `Scenario 8 Account A NOT polluted by guest: ${bar8SignedIn}`)
    await signOutInUi(d2)
    await d2.navigate(preview.origin)
    const bar8GuestAfter = await getPlayersBarText(d2)
    assert.match(bar8GuestAfter, /左手.*长胶/, `Scenario 8 Guest defaults preserved after login/logout: ${bar8GuestAfter}`)
    results["8_guest_login_logout_protection"] = { pass: true, signedIn: bar8SignedIn, guestAfterLogout: bar8GuestAfter }

    // 9. 改默认后历史打开编辑保真 (Account A's default is now 右手·生胶/硬防弧, open routine saved with 左手·正胶/长胶单胶皮)
    await clickButtonByText(d1, "套路笔记本")
    await d1.waitFor(`document.body.innerText.includes("历史左手异胶套路")`, 8000, "notebook list")
    await clickButtonByText(d1, "历史左手异胶套路", "dialog[open]")
    await d1.waitFor(`document.body.innerText.includes("编辑套路")`, 8000, "routine detail")
    await clickButtonByText(d1, "编辑套路")
    await d1.waitFor(`document.body.innerText.includes("正在编辑：历史左手异胶套路")`, 8000, "editing historical routine")
    const bar9 = await getPlayersBarText(d1)
    assert.match(bar9, /左手.*正胶.*长胶/, `Scenario 9 historical routine retains its own hand/rubbers: ${bar9}`)
    results["9_historical_routine_fidelity"] = { pass: true, bar: bar9 }
    const savedRoutine = await d1.eval(`fetch("/api/routines").then(response => response.json()).then(data =>
      data.items.find(item => item.title === "历史左手异胶套路"))`)
    const shared = importRoutine(exportRoutine(savedRoutine))
    assert.equal(shared.myHand, "left")
    assert.deepEqual(shared.steps[0].rubbers.me, { fh: "short", bh: "longOx" })
    const { myHand, ...oldRoutine } = shared
    const { rubbers, ...oldServe } = oldRoutine.steps[0]
    oldRoutine.steps = [oldServe, ...oldRoutine.steps.slice(1)]
    const legacy = importRoutine(JSON.stringify({ format, version: 1, routine: oldRoutine }))
    const [currentBackup, legacyBackup] = importRoutineLibrary(exportRoutineLibrary([shared, legacy]))
    assert.deepEqual(currentBackup, shared)
    assert.deepEqual(legacyBackup, legacy)
    assert.equal(legacy.myHand, "right")
    assert.equal(legacy.steps[0].rubbers, undefined)
    results["14_new_and_legacy_backup_share_roundtrip"] = { pass: true }


    // 10. 临时设置不改默认
    await d1.eval(`document.querySelector(".rally-court-players button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "workbench settings")
    await clickButtonByText(d1, "右手", "fieldset")
    await setReactValue(d1, 'select[aria-label="我方正手胶皮"]', "softAnti")
    screenshots.push(await d1.screenshot("02-desktop-workbench-player-settings.png"))
    await clickButtonByText(d1, "完成", "dialog[open], .modal")
    const bar10Temp = await getPlayersBarText(d1)
    assert.match(bar10Temp, /软防弧/, `Scenario 10 temporary edit applies to current draft: ${bar10Temp}`)
    await d1.eval(`document.querySelector('button[aria-label="更多操作"], button[aria-label="更多"]').click()`)
    await clickButtonByText(d1, "新建套路")
    await new Promise((r) => setTimeout(r, 200))
    const bar10New = await getPlayersBarText(d1)
    assert.match(bar10New, /右手.*生胶.*硬防弧/, `Scenario 10 new blank still uses saved personal default: ${bar10New}`)
    results["10_temporary_edit_does_not_mutate_default"] = { pass: true, tempBar: bar10Temp, newBlankBar: bar10New }

    // 11. 已有草稿和模拟延迟
    await clickButtonByText(d1, "我接发", ".rally-mode-switch")
    await clickButtonByText(d1, "勾手")
    await d1.eval(`document.querySelector(".rally-court-players button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "draft temp hand")
    await clickButtonByText(d1, "左手", "fieldset")
    await clickButtonByText(d1, "完成", "dialog[open], .modal")
    await d1.setOffline(false, 450)
    await d1.navigate(preview.origin)
    await new Promise((r) => setTimeout(r, 900))
    const bar11 = await getPlayersBarText(d1)
    assert.match(bar11, /左手/, `Scenario 11 delayed preferences must NOT overwrite restored draft: ${bar11}`)
    await d1.setOffline(false, 0)
    results["11_restored_draft_survives_delayed_prefs"] = { pass: true, bar: bar11 }
    // Switching modes and trying a tutorial must preserve both persisted drafts.
    const readDrafts = () => d1.eval(`Object.fromEntries(Object.keys(localStorage)
      .filter(key => key.startsWith("tt-tactics:draft:v1:web:user:"))
      .map(key => [key, localStorage.getItem(key)]))`)
    const beforeSwitch = await readDrafts()
    const receiveKey = Object.keys(beforeSwitch).find(key => key.endsWith(":receive"))
    assert.ok(receiveKey)
    await clickButtonByText(d1, "我发球", ".rally-mode-switch")
    assert.match(await getPlayersBarText(d1), /软防弧/)
    const both = await readDrafts()
    assert.equal(both[receiveKey], beforeSwitch[receiveKey])
    assert.ok(Object.keys(both).some(key => key.endsWith(":serve")))
    await d1.navigate(preview.origin)
    const activeMode = () => d1.eval(`document.querySelector('.rally-mode-switch [aria-pressed="true"]')?.textContent`)
    assert.equal(await activeMode(), "我接发") // Switching alone did not modify the older serve draft.
    assert.match(await getPlayersBarText(d1), /左手/)
    await d1.eval(`document.querySelector('button[aria-label="更多操作"]').click()`)
    await clickButtonByText(d1, "新手教程", ".rally-overflow-menu")
    await clickButtonByText(d1, "下一步", "dialog[open]")
    await clickButtonByText(d1, "体验示例套路", "dialog[open]")
    await clickButtonByText(d1, "体验此示例", "dialog[open]")
    await d1.eval(`document.querySelector('button[aria-label="更多操作"]').click()`)
    await clickButtonByText(d1, "球路详情", ".rally-overflow-menu")
    await clickButtonByText(d1, "回放球路", "dialog[open]")
    const ball = '.notebook-flight circle[fill="var(--tt-ball)"][r="3"]'
    await d1.waitFor(`!!document.querySelector('${ball}')`, 3000, "replay started")
    await d1.waitFor(`!document.querySelector('${ball}')`, 15000, "replay completed")
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭']").click()`)
    await clickButtonByText(d1, "退出示例")
    assert.equal(await activeMode(), "我接发")
    assert.match(await getPlayersBarText(d1), /左手/)
    assert.deepEqual(await readDrafts(), both)
    results.draft_mode_tutorial_and_replay = { pass: true }


    // 13. 对手偏好不丢 (test before offline)
    await d1.eval(`document.querySelector(".rally-court-players button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "repertoire open")
    await d1.eval(`(() => {
      const det = document.querySelector("dialog[open] details, .modal details")
      if (det) det.open = true
      const clearBtn = [...document.querySelectorAll("dialog[open] button, .modal button")].find(b => b.textContent.trim() === "清空")
      clearBtn?.click()
    })()`)
    await new Promise((r) => setTimeout(r, 150))
    await clickButtonByText(d1, "完成", "dialog[open], .modal")
    await new Promise((r) => setTimeout(r, 300))
    // Now update personal default in Account Settings -> opponent receive filter ("清空" -> ["none"]) must survive!
    await d1.eval(`document.querySelector(".web-account-button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "account profile for 13")
    await clickButtonByText(d1, "左手", '[data-testid="account-player-profile"]')
    await clickButtonByText(d1, "保存我的球员设置", '[data-testid="account-player-profile"]')
    await d1.waitFor(`document.querySelector(".web-player-profile-effective").textContent.includes("左手 · 正手生胶 / 反手硬防弧")`, 8000, "saved 13")
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)
    await d1.eval(`document.querySelector(".rally-court-players button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "check opponent filter survived")
    const repSummary = await d1.eval(`document.querySelector("dialog[open] details summary, .modal details summary").textContent`)
    assert.match(repSummary, /0\//, `Scenario 13 opponent receive filter must survive personal default save: ${repSummary}`)
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)
    results["13_opponent_receive_preferences_preserved"] = { pass: true, summary: repSummary.trim() }

    // 12. 离线重连同步版本冲突
    await d1.setOffline(true)
    await d1.eval(`document.querySelector(".web-account-button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "offline profile card")
    await clickButtonByText(d1, "右手", '[data-testid="account-player-profile"]')
    await setReactValue(d1, 'select[aria-label="我的默认正手胶皮"]', "short")
    await clickButtonByText(d1, "保存我的球员设置", '[data-testid="account-player-profile"]')
    await d1.waitFor(`document.querySelector('[data-testid="account-player-profile"]').textContent.includes("离线待同步")`, 8000, "offline pending badge")
    screenshots.push(await d1.screenshot("03-desktop-offline-pending-profile.png"))
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)

    // Meanwhile Device 2 logs into Account A and updates cloud (creating version conflict)
    await signInInUi(d2, { identifier: "playerA", password: "Password123!" })
    await d2.eval(`document.querySelector(".web-account-button").click()`)
    await d2.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "d2 conflict writer")
    await setReactValue(d2, 'select[aria-label="我的默认正手胶皮"]', "inverted")
    await setReactValue(d2, 'select[aria-label="我的默认反手胶皮"]', "inverted")
    await clickButtonByText(d2, "保存我的球员设置", '[data-testid="account-player-profile"]')
    await d2.waitFor(`document.querySelector(".web-player-profile-effective").textContent.includes("双反")`, 8000, "d2 cloud update")

    // Bring Device 1 back online -> reload -> conflict box appears!
    await d1.setOffline(false)
    await d1.navigate(preview.origin)
    await d1.eval(`document.querySelector(".web-account-button").click()`)
    await d1.waitFor(`document.querySelector('[data-testid="account-player-profile"]')?.textContent.includes("版本冲突")`, 10_000, "conflict detected on reconnect")
    screenshots.push(await d1.screenshot("04-desktop-conflict-resolution.png"))
    await clickButtonByText(d1, "采用云端最新", '[data-testid="account-player-profile"]')
    await d1.waitFor(`!document.querySelector('[data-testid="account-player-profile"]').textContent.includes("版本冲突")`, 8000, "conflict resolved")
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)
    results["12_offline_reconnect_and_conflict"] = { pass: true }

    // 16. 手机窄屏 (390x844) 和桌面 (1280x800) 实际交互与零横向溢出
    await d1.setViewport(390, 844, true)
    await d1.eval(`document.querySelector(".web-account-button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="account-player-profile"]')`, 8000, "mobile account modal")
    const mobileAccountOverflow = await d1.eval(`document.documentElement.scrollWidth - window.innerWidth`)
    assert.ok(mobileAccountOverflow <= 1, `Mobile AccountModal horizontal overflow: ${mobileAccountOverflow}`)
    screenshots.push(await d1.screenshot("05-mobile-390-account-player-profile.png"))
    await d1.eval(`document.querySelector("dialog[open] button[aria-label='关闭'], .modal button[aria-label='关闭']")?.click()`)

    await d1.eval(`document.querySelector(".rally-court-players button").click()`)
    await d1.waitFor(`!!document.querySelector('[data-testid="workbench-player-defaults"]')`, 8000, "mobile workbench settings")
    const mobileWorkbenchOverflow = await d1.eval(`document.documentElement.scrollWidth - window.innerWidth`)
    assert.ok(mobileWorkbenchOverflow <= 1, `Mobile PlayerSettings horizontal overflow: ${mobileWorkbenchOverflow}`)
    screenshots.push(await d1.screenshot("06-mobile-390-workbench-player-settings.png"))
    results["16_mobile_390_and_desktop_1280_layout"] = {
      pass: true,
      mobileAccountOverflow,
      mobileWorkbenchOverflow,
    }

    await clickButtonByText(d1, "右手", "dialog[open] fieldset")
    await setReactValue(d1, 'select[aria-label="我方反手胶皮"]', "short")
    await clickButtonByText(d1, "完成", "dialog[open]")
    assert.match(await getPlayersBarText(d1), /右手.*正胶/)

    const pagesOrigin = process.env.TT_PLAYER_C_PAGES_ORIGIN
    if (pagesOrigin) {
      await d2.navigate(pagesOrigin)
      await d2.eval(`document.querySelector(".rally-court-players button").click()`)
      await clickButtonByText(d2, "左手", "dialog[open] fieldset")
      await setReactValue(d2, 'select[aria-label="我方反手胶皮"]', "raw")
      await clickButtonByText(d2, "保存为我的默认设置", '[data-testid="workbench-player-defaults"]')
      await d2.waitFor(`document.querySelector(".rally-player-defaults-feedback")?.textContent.includes("已保存为本机个人默认")`)
      await d2.navigate(pagesOrigin)
      const pagesProfile = await getPlayersBarText(d2)
      assert.match(pagesProfile, /我方左手.*生胶.*对手右手.*双反/)
      results.pages_production_build_local_persistence = { pass: true, bar: pagesProfile }
      screenshots.push(await d2.screenshot("07-pages-default-profile.png"))
    }

    const reportPath = path.join(EVIDENCE_DIR, "report.json")
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ evidenceDir: EVIDENCE_DIR, results, screenshots }, null, 2),
      "utf8",
    )
    console.log(JSON.stringify({ ok: true, evidenceDir: EVIDENCE_DIR, reportPath, screenshots, results }, null, 2))
    await srv.close()
  } finally {
    b1?.cdp.close()
    b2?.cdp.close()
    b1?.proc.kill("SIGKILL")
    b2?.proc.kill("SIGKILL")
    await preview.close().catch(() => {})
    await srv.close().catch(() => {})
    database.close()
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
