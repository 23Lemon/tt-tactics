import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createDraft, updateServe } from "../../app/rally/rally-domain.mjs"
import { importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { createMemoryAccountBackendFactory } from "../src/account-cache.mjs"
import {
  resolveDeletedAccountSessionDecision,
  shouldPurgeOnAuthMismatch,
} from "../src/account-deletion-guard.mjs"
import { createAuthClient } from "../src/auth-client.mjs"
import { createOfflineAccountStorage } from "../src/offline-account-storage.mjs"
import { createWebDraftStorage, inspectWebDrafts } from "../src/scoped-drafts.mjs"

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
    const username = email.split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "_")
    await authClient.signUp({ username, name, email, password })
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

  const expiredSess = await authClient.getSession({ expectedAccountId: accountA.id })
  assert.equal(expiredSess.status, "deleted")
  assert.equal(expiredSess.deletedAccountConfirmed, true)
  assert.equal(expiredSess.deletedAccountId, accountA.id)

  // Client purges local cache cleanly when server confirmed the exact account was deleted; Account B unaffected.
  await storageA.purgeLocalAccountData()
  assert.equal(backendFactory.hasDatabase(accountA.id), false)
  assert.equal(storageA.isDisposed(), true)
  await assert.rejects(() => storageA.listTrashedRoutines(), (err) => err?.code === "SESSION_DISPOSED")
})

