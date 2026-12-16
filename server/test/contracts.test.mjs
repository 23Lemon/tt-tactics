import assert from "node:assert/strict"
import test from "node:test"
import {
  computeReviewRevisionSync,
  exportRoutine,
  exportRoutineLibrary,
  hasClientOwnerField,
  reviewRevision,
  validateBackupPayload,
  validateDeleteRoutinePayload,
  validateImportRequestPayload,
  validatePreferencesPayload,
  validateRoundReviewPayload,
  validateRoutinePayload,
} from "../src/contracts.mjs"

const validSteps = [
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

const validRoutine = {
  id: "11111111-2222-4333-8444-555555555555",
  revision: 1,
  title: "勾手侧下正手短抢攻",
  mode: "serve",
  myHand: "right",
  hand: "right",
  status: "using",
  category: "发球抢攻",
  note: "对方搓反手长后反手前冲斜线",
  steps: validSteps,
}

const validReview = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  recordedAt: 1735689600000,
  entries: [
    { kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 4 },
    { kind: "response", tech: "bhRushUnder", zone: "fh-long", board: 3, attempts: 4, successes: 3 },
  ],
  summary: "第三板盯反手长效果稳定",
}

test("validateRoutinePayload accepts valid routine and rejects invalid steps or top-level/nested client owner", () => {
  const okResult = validateRoutinePayload(validRoutine, { requireId: true, requireRevision: true })
  assert.equal(okResult.ok, true)
  assert.equal(okResult.value.title, validRoutine.title)
  assert.equal(okResult.value.steps.length, 3)

  const withClientOwner = validateRoutinePayload({ ...validRoutine, owner: "spoofed-user" })
  assert.equal(withClientOwner.ok, false)
  assert.equal(withClientOwner.code, "FORBIDDEN_OWNER")

  const withNestedOwner = validateRoutinePayload({
    ...validRoutine,
    steps: [{ ...validSteps[0], ownerId: "spoofed-nested" }, validSteps[1], validSteps[2]],
  })
  assert.equal(withNestedOwner.ok, false)
  assert.equal(withNestedOwner.code, "FORBIDDEN_OWNER")

  const badStroke = validateRoutinePayload({
    ...validRoutine,
    steps: [validSteps[0], { tech: "unknownStroke", zone: "bh-long" }, validSteps[2]],
  })
  assert.equal(badStroke.ok, false)
  assert.equal(badStroke.code, "INVALID_STEPS")

  const shortSteps = validateRoutinePayload({
    ...validRoutine,
    steps: [validSteps[0], validSteps[1]],
  })
  assert.equal(shortSteps.ok, false)
  assert.equal(shortSteps.code, "INVALID_STEPS")

  const blankTitle = validateRoutinePayload({ ...validRoutine, title: "   " })
  assert.equal(blankTitle.ok, false)
  assert.equal(blankTitle.code, "INVALID_ROUTINE")
})

test("validateRoundReviewPayload accepts valid review and rejects invalid counts or nested client owner", () => {
  const okResult = validateRoundReviewPayload(validReview)
  assert.equal(okResult.ok, true)
  assert.equal(okResult.value.id, validReview.id)

  const withOwner = validateRoundReviewPayload({ ...validReview, userId: "spoofed" })
  assert.equal(withOwner.ok, false)
  assert.equal(withOwner.code, "FORBIDDEN_OWNER")

  const withNestedOwner = validateRoundReviewPayload({
    ...validReview,
    entries: [{ ...validReview.entries[0], owner: "spoofed" }],
  })
  assert.equal(withNestedOwner.ok, false)
  assert.equal(withNestedOwner.code, "FORBIDDEN_OWNER")

  const impossibleSuccess = validateRoundReviewPayload({
    ...validReview,
    entries: [{ kind: "response", tech: "bhRushUnder", zone: "fh-long", board: 3, attempts: 2, successes: 3 }],
  })
  assert.equal(impossibleSuccess.ok, false)
  assert.equal(impossibleSuccess.code, "INVALID_REVIEW")

  const badId = validateRoundReviewPayload({ ...validReview, id: "not-a-uuid" })
  assert.equal(badId.ok, false)
})

test("validatePreferencesPayload validates receive groups, default hands, rubbers and rejects nested owner", () => {
  const okResult = validatePreferencesPayload({
    groups: ["push", "deep", "banana"],
    revision: 0,
    defaultMyHand: "right",
    defaultHand: "left",
    defaultRubbers: { me: { fh: "inverted", bh: "short" }, opponent: { bh: "longOx" } },
  })
  assert.equal(okResult.ok, true)
  assert.deepEqual(okResult.value.defaultRubbers, {
    me: { bh: "short" },
    opponent: { bh: "longOx" },
  })

  const explicitNone = validatePreferencesPayload({ groups: ["none"] })
  assert.equal(explicitNone.ok, true)
  assert.deepEqual(explicitNone.value.groups, ["none"])

  const unknownGroup = validatePreferencesPayload({ groups: ["not-a-group"] })
  assert.equal(unknownGroup.ok, false)
  assert.equal(unknownGroup.code, "INVALID_PREFERENCES")

  const badRubber = validatePreferencesPayload({
    groups: [],
    defaultRubbers: { me: { bh: "mysteryRubber" } },
  })
  assert.equal(badRubber.ok, false)
  assert.equal(badRubber.code, "INVALID_RUBBERS")

  const withOwner = validatePreferencesPayload({ groups: [], ownerId: "spoofed" })
  assert.equal(withOwner.ok, false)
  assert.equal(withOwner.code, "FORBIDDEN_OWNER")

  const withNestedOwner = validatePreferencesPayload({
    groups: [],
    defaultRubbers: { me: { bh: "short", userId: "spoofed" } },
  })
  assert.equal(withNestedOwner.ok, false)
  assert.equal(withNestedOwner.code, "FORBIDDEN_OWNER")
})

