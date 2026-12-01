import test from "node:test"
import assert from "node:assert/strict"
import { serveShot } from "./catalog.mjs"
import { readReviewEntry, reviewOptions, reviewShotLabel, summarizeReviews, validateRoundReview } from "./round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutineLibrary } from "./sharing.mjs"

const receive = { kind: "receive", tech: "fhPushControl", zone: "bh-long" }
const response = { kind: "response", tech: "fhHighUnder", zone: "bh-long" }
const round = (entries, index = 1) => ({ id: `00000000-0000-4000-8000-00000000000${index}`, recordedAt: 1_799_000_000_000 + index, entries })

test("each item can stand alone and only valid integer counts are accepted", () => {
  assert.deepEqual(validateRoundReview(round([{ ...receive, rating: "偶尔" }])), round([{ ...receive, rating: "偶尔" }]))
  assert.deepEqual(readReviewEntry({ ...response, attempts: 5, successes: 0 }), { ...response, attempts: 5, successes: 0 })
  assert.equal(readReviewEntry({ ...response, attempts: 5, successes: 6 }), null)
  assert.equal(readReviewEntry({ ...response, rating: "常见" }), null)
  assert.equal(readReviewEntry({ ...receive, count: 1.5 }), null)
  assert.equal(readReviewEntry({ ...receive, count: 0 }), null)
  assert.equal(validateRoundReview(round([])), null)
  assert.equal(validateRoundReview(round([{ ...receive, count: 2 }, { ...receive, rating: "偶尔" }])), null)
})

test("totals combine numeric entries by actor, technique and zone, excluding ratings", () => {
  const elsewhere = { ...response, zone: "mid-long" }
  const totals = summarizeReviews([
    round([{ ...receive, count: 3 }, { ...response, attempts: 2, successes: 1 }]),
    round([{ ...receive, count: 4 }, { ...response, attempts: 8, successes: 8 }, { ...elsewhere, attempts: 2, successes: 0 }], 2),
    round([{ ...receive, rating: "常见" }, { ...response, rating: "低" }], 3),
  ])
  assert.deepEqual(totals.map(x => [x.kind, x.zone, x.count, x.successes, x.attempts]), [
    ["receive", "bh-long", 7, 0, 0], ["response", "bh-long", 0, 9, 10], ["response", "mid-long", 0, 0, 2],
  ])
  assert.equal(totals[1].successes / totals[1].attempts, .9)
})

test("options reuse all saved routes, and only the full backup carries the review history", () => {
  const steps = [
    { ...serveShot("hook", "sideUnder", "fh-short"), alternatives: [[
      { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: "mid-long" },
    ]] },
    { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: response.zone },
  ]
  const routine = { title: "勾手", mode: "serve", hand: "right", myHand: "right", status: "practice", note: "", category: "", steps }
  assert.deepEqual(reviewOptions(routine), [receive, response, { ...response, zone: "mid-long" }])
  assert.match(reviewShotLabel(receive), /我方反手长/)
  assert.match(reviewShotLabel(response), /对方反手长/)
  const reviewed = { ...routine, reviews: [round([{ ...receive, count: 3 }])] }
  assert.equal(JSON.parse(exportRoutine(reviewed, true)).routine.reviews, undefined)
  const backup = exportRoutineLibrary([routine, reviewed])
  assert.equal(JSON.parse(backup).version, 3)
  assert.deepEqual(importRoutineLibrary(backup), [routine, reviewed])
  assert.deepEqual(importRoutineLibrary(exportRoutineLibrary([routine])), [routine])
  assert.deepEqual(reviewOptions({ mode: "receive", steps: [steps[0], { tech: response.tech, zone: response.zone },
    { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: "mid-long" }].map(({ alternatives, ...shot }) => shot) }),
  [response, receive, { ...response, zone: "mid-long" }])
})
