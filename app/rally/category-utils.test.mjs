import assert from "node:assert/strict"
import test from "node:test"
import { MAX_CATEGORY_LENGTH, serveShot } from "../../lib/table-tennis/catalog.mjs"
import {
  exportRoutine,
  exportRoutineLibrary,
  importRoutine,
  importRoutineLibrary,
} from "../../lib/table-tennis/sharing.mjs"
import { validateCategoriesPayload, validateRoutinePayload } from "../../server/src/contracts.mjs"
import {
  categoryImpact,
  filterCategories,
  normalizeCategoryName,
  summarizeCategories,
  validateCategoryName,
} from "./category-utils.mjs"

const SAMPLE_STEPS = [
  serveShot("hook", "sideUnder", "fh-short"),
  { tech: "fhTouch", zone: "fh-short" },
  { tech: "bhPush", zone: "bh-long" },
]

function makeRoutine(overrides = {}) {
  return {
    id: overrides.id ?? "r-1",
    title: overrides.title ?? "测试套路",
    mode: overrides.mode ?? "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: overrides.category ?? "",
    note: overrides.note ?? "保留的笔记内容",
    steps: overrides.steps ?? SAMPLE_STEPS,
    reviews: overrides.reviews ?? [{ id: "11111111-1111-4111-8111-111111111111", recordedAt: 1766224800000, entries: [], summary: "实战记录" }],
    updatedAt: overrides.updatedAt ?? "2026-12-20T10:00:00Z",
    ...overrides,
  }
}

test("MAX_CATEGORY_LENGTH is relaxed to 60 and enforced consistently across utils, sharing, and server contracts", () => {
  assert.equal(MAX_CATEGORY_LENGTH, 60)

  const exact32 = "对".repeat(32)
  const exact33 = "对".repeat(33)
  const exact59 = "对".repeat(59)
  const exact60 = "对".repeat(60)
  const over61 = "对".repeat(61)

  // category-utils validation across 32/33/59/60/61 & whitespace trimming
  for (const sample of [exact32, exact33, exact59, exact60]) {
    assert.deepEqual(validateCategoryName(sample), { ok: true, value: sample, error: "" })
    assert.deepEqual(validateCategoryName(`  ${sample}  `), { ok: true, value: sample, error: "" })
  }
  assert.equal(validateCategoryName(over61).ok, false)
  assert.equal(validateCategoryName(`  ${over61}  `).ok, false)
  assert.equal(validateCategoryName("   ", { allowEmpty: false }).ok, false)
  assert.deepEqual(validateCategoryName("   ", { allowEmpty: true }), { ok: true, value: "", error: "" })
  assert.equal(normalizeCategoryName("  20261219 大王训练赛  "), "20261219 大王训练赛")

  // sharing backup & share roundtrip with 33-char and 60-char category
  for (const cat of [exact33, exact60]) {
    const item = makeRoutine({ category: cat })
    const backup = exportRoutineLibrary([item])
    const imported = importRoutineLibrary(backup)
    assert.equal(imported[0].category, cat)
    assert.equal(imported[0].note, "保留的笔记内容")

    const sharePayload = exportRoutine(item, true)
    const importedShare = importRoutine(sharePayload)
    assert.equal(importedShare.category, cat)
  }

  // over-60 category rejected on import
  const item = makeRoutine({ category: exact60 })
  const badBackup = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 7,
    routines: [{ ...item, category: over61 }],
  })
  assert.throws(() => importRoutineLibrary(badBackup))

  // legacy backup (v1-v7 with <=32 char categories) still imports cleanly
  const legacyBackup = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 7,
    routines: [makeRoutine({ category: "张教练" })],
  })
  const importedLegacy = importRoutineLibrary(legacyBackup)
  assert.equal(importedLegacy[0].category, "张教练")

  // server contracts (including 33, 60 with surrounding spaces, and 61 rejection)
  for (const cat of [exact33, `  ${exact60}  `]) {
    const okPayload = validateRoutinePayload({
      title: "发球抢攻",
      mode: "serve",
      hand: "right",
      myHand: "right",
      status: "using",
      category: cat,
      note: "",
      steps: SAMPLE_STEPS,
    })
    assert.equal(okPayload.ok, true)
    assert.equal(okPayload.value.category, cat.trim())
  }

  const overPayload = validateRoutinePayload({
    title: "发球抢攻",
    mode: "serve",
    hand: "right",
    myHand: "right",
    status: "using",
    category: over61,
    note: "",
    steps: SAMPLE_STEPS,
  })
  assert.equal(overPayload.ok, false)

  const okCats = validateCategoriesPayload({
    category: `  ${exact60}  `,
    records: [{ id: "11111111-1111-4111-8111-111111111111", revision: 1 }],
  })
  assert.equal(okCats.ok, true)
  assert.equal(okCats.value.category, exact60)
  assert.equal(
    validateCategoriesPayload({
      category: over61,
      records: [{ id: "11111111-1111-4111-8111-111111111111", revision: 1 }],
    }).ok,
    false,
  )
})

