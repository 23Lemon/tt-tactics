import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createApp } from "../src/app.mjs"
import { exportRoutineLibrary, reviewRevision } from "../src/contracts.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { createSyncStore } from "../src/sync-store.mjs"

const baseSteps = [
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

const multiRouteSteps = [
  {
    ...baseSteps[0],
    rubbers: { me: { bh: "short" }, opponent: { bh: "longOx" } },
    alternatives: [
      [
        { tech: "fhPush", zone: "fh-long" },
        { tech: "fhRushUnder", zone: "bh-long" },
      ],
    ],
  },
  baseSteps[1],
  baseSteps[2],
]

function makeTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-sync-"))
  const dbPath = path.join(dir, "sync.sqlite")
  const database = openDatabase({ dbPath })
  t.after(() => {
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, dbPath, database }
}

function jsonRequest(app, routePath, method, body, extraHeaders = {}) {
  return app.request(routePath, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

test("SQLite WAL, busy_timeout, repeatable Drizzle migrations and persistent reopen", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-persist-"))
  const dbPath = path.join(dir, "persist.sqlite")
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const routineId = "10000000-2000-4000-8000-000000000001"
  const firstOpen = openDatabase({ dbPath, busyTimeoutMs: 4500 })
  try {
    assert.equal(firstOpen.journalMode, "wal")
    assert.equal(firstOpen.busyTimeoutMs, 4500)
    // Repeating migrations on an already-migrated DB must be idempotent.
    firstOpen.migrate()

    const app = createApp({
      db: firstOpen.db,
      getAuthenticatedUser: () => ({ userId: "account-persist" }),
    })

    const createRes = await jsonRequest(app, "/api/routines", "POST", {
      id: routineId,
      title: "多线路持久化验证",
      mode: "serve",
      myHand: "left",
      hand: "right",
      status: "using",
      category: "主力发球",
      note: "包含双路线与颗粒胶面",
      steps: multiRouteSteps,
    })
    assert.equal(createRes.status, 201)

    const prefRes = await jsonRequest(app, "/api/preferences", "PUT", {
      account: "account-persist",
      revision: 0,
      groups: ["push", "banana"],
      defaultMyHand: "left",
      defaultHand: "right",
      defaultRubbers: { me: { fh: "inverted", bh: "short" } },
    })
    assert.equal(prefRes.status, 200)
  } finally {
    firstOpen.close()
  }

  const reopened = openDatabase({ dbPath, busyTimeoutMs: 4500 })
  try {
    assert.equal(reopened.journalMode, "wal")
    assert.equal(reopened.busyTimeoutMs, 4500)
    reopened.migrate()

    const app = createApp({
      db: reopened.db,
      getAuthenticatedUser: () => ({ userId: "account-persist" }),
    })

    const listRes = await app.request("/api/routines")
    assert.equal(listRes.status, 200)
    const { items } = await listRes.json()
    assert.equal(items.length, 1)
    assert.equal(items[0].id, routineId)
    assert.equal(items[0].category, "主力发球")
    assert.equal(items[0].note, "包含双路线与颗粒胶面")
    assert.equal(items[0].steps[0].alternatives.length, 1)
    assert.deepEqual(items[0].steps[0].rubbers, { me: { bh: "short" }, opponent: { bh: "longOx" } })

    const prefRes = await app.request("/api/preferences")
    assert.equal(prefRes.status, 200)
    assert.deepEqual(await prefRes.json(), {
      account: "account-persist",
      groups: ["push", "banana"],
      revision: 1,
      defaultMyHand: "left",
      defaultHand: "right",
      defaultRubbers: { me: { bh: "short" } },
    })
  } finally {
    reopened.close()
  }
})

test("strict account isolation, zero ownership leakage and nested client owner rejection", async (t) => {
  const { database } = makeTempDb(t)
  const appA = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-alpha" }) })
  const appB = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-beta" }) })
  const sharedId = "11111111-2222-4333-8444-555555555555"

  const createA = await jsonRequest(appA, "/api/routines", "POST", {
    id: sharedId,
    title: "甲的套路",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "比赛",
    note: "私密笔记",
    steps: baseSteps,
  })
  assert.equal(createA.status, 201)
  const { item: createdA } = await createA.json()
  assert.equal(Object.hasOwn(createdA, "owner"), false)
  assert.equal(Object.hasOwn(createdA, "ownerId"), false)
  assert.equal(Object.hasOwn(createdA, "userId"), false)

  // Account B cannot see, update, patch, or delete Account A's routine.
  const listB = await appB.request("/api/routines")
  assert.deepEqual((await listB.json()).items, [])

  const putB = await jsonRequest(appB, "/api/routines", "PUT", {
    id: sharedId,
    revision: 1,
    title: "乙企图越权修改",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "",
    note: "",
    steps: baseSteps,
  })
  assert.equal(putB.status, 409)

  const patchB = await jsonRequest(appB, "/api/routines", "PATCH", {
    id: sharedId,
    round: {
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      recordedAt: 1735689600000,
      entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 2 }],
    },
  })
  assert.equal(patchB.status, 404)

  const deleteB = await jsonRequest(appB, "/api/routines", "DELETE", {
    id: sharedId,
    revision: 1,
    reviewRevision: await reviewRevision([]),
  })
  assert.equal(deleteB.status, 409)

  // Account B creating with the same UUID gets its own isolated namespace.
  const createB = await jsonRequest(appB, "/api/routines", "POST", {
    id: sharedId,
    title: "乙的独立套路",
    mode: "serve",
    myHand: "left",
    hand: "left",
    status: "practice",
    category: "",
    note: "",
    steps: baseSteps,
  })
  assert.equal(createB.status, 201)

  const listA = await (await appA.request("/api/routines")).json()
  assert.equal(listA.items.length, 1)
  assert.equal(listA.items[0].title, "甲的套路")
  assert.equal(Object.hasOwn(listA.items[0], "owner"), false)

  // Global rejection of client owner/ownerId/userId (top-level, nested, and inside backup string).
  const spoofedRequests = [
    ["POST", "/api/routines", { id: "22222222-2222-4333-8444-555555555555", title: "x", mode: "serve", hand: "right", status: "using", steps: [{ ...baseSteps[0], owner: "account-beta" }, baseSteps[1], baseSteps[2]] }],
    ["PATCH", "/api/routines", { action: "categories", category: "A", records: [{ id: sharedId, revision: 1, userId: "account-beta" }] }],
    ["PUT", "/api/preferences", { revision: 0, groups: [], defaultRubbers: { me: { bh: "short", ownerId: "account-beta" } } }],
    ["POST", "/api/routines/import", {
      importId: "33333333-2222-4333-8444-555555555555",
      backup: JSON.stringify({
        format: "tt-tactics/routine-library",
        version: 1,
        routines: [{ title: "伪造归属", mode: "serve", hand: "right", status: "using", steps: baseSteps, ownerId: "account-beta" }],
      }),
    }],
  ]

  for (const [method, routePath, payload] of spoofedRequests) {
    const res = await jsonRequest(appA, routePath, method, payload)
    assert.equal(res.status, 400, `${method} ${routePath} should reject spoofed ownership`)
  }

  // Confirm none of the rejected payloads altered Account A's library.
  const afterA = await (await appA.request("/api/routines")).json()
  assert.equal(afterA.items.length, 1)
})

