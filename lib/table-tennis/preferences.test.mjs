import test from "node:test"
import assert from "node:assert/strict"
import {
  PLAYER_DEFAULTS_DEVICE_KEY,
  extractMyDefaults,
  formatMyDefaultsSummary,
  loadPreferences,
  sameMyDefaults,
  writePreferences,
} from "./preferences.mjs"
import { availableReceiveGroups, checkedReceiveGroups, noReceiveGroups, receiveSelection, validReceiveGroups } from "./repertoire.mjs"

const key = "tt-receive-preferences"
function device(initial) {
  const values = new Map(initial === undefined ? [] : [[key, JSON.stringify(initial)]])
  return { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) }
}
function session(account, records) {
  return async (_url, options) => {
    if (!account) return Response.json({}, { status:401 })
    const current = records.get(account) ?? {account, groups:[], revision:0}
    if (options.method !== "PUT") return Response.json(current)
    const edit = JSON.parse(options.body)
    if (edit.revision !== current.revision || edit.account !== account)
      return Response.json({current}, {status:409})
    const next = {
      account,
      groups: edit.groups ?? current.groups,
      defaultMyHand: edit.defaultMyHand ?? current.defaultMyHand ?? "right",
      defaultRubbers: edit.defaultRubbers ?? current.defaultRubbers ?? {},
      revision: current.revision + 1,
    }
    records.set(account,next)
    return Response.json(next)
  }
}

test("old browser preferences migrate once and a saved all-selection wins over a different device", async () => {
  const records = new Map(), account = session("a",records), one = device(["push"]), two = device(["banana"])
  const first = await loadPreferences(account, one)
  assert.deepEqual(first.groups,["push"])
  assert.equal(one.getItem(key),null)
  await writePreferences(account,one,first,[])
  assert.deepEqual((await loadPreferences(account,two)).groups,[])
  assert.equal(two.getItem(key),null)
  assert.deepEqual((await loadPreferences(session("b",records),one)).groups,[])
  assert.equal(records.has("b"),false)
})
test("simultaneous first imports converge, stale edits get the winning snapshot, and accounts stay separate", async () => {
  const records = new Map(), account = session("a",records), one = device(["push"]), two = device(["deep"])
  const [a,b] = await Promise.all([loadPreferences(account,one),loadPreferences(account,two)])
  assert.deepEqual(a,b)
  const changed = await writePreferences(account,one,a,["deep","touch"])
  await assert.rejects(writePreferences(account,two,b,["lift"]),e => e.status === 409 && e.current.revision === changed.revision)
  const other = session("b",records)
  await assert.rejects(writePreferences(other,two,changed,["turn"]),e => e.current.account === "b")
  assert.equal(records.has("b"),false)
})
test("anonymous preferences stay local and a failed migration retains the original", async () => {
  const records = new Map(), guest = session(null,records), storage = device()
  const first = await loadPreferences(guest,storage)
  await writePreferences(guest,storage,first,["flip"])
  assert.deepEqual((await loadPreferences(guest,storage)).groups,["flip"])
  const failed = (url,options) => options.method === "PUT" ? Promise.reject(new Error()) : session("a",records)(url,options)
  await assert.rejects(loadPreferences(failed,storage))
  assert.equal(storage.getItem(key),'["flip"]')
  const migrated = await loadPreferences(session("a",records),storage)
  await assert.rejects(writePreferences(guest,storage,migrated,["touch"]))
  assert.equal(storage.getItem(key),null)
})
test("only known and distinct receiving groups can be stored", () => {
  for (const v of [[],["banana","push"]]) assert.ok(validReceiveGroups(v))
  for (const v of ["push",["wrong"],["deep","deep"],null]) assert.equal(validReceiveGroups(v),false)
})

test("legacy empty preferences check every visible group and an explicit empty selection stays empty", async () => {
  const guest = session(null, new Map()), storage = device([])
  const base = await loadPreferences(guest, storage)
  assert.equal(receiveSelection(base.groups), null)
  assert.ok(availableReceiveGroups({}).every(([id]) => checkedReceiveGroups(base.groups).includes(id)))
  await writePreferences(guest, storage, base, [noReceiveGroups])
  const saved = await loadPreferences(guest, storage)
  assert.deepEqual(checkedReceiveGroups(saved.groups), [])
  assert.deepEqual(receiveSelection(saved.groups), new Set())
  assert.equal(validReceiveGroups([noReceiveGroups, "push"]), false)
})

