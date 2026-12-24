import assert from "node:assert/strict"
import test from "node:test"
import { appendStep, buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, inspectRoutineImport } from "../../lib/table-tennis/sharing.mjs"
import {
  GUEST_PREFS_KEY,
  computeRoutineFingerprint,
  createGuestStore,
  createMemoryGuestBackend,
} from "../src/guest-store.mjs"

function memoryLocalStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  }
}

function buildValidRoutine(mode = "serve", { title = "测试套路", continuation = false } = {}) {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const baseCount = mode === "serve" ? 3 : 4
  const total = continuation ? baseCount + 1 : baseCount
  for (let i = 1; i < total; i += 1) {
    if (i >= baseCount) draft = appendStep(draft)
    const opts = getSuggestions(draft, i)
    assert.ok(opts.length > 0, `expected suggestions at board ${i + 1}`)
    draft = chooseStroke(draft, i, opts[0])
  }
  return {
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "实战发抢",
    note: "第三板盯紧反手位",
    steps: buildRoutineSteps(draft),
  }
}

test("guest store supports full dual-mode CRUD, notes, categories, round reviews, and dual-version delete", async () => {
  const local = memoryLocalStorage()
  let clock = 10_000
  const store = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
    now: () => (clock += 100),
  })

  const serveInput = buildValidRoutine("serve", { title: "勾手发抢三板" })
  const receiveInput = buildValidRoutine("receive", { title: "接发四板反拉" })

  const savedServe = await store.saveRoutine(serveInput)
  const savedReceive = await store.saveRoutine(receiveInput)
  assert.equal(savedServe.revision, 1)
  assert.equal(savedReceive.revision, 1)

  const list = await store.listRoutines()
  assert.equal(list.length, 2)
  assert.equal(list[0].id, savedReceive.id)

  // Update note and status with optimistic revision check
  const updatedServe = await store.saveRoutine({ ...savedServe, note: "更新笔记", status: "practice" })
  assert.equal(updatedServe.revision, 2)
  await assert.rejects(
    () => store.saveRoutine({ ...savedServe, note: "旧版本覆盖" }),
    /另一处更新/,
  )

  // Batch category update
  await store.setRoutineCategories([updatedServe, savedReceive], "重点练习")
  const afterCat = await store.listRoutines()
  assert.ok(afterCat.every((item) => item.category === "重点练习"))

  // Append round review (idempotent by round.id) + summary + last reply
  const roundId = "11111111-1111-4111-8111-111111111111"
  const round = {
    id: roundId,
    recordedAt: 20_000,
    summary: "初版小结",
    entries: [{ kind: "receive", tech: savedServe.steps[1].tech, zone: savedServe.steps[1].zone, count: 3 }],
    rally: {
      mode: "serve",
      myHand: "right",
      hand: "right",
      route: 0,
      plan: savedServe.steps,
      shots: [{ estimatedRate: 90 }, { estimatedRate: 70 }, { estimatedRate: 60 }, { estimatedRate: 50 }],
    },
  }
  const rev1 = await store.saveRoundReview(savedServe.id, round)
  assert.equal(rev1.length, 1)
  const revDup = await store.saveRoundReview(savedServe.id, round)
  assert.equal(revDup.length, 1)

  const rev2 = await store.updateRoundSummary(savedServe.id, roundId, "初版小结", "更新后的实战小结")
  assert.equal(rev2[0].summary, "更新后的实战小结")

  const rev3 = await store.updateRoundLastReply(savedServe.id, roundId, 3, 50, 35)
  assert.equal(rev3[0].rally.shots[3].estimatedRate, 35)

  // Stale reviewRevision delete must be blocked; fresh reviewRevision succeeds
  const latestServe = (await store.listRoutines()).find((r) => r.id === savedServe.id)
  await assert.rejects(
    () => store.deleteRoutine({ id: latestServe.id, revision: latestServe.revision, reviewRevision: 0 }),
    /新的实战改动/,
  )
  await store.deleteRoutine(latestServe)
  assert.equal((await store.listRoutines()).length, 1)
})