test("routine optimistic locking (409 non-overwrite) and atomic batch categories", async (t) => {
  const { database } = makeTempDb(t)
  const app = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-sync" }) })
  const id1 = "20000000-0000-4000-8000-000000000001"
  const id2 = "20000000-0000-4000-8000-000000000002"

  const post1 = await jsonRequest(app, "/api/routines", "POST", {
    id: id1,
    title: "一号套路",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "旧分类",
    note: "初版笔记",
    steps: baseSteps,
  })
  assert.equal(post1.status, 201)

  // Idempotent retry on POST returns existing item without error or duplication.
  const post1Retry = await jsonRequest(app, "/api/routines", "POST", {
    id: id1,
    title: "一号套路",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "旧分类",
    note: "初版笔记",
    steps: baseSteps,
  })
  assert.equal(post1Retry.status, 200)
  assert.equal((await post1Retry.json()).item.revision, 1)

  const putOk = await jsonRequest(app, "/api/routines", "PUT", {
    id: id1,
    revision: 1,
    title: "一号套路-更新",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "旧分类",
    note: "更新后笔记",
    steps: multiRouteSteps,
  })
  assert.equal(putOk.status, 200)
  assert.equal((await putOk.json()).item.revision, 2)

  // Stale revision must return 409 without overwriting.
  const putConflict = await jsonRequest(app, "/api/routines", "PUT", {
    id: id1,
    revision: 1,
    title: "过期覆盖企图",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "practice",
    category: "被污染",
    note: "不应写入",
    steps: baseSteps,
  })
  assert.equal(putConflict.status, 409)

  const post2 = await jsonRequest(app, "/api/routines", "POST", {
    id: id2,
    title: "二号套路",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "practice",
    category: "旧分类",
    note: "",
    steps: baseSteps,
  })
  assert.equal(post2.status, 201)

  // Atomic batch categories: one stale revision causes 409 and updates ZERO rows.
  const catConflict = await jsonRequest(app, "/api/routines", "PATCH", {
    action: "categories",
    category: "主力",
    records: [
      { id: id1, revision: 2 },
      { id: id2, revision: 99 },
    ],
  })
  assert.equal(catConflict.status, 409)

  let items = (await (await app.request("/api/routines")).json()).items
  const byId = Object.fromEntries(items.map((item) => [item.id, item]))
  assert.equal(byId[id1].title, "一号套路-更新")
  assert.equal(byId[id1].category, "旧分类")
  assert.equal(byId[id1].revision, 2)
  assert.equal(byId[id2].category, "旧分类")
  assert.equal(byId[id2].revision, 1)

  // Matching revisions succeed atomically.
  const catOk = await jsonRequest(app, "/api/routines", "PATCH", {
    action: "categories",
    category: "主力",
    records: [
      { id: id1, revision: 2 },
      { id: id2, revision: 1 },
    ],
  })
  assert.equal(catOk.status, 200)
  assert.deepEqual(await catOk.json(), { count: 2 })

  items = (await (await app.request("/api/routines")).json()).items
  const updatedById = Object.fromEntries(items.map((item) => [item.id, item]))
  assert.equal(updatedById[id1].category, "主力")
  assert.equal(updatedById[id1].revision, 3)
  assert.equal(updatedById[id2].category, "主力")
  assert.equal(updatedById[id2].revision, 2)
})