test("validateBackupPayload and validateImportRequestPayload validate v1-v7 backups and reject nested owner fields", () => {
  const singleJson = exportRoutine(validRoutine, true)
  const singleResult = validateBackupPayload(singleJson)
  assert.equal(singleResult.ok, true)
  assert.equal(singleResult.kind, "single")
  assert.equal(singleResult.routine.title, validRoutine.title)

  const backupJson = exportRoutineLibrary([{ ...validRoutine, reviews: [validReview] }])
  const backupResult = validateBackupPayload(backupJson)
  assert.equal(backupResult.ok, true)
  assert.equal(backupResult.kind, "backup")
  assert.equal(backupResult.count, 1)
  assert.equal(backupResult.routines[0].reviews.length, 1)

  const legacyV1Backup = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 1,
    routines: [
      {
        title: "旧版 v1 套路",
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
  const legacyResult = validateBackupPayload(legacyV1Backup)
  assert.equal(legacyResult.ok, true)
  assert.equal(legacyResult.kind, "backup")
  assert.equal(legacyResult.routines[0].steps[2].tech, "bhLoopUnder")

  const backupWithNestedOwner = JSON.stringify({
    format: "tt-tactics/routine-library",
    version: 1,
    routines: [{ ...validRoutine, owner: "spoofed-owner" }],
  })
  const rejectedOwnerBackup = validateBackupPayload(backupWithNestedOwner, { requireLibrary: true })
  assert.equal(rejectedOwnerBackup.ok, false)
  assert.equal(rejectedOwnerBackup.code, "FORBIDDEN_OWNER")

  const rejectedImport = validateImportRequestPayload({
    importId: "22222222-3333-4444-8555-666666666666",
    backup: backupWithNestedOwner,
  })
  assert.equal(rejectedImport.ok, false)
  assert.equal(rejectedImport.code, "FORBIDDEN_OWNER")

  const unsupportedVersion = validateBackupPayload(
    JSON.stringify({ format: "tt-tactics/routine-library", version: 99, routines: [] }),
  )
  assert.equal(unsupportedVersion.ok, false)
  assert.equal(unsupportedVersion.code, "INVALID_BACKUP")

  const malformedJson = validateBackupPayload("{not valid json")
  assert.equal(malformedJson.ok, false)
  assert.equal(malformedJson.code, "INVALID_BACKUP")
})

test("hasClientOwnerField iterates deep trees safely, delete requires valid reviewRevision, and sync digest matches", async () => {
  assert.equal(hasClientOwnerField({ a: [{ b: { userId: "x" } }] }), true)
  assert.equal(hasClientOwnerField({ a: [{ b: { owner_id: "x" } }] }), true)
  assert.equal(hasClientOwnerField(validRoutine), false)

  // Deep nesting (15,000 levels) must not overflow the JS call stack.
  let deepClean = { ok: true }
  let deepSpoofed = { ownerId: "deep-spoof" }
  for (let i = 0; i < 15_000; i += 1) {
    deepClean = { child: deepClean }
    deepSpoofed = { child: deepSpoofed }
  }
  assert.equal(hasClientOwnerField(deepClean), false)
  assert.equal(hasClientOwnerField(deepSpoofed), true)

  const emptyRev = await reviewRevision([])
  assert.equal(computeReviewRevisionSync([]), emptyRev)
  assert.equal(computeReviewRevisionSync([validReview]), await reviewRevision([validReview]))

  const missingReviewRev = validateDeleteRoutinePayload({ id: validRoutine.id, revision: 1 })
  assert.equal(missingReviewRev.ok, false)
  assert.equal(missingReviewRev.code, "INVALID_DELETE")

  const badReviewRev = validateDeleteRoutinePayload({
    id: validRoutine.id,
    revision: 1,
    reviewRevision: "not-a-sha256",
  })
  assert.equal(badReviewRev.ok, false)
  assert.equal(badReviewRev.code, "INVALID_DELETE")

  const okDelete = validateDeleteRoutinePayload({
    id: validRoutine.id,
    revision: 1,
    reviewRevision: emptyRev,
  })
  assert.equal(okDelete.ok, true)
  assert.equal(okDelete.value.reviewRevision, emptyRev)
})
