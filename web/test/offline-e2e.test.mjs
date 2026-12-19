import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { createApp } from "../../server/src/app.mjs"
import { createAuthService } from "../../server/src/auth.mjs"
import { resolveAuthConfig } from "../../server/src/config.mjs"
import { openDatabase } from "../../server/src/db/client.mjs"
import { createLocalMockMailer } from "../../server/src/mailer.mjs"
import { createMemoryAccountBackendFactory } from "../src/account-cache.mjs"
import {
  readLastAccount,
  readPendingServerSignOut,
  reconcilePendingServerSignOut,
  setPendingServerSignOut,
  writeActiveAccount,
} from "../src/account-session-store.mjs"
import { createAuthClient } from "../src/auth-client.mjs"
import { EXPECTED_ACCOUNT_HEADER, createCloudStorage } from "../src/cloud-storage.mjs"
import { LOGOUT_MODES, executeProtectedLogout, prepareLogoutExport } from "../src/logout-guard.mjs"
import { createOfflineAccountStorage } from "../src/offline-account-storage.mjs"
import { createWebDraftStorage, inspectWebDrafts } from "../src/scoped-drafts.mjs"

const ORIGIN = "http://127.0.0.1:18798"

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
    clear() {
      cookies.clear()
    },
  }
}

function makeDraft(mode = "serve") {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const count = mode === "serve" ? 3 : 4
  for (let i = 1; i < count; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return draft
}

function makeRoutineInput(mode = "serve", title = "端到端离线套路") {
  const draft = makeDraft(mode)
  return {
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "发抢",
    note: "实战离线缓存测试",
    steps: buildRoutineSteps(draft),
  }
}

function setupFullstackServer(t) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b5-e2e-"))
  const dbPath = path.join(tempDir, "b5-e2e.sqlite")
  const database = openDatabase({ dbPath })
  const mailer = createLocalMockMailer()
  const secret = randomBytes(32).toString("hex")
  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "invite-only",
    },
    { host: "127.0.0.1", port: 18798 },
  )
  const authService = createAuthService({ db: database.db, authConfig, mailer })
  const app = createApp({ db: database.db, auth: authService })

  t.after(() => {
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  return { app, authService, mailer }
}

function createSwitchableFetch(app, jar) {
  let offline = false
  let dropNextPatchResponse = false

  const fetchImpl = async (input, init = {}) => {
    if (offline) {
      throw new TypeError("Failed to fetch (simulated offline)")
    }
    const url = typeof input === "string" && input.startsWith("/") ? `${ORIGIN}${input}` : String(input)
    const headers = new Headers(init.headers ?? {})
    headers.set("Origin", ORIGIN)
    if (jar.header()) headers.set("Cookie", jar.header())
    const response = await app.request(url, { ...init, headers })
    jar.capture(response)
    if (dropNextPatchResponse && init.method === "PATCH" && url.includes("/api/routines")) {
      dropNextPatchResponse = false
      // Server committed the write, but client loses the response!
      throw new TypeError("Simulated lost HTTP response after server commit")
    }
    return response
  }

  return {
    fetchImpl,
    setOffline(v) { offline = v },
    isOffline: () => offline,
    dropNextPatchResponseOnce() { dropNextPatchResponse = true },
  }
}

async function registerAndVerify(authClient, fetchImpl, mailer, inviteCode, { name, email, password }) {
  const username = email.split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "_")
  await authClient.signUp({ username, name, email, password, inviteCode })
  const mail = mailer.latestFor(email, "verify-email")
  assert.ok(mail?.token)
  const verify = await fetchImpl(`/api/auth/verify-email?token=${encodeURIComponent(mail.token)}`)
  assert.equal(verify.status, 200)
}