test("round review idempotent append, summary/last-reply updates, and dual-version delete", async (t) => {
  const { database } = makeTempDb(t)
  const app = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-review" }) })
  const routineId = "30000000-0000-4000-8000-000000000001"
  const roundId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

  const created = await jsonRequest(app, "/api/routines", "POST", {
    id: routineId,
    title: "实战复盘套路",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "",
    note: "",
    steps: baseSteps,
  })
  assert.equal(created.status, 201)

  const initialReviewRev = await reviewRevision([])
  const round = {
    id: roundId,
    recordedAt: 1735689600000,
    entries: [
      { kind: "receive", tech: "fhPushControl", zone: "bh-long", board: 2, count: 3 },
      { kind: "response", tech: "bhRushUnder", zone: "fh-long", board: 3, attempts: 3, successes: 2 },
    ],
    summary: "第一版小结",
    rally: {
      mode: "serve",
      myHand: "right",
      hand: "right",
      route: 0,
      plan: baseSteps,
      shots: [
        { estimatedRate: 90 },
        { estimatedRate: 80 },
        { estimatedRate: 70 },
        { estimatedRate: 40 },
      ],
    },
  }

  // Append round + retry same round.id must deduplicate.
  const append1 = await jsonRequest(app, "/api/routines", "PATCH", { id: routineId, round })
  assert.equal(append1.status, 200)
  const { reviews: afterAppend1 } = await append1.json()
  assert.equal(afterAppend1.length, 1)

  const append2 = await jsonRequest(app, "/api/routines", "PATCH", { id: routineId, round })
  assert.equal(append2.status, 200)
  const { reviews: afterAppend2 } = await append2.json()
  assert.equal(afterAppend2.length, 1)

  // Summary update: matching previous succeeds, stale previous returns 409 without overwriting.
  const sumOk = await jsonRequest(app, "/api/routines", "PATCH", {
    id: routineId,
    roundId,
    previous: "第一版小结",
    summary: "第二版小结",
  })
  assert.equal(sumOk.status, 200)
  assert.equal((await sumOk.json()).reviews[0].summary, "第二版小结")

  const sumConflict = await jsonRequest(app, "/api/routines", "PATCH", {
    id: routineId,
    roundId,
    previous: "第一版小结",
    summary: "过期小结",
  })
  assert.equal(sumConflict.status, 409)

  // Last opponent reply rate update (serve 3-step -> index 3 is opponent's 4th-ball reply).
  const replyOk = await jsonRequest(app, "/api/routines", "PATCH", {
    id: routineId,
    roundId,
    index: 3,
    previous: 40,
    rate: 55,
  })
  assert.equal(replyOk.status, 200)
  const { reviews: afterReply } = await replyOk.json()
  assert.equal(afterReply[0].rally.shots[3].estimatedRate, 55)

  const replyConflict = await jsonRequest(app, "/api/routines", "PATCH", {
    id: routineId,
    roundId,
    index: 3,
    previous: 40,
    rate: 10,
  })
  assert.equal(replyConflict.status, 409)

  // Dual-version delete: missing or invalid reviewRevision must return 400 and never delete.
  const deleteMissingReviewRev = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: 1,
  })
  assert.equal(deleteMissingReviewRev.status, 400)
  assert.equal((await (await app.request("/api/routines")).json()).items.length, 1)

  const deleteBadReviewRev = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: 1,
    reviewRevision: "invalid-digest",
  })
  assert.equal(deleteBadReviewRev.status, 400)
  assert.equal((await (await app.request("/api/routines")).json()).items.length, 1)

  // Store-layer guard also enforces mandatory reviewRevision directly.
  const directStore = createSyncStore(database.db)
  assert.equal(directStore.deleteRoutine("account-review", { id: routineId, revision: 1 }).status, 400)
  assert.equal(directStore.listRoutines("account-review").length, 1)

  // Stale reviewRevision returns 409 and preserves routine.
  const deleteStaleReview = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: 1,
    reviewRevision: initialReviewRev,
  })
  assert.equal(deleteStaleReview.status, 409)

  // Stale routine revision returns 409 and preserves routine.
  const latestReviewRev = await reviewRevision(afterReply)
  const deleteStaleRevision = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: 2,
    reviewRevision: latestReviewRev,
  })
  assert.equal(deleteStaleRevision.status, 409)

  // Matching revision + reviewRevision deletes cleanly.
  const deleteOk = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: 1,
    reviewRevision: latestReviewRev,
  })
  assert.equal(deleteOk.status, 200)
  assert.deepEqual(await deleteOk.json(), { id: routineId })
  assert.deepEqual((await (await app.request("/api/routines")).json()).items, [])

  // Empty-review routine also enforces mandatory dual-version delete.
  const emptyRoutineId = "30000000-0000-4000-8000-000000000002"
  assert.equal(
    (await jsonRequest(app, "/api/routines", "POST", {
      id: emptyRoutineId,
      title: "空复盘套路",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "practice",
      category: "",
      note: "",
      steps: baseSteps,
    })).status,
    201,
  )
  assert.equal(
    (await jsonRequest(app, "/api/routines", "DELETE", { id: emptyRoutineId, revision: 1 })).status,
    400,
  )
  assert.equal(
    (await jsonRequest(app, "/api/routines", "DELETE", {
      id: emptyRoutineId,
      revision: 1,
      reviewRevision: "0".repeat(64),
    })).status,
    409,
  )
  assert.equal(
    (await jsonRequest(app, "/api/routines", "DELETE", {
      id: emptyRoutineId,
      revision: 1,
      reviewRevision: initialReviewRev,
    })).status,
    200,
  )
  assert.deepEqual((await (await app.request("/api/routines")).json()).items, [])
})

