import assert from "node:assert/strict"
import test from "node:test"
import { createMemoryAccountBackendFactory } from "../src/account-cache.mjs"
import { createCloudStorage } from "../src/cloud-storage.mjs"
import { GUEST_PLAYER_DEFAULTS_KEY, GUEST_PREFS_KEY, createGuestStore, createMemoryGuestBackend } from "../src/guest-store.mjs"
import { executeProtectedLogout, LOGOUT_MODES } from "../src/logout-guard.mjs"
import { createOfflineAccountStorage } from "../src/offline-account-storage.mjs"

function memoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function makeFakeServer() {
  const accounts = new Map()
  return {
    accounts,
    makeFetch(accountId, { getOnline = () => true } = {}) {
      return async (url, init = {}) => {
        if (!getOnline()) {
          throw new TypeError("Failed to fetch")
        }
        const path = typeof url === "string" ? url : url.url
        if (path.endsWith("/api/preferences")) {
          const current = accounts.get(accountId) ?? {
            account: accountId,
            groups: [],
            defaultMyHand: "right",
            defaultHand: "right",
            defaultRubbers: {},
            revision: 0,
          }
          if ((init.method ?? "GET") === "GET") {
            return Response.json(current, { status: 200 })
          }
          const body = JSON.parse(init.body)
          if (body.account !== accountId || body.revision !== current.revision) {
            return Response.json(
              { error: "其他设备已更新，已载入最新偏好。请重新确认后保存。", current },
              { status: 409 },
            )
          }
          const next = {
            account: accountId,
            groups: body.groups ?? current.groups,
            defaultMyHand: body.defaultMyHand ?? current.defaultMyHand,
            defaultHand: body.defaultHand ?? current.defaultHand,
            defaultRubbers: body.defaultRubbers ?? current.defaultRubbers,
            revision: current.revision + 1,
          }
          accounts.set(accountId, next)
          return Response.json(next, { status: 200 })
        }
        if (path.endsWith("/api/routines")) {
          return Response.json({ items: [] }, { status: 200 })
        }
        return Response.json({ error: "not found" }, { status: 404 })
      }
    },
  }
}

test("Batch C: guest local player defaults stay isolated from receive groups and survive login/logout", async () => {
  const local = memoryStorage()
  const guest = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => null,
  })

  const init = await guest.preferencesAdapter.load()
  assert.equal(init.defaultMyHand, "right")
  assert.deepEqual(init.defaultRubbers, {})
  assert.deepEqual(init.groups, [])

  // Save receive groups first
  const afterGroups = await guest.preferencesAdapter.write(init, { groups: ["push", "deep"] })
  assert.deepEqual(afterGroups.groups, ["push", "deep"])
  assert.equal(afterGroups.defaultMyHand, "right")

  // Save my player defaults (left + short + longOx) -> groups preserved
  const afterDefaults = await guest.preferencesAdapter.write(afterGroups, {
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "short", bh: "longOx" } },
  })
  assert.deepEqual(afterDefaults.groups, ["push", "deep"])
  assert.equal(afterDefaults.defaultMyHand, "left")
  assert.deepEqual(afterDefaults.defaultRubbers, { me: { fh: "short", bh: "longOx" } })
  assert.ok(local.getItem(GUEST_PREFS_KEY))
  assert.ok(local.getItem(GUEST_PLAYER_DEFAULTS_KEY))

  // Account A has clean server defaults and NEVER reads guest player defaults
  const server = makeFakeServer()
  const backendFactory = createMemoryAccountBackendFactory()
  const acctA = createOfflineAccountStorage({
    accountId: "user-a",
    accountBackend: backendFactory.createForAccount("user-a"),
    cloudStorage: createCloudStorage({
      accountId: "user-a",
      fetchImpl: server.makeFetch("user-a"),
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => null,
    }),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => null,
  })

  const loadedA = await acctA.preferencesAdapter.load()
  assert.equal(loadedA.defaultMyHand, "right")
  assert.deepEqual(loadedA.defaultRubbers, {})

  // Purging Account A on logout leaves guest player defaults intact
  await acctA.purgeLocalAccountData()
  const guestAfterLogout = await guest.preferencesAdapter.load()
  assert.equal(guestAfterLogout.defaultMyHand, "left")
  assert.deepEqual(guestAfterLogout.defaultRubbers, { me: { fh: "short", bh: "longOx" } })
  assert.deepEqual(guestAfterLogout.groups, ["push", "deep"])
})

