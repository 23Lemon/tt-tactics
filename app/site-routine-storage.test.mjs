import assert from "node:assert/strict"
import test from "node:test"
import { updateRoundLastReply } from "./site-routine-storage.mjs"

test("the Site transport sends explicit null for an unscored previous rate and preserves zero", async t => {
  const bodies = []
  t.mock.method(globalThis, "fetch", async (path, request) => {
    assert.equal(path, "/api/routines")
    assert.equal(request.method, "PATCH")
    bodies.push(JSON.parse(request.body))
    return Response.json({ reviews: [] })
  })
  globalThis.window = new EventTarget()
  t.after(() => { delete globalThis.window })

  const id = "routine", roundId = "round", index = 4
  await updateRoundLastReply(id, roundId, index, undefined, 0)
  await updateRoundLastReply(id, roundId, index, 0, undefined)
  assert.deepEqual(bodies, [
    { id, roundId, index, previous: null, rate: 0 },
    { id, roundId, index, previous: 0 },
  ])
})