test("preferences sync with default hands, rubbers, optimistic locking, and account mismatch 409", async (t) => {
  const { database } = makeTempDb(t)
  const appA = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-pref-a" }) })
  const appB = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-pref-b" }) })

  const initial = await appA.request("/api/preferences")
  assert.equal(initial.status, 200)
  assert.deepEqual(await initial.json(), {
    account: "account-pref-a",
    groups: [],
    revision: 0,
    defaultMyHand: "right",
    defaultHand: "right",
    defaultRubbers: {},
  })

  const save1 = await jsonRequest(appA, "/api/preferences", "PUT", {
    account: "account-pref-a",
    revision: 0,
    groups: ["push", "deep"],
    defaultMyHand: "left",
    defaultHand: "left",
    defaultRubbers: { me: { fh: "inverted", bh: "short" }, opponent: { bh: "longOx" } },
  })
  assert.equal(save1.status, 200)
  assert.deepEqual(await save1.json(), {
    account: "account-pref-a",
    groups: ["push", "deep"],
    revision: 1,
    defaultMyHand: "left",
    defaultHand: "left",
    defaultRubbers: { me: { bh: "short" }, opponent: { bh: "longOx" } },
  })

  // Updating only groups (Site client shape) preserves default hands & rubbers.
  const save2 = await jsonRequest(appA, "/api/preferences", "PUT", {
    account: "account-pref-a",
    revision: 1,
    groups: ["none"],
  })
  assert.equal(save2.status, 200)
  assert.deepEqual(await save2.json(), {
    account: "account-pref-a",
    groups: ["none"],
    revision: 2,
    defaultMyHand: "left",
    defaultHand: "left",
    defaultRubbers: { me: { bh: "short" }, opponent: { bh: "longOx" } },
  })

  // Updating only player defaults (without groups) preserves receive groups.
  const save3 = await jsonRequest(appA, "/api/preferences", "PUT", {
    account: "account-pref-a",
    revision: 2,
    defaultMyHand: "right",
    defaultRubbers: { me: { fh: "raw", bh: "longSponge" } },
  })
  assert.equal(save3.status, 200)
  assert.deepEqual(await save3.json(), {
    account: "account-pref-a",
    groups: ["none"],
    revision: 3,
    defaultMyHand: "right",
    defaultHand: "left",
    defaultRubbers: { me: { fh: "raw", bh: "longSponge" } },
  })

  // Stale revision returns 409 + latest state without overwriting.
  const staleRes = await jsonRequest(appA, "/api/preferences", "PUT", {
    account: "account-pref-a",
    revision: 1,
    groups: ["banana"],
  })
  assert.equal(staleRes.status, 409)
  const stalePayload = await staleRes.json()
  assert.equal(stalePayload.current.revision, 3)
  assert.deepEqual(stalePayload.current.groups, ["none"])

  // Mismatched account returns 409 + current account state.
  const mismatchRes = await jsonRequest(appA, "/api/preferences", "PUT", {
    account: "account-pref-b",
    revision: 3,
    groups: ["push"],
  })
  assert.equal(mismatchRes.status, 409)
  assert.equal((await mismatchRes.json()).current.account, "account-pref-a")

  // Account B remains completely isolated.
  const initialB = await (await appB.request("/api/preferences")).json()
  assert.equal(initialB.account, "account-pref-b")
  assert.equal(initialB.revision, 0)
  assert.deepEqual(initialB.groups, [])
})