test("Batch C: offline player-defaults save queues locally, syncs on reconnect, and surfaces 409 conflict safely", async () => {
  const local = memoryStorage()
  const server = makeFakeServer()
  const backendFactory = createMemoryAccountBackendFactory()
  let device1Online = true

  const makeDevice = (accountId, getOnline) =>
    createOfflineAccountStorage({
      accountId,
      accountBackend: backendFactory.createForAccount(accountId),
      cloudStorage: createCloudStorage({
        accountId,
        fetchImpl: server.makeFetch(accountId, { getOnline }),
        targetWindow: () => null,
        targetDocument: () => null,
        BroadcastChannelImpl: () => null,
      }),
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => null,
      isNavigatorOnline: getOnline,
    })

  // Device 1 loads initial prefs (rev 0), sets receive groups -> rev 1
  const dev1 = makeDevice("user-a", () => device1Online)
  const p0 = await dev1.preferencesAdapter.load()
  const p1 = await dev1.preferencesAdapter.write(p0, { groups: ["banana"] })
  assert.equal(p1.revision, 1)

  // Device 1 goes offline and saves left hand + raw/longSponge
  device1Online = false
  const offlineSaved = await dev1.preferencesAdapter.write(p1, {
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "raw", bh: "longSponge" } },
  })
  assert.equal(offlineSaved.pendingSync, true)
  assert.equal(offlineSaved.defaultMyHand, "left")
  assert.deepEqual(offlineSaved.defaultRubbers, { me: { fh: "raw", bh: "longSponge" } })
  assert.deepEqual(offlineSaved.groups, ["banana"])
  const inspect = await dev1.inspectUnsyncedChanges()
  assert.equal(inspect.hasUnsynced, true)
  assert.equal(inspect.canExportCompletely, false)
  await assert.rejects(dev1.buildFullLocalExportJson(), /备份不包含待同步/)
  await assert.rejects(executeProtectedLogout({
    mode: LOGOUT_MODES.SYNC,
    accountId: "user-a",
    expectedSnapshotHash: inspect.snapshotHash,
    offlineStorage: dev1,
    authClient: { signOut: () => assert.fail("must preserve the unsynced profile") },
    storage: local,
  }), { code: "PREFERENCES_SYNC_INCOMPLETE" })

  // Reopen Device 1 while still offline -> pending defaults persist!
  dev1.dispose()
  const dev1Reopen = makeDevice("user-a", () => device1Online)
  const offlineReopened = await dev1Reopen.preferencesAdapter.load()
  assert.equal(offlineReopened.pendingSync, true)
  assert.equal(offlineReopened.defaultMyHand, "left")
  assert.deepEqual(offlineReopened.defaultRubbers, { me: { fh: "raw", bh: "longSponge" } })

  // Reconnect Device 1 -> flushQueue syncs pending preferences to cloud (rev 2)
  device1Online = true
  const flushOk = await dev1Reopen.flushQueue({ manual: true })
  assert.equal(flushOk.preferencesSynced, true)
  assert.equal(flushOk.preferencesConflict, false)

  const afterReconnect = await dev1Reopen.preferencesAdapter.load()
  assert.equal(afterReconnect.revision, 2)
  assert.equal(afterReconnect.pendingSync, undefined)
  assert.equal(afterReconnect.defaultMyHand, "left")
  assert.deepEqual(afterReconnect.defaultRubbers, { me: { fh: "raw", bh: "longSponge" } })
  assert.deepEqual(afterReconnect.groups, ["banana"])

  // Now simulate offline edit on Device 1 + concurrent cloud edit on Device 2 -> 409 conflict on reconnect!
  device1Online = false
  const offlineEdit2 = await dev1Reopen.preferencesAdapter.write(afterReconnect, {
    defaultMyHand: "right",
    defaultRubbers: { me: { fh: "softAnti", bh: "hardAnti" } },
  })
  assert.equal(offlineEdit2.pendingSync, true)

  // Device 2 updates cloud to rev 3 (left + short/inverted)
  const dev2Cloud = createCloudStorage({
    accountId: "user-a",
    fetchImpl: server.makeFetch("user-a", { getOnline: () => true }),
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => null,
  })
  const dev2Base = await dev2Cloud.preferencesAdapter.load()
  const dev2Saved = await dev2Cloud.preferencesAdapter.write(dev2Base, {
    groups: ["deep"],
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "short", bh: "inverted" } },
  })
  assert.equal(dev2Saved.revision, 3)

  // Device 1 reconnects -> flushQueue detects 409 conflict, does NOT overwrite cloud!
  device1Online = true
  const flushConflict = await dev1Reopen.flushQueue({ manual: true })
  assert.equal(flushConflict.preferencesConflict, true)
  assert.equal(flushConflict.preferencesSynced, false)
  assert.equal(server.accounts.get("user-a").revision, 3)
  assert.deepEqual(server.accounts.get("user-a").defaultRubbers, { me: { fh: "short" } })

  // Loading shows conflict with both remote & local values
  const conflicted = await dev1Reopen.preferencesAdapter.load()
  assert.ok(conflicted.conflict)
  assert.equal(conflicted.conflict.remote.revision, 3)
  assert.equal(conflicted.conflict.local.defaultMyHand, "right")
  assert.deepEqual(conflicted.conflict.local.defaultRubbers, { me: { fh: "softAnti", bh: "hardAnti" } })

  // User chooses overwrite_remote -> writes local edit cleanly on rev 3 -> rev 4
  const resolved = await dev1Reopen.preferencesAdapter.resolveConflict("overwrite_remote")
  assert.equal(resolved.revision, 4)
  assert.equal(resolved.conflict, undefined)
  assert.equal(resolved.defaultMyHand, "right")
  assert.deepEqual(resolved.defaultRubbers, { me: { fh: "softAnti", bh: "hardAnti" } })
  assert.deepEqual(resolved.groups, ["deep"])
  assert.equal((await dev1Reopen.inspectUnsyncedChanges()).pendingPreferences, null)
  dev1Reopen.dispose()
})