test("Batch 5 E2E: offline reopen, persistent review queue, lost-response dedup, conflict save-as-new, session expiry isolation, source-deleted recovery, and 3-option logout", async (t) => {
  const { app, authService, mailer } = setupFullstackServer(t)
  const invite = authService.invites.createInvite({ maxUses: 5, expiresInMs: 60_000, label: "b5-e2e" })
  const jar = makeCookieJar()
  const net = createSwitchableFetch(app, jar)
  const authClient = createAuthClient({ fetchImpl: net.fetchImpl })
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()

  await registerAndVerify(authClient, net.fetchImpl, mailer, invite.code, {
    name: "球友甲",
    email: "b5-alice@example.test",
    password: "StrongPassword!123",
  })
  await registerAndVerify(authClient, net.fetchImpl, mailer, invite.code, {
    name: "球友乙",
    email: "b5-bob@example.test",
    password: "StrongPassword!456",
  })

  // 1. Account A signs in, creates 2 routines (R1 for offline review/conflict, R2 for source-deleted recovery)
  const sessionA = await authClient.signIn({ email: "b5-alice@example.test", password: "StrongPassword!123" })
  const accountA = sessionA.user.id
  writeActiveAccount(sessionA.user, sessionA.session, local)

  const makeStoreFor = (accountId) =>
    createOfflineAccountStorage({
      accountId,
      cloudStorage: createCloudStorage({
        accountId,
        fetchImpl: net.fetchImpl,
        targetWindow: () => null,
        targetDocument: () => null,
        BroadcastChannelImpl: () => undefined,
      }),
      accountBackend: backendFactory.createForAccount(accountId),
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
      isNavigatorOnline: () => !net.isOffline(),
      retryDelaysMs: [10, 20],
    })

  let storeA = makeStoreFor(accountA)
  const r1 = await storeA.saveRoutine(makeRoutineInput("serve", "一三板主战"))
  const r2 = await storeA.saveRoutine(makeRoutineInput("receive", "二四板待删"))
  await storeA.listRoutines()

  // 2. Real disconnect -> simulate browser reload -> offline reopen reads Account A cache
  net.setOffline(true)
  storeA.dispose()
  const offlineSessionCheck = await authClient.getSession()
  assert.equal(offlineSessionCheck.status, "unavailable")
  assert.equal(readLastAccount(local)?.accountId, accountA)
  assert.equal(readLastAccount(local)?.active, true)

  storeA = makeStoreFor(accountA)
  const cachedRoutines = await storeA.listRoutines()
  assert.equal(cachedRoutines.length, 2)

  // Queue 2 offline match reviews on R1 and 1 on R2, plus edit R1 offline (stays in draft)
  const round1Id = "10000000-0000-4000-8000-000000000001"
  const round2Id = "10000000-0000-4000-8000-000000000002"
  const roundDeletedId = "10000000-0000-4000-8000-000000000003"

  await storeA.saveRoundReview(r1.id, {
    id: round1Id,
    recordedAt: 1700001000000,
    summary: "离线第一局-丢应答",
    entries: [{ kind: "receive", tech: r1.steps[1].tech, zone: r1.steps[1].zone, count: 2 }],
  })
  await storeA.saveRoundReview(r1.id, {
    id: round2Id,
    recordedAt: 1700001010000,
    summary: "离线第二局-并发去重",
    entries: [],
  })
  await storeA.saveRoundReview(r2.id, {
    id: roundDeletedId,
    recordedAt: 1700001020000,
    summary: "源套路被删后的待恢复实战",
    entries: [],
  })

  // Offline edit R1 -> stored in Account A draft, saveRoutine refuses silent overwrite
  createWebDraftStorage(accountA, () => local).store("serve", createDraft("serve"), {
    ...makeDraft("serve"),
    saved: r1,
  })
  await assert.rejects(() => storeA.saveRoutine({ ...r1, title: "离线修改" }), (err) => err.code === "OFFLINE_DRAFT_SAVED")

  // Simulate another offline reload: all 3 queued reviews survive!
  storeA.dispose()
  storeA = makeStoreFor(accountA)
  assert.equal((await storeA.getSyncStatus()).totalCount, 3)

  // 3. Meanwhile on another device (Account A's other session): update R1 (revision 1->2) and DELETE R2!
  const jarOther = makeCookieJar()
  const otherNet = createSwitchableFetch(app, jarOther)
  const otherAuth = createAuthClient({ fetchImpl: otherNet.fetchImpl })
  await otherAuth.signIn({ email: "b5-alice@example.test", password: "StrongPassword!123" })
  const otherCloud = createCloudStorage({
    accountId: accountA,
    fetchImpl: otherNet.fetchImpl,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await otherCloud.saveRoutine({ ...r1, title: "另一设备更新后的主战" })
  await otherCloud.deleteRoutine(r2)

  // 4. Device 1 comes back online, but FIRST PATCH loses HTTP response after server commit!
  net.setOffline(false)
  net.dropNextPatchResponseOnce()
  const pass1 = await storeA.flushQueue({ manual: false })
  assert.equal(pass1.transientError, true) // lost response on round1Id

  // After lost HTTP response, round1Id is frozen (submittedOnce: true) so offline edits cannot be silently swallowed by server round.id dedup!
  await assert.rejects(
    () => storeA.updateRoundSummary(r1.id, round1Id, "离线第一局-丢应答", "不应被旧回执吞掉的修改"),
    (err) => err.code === "QUEUED_ROUND_SUBMITTED",
  )

  // Retry + concurrent flush: round1Id deduplicates on SQLite, round2Id uploads, roundDeletedId hits 404 ROUTINE_NOT_FOUND!
  const [pass2a, pass2b] = await Promise.all([
    storeA.flushQueue({ manual: true }),
    storeA.flushQueue({ manual: true }),
  ])
  assert.ok(pass2a.sourceDeletedCount >= 1 || pass2b.sourceDeletedCount >= 1)

  const liveAfterFlush = await otherCloud.listRoutines()
  assert.equal(liveAfterFlush.length, 1)
  assert.equal(liveAfterFlush[0].id, r1.id)
  assert.equal(liveAfterFlush[0].reviews.length, 2) // exact 2 rounds, zero duplicates!
  assert.deepEqual(
    liveAfterFlush[0].reviews.map((r) => r.id).sort(),
    [round1Id, round2Id],
  )

  // 5. Offline draft of R1 hits 409 conflict on PUT -> user saves as new routine (另存一条)
  await assert.rejects(() => storeA.saveRoutine({ ...r1, title: "离线冲突编辑" }), (err) => err.status === 409)
  const savedCopy = await storeA.saveRoutine(
    { ...r1, title: "离线冲突另存版" },
    { newId: "20000000-0000-4000-8000-000000000001" },
  )
  assert.equal(savedCopy.title, "离线冲突另存版")

  // 6. Source-deleted recovery for R2: verify export JSON + atomic idempotent restoreAsNew
  const delStatus = await storeA.getSyncStatus()
  assert.equal(delStatus.sourceDeletedCount, 1)
  const recoveryJson = await storeA.buildRecoveryBackupJson(r2.id)
  assert.equal(importRoutineLibrary(recoveryJson.json)[0].reviews[0].id, roundDeletedId)

  const restoreRes = await storeA.restoreDeletedRoutineAsNew(r2.id)
  assert.equal(restoreRes.restoredCount, 1)
  assert.equal(restoreRes.recoveredRounds, 1)
  const allAfterRestore = await storeA.listRoutines()
  const restoredR2 = allAfterRestore.find((item) => item.title === "二四板待删")
  assert.ok(restoredR2)
  assert.equal(restoredR2.reviews.length, 1)
  assert.equal(restoredR2.reviews[0].id, roundDeletedId)

  // 7. Session expiry while Account A has a NEW offline queued review -> switch to Account B -> isolation!
  net.setOffline(true)
  const roundExpiredId = "10000000-0000-4000-8000-000000000004"
  await storeA.saveRoundReview(r1.id, {
    id: roundExpiredId,
    recordedAt: 1700001050000,
    summary: "会话过期期间保护的实战",
    entries: [],
  })
  assert.equal((await storeA.getSyncStatus()).totalCount, 1)

  // Revoke Account A's session on server (simulating expiry/remote revoke)
  net.setOffline(false)
  await otherAuth.revokeOtherSessions()

  // Device 1 attempts flush -> server returns 401 -> paused safely in Account A queue
  const expiredFlush = await storeA.flushQueue({ manual: false })
  assert.equal(expiredFlush.authBlocked, true)
  assert.equal((await storeA.getSyncStatus()).authPausedCount, 1)
  storeA.dispose()

  // Account B signs in on Device 1
  const sessionB = await authClient.signIn({ email: "b5-bob@example.test", password: "StrongPassword!456" })
  const accountB = sessionB.user.id
  writeActiveAccount(sessionB.user, sessionB.session, local)
  const storeB = makeStoreFor(accountB)
  assert.equal((await storeB.listRoutines()).length, 0)
  assert.equal((await storeB.getSyncStatus()).totalCount, 0)
  assert.equal(inspectWebDrafts(accountB, local).hasUnsaved, false)

  // Deferred offline sign-out left over for Account A MUST NOT sign out Account B (both client & server 409 guard)!
  setPendingServerSignOut(accountA, local)
  const deferredOutcome = await reconcilePendingServerSignOut({ authClient, storage: local })
  assert.equal(deferredOutcome.preservedNewAccount, true)
  assert.equal(deferredOutcome.session.user.id, accountB)
  assert.equal(readPendingServerSignOut(local), null)

  // Direct POST /api/auth/sign-out with X-TT-Expected-Account: accountA while B is active MUST return 409 and keep B signed in!
  await assert.rejects(
    () => authClient.signOut({ expectedAccountId: accountA }),
    (err) => err.status === 409 && err.code === "ACCOUNT_MISMATCH",
  )
  assert.equal((await authClient.getSession()).user.id, accountB)

  // Even a direct cross-account request with Account A's X-TT-Expected-Account header while B is logged in is blocked with 409 ACCOUNT_MISMATCH
  const crossAccountAttempt = await net.fetchImpl("/api/routines", {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      [EXPECTED_ACCOUNT_HEADER]: accountA,
    },
    body: JSON.stringify({
      id: r1.id,
      round: { id: roundExpiredId, recordedAt: 1700001050000, summary: "跨账号越权测试", entries: [] },
    }),
  })
  assert.equal(crossAccountAttempt.status, 409)
  assert.equal((await crossAccountAttempt.json()).code, "ACCOUNT_MISMATCH")

  // Account B logs out via snapshot-bound protected logout -> purges ONLY Account B; Account A's locked queue & draft remain intact!
  const snapB = await storeB.inspectUnsyncedChanges()
  await executeProtectedLogout({
    mode: LOGOUT_MODES.DISCARD,
    accountId: accountB,
    expectedSnapshotHash: snapB.snapshotHash,
    offlineStorage: storeB,
    authClient,
    storage: local,
    BroadcastChannelImpl: undefined,
  })
  assert.equal(backendFactory.hasDatabase(accountB), false)
  assert.equal(backendFactory.hasDatabase(accountA), true)

  // Account A re-logs in -> locked AUTH_PAUSED queue automatically resumes and uploads to SQLite!
  await authClient.signIn({ email: "b5-alice@example.test", password: "StrongPassword!123" })
  storeA = makeStoreFor(accountA)
  const resumed = await storeA.flushQueue({ manual: false, resumeAuthPaused: true })
  assert.equal(resumed.uploadedCount, 1)
  assert.equal(resumed.remainingCount, 0)
  const finalR1 = (await storeA.listRoutines()).find((item) => item.id === r1.id)
  assert.equal(finalR1.reviews.length, 3)
  assert.ok(finalR1.reviews.some((r) => r.id === roundExpiredId))

  // 8. Account A performs two-step EXPORT logout -> downloads full backup, confirms saved, purges A's cache/drafts & revokes session!
  const exportReceipt = await prepareLogoutExport({
    offlineStorage: storeA,
    onDownloadBackup: (json) => {
      const parsed = importRoutineLibrary(json)
      assert.ok(parsed.length >= 2)
    },
  })
  await executeProtectedLogout({
    mode: LOGOUT_MODES.EXPORT,
    accountId: accountA,
    expectedSnapshotHash: exportReceipt.snapshotHash,
    confirmedExportSaved: true,
    exportedMeta: exportReceipt,
    offlineStorage: storeA,
    authClient,
    storage: local,
    BroadcastChannelImpl: undefined,
  })
  assert.equal(backendFactory.hasDatabase(accountA), false)
  assert.equal(inspectWebDrafts(accountA, local).hasUnsaved, false)
  assert.equal((await authClient.getSession()).status, "guest")
})

test("Batch 5 E2E round-2: slow signOut during SYNC logout preserves concurrent sibling-tab review & draft, locks account on real Better Auth revocation, and resumes on re-login", async (t) => {
  const { app, authService, mailer } = setupFullstackServer(t)
  const invite = authService.invites.createInvite({ maxUses: 2, expiresInMs: 60_000, label: "b5-slow-signout" })
  const jar = makeCookieJar()
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()

  let holdSignOutResponse = false
  let releaseSignOutResponse
  let signOutHitServer
  const signOutHitServerPromise = new Promise((resolve) => {
    signOutHitServer = resolve
  })

  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === "string" && input.startsWith("/") ? `${ORIGIN}${input}` : String(input)
    const headers = new Headers(init.headers ?? {})
    headers.set("Origin", ORIGIN)
    if (jar.header()) headers.set("Cookie", jar.header())
    const response = await app.request(url, { ...init, headers })
    jar.capture(response)
    if (holdSignOutResponse && url.includes("/api/auth/sign-out")) {
      holdSignOutResponse = false
      signOutHitServer()
      await new Promise((resolve) => {
        releaseSignOutResponse = resolve
      })
    }
    return response
  }

  const authClient = createAuthClient({ fetchImpl })
  await registerAndVerify(authClient, fetchImpl, mailer, invite.code, {
    name: "慢登出端到端",
    email: "b5-slow@example.test",
    password: "StrongPassword!123",
  })

  const sessionA = await authClient.signIn({ email: "b5-slow@example.test", password: "StrongPassword!123" })
  const accountA = sessionA.user.id
  writeActiveAccount(sessionA.user, sessionA.session, local)
  const backendA = backendFactory.createForAccount(accountA)

  const makeStore = (onlineFlag = true) =>
    createOfflineAccountStorage({
      accountId: accountA,
      cloudStorage: createCloudStorage({
        accountId: accountA,
        fetchImpl,
        targetWindow: () => null,
        targetDocument: () => null,
        BroadcastChannelImpl: () => undefined,
      }),
      accountBackend: backendA,
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
      isNavigatorOnline: () => onlineFlag,
    })

  const tab1 = makeStore(true)
  const r1 = await tab1.saveRoutine(makeRoutineInput("serve", "慢登出E2E套路"))
  await tab1.listRoutines()

  // Enqueue round 1 offline, then Tab 1 runs SYNC logout with slow signOut response!
  const tab1OfflineEnqueue = makeStore(false)
  const round1Id = "61000000-0000-4000-8000-000000000001"
  await tab1OfflineEnqueue.saveRoundReview(r1.id, {
    id: round1Id,
    recordedAt: 1700004000000,
    summary: "登出前同步的第一条",
    entries: [],
  })
  tab1OfflineEnqueue.dispose()

  const snapBefore = await tab1.inspectUnsyncedChanges()
  holdSignOutResponse = true
  const logoutPromise = executeProtectedLogout({
    mode: LOGOUT_MODES.SYNC,
    accountId: accountA,
    expectedSnapshotHash: snapBefore.snapshotHash,
    offlineStorage: tab1,
    authClient,
    storage: local,
    BroadcastChannelImpl: undefined,
  })

  // Wait until flush succeeded AND POST /api/auth/sign-out already committed on SQLite, while response is still delayed!
  await signOutHitServerPromise

  // Sibling Tab 2 enqueues round 2 AND writes a draft during the delayed signOut response!
  const tab2 = makeStore(false)
  const round2Id = "61000000-0000-4000-8000-000000000002"
  await tab2.saveRoundReview(r1.id, {
    id: round2Id,
    recordedAt: 1700004010000,
    summary: "慢登出期间并发新增的第二条",
    entries: [],
  })
  createWebDraftStorage(accountA, () => local).store("serve", createDraft("serve"), makeDraft("serve"))
  tab2.dispose()

  // Release the delayed signOut response -> MUST preserve round 2 + draft & lock Account A!
  releaseSignOutResponse()
  await assert.rejects(
    () => logoutPromise,
    (err) => err.code === "LOCAL_STATE_CHANGED_AFTER_SIGNOUT" && err.serverSignedOut === true && err.pendingCount === 1,
  )

  // Real Better Auth session is revoked, local Account A is marked expired (no offline reopen), round 2 & draft intact!
  assert.equal((await authClient.getSession()).status, "guest")
  assert.equal(readLastAccount(local)?.expired, true)
  assert.equal(readLastAccount(local)?.active, false)
  assert.equal(inspectWebDrafts(accountA, local).hasUnsaved, true)
  assert.equal((await backendA.listQueue())[0].status, "auth_paused")

  // Account A re-logs in -> round 2 auto-flushes to SQLite; both round 1 and round 2 exist with zero loss!
  const reSession = await authClient.signIn({ email: "b5-slow@example.test", password: "StrongPassword!123" })
  writeActiveAccount(reSession.user, reSession.session, local)
  const tabAfterRelogin = makeStore(true)
  const flushAfter = await tabAfterRelogin.flushQueue({ manual: false, resumeAuthPaused: true })
  assert.equal(flushAfter.uploadedCount, 1)
  const finalList = await tabAfterRelogin.listRoutines()
  assert.equal(finalList[0].reviews.length, 2)
  assert.deepEqual(
    finalList[0].reviews.map((r) => r.id).sort(),
    [round1Id, round2Id],
  )
  tabAfterRelogin.dispose()
})