test("v1-v7 library import: legacy & modern formats, importId retry dedup, account binding and failure atomicity", async (t) => {
  const { database } = makeTempDb(t)
  const appA = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-imp-a" }) })
  const appB = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-imp-b" }) })

  const legacyV1 = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 1,
    routines: [
      {
        title: "旧版 v1 遗留拉下旋",
        mode: "serve",
        hand: "right",
        status: "practice",
        steps: [
          { family: "pendulum", spin: "sideUnder", zone: "fh-short", strength: "medium" },
          { tech: "fhPushControl", zone: "bh-long" },
          { tech: "bhLoopUnder", zone: "fh-long" },
        ],
      },
    ],
  })

  const importId1 = "44444444-5555-4666-8777-888888888888"
  const imp1 = await jsonRequest(appA, "/api/routines/import", "POST", {
    importId: importId1,
    backup: legacyV1,
  })
  assert.equal(imp1.status, 201)
  assert.deepEqual(await imp1.json(), { count: 1 })

  // Retrying same importId for same account with IDENTICAL content must deduplicate cleanly.
  const imp1Retry = await jsonRequest(appA, "/api/routines/import", "POST", {
    importId: importId1,
    backup: legacyV1,
  })
  assert.equal(imp1Retry.status, 200)
  assert.deepEqual(await imp1Retry.json(), { count: 1 })

  // Reusing same importId for same account with DIFFERENT content must return 409 without importing.
  const differentBackup = exportRoutineLibrary([
    {
      title: "同批次号但不同内容",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "using",
      category: "",
      note: "",
      steps: baseSteps,
    },
  ])
  const imp1Conflict = await jsonRequest(appA, "/api/routines/import", "POST", {
    importId: importId1,
    backup: differentBackup,
  })
  assert.equal(imp1Conflict.status, 409)

  const listAfterV1 = (await (await appA.request("/api/routines")).json()).items
  assert.equal(listAfterV1.length, 1)
  assert.equal(listAfterV1[0].steps[2].tech, "bhLoopUnder")

  // Different account reusing the exact same importId succeeds independently.
  const impB = await jsonRequest(appB, "/api/routines/import", "POST", {
    importId: importId1,
    backup: legacyV1,
  })
  assert.equal(impB.status, 201)
  assert.equal((await (await appB.request("/api/routines")).json()).items.length, 1)

  // Modern v7 backup (extended 5-step serve routine + board-5 review entry).
  const extendedSteps = [
    ...baseSteps,
    { tech: "bhBlock", zone: "fh-long" },
    { tech: "fhLoopTop", zone: "bh-long" },
  ]
  const v7Backup = exportRoutineLibrary([
    {
      title: "新版 v7 续板套路",
      mode: "serve",
      myHand: "right",
      hand: "left",
      status: "using",
      category: "五板衔接",
      note: "包含第五板记录",
      steps: extendedSteps,
      reviews: [
        {
          id: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
          recordedAt: 1735689700000,
          entries: [
            { kind: "response", tech: "fhLoopTop", zone: "bh-long", board: 5, attempts: 3, successes: 2 },
          ],
          summary: "五板跟进顺畅",
        },
      ],
    },
  ])
  assert.equal(JSON.parse(v7Backup).version, 7)

  const impV7 = await jsonRequest(appA, "/api/routines/import", "POST", {
    importId: "55555555-6666-4777-8888-999999999999",
    backup: v7Backup,
  })
  assert.equal(impV7.status, 201)
  assert.deepEqual(await impV7.json(), { count: 1 })

  const listAfterV7 = (await (await appA.request("/api/routines")).json()).items
  assert.equal(listAfterV7.length, 2)
  const importedV7 = listAfterV7.find((item) => item.title === "新版 v7 续板套路")
  assert.equal(importedV7.steps.length, 5)
  assert.equal(importedV7.reviews[0].entries[0].board, 5)

  // Partial invalid backup fails validation atomically (zero new rows inserted).
  const partiallyInvalidBackup = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 1,
    routines: [
      { title: "合法第一条", mode: "serve", hand: "right", status: "using", steps: baseSteps },
      {
        title: "非法第二条",
        mode: "serve",
        hand: "right",
        status: "using",
        steps: [baseSteps[0], { tech: "invalidStrokeId", zone: "bh-long" }, baseSteps[2]],
      },
    ],
  })
  const invalidImportRes = await jsonRequest(appA, "/api/routines/import", "POST", {
    importId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
    backup: partiallyInvalidBackup,
  })
  assert.equal(invalidImportRes.status, 400)
  assert.equal((await (await appA.request("/api/routines")).json()).items.length, 2)

  // Mid-transaction database failure rolls back BOTH earlier routine rows AND routine_imports.
  const { database: rollbackDb } = makeTempDb(t)
  const store = createSyncStore(rollbackDb.db)
  rollbackDb.sqlite.exec(`
    CREATE TRIGGER abort_second_routine
    BEFORE INSERT ON routines
    WHEN (SELECT count(*) FROM routines) >= 1
    BEGIN
      SELECT RAISE(ABORT, 'simulated mid-transaction failure');
    END;
  `)

  const rollbackImportId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb"
  const twoValidRoutines = [
    { title: "第一条", mode: "serve", myHand: "right", hand: "right", status: "using", category: "", note: "", steps: baseSteps },
    { title: "第二条", mode: "serve", myHand: "right", hand: "right", status: "using", category: "", note: "", steps: baseSteps },
  ]
  assert.throws(
    () => store.importRoutineLibrary("account-rollback", { importId: rollbackImportId, routines: twoValidRoutines }),
    /simulated mid-transaction failure/,
  )
  assert.equal(store.listRoutines("account-rollback").length, 0)
  const importRowCount = rollbackDb.sqlite.prepare("SELECT count(*) FROM routine_imports").pluck().get()
  assert.equal(importRowCount, 0)

  // Dropping the fault trigger allows clean retry with the exact same importId.
  rollbackDb.sqlite.exec("DROP TRIGGER abort_second_routine;")
  const recovered = store.importRoutineLibrary("account-rollback", {
    importId: rollbackImportId,
    routines: twoValidRoutines,
  })
  assert.deepEqual(recovered, { status: 201, count: 2 })
  assert.equal(store.listRoutines("account-rollback").length, 2)

  // Primary-key collision mid-import must roll back the entire batch (no silent skip, no fake 201).
  const { database: pkDb } = makeTempDb(t)
  const pkStore = createSyncStore(pkDb.db)
  const pkImportId = "88888888-9999-4aaa-8bbb-cccccccccccc"
  const pkHex = createHash("sha256")
    .update(JSON.stringify(["account-pk", pkImportId]), "utf8")
    .digest("hex")
    .slice(0, 24)
  const collidingSecondId = `${pkHex.slice(0, 8)}-${pkHex.slice(8, 12)}-${pkHex.slice(12, 16)}-${pkHex.slice(16, 20)}-${pkHex.slice(20, 24)}00000001`

  const preExisting = pkStore.createRoutine("account-pk", {
    id: collidingSecondId,
    title: "已占用的编号",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "",
    note: "",
    steps: baseSteps,
  })
  assert.equal(preExisting.status, 201)

  const pkConflictResult = pkStore.importRoutineLibrary("account-pk", {
    importId: pkImportId,
    routines: twoValidRoutines,
  })
  assert.equal(pkConflictResult.status, 409)
  assert.equal(pkStore.listRoutines("account-pk").length, 1)
  assert.equal(pkDb.sqlite.prepare("SELECT count(*) FROM routine_imports").pluck().get(), 0)
})

