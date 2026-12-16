import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { createMemoryAccountBackendFactory } from "../src/account-cache.mjs"
import { createAuthClient } from "../src/auth-client.mjs"
import { createOfflineAccountStorage } from "../src/offline-account-storage.mjs"

const ORIGIN = "http://127.0.0.1:3001"
const DAY_MS = 24 * 60 * 60 * 1000
const BASE_STEPS = [
  {
    family: "hook",
    spin: "sideUnder",
    zone: "fh-short",
    strength: "medium",
    position: -1,
    pace: "normal",
    distance: 30,
  },
  { tech: "fhPushControl", zone: "bh-long" },
  { tech: "bhRushUnder", zone: "fh-long" },
]

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  }
}

function createCookieFetch(app, { getOffline = () => false } = {}) {
  const cookies = new Map()
  return {
    cookies,
    async fetch(url, init = {}) {
      if (getOffline()) {
        throw new TypeError("Failed to fetch (simulated offline)")
      }
      const headers = new Headers(init.headers ?? {})
      headers.set("Origin", ORIGIN)
      const cookieHeader = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
      if (cookieHeader) headers.set("Cookie", cookieHeader)
      const fullUrl = url.startsWith("http") ? url : `${ORIGIN}${url}`
      const res = await app.request(fullUrl, { ...init, headers })
      const setCookies =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [res.headers.get("set-cookie")].filter(Boolean)
      for (const raw of setCookies) {
        const pair = raw.split(";")[0]
        const idx = pair.indexOf("=")
        if (idx === -1) continue
        const name = pair.slice(0, idx).trim()
        const val = pair.slice(idx + 1).trim()
        if (!val || /max-age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, val)
      }
      return res
    },
  }
}

