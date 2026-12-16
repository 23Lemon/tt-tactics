import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { createAuthClient } from "../src/auth-client.mjs"
import { createCloudStorage } from "../src/cloud-storage.mjs"
import { createGuestStore, createMemoryGuestBackend } from "../src/guest-store.mjs"
import { MIGRATION_MODES, createMigrationCoordinator } from "../src/migration.mjs"

const ORIGIN = "http://127.0.0.1:18797"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function makeCookieJar() {
  const cookies = new Map()
  return {
    capture(response) {
      const list =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [response.headers.get("set-cookie")].filter(Boolean)
      for (const raw of list) {
        const firstPart = raw.split(";")[0]
        const eqIdx = firstPart.indexOf("=")
        if (eqIdx === -1) continue
        const name = firstPart.slice(0, eqIdx).trim()
        const value = firstPart.slice(eqIdx + 1).trim()
        if (!value || /max-age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, value)
      }
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    },
  }
}

function createInProcessFetch(app, jar) {
  return async (input, init = {}) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${ORIGIN}${input}` : String(input)
    const headers = new Headers(init.headers ?? {})
    headers.set("Origin", ORIGIN)
    if (jar.header()) headers.set("Cookie", jar.header())
    const response = await app.request(url, { ...init, headers })
    jar.capture(response)
    return response
  }
}

function makeRoutine(mode = "serve", title = "端到端套路") {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const count = mode === "serve" ? 3 : 4
  for (let i = 1; i < count; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return {
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "发抢",
    note: "发完短球盯反手位",
    steps: buildRoutineSteps(draft),
  }
}

test("end-to-end web clients integrate with real Batch 3 auth + SQLite WAL sync, migration, idempotency, and cross-account protection", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b4-e2e-"))
  const dbPath = path.join(tempDir, "e2e.sqlite")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const secret = randomBytes(32).toString("hex")
  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "invite-only",
    },
    { host: "127.0.0.1", port: 18797 },
  )
  const authService = createAuthService({ db: database.db, authConfig, mailer })
  const app = createApp({ db: database.db, auth: authService })

  t.after(() => {
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const invite = authService.invites.createInvite({ maxUses: 3, expiresInMs: 60_000, label: "b4-e2e" })
  const browserJar = makeCookieJar()
  const browserFetch = createInProcessFetch(app, browserJar)
  const authClient = createAuthClient({ fetchImpl: browserFetch })

  // 1. Unauthenticated browser starts cleanly in guest mode
  const initialSession = await authClient.getSession()
  assert.equal(initialSession.status, "guest")

  // 2. Guest works locally without logging in: dual-mode routines, reviews, guest prefs
  const local = memoryStorage()
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  const guestR1 = await guestStore.saveRoutine(makeRoutine("serve", "游客一三板"))
  const guestR2 = await guestStore.saveRoutine(makeRoutine("receive", "游客二四板"))
  assert.ok(guestR2.id)
  await guestStore.saveRoundReview(guestR1.id, {
    id: "33333333-3333-4333-8333-333333333333",
    recordedAt: Date.now(),
    summary: "本机游客记录的实战",
    entries: [{ kind: "receive", tech: guestR1.steps[1].tech, zone: guestR1.steps[1].zone, count: 2 }],
  })
  await guestStore.preferencesAdapter.write(null, ["push", "flip"])

  // 3. Register Account A & Account B with invite code + email verification gate
  await authClient.signUp({
    name: "横拍球友",
    email: "alice@example.test",
    password: "StrongPassword!123",
    inviteCode: invite.code,
  })
  await assert.rejects(
    () => authClient.signIn({ email: "alice@example.test", password: "StrongPassword!123" }),
    (err) => err.status === 403,
  )
  const mailA = mailer.latestFor("alice@example.test", "verify-email")
  assert.ok(mailA?.token)
  const verifyA = await browserFetch(`/api/auth/verify-email?token=${encodeURIComponent(mailA.token)}`)
  assert.equal(verifyA.status, 200)

  await authClient.signUp({
    name: "横拍球友", // duplicate nickname allowed
    email: "bob@example.test",
    password: "StrongPassword!456",
    inviteCode: invite.code,
  })
  const mailB = mailer.latestFor("bob@example.test", "verify-email")
  assert.ok(mailB?.token)
  const verifyB = await browserFetch(`/api/auth/verify-email?token=${encodeURIComponent(mailB.token)}`)
  assert.equal(verifyB.status, 200)

  // 4. Sign in as Account A -> migrate with default KEEP -> retry idempotently
  const sessionA = await authClient.signIn({ email: "alice@example.test", password: "StrongPassword!123" })
  assert.equal(sessionA.status, "authenticated")
  const mismatchEvents = []
  const cloudA = createCloudStorage({
    accountId: sessionA.user.id,
    fetchImpl: browserFetch,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    onAuthMismatch: (event) => mismatchEvents.push(event),
  })
  const coordinator = createMigrationCoordinator({ getLocalStorage: () => local, getLocks: () => null })

  const keepRes = await coordinator.execute({
    mode: MIGRATION_MODES.KEEP,
    expectedAccountId: sessionA.user.id,
    guestStore,
    cloudStorage: cloudA,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(keepRes.migratedCount, 2)
  assert.equal(keepRes.deletedCount, 0)
  assert.equal(keepRes.prefsMigrated, true)

  const cloudAList = await cloudA.listRoutines()
  assert.equal(cloudAList.length, 2)
  assert.equal(cloudAList.find((r) => r.title === "游客一三板").reviews[0].summary, "本机游客记录的实战")
  assert.deepEqual((await cloudA.preferencesAdapter.load()).groups, ["push", "flip"])

  // Retry exact same migration -> server importId idempotency produces ZERO duplicates
  const retryRes = await coordinator.execute({
    mode: MIGRATION_MODES.KEEP,
    expectedAccountId: sessionA.user.id,
    guestStore,
    cloudStorage: cloudA,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(retryRes.migratedCount, 2)
  assert.equal((await cloudA.listRoutines()).length, 2)

  // 5. Switch browser session to Account B (simulating another tab switching accounts!)
  await authClient.signOut()
  const sessionB = await authClient.signIn({ email: "bob@example.test", password: "StrongPassword!456" })
  assert.equal(sessionB.status, "authenticated")
  assert.notEqual(sessionB.user.id, sessionA.user.id)

  // CRITICAL SECURITY CHECK: stale cloudA handle (X-TT-Expected-Account: userA) MUST be rejected with 409
  // across read, write, import, and preferences when cookie now belongs to userB!
  await assert.rejects(() => cloudA.listRoutines(), (err) => err.status === 409 && err.code === "ACCOUNT_MISMATCH")
  await assert.rejects(
    () => cloudA.saveRoutine(makeRoutine("serve", "禁止跨账号写入")),
    (err) => err.status === 409 && err.code === "ACCOUNT_MISMATCH",
  )
  await assert.rejects(
    () => cloudA.preferencesAdapter.load(),
    (err) => err.status === 409 && err.code === "ACCOUNT_MISMATCH",
  )
  assert.ok(mismatchEvents.length >= 3)

  // Account B starts completely isolated (0 cloud routines)
  const cloudB = createCloudStorage({
    accountId: sessionB.user.id,
    fetchImpl: browserFetch,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  assert.equal((await cloudB.listRoutines()).length, 0)

  // Account B migrates guest data with CLEAR while guestR1 is edited concurrently
  const wrappedCloudB = {
    ...cloudB,
    async importRoutineLibraryDetailed(backup, importId) {
      const res = await cloudB.importRoutineLibraryDetailed(backup, importId)
      await guestStore.saveRoutine({ ...guestR1, note: "迁入中途游客又修改了这条" })
      return res
    },
  }
  const clearB = await coordinator.execute({
    mode: MIGRATION_MODES.CLEAR,
    expectedAccountId: sessionB.user.id,
    guestStore,
    cloudStorage: wrappedCloudB,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(clearB.migratedCount, 2)
  assert.equal(clearB.deletedCount, 1)
  assert.equal(clearB.preservedCount, 1)
  assert.equal((await cloudB.listRoutines()).length, 2)
  const remainingGuest = await guestStore.listRoutines()
  assert.equal(remainingGuest.length, 1)
  assert.equal(remainingGuest[0].id, guestR1.id)
  assert.equal(remainingGuest[0].note, "迁入中途游客又修改了这条")

  // 6. Multi-device session listing works via authClient
  const sessions = await authClient.listSessions()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].isCurrent, true)
})

test("end-to-end regressions: keep->cloud delete/modify blocks clear, prefs preserved on conflict, prefs-only change does not duplicate routines, broken ledger stays idempotent", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b4-reg-"))
  const dbPath = path.join(tempDir, "reg.sqlite")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const secret = randomBytes(32).toString("hex")
  const authConfig = resolveAuthConfig(
    { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "invite-only" },
    { host: "127.0.0.1", port: 18797 },
  )
  const authService = createAuthService({ db: database.db, authConfig, mailer })
  const app = createApp({ db: database.db, auth: authService })

  t.after(() => {
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const invite = authService.invites.createInvite({ maxUses: 2, expiresInMs: 60_000, label: "b4-reg" })
  const jar = makeCookieJar()
  const browserFetch = createInProcessFetch(app, jar)
  const authClient = createAuthClient({ fetchImpl: browserFetch })

  await authClient.signUp({ name: "复核球友", email: "rev@example.test", password: "StrongPassword!123", inviteCode: invite.code })
  const mail = mailer.latestFor("rev@example.test", "verify-email")
  await browserFetch(`/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`)
  const session = await authClient.signIn({ email: "rev@example.test", password: "StrongPassword!123" })
  const cloud = createCloudStorage({
    accountId: session.user.id,
    fetchImpl: browserFetch,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
  })

  // Pre-seed cloud preferences so account already has DIFFERENT preferences from guest
  const initPrefs = await cloud.preferencesAdapter.load()
  await cloud.preferencesAdapter.write(initPrefs, ["touch"])

  const prefsStorage = memoryStorage()
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => prefsStorage,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await guestStore.saveRoutine(makeRoutine("serve", "本机原件甲"))
  await guestStore.saveRoutine(makeRoutine("receive", "本机原件乙"))
  await guestStore.preferencesAdapter.write(null, ["push"])

  // Simulate broken ledger storage (throws QuotaExceededError on setItem)
  const failingLedgerStorage = {
    getItem: () => null,
    setItem: () => {
      const err = new Error("QuotaExceededError")
      err.name = "QuotaExceededError"
      throw err
    },
    removeItem: () => {},
  }
  const coordinator = createMigrationCoordinator({
    getLocalStorage: () => failingLedgerStorage,
    getLocks: () => null,
  })

  // 1. KEEP migrates both routines; existing cloud prefs ["short"] preserved, guest prefs ["push"] retained
  const keepRes = await coordinator.execute({
    mode: MIGRATION_MODES.KEEP,
    expectedAccountId: session.user.id,
    guestStore,
    cloudStorage: cloud,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(keepRes.migratedCount, 2)
  assert.equal(keepRes.prefsMigrated, false)
  assert.equal(keepRes.prefsPreservedExisting, true)
  assert.equal((await cloud.listRoutines()).length, 2)
  assert.deepEqual((await cloud.preferencesAdapter.load()).groups, ["touch"])

  // 2. Guest changes ONLY preferences -> re-run KEEP with failing ledger -> ZERO duplicate routines in SQLite!
  await guestStore.preferencesAdapter.write(null, ["push", "flip"])
  const afterPrefsEdit = await coordinator.execute({
    mode: MIGRATION_MODES.KEEP,
    expectedAccountId: session.user.id,
    guestStore,
    cloudStorage: cloud,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(afterPrefsEdit.routinesAlreadyImported, true)
  assert.equal((await cloud.listRoutines()).length, 2, "prefs-only change must never duplicate cloud routines")

  // 3. Edit one cloud routine -> manual CLEAR MUST be blocked and preserve BOTH local guest routines!
  const cloudItems = await cloud.listRoutines()
  const cloudFirst = cloudItems.find((item) => item.title === "本机原件甲")
  const cloudSecond = cloudItems.find((item) => item.title === "本机原件乙")
  const editedCloudFirst = await cloud.saveRoutine({ ...cloudFirst, note: "云端已修改" })

  await assert.rejects(
    () =>
      coordinator.execute({
        mode: MIGRATION_MODES.CLEAR,
        expectedAccountId: session.user.id,
        guestStore,
        cloudStorage: cloud,
        verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
      }),
    (err) => err.code === "CLOUD_VERIFICATION_FAILED" && err.modifiedCount === 1,
  )
  assert.equal((await guestStore.listRoutines()).length, 2, "local copies must survive when cloud record was modified")

  // 4. Delete the second cloud routine -> manual CLEAR MUST still be blocked (1 missing + 1 modified)!
  await cloud.deleteRoutine(cloudSecond)
  await assert.rejects(
    () =>
      coordinator.execute({
        mode: MIGRATION_MODES.CLEAR,
        expectedAccountId: session.user.id,
        guestStore,
        cloudStorage: cloud,
        verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
      }),
    (err) => err.code === "CLOUD_VERIFICATION_FAILED" && err.missingCount === 1 && err.modifiedCount === 1,
  )
  assert.equal((await guestStore.listRoutines()).length, 2, "local copies must survive when cloud record was deleted")

  // 5. Restore a fresh guest routine and test CLEAR with existing cloud prefs -> routine cleared, guest prefs retained!
  assert.ok(editedCloudFirst.id)
  const freshGuestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => prefsStorage,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await freshGuestStore.saveRoutine(makeRoutine("serve", "全新可清套路"))
  const freshSnap = await freshGuestStore.snapshotForMigration()
  const clearFresh = await coordinator.execute({
    mode: MIGRATION_MODES.CLEAR,
    expectedAccountId: session.user.id,
    expectedSnapshotHash: freshSnap.snapshotHash,
    guestStore: freshGuestStore,
    cloudStorage: cloud,
    verifyActiveAccount: async () => (await authClient.getSession()).user?.id ?? null,
  })
  assert.equal(clearFresh.deletedCount, 1)
  assert.equal(clearFresh.prefsMigrated, false)
  assert.equal(clearFresh.prefsCleared, false)
  assert.equal(clearFresh.prefsRetainedLocal, true)
  assert.equal((await freshGuestStore.listRoutines()).length, 0)
  assert.deepEqual((await freshGuestStore.preferencesAdapter.load()).groups, ["push", "flip"])
  assert.deepEqual((await cloud.preferencesAdapter.load()).groups, ["touch"])
})

test("PWA service worker strictly bypasses /api/* and private/no-store responses", () => {
  const swSource = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8")
  assert.match(swSource, /url\.pathname === "\/api" \|\| url\.pathname\.startsWith\("\/api\/"\)/)
  assert.match(swSource, /cacheControl\.includes\("no-store"\)/)
  assert.match(swSource, /cacheControl\.includes\("private"\)/)
  assert.match(swSource, /request\.method !== "GET"/)
  assert.match(swSource, /url\.origin !== self\.location\.origin/)

  const manifest = JSON.parse(fs.readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"))
  assert.equal(manifest.display, "standalone")
  assert.equal(manifest.start_url, "./")
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0)
})