test("chunked UTF-8 body reading handles split multi-byte chars, enforces byte cap with 413, and keeps 401 first", async (t) => {
  const { database } = makeTempDb(t)
  const authedApp = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-stream" }) })
  const unauthedApp = createApp({ db: database.db })

  // Split a UTF-8 JSON body across multiple small chunks right through multi-byte Chinese characters.
  const utf8Bytes = Buffer.from(
    JSON.stringify({
      id: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
      title: "分块编码中文套路",
      mode: "serve",
      myHand: "right",
      hand: "right",
      status: "using",
      category: "分块",
      note: "跨分块多字节字符验证",
      steps: baseSteps,
    }),
    "utf8",
  )
  const splitStream = new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < utf8Bytes.length; offset += 7) {
        controller.enqueue(utf8Bytes.subarray(offset, offset + 7))
      }
      controller.close()
    },
  })
  const splitRes = await authedApp.request("/api/routines", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: splitStream,
    duplex: "half",
  })
  assert.equal(splitRes.status, 201)
  const { item } = await splitRes.json()
  assert.equal(item.title, "分块编码中文套路")
  assert.equal(item.note, "跨分块多字节字符验证")

  // Oversized streamed body without Content-Length stops early and returns 413 for authenticated user.
  let chunksProduced = 0
  const oversizedStream = () =>
    new ReadableStream(
      {
        pull(controller) {
          chunksProduced += 1
          controller.enqueue(new Uint8Array(16_384).fill(0x20))
          if (chunksProduced >= 10) controller.close()
        },
      },
      { highWaterMark: 0 },
    )

  const tooLargeAuthed = await authedApp.request("/api/routines", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: oversizedStream(),
    duplex: "half",
  })
  assert.equal(tooLargeAuthed.status, 413)
  assert.ok(chunksProduced < 10, "stream should cancel before reading unbounded payload")

  // Unauthenticated oversized request must still be rejected with 401 before reading body.
  let unauthedRead = false
  const unauthedStream = new ReadableStream(
    {
      pull(controller) {
        unauthedRead = true
        controller.enqueue(new Uint8Array(100_000).fill(0x20))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const unauthedRes = await unauthedApp.request("/api/routines", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": "100000" },
    body: unauthedStream,
    duplex: "half",
  })
  assert.equal(unauthedRes.status, 401)
  assert.equal(unauthedRead, false)
})