test("Batch 6 regression: cross-tab deleted Account B cookie NEVER purges Tab A's unsynced Account A data, and stale async deleted responses are ignored", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-web-b6-race-"))
  const dbPath = path.join(dir, "b6-race.sqlite")
  const ledgerPath = path.join(dir, "b6-race-ledger.sqlite")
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
  const sharedBrowser = createCookieFetch(app, { getOffline: () => offline })
  const authClient = createAuthClient({ fetchImpl: sharedBrowser.fetch })
  const localStorage = createMemoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()

  async function registerAndVerify(name, email, password) {
    const username = email.split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "_")
    await authClient.signUp({ username, name, email, password })
    const mail = mailer.latestFor(email, "verify-email")
    assert.equal((await sharedBrowser.fetch(`/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`)).status, 200)
  }

  await registerAndVerify("标签甲", "tab-a@example.test", "TabPassA!123")
  await registerAndVerify("标签乙", "tab-b@example.test", "TabPassB!456")

  // 1. Tab A signs in as Account A, caches a routine, saves a draft, and records an OFFLINE review in Account A's queue!
  const sessionA = await authClient.signIn({ email: "tab-a@example.test", password: "TabPassA!123" })
  const accountA = sessionA.user
  const backendA = backendFactory.createForAccount(accountA.id)
  let mismatchEventsA = []
  const storageA = createOfflineAccountStorage({
    accountId: accountA.id,
    accountBackend: backendA,
    fetchImpl: sharedBrowser.fetch,
    getLocalStorage: () => localStorage,
    isNavigatorOnline: () => !offline,
    now,
    onAuthMismatch: (info) => mismatchEventsA.push(info),
  })

  const routineA = await storageA.saveRoutine(
    {
      title: "甲的离线待传套路",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "using",
      category: "",
      note: "",
      steps: BASE_STEPS,
    },
    { newId: randomUUID() },
  )
  // Save local draft for Account A.
  const draftStoreA = createWebDraftStorage(accountA.id, () => localStorage)
  const emptyDraftA = createDraft("serve")
  const draftA = updateServe(emptyDraftA, { family: "hook", spin: "sideUnder", zone: "fh-short" })
  draftStoreA.store("serve", emptyDraftA, draftA)
  assert.equal(inspectWebDrafts(accountA.id, localStorage).hasUnsaved, true)
  // Record an offline round review in Account A's queue!
  offline = true
  await storageA.saveRoundReview(routineA.id, {
    id: randomUUID(),
    recordedAt: now(),
    summary: "甲的离线实战不可丢",
    entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 2 }],
  })
  assert.equal((await backendA.listQueue()).length, 1)
  offline = false

  // 2. Another tab (same browser cookies!) signs in as Account B, requests deletion, and Account B expires & is purged after 7 days!
  const sessionB = await authClient.signIn({ email: "tab-b@example.test", password: "TabPassB!456" })
  const accountB = sessionB.user
  const storageB = createOfflineAccountStorage({
    accountId: accountB.id,
    accountBackend: backendFactory.createForAccount(accountB.id),
    fetchImpl: sharedBrowser.fetch,
    getLocalStorage: () => localStorage,
    now,
  })
  await storageB.requestAccountDeletion({
    currentPassword: "TabPassB!456",
    confirmEmail: "tab-b@example.test",
  })
  currentNow += 7 * DAY_MS
  assert.equal((await app.runMaintenance()).deletions.purgedCount, 1)

  // 3. Now browser still holds Account B's deleted session cookie!
  //    Snapshot Account B's deleted cookie so we can test both business route AND getSession cleanly.
  const deletedBCookiesSnapshot = new Map(sharedBrowser.cookies)

  //    3a. Business call from storageA (sends X-TT-Expected-Account: accountA.id with Account B's deleted cookie):
  //        Server returns 401 ACCOUNT_DELETED with deletedAccountMatchesExpected: false -> MUST NOT purge Account A!
  await assert.rejects(() => storageA.listRoutines(), (err) => err?.status === 401 && err?.code === "ACCOUNT_DELETED")
  assert.equal(mismatchEventsA.length, 1)
  assert.equal(mismatchEventsA[0].deletedAccountConfirmed, false)
  assert.equal(mismatchEventsA[0].deletedAccountId, null)
  assert.equal(shouldPurgeOnAuthMismatch({ info: mismatchEventsA[0], activeAccountId: accountA.id }), false)

  //    3b. Tab A calls getSession({ expectedAccountId: accountA.id }) with Account B's deleted cookie:
  sharedBrowser.cookies.clear()
  for (const [k, v] of deletedBCookiesSnapshot) sharedBrowser.cookies.set(k, v)
  const tabASessionCheck = await authClient.getSession({ expectedAccountId: accountA.id })
  assert.equal(tabASessionCheck.status, "deleted")
  assert.equal(tabASessionCheck.deletedAccountConfirmed, false)
  assert.equal(tabASessionCheck.deletedAccountId, null)

  // Guard decision MUST lock & preserve Account A — NEVER purge!
  const decisionA = resolveDeletedAccountSessionDecision({
    response: tabASessionCheck,
    queriedAccountId: accountA.id,
    liveActiveAccountId: accountA.id,
    lastAccount: { accountId: accountA.id, active: true, expired: false },
    requestSeq: 5,
    currentSeq: 5,
  })
  assert.deepEqual(decisionA, { action: "lock_and_preserve", accountId: accountA.id })

  // Account A's unsynced queue, cached routine, and local draft MUST STILL BE 100% INTACT!
  assert.equal((await backendA.listQueue()).length, 1)
  assert.equal((await backendA.readRoutines()).length, 1)
  assert.equal(inspectWebDrafts(accountA.id, localStorage).hasUnsaved, true)

  // 4. Contrasting positive check: when Account B queries with expectedAccountId = accountB.id, server DOES confirm match!
  sharedBrowser.cookies.clear()
  for (const [k, v] of deletedBCookiesSnapshot) sharedBrowser.cookies.set(k, v)
  const tabBSessionCheck = await authClient.getSession({ expectedAccountId: accountB.id })
  assert.equal(tabBSessionCheck.status, "deleted")
  assert.equal(tabBSessionCheck.deletedAccountConfirmed, true)
  assert.equal(tabBSessionCheck.deletedAccountId, accountB.id)
  assert.deepEqual(
    resolveDeletedAccountSessionDecision({
      response: tabBSessionCheck,
      queriedAccountId: accountB.id,
      liveActiveAccountId: accountB.id,
      lastAccount: { accountId: accountB.id, active: true, expired: false },
      requestSeq: 7,
      currentSeq: 7,
    }),
    { action: "purge_confirmed", accountId: accountB.id },
  )

  // 5. Stale async response guard: even a server-confirmed deleted response is IGNORED if requestSeq was superseded
  //    or liveActiveAccountId switched to Account A before the async response arrived!
  assert.deepEqual(
    resolveDeletedAccountSessionDecision({
      response: tabBSessionCheck,
      queriedAccountId: accountB.id,
      liveActiveAccountId: accountB.id,
      lastAccount: { accountId: accountB.id, active: true, expired: false },
      requestSeq: 7,
      currentSeq: 8,
    }),
    { action: "ignore_stale", accountId: null },
  )
  assert.deepEqual(
    resolveDeletedAccountSessionDecision({
      response: tabBSessionCheck,
      queriedAccountId: accountB.id,
      liveActiveAccountId: accountA.id,
      lastAccount: { accountId: accountA.id, active: true, expired: false },
      requestSeq: 7,
      currentSeq: 7,
    }),
    { action: "ignore_stale", accountId: null },
  )
  // Missing expectedAccountId (unconfirmed) NEVER purges even if response says deleted!
  sharedBrowser.cookies.clear()
  for (const [k, v] of deletedBCookiesSnapshot) sharedBrowser.cookies.set(k, v)
  const unconfirmedNoHeader = await authClient.getSession()
  assert.equal(unconfirmedNoHeader.status, "deleted")
  assert.equal(unconfirmedNoHeader.deletedAccountConfirmed, false)
  assert.deepEqual(
    resolveDeletedAccountSessionDecision({
      response: unconfirmedNoHeader,
      queriedAccountId: accountA.id,
      liveActiveAccountId: accountA.id,
      lastAccount: { accountId: accountA.id, active: true, expired: false },
      requestSeq: 9,
      currentSeq: 9,
    }),
    { action: "lock_and_preserve", accountId: accountA.id },
  )
})