test("Batch C: Account A and Account B remain strictly isolated across cloud and local cache", async () => {
  const local = memoryStorage()
  const server = makeFakeServer()
  const backendFactory = createMemoryAccountBackendFactory()

  const makeAcct = (id) =>
    createOfflineAccountStorage({
      accountId: id,
      accountBackend: backendFactory.createForAccount(id),
      cloudStorage: createCloudStorage({
        accountId: id,
        fetchImpl: server.makeFetch(id),
        targetWindow: () => null,
        targetDocument: () => null,
        BroadcastChannelImpl: () => null,
      }),
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => null,
    })

  const acctA = makeAcct("user-a")
  const a0 = await acctA.preferencesAdapter.load()
  await acctA.preferencesAdapter.write(a0, {
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "short", bh: "longOx" } },
  })
  acctA.dispose()

  const acctB = makeAcct("user-b")
  const b0 = await acctB.preferencesAdapter.load()
  assert.equal(b0.defaultMyHand, "right")
  assert.deepEqual(b0.defaultRubbers, {})
  await acctB.preferencesAdapter.write(b0, {
    defaultMyHand: "right",
    defaultRubbers: { me: { fh: "inverted", bh: "hardAnti" } },
  })
  acctB.dispose()

  const acctA2 = makeAcct("user-a")
  const aReload = await acctA2.preferencesAdapter.load()
  assert.equal(aReload.defaultMyHand, "left")
  assert.deepEqual(aReload.defaultRubbers, { me: { fh: "short", bh: "longOx" } })
  acctA2.dispose()
})