test("X-TT-Expected-Account header blocks cross-account requests with 409 and never bypasses authentication", async (t) => {
  const { database } = makeTempDb(t)
  const unauthedApp = createApp({ db: database.db })
  const authedApp = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "user-real" }) })
  const sampleRoutine = {
    id: "99999999-9999-4999-8999-999999999999",
    title: "防跨账号写入验证",
    mode: "serve",
    hand: "right",
    myHand: "right",
    status: "using",
    category: "",
    note: "",
    steps: baseSteps,
  }

  // Unauthenticated request with X-TT-Expected-Account MUST still fail with 401
  const noAuth = await unauthedApp.request("/api/routines", {
    method: "GET",
    headers: { "X-TT-Expected-Account": "user-real" },
  })
  assert.equal(noAuth.status, 401)

  // Matching account passes
  const matchGet = await authedApp.request("/api/routines", {
    method: "GET",
    headers: { "X-TT-Expected-Account": "user-real" },
  })
  assert.equal(matchGet.status, 200)

  // Mismatched account is blocked with 409 ACCOUNT_MISMATCH across routines, import, and preferences
  const mismatchGet = await authedApp.request("/api/routines", {
    method: "GET",
    headers: { "X-TT-Expected-Account": "user-other" },
  })
  assert.equal(mismatchGet.status, 409)
  assert.equal((await mismatchGet.json()).code, "ACCOUNT_MISMATCH")

  const mismatchPost = await authedApp.request("/api/routines", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TT-Expected-Account": "user-other" },
    body: JSON.stringify(sampleRoutine),
  })
  assert.equal(mismatchPost.status, 409)
  assert.equal((await mismatchPost.json()).code, "ACCOUNT_MISMATCH")

  const mismatchImport = await authedApp.request("/api/routines/import", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-TT-Expected-Account": "user-other" },
    body: JSON.stringify({
      importId: "88888888-8888-4888-8888-888888888888",
      backup: exportRoutineLibrary([sampleRoutine]),
    }),
  })
  assert.equal(mismatchImport.status, 409)
  assert.equal((await mismatchImport.json()).code, "ACCOUNT_MISMATCH")

  const mismatchPrefs = await authedApp.request("/api/preferences", {
    method: "GET",
    headers: { "X-TT-Expected-Account": "user-other" },
  })
  assert.equal(mismatchPrefs.status, 409)
  assert.equal((await mismatchPrefs.json()).code, "ACCOUNT_MISMATCH")

  // Ensure nothing was written to user-real
  const verifyEmpty = await authedApp.request("/api/routines", { method: "GET" })
  assert.equal((await verifyEmpty.json()).items.length, 0)
})