test("guest store supports cross-site JSON v1-v3 single share and v1-v7 full backup round-trip", async () => {
  const local = memoryLocalStorage()
  const store = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })

  const standardServe = buildValidRoutine("serve", { title: "v1单条" })
  const continuationReceive = buildValidRoutine("receive", { title: "v3续板", continuation: true })

  // Single share v1 and v3
  const singleV1Json = exportRoutine(standardServe, true)
  const singleV3Json = exportRoutine(continuationReceive, false)
  assert.equal(JSON.parse(singleV1Json).version, 1)
  assert.equal(JSON.parse(singleV3Json).version, 3)

  const inspectedV1 = inspectRoutineImport(singleV1Json)
  assert.equal(inspectedV1.kind, "single")
  await store.saveRoutine(importRoutine(singleV1Json))

  // Legacy v1 full backup import
  const legacyV1Backup = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 1,
    routines: [standardServe],
  })
  const importedV1Count = await store.restoreRoutineLibrary(legacyV1Backup)
  assert.equal(importedV1Count, 1)

  // Modern v7 full backup with continuation + 5th board review round-trip
  const v7Record = {
    ...continuationReceive,
    reviews: [
      {
        id: "22222222-2222-4222-8222-222222222222",
        recordedAt: 30_000,
        summary: "第五板衔接稳健",
        entries: [
          {
            kind: "response",
            board: 5,
            tech: continuationReceive.steps[4].tech,
            zone: continuationReceive.steps[4].zone,
            attempts: 4,
            successes: 3,
          },
        ],
        rally: {
          mode: "receive",
          myHand: "right",
          hand: "right",
          route: 0,
          plan: continuationReceive.steps,
          shots: [{}, {}, {}, {}, { estimatedRate: 75 }],
        },
      },
    ],
  }
  const v7BackupJson = exportRoutineLibrary([standardServe, v7Record])
  assert.equal(JSON.parse(v7BackupJson).version, 7)

  const importedV7Count = await store.restoreRoutineLibrary(v7BackupJson)
  assert.equal(importedV7Count, 2)

  const all = await store.listRoutines()
  assert.equal(all.length, 4)
  const restoredV7 = all.find((item) => item.title === "v3续板")
  assert.ok(restoredV7)
  assert.equal(restoredV7.steps.length, 5)
  assert.equal(restoredV7.reviews[0].summary, "第五板衔接稳健")
})

test("clearMigratedUnchanged deletes only unchanged migrated records and preserves edited or newly added guest data", async () => {
  const local = memoryLocalStorage()
  let clock = 50_000
  const store = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
    now: () => (clock += 50),
  })

  const r1 = await store.saveRoutine(buildValidRoutine("serve", { title: "将保持不变" }))
  const r2 = await store.saveRoutine(buildValidRoutine("receive", { title: "迁入期间会被修改" }))
  await store.preferencesAdapter.write(null, ["push"])

  const snapshot = await store.snapshotForMigration()
  assert.equal(snapshot.routineCount, 2)
  assert.equal(snapshot.entries.length, 2)
  assert.ok(snapshot.guestPrefsRaw)

  // Simulate concurrent guest edits while cloud upload is in flight:
  // 1) r2 gets edited (fingerprint changes)
  // 2) r3 is newly added (not in snapshot)
  // 3) guest preferences are modified
  const r2Edited = await store.saveRoutine({ ...r2, note: "迁入期间补充了新笔记" })
  assert.notEqual(computeRoutineFingerprint(r2Edited), snapshot.entries.find((e) => e.id === r2.id).fingerprint)
  const r3New = await store.saveRoutine(buildValidRoutine("serve", { title: "迁入期间新建的套路" }))
  await store.preferencesAdapter.write(null, ["push", "flip"])

  const clearResult = await store.clearMigratedUnchanged(snapshot.entries, snapshot.guestPrefsRaw)
  assert.equal(clearResult.deletedCount, 1)
  assert.deepEqual(clearResult.deletedIds, [r1.id])
  assert.equal(clearResult.preservedCount, 1)
  assert.deepEqual(clearResult.preservedIds, [r2.id])
  assert.equal(clearResult.newlyAddedCount, 1)
  assert.equal(clearResult.prefsCleared, false)

  const remaining = await store.listRoutines()
  assert.deepEqual(remaining.map((item) => item.id).sort(), [r2.id, r3New.id].sort())
  assert.equal(local.getItem(GUEST_PREFS_KEY), JSON.stringify(["push", "flip"]))
})