test("Batch 6 E2E: 30-day trash restore/purge, full JSON export, 7-day deletion/cancel/purge, offline guard, and cross-account mismatch protection", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-web-b6-"))
  const dbPath = path.join(dir, "b6-web.sqlite")
  const ledgerPath = path.join(dir, "b6-web-ledger.sqlite")
  const database = openDatabase({ dbPath })
  let currentNow = 1_770_000_000_000
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })
  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: randomBytes(32).toString("hex"),
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      REVOCATION_LEDGER_PATH: ledgerPath,
    },
    { host: "127.0.0.1", port: 3001 },
  )
  const authService = createAuthService({ db: database.db, authConfig, mailer, now })
  const app = createApp({ db: database.db, auth: authService, now })

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  let offline = false
  const browserA = createCookieFetch(app, { getOffline: () => offline })
  const authClient = createAuthClient({ fetchImpl: browserA.fetch })
  const localStorage = createMemoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()

  // Register & verify Account A and Account B.
  async function registerAndVerify(name, email, password) {
    await authClient.signUp({ name, email, password })
    const mail = mailer.latestFor(email, "verify-email")
    const verifyRes = await browserA.fetch(`/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`)
    assert.equal(verifyRes.status, 200)
  }

  await registerAndVerify("独立站甲", "web-a@example.test", "WebPassA!123")
  await registerAndVerify("独立站乙", "web-b@example.test", "WebPassB!456")

  const sessionA = await authClient.signIn({ email: "web-a@example.test", password: "WebPassA!123" })
  assert.equal(sessionA.status, "authenticated")
  const accountA = sessionA.user

  let trashedNotified = 0
  const storageA = createOfflineAccountStorage({
    accountId: accountA.id,
    accountBackend: backendFactory.createForAccount(accountA.id),
    fetchImpl: browserA.fetch,
    getLocalStorage: () => localStorage,
    isNavigatorOnline: () => !offline,
    now,
    onRoutineTrashed: () => {
      trashedNotified += 1
    },
  })

  // Create two routines for Account A.
  const r1 = await storageA.saveRoutine(
    {
      title: "套路一（回收站恢复）",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "using",
      category: "比赛",
      note: "保留笔记",
      steps: BASE_STEPS,
    },
    { newId: randomUUID() },
  )
  const r2 = await storageA.saveRoutine(
    {
      title: "套路二（彻底删除）",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "practice",
      category: "",
      note: "",
      steps: BASE_STEPS,
    },
    { newId: randomUUID() },
  )

  // Soft-delete both into 30-day trash.
  await storageA.deleteRoutine(r1)
  await storageA.deleteRoutine(r2)
  assert.equal(trashedNotified, 2)
  assert.equal((await storageA.listRoutines()).length, 0)

  const trashList = await storageA.listTrashedRoutines()
  assert.equal(trashList.items.length, 2)

  // Restore r1 -> returns to active list AND local IndexedDB cache!
  const trashR1 = trashList.items.find((item) => item.id === r1.id)
  const trashR2 = trashList.items.find((item) => item.id === r2.id)
  const restored = await storageA.restoreTrashedRoutine(trashR1)
  assert.equal(restored.id, r1.id)
  assert.equal((await storageA.listRoutines()).length, 1)

  // Permanently delete r2 from trash.
  await storageA.permanentlyDeleteTrashedRoutine(trashR2)
  assert.equal((await storageA.listTrashedRoutines()).items.length, 0)

  // Full JSON export before deletion -> standard v1-v7 libraryJson is importable!
  const exported = await storageA.exportAccountArchive()
  assert.equal(exported.data.format, "tt-tactics/account-export")
  assert.equal(exported.summary.activeRoutineCount, 1)
  const parsedLibrary = importRoutineLibrary(exported.libraryJson)
  assert.equal(parsedLibrary.length, 1)
  assert.equal(parsedLibrary[0].title, "套路一（回收站恢复）")

  // Offline protection: all Batch 6 trash/export/deletion operations fail cleanly with OFFLINE_UNAVAILABLE!
  offline = true
  for (const fn of [
    () => storageA.listTrashedRoutines(),
    () => storageA.restoreTrashedRoutine(trashR1),
    () => storageA.permanentlyDeleteTrashedRoutine(trashR2),
    () => storageA.emptyTrash(),
    () => storageA.exportAccountArchive(),
    () => storageA.getAccountDeletionStatus(),
    () => storageA.requestAccountDeletion({ currentPassword: "WebPassA!123", confirmEmail: "web-a@example.test" }),
    () => storageA.cancelAccountDeletion(),
  ]) {
    await assert.rejects(fn, (err) => err?.code === "OFFLINE_UNAVAILABLE")
  }
  // Offline local cache still has restored r1!
  assert.equal((await storageA.listRoutines()).length, 1)
  offline = false

  // Account-switch protection: if cookie switches to Account B while storageA is still open,
  // every Batch 6 call from storageA is blocked with 409 ACCOUNT_MISMATCH!
  let mismatchCount = 0
  storageA.setAuthMismatchHandler(() => {
    mismatchCount += 1
  })
  const sessionB = await authClient.signIn({ email: "web-b@example.test", password: "WebPassB!456" })
  assert.equal(sessionB.status, "authenticated")
  for (const fn of [
    () => storageA.listTrashedRoutines(),
    () => storageA.exportAccountArchive(),
    () => storageA.requestAccountDeletion({ currentPassword: "WebPassA!123", confirmEmail: "web-a@example.test" }),
    () => storageA.cancelAccountDeletion(),
  ]) {
    await assert.rejects(fn, (err) => err?.status === 409 && err?.code === "ACCOUNT_MISMATCH")
  }
  assert.equal(mismatchCount, 4)

  // Switch back to Account A, request deletion (7-day grace), verify getSession reflects pending, cancel, re-request, expire -> deleted!
  await authClient.signIn({ email: "web-a@example.test", password: "WebPassA!123" })
  const pending = await storageA.requestAccountDeletion({
    currentPassword: "WebPassA!123",
    confirmEmail: "web-a@example.test",
  })
  assert.equal(pending.status, "pending")
  const liveSess = await authClient.getSession()
  assert.equal(liveSess.accountDeletion?.status, "pending")

  const canceled = await storageA.cancelAccountDeletion()
  assert.equal(canceled.status, "active")

  await storageA.requestAccountDeletion({
    currentPassword: "WebPassA!123",
    confirmEmail: "web-a@example.test",
  })
  currentNow += 7 * DAY_MS

  const expiredSess = await authClient.getSession()
  assert.equal(expiredSess.status, "deleted")

  // Client purges local cache cleanly when deleted; Account B unaffected.
  await storageA.purgeLocalAccountData()
  assert.equal(backendFactory.hasDatabase(accountA.id), false)
  assert.equal(storageA.isDisposed(), true)
  await assert.rejects(() => storageA.listTrashedRoutines(), (err) => err?.code === "SESSION_DISPOSED")
})