test("importRoutineLibrary retry verifies live cloud rows and reports missing or modified records instead of trusting historical count", async (t) => {
  const { database } = makeTempDb(t)
  const app = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "user-live-check" }) })
  const importId = "77777777-7777-4777-8777-777777777777"
  const backup = exportRoutineLibrary([
    {
      title: "导入核验套路一",
      mode: "serve",
      hand: "right",
      myHand: "right",
      status: "using",
      category: "核验",
      note: "原始笔记一",
      steps: baseSteps,
    },
    {
      title: "导入核验套路二",
      mode: "serve",
      hand: "right",
      myHand: "right",
      status: "practice",
      category: "核验",
      note: "原始笔记二",
      steps: multiRouteSteps,
    },
  ])

  const first = await jsonRequest(app, "/api/routines/import?verifyLive=1", "POST", { importId, backup })
  assert.equal(first.status, 201)
  const firstJson = await first.json()
  assert.equal(firstJson.count, 2)
  assert.equal(firstJson.alreadyImported, false)
  assert.equal(firstJson.intact, true)
  assert.equal(firstJson.liveVerifiedCount, 2)
  assert.equal(firstJson.missingCount, 0)
  assert.equal(firstJson.modifiedCount, 0)

  // Immediate retry when both cloud rows are intact
  const retryIntact = await jsonRequest(app, "/api/routines/import?verifyLive=1", "POST", { importId, backup })
  assert.equal(retryIntact.status, 200)
  const intactJson = await retryIntact.json()
  assert.equal(intactJson.count, 2)
  assert.equal(intactJson.alreadyImported, true)
  assert.equal(intactJson.intact, true)
  assert.equal(intactJson.liveVerifiedCount, 2)
  assert.equal(intactJson.missingCount, 0)
  assert.equal(intactJson.modifiedCount, 0)

  // Modify routine 1 in cloud
  const listed = (await (await app.request("/api/routines")).json()).items
  const r1 = listed.find((item) => item.title === "导入核验套路一")
  const r2 = listed.find((item) => item.title === "导入核验套路二")
  assert.ok(r1 && r2)

  const editRes = await jsonRequest(app, "/api/routines", "PUT", {
    id: r1.id,
    revision: r1.revision,
    title: r1.title,
    mode: r1.mode,
    hand: r1.hand,
    myHand: r1.myHand,
    status: r1.status,
    category: r1.category,
    note: "云端已修改过的笔记",
    steps: r1.steps,
  })
  assert.equal(editRes.status, 200)

  const retryModified = await jsonRequest(app, "/api/routines/import?verifyLive=1", "POST", { importId, backup })
  assert.equal(retryModified.status, 200)
  const modJson = await retryModified.json()
  assert.equal(modJson.alreadyImported, true)
  assert.equal(modJson.intact, false)
  assert.equal(modJson.liveVerifiedCount, 1)
  assert.equal(modJson.missingCount, 0)
  assert.equal(modJson.modifiedCount, 1)

  // Delete routine 2 in cloud
  const delRes = await jsonRequest(app, "/api/routines", "DELETE", {
    id: r2.id,
    revision: r2.revision,
    reviewRevision: await reviewRevision(r2.reviews ?? []),
  })
  assert.equal(delRes.status, 200)

  const retryMissingAndMod = await jsonRequest(app, "/api/routines/import?verifyLive=1", "POST", { importId, backup })
  assert.equal(retryMissingAndMod.status, 200)
  const missJson = await retryMissingAndMod.json()
  assert.equal(missJson.alreadyImported, true)
  assert.equal(missJson.intact, false)
  assert.equal(missJson.liveVerifiedCount, 0)
  assert.equal(missJson.missingCount, 1)
  assert.equal(missJson.modifiedCount, 1)
})

test("concurrent round review submissions deduplicate atomically by round.id and deleted routine returns 404 ROUTINE_NOT_FOUND", async (t) => {
  const { database } = makeTempDb(t)
  const app = createApp({ db: database.db, getAuthenticatedUser: () => ({ userId: "account-b5" }) })
  const routineId = "91000000-0000-4000-8000-000000000001"
  const roundId = "92000000-0000-4000-8000-000000000001"

  const createRes = await jsonRequest(app, "/api/routines", "POST", {
    id: routineId,
    title: "并发实战去重测试",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "发抢",
    note: "",
    steps: baseSteps,
  })
  assert.equal(createRes.status, 201)

  const roundPayload = {
    id: roundId,
    recordedAt: 1700000500000,
    summary: "并发补传测试",
    entries: [{ kind: "receive", tech: baseSteps[1].tech, zone: baseSteps[1].zone, count: 3 }],
  }

  // Fire 5 concurrent PATCH requests with the exact same round.id
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => jsonRequest(app, "/api/routines", "PATCH", { id: routineId, round: roundPayload })),
  )
  for (const res of responses) {
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.reviews.length, 1)
    assert.equal(body.reviews[0].id, roundId)
  }

  const listAfter = (await (await app.request("/api/routines")).json()).items
  assert.equal(listAfter[0].reviews.length, 1)

  // Delete routine, then submit a round review -> 404 with code ROUTINE_NOT_FOUND
  const delRes = await jsonRequest(app, "/api/routines", "DELETE", {
    id: routineId,
    revision: listAfter[0].revision,
    reviewRevision: await reviewRevision(listAfter[0].reviews),
  })
  assert.equal(delRes.status, 200)

  const deletedPatch = await jsonRequest(app, "/api/routines", "PATCH", {
    id: routineId,
    round: {
      id: "92000000-0000-4000-8000-000000000002",
      recordedAt: 1700000600000,
      summary: "源套路已删后的离线补传",
      entries: [],
    },
  })
  assert.equal(deletedPatch.status, 404)
  const deletedBody = await deletedPatch.json()
  assert.equal(deletedBody.code, "ROUTINE_NOT_FOUND")
})