test("guest store review operations keep routine updatedAt and list ordering stable while normal edits still update updatedAt", async () => {
  const local = memoryLocalStorage()
  let clock = 100_000
  const store = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
    now: () => (clock += 1_000),
  })

  const older = await store.saveRoutine(buildValidRoutine("serve", { title: "先存套路" }))
  const newer = await store.saveRoutine(buildValidRoutine("receive", { title: "后存套路" }))
  assert.ok(newer.updatedAt > older.updatedAt)
  const initialOlderUpdatedAt = older.updatedAt

  assert.deepEqual(
    (await store.listRoutines()).map((item) => item.id),
    [newer.id, older.id],
  )

  // Advance clock well past newer.updatedAt before review mutations
  clock += 50_000

  const roundId = "33333333-3333-4333-8333-333333333333"
  const round = {
    id: roundId,
    recordedAt: 200_000,
    summary: "第一版实战小结",
    entries: [{ kind: "receive", tech: older.steps[1].tech, zone: older.steps[1].zone, count: 2 }],
    rally: {
      mode: "serve",
      myHand: "right",
      hand: "right",
      route: 0,
      plan: older.steps,
      shots: [{ estimatedRate: 85 }, { estimatedRate: 70 }, { estimatedRate: 60 }, {}],
    },
  }

  // 1) saveRoundReview must not change updatedAt or bump older ahead of newer
  const afterAdd = await store.saveRoundReview(older.id, round)
  assert.equal(afterAdd.length, 1)
  assert.equal(afterAdd[0].summary, "第一版实战小结")
  let list = await store.listRoutines()
  assert.deepEqual(list.map((item) => item.id), [newer.id, older.id])
  let olderRow = list.find((item) => item.id === older.id)
  assert.equal(olderRow.updatedAt, initialOlderUpdatedAt)
  assert.equal(olderRow.reviewRevision, 1)
  assert.equal(olderRow.reviews.length, 1)

  // 2) updateRoundSummary must not change updatedAt or list order
  clock += 5_000
  const afterSummary = await store.updateRoundSummary(older.id, roundId, "第一版实战小结", "改写后的实战小结")
  assert.equal(afterSummary[0].summary, "改写后的实战小结")
  list = await store.listRoutines()
  assert.deepEqual(list.map((item) => item.id), [newer.id, older.id])
  olderRow = list.find((item) => item.id === older.id)
  assert.equal(olderRow.updatedAt, initialOlderUpdatedAt)
  assert.equal(olderRow.reviewRevision, 2)
  assert.equal(olderRow.reviews[0].summary, "改写后的实战小结")

  // 3) updateRoundLastReply must not change updatedAt or list order
  clock += 5_000
  const afterReply = await store.updateRoundLastReply(older.id, roundId, 3, undefined, 40)
  assert.equal(afterReply[0].rally.shots[3].estimatedRate, 40)
  list = await store.listRoutines()
  assert.deepEqual(list.map((item) => item.id), [newer.id, older.id])
  olderRow = list.find((item) => item.id === older.id)
  assert.equal(olderRow.updatedAt, initialOlderUpdatedAt)
  assert.equal(olderRow.reviewRevision, 3)
  assert.equal(olderRow.reviews[0].rally.shots[3].estimatedRate, 40)

  // 4) Normal edit via saveRoutine must still update updatedAt and move older to top while keeping reviews
  clock += 5_000
  const edited = await store.saveRoutine({ ...olderRow, note: "正常编辑后更新时间戳" })
  assert.ok(edited.updatedAt > newer.updatedAt)
  assert.equal(edited.revision, olderRow.revision + 1)
  assert.equal(edited.reviewRevision, 3)
  assert.equal(edited.reviews.length, 1)
  assert.equal(edited.reviews[0].summary, "改写后的实战小结")
  assert.equal(edited.reviews[0].rally.shots[3].estimatedRate, 40)
  list = await store.listRoutines()
  assert.deepEqual(list.map((item) => item.id), [older.id, newer.id])
})