test("summarizeCategories and filterCategories scale smoothly to 100+ categories", () => {
  const records = []
  for (let i = 1; i <= 105; i++) {
    records.push(
      makeRoutine({
        id: `r-${i}`,
        title: `套路 ${i}`,
        category: i === 42 ? "20261219 大王训练赛" : `对手_${String(i).padStart(3, "0")}`,
        updatedAt: new Date(Date.UTC(2026, 11, 1) + i * 3600_000).toISOString(),
      }),
    )
  }
  records.push(makeRoutine({ id: "u-1", category: "" }))
  records.push(makeRoutine({ id: "u-2", category: "   " }))
  records.push(makeRoutine({ id: "u-3", category: "" }))
  records.push(makeRoutine({ id: "dup-1", category: "20261219 大王训练赛", updatedAt: "2026-12-21T12:00:00Z" }))

  const summary = summarizeCategories(records)
  assert.equal(summary.items.length, 105)
  assert.equal(summary.uncategorizedCount, 3)
  assert.equal(summary.totalCount, 109)
  assert.equal(summary.recent.length, 6)
  assert.equal(summary.recent[0].name, "20261219 大王训练赛")
  assert.equal(summary.recent[0].count, 2)

  const hits = filterCategories(summary.items, "大王")
  assert.equal(hits.length, 1)
  assert.equal(hits[0].name, "20261219 大王训练赛")

  const numHits = filterCategories(summary.items, "对手_09")
  assert.equal(numHits.length, 10) // 090..099
})

test("categoryImpact accurately reports rename, merge, and non-destructive delete impacts", () => {
  const records = [
    makeRoutine({ id: "a", category: "老王", note: "发短下旋", reviews: [{ id: "rev-a", recordedAt: "2026-12-20T10:00:00Z", entries: [] }] }),
    makeRoutine({ id: "b", category: "老王", note: "反手撕大角" }),
    makeRoutine({ id: "c", category: "王教练" }),
    makeRoutine({ id: "d", category: "" }),
  ]

  const rename = categoryImpact(records, "老王", "老王（长胶）")
  assert.equal(rename.affectedCount, 2)
  assert.equal(rename.willMerge, false)
  assert.equal(rename.existingTargetCount, 0)

  const merge = categoryImpact(records, "老王", "王教练")
  assert.equal(merge.affectedCount, 2)
  assert.equal(merge.willMerge, true)
  assert.equal(merge.existingTargetCount, 1)

  const del = categoryImpact(records, "老王", "")
  assert.equal(del.affectedCount, 2)
  assert.equal(del.willMerge, false)
  assert.deepEqual(
    del.affected.map(r => r.note),
    ["发短下旋", "反手撕大角"],
  )
  assert.equal(del.affected[0].reviews.length, 1)
})