test("receiving groups show the techniques supported by the opponent's two hitting faces", () => {
  const inverted = new Map(availableReceiveGroups({}))
  assert.ok(inverted.has("banana"))
  assert.ok(!inverted.has("pipKnock"))
  assert.ok(!inverted.has("anti"))
  const mixed = new Map(availableReceiveGroups({ rubbers: { opponent: { fh: "longOx", bh: "hardAnti" } } }))
  assert.equal(mixed.get("pipKnock"), "正手磕")
  assert.match(mixed.get("anti"), /反手托推/)
  assert.ok(!mixed.has("banana"))
  assert.ok(!mixed.has("push"))
})

test("my player defaults persist locally and in account sync without overwriting opponent receive groups", async () => {
  const records = new Map()
  const guest = session(null, records)
  const storage = device()

  const initGuest = await loadPreferences(guest, storage)
  assert.deepEqual(extractMyDefaults(initGuest), { myHand: "right", rubbers: {} })
  assert.equal(formatMyDefaultsSummary(initGuest), "右手 · 双反")

  // Save opponent receive groups locally
  const withGroups = await writePreferences(guest, storage, initGuest, { groups: ["push", "deep"] })
  assert.deepEqual(withGroups.groups, ["push", "deep"])
  assert.equal(withGroups.defaultMyHand, "right")

  // Save my player defaults with detailed rubber preset IDs -> must NOT overwrite groups
  const withProfile = await writePreferences(guest, storage, withGroups, {
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "short", bh: "longOx" } },
  })
  assert.deepEqual(withProfile.groups, ["push", "deep"])
  assert.equal(withProfile.defaultMyHand, "left")
  assert.deepEqual(withProfile.defaultRubbers, { me: { fh: "short", bh: "longOx" } })
  assert.equal(formatMyDefaultsSummary(withProfile), "左手 · 正手正胶 / 反手长胶单胶皮")
  assert.ok(storage.getItem(PLAYER_DEFAULTS_DEVICE_KEY))

  // Reloading guest retains both independently
  const reloadedGuest = await loadPreferences(guest, storage)
  assert.deepEqual(reloadedGuest.groups, ["push", "deep"])
  assert.ok(sameMyDefaults(reloadedGuest, withProfile))

  // Signing into Account A must NOT pollute Account A's player defaults with guest's local player defaults
  const accountA = session("user-a", records)
  const loadedA = await loadPreferences(accountA, storage)
  assert.equal(loadedA.defaultMyHand, "right")
  assert.deepEqual(loadedA.defaultRubbers, {})
  // Guest local player defaults remain intact for guest mode
  assert.ok(storage.getItem(PLAYER_DEFAULTS_DEVICE_KEY))

  // Saving Account A player defaults preserves groups and increments revision
  const savedA1 = await writePreferences(accountA, storage, loadedA, {
    defaultMyHand: "left",
    defaultRubbers: { me: { fh: "raw", bh: "hardAnti" } },
  })
  assert.equal(savedA1.revision, loadedA.revision + 1)
  assert.deepEqual(savedA1.groups, loadedA.groups)
  assert.equal(savedA1.defaultMyHand, "left")
  assert.deepEqual(savedA1.defaultRubbers, { me: { fh: "raw", bh: "hardAnti" } })

  // Updating groups afterwards preserves Account A's player defaults
  const savedA2 = await writePreferences(accountA, storage, savedA1, ["banana"])
  assert.deepEqual(savedA2.groups, ["banana"])
  assert.equal(savedA2.defaultMyHand, "left")
  assert.deepEqual(savedA2.defaultRubbers, { me: { fh: "raw", bh: "hardAnti" } })

  // Stale revision write returns 409 with current
  await assert.rejects(
    writePreferences(accountA, storage, savedA1, {
      defaultMyHand: "right",
      defaultRubbers: { me: { fh: "inverted", bh: "inverted" } },
    }),
    (err) => err.status === 409 && err.current.revision === savedA2.revision,
  )
})
