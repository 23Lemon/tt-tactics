// Isolate the incremental effect of the vertical spin axis at a fixed
// contact. The second condition is a synthetic impulse, not a second serve.
import assert from "node:assert/strict"
import { direction, serveShot } from "../lib/table-tennis/catalog.mjs"
import { contactAt, simulateServe, simulateWithPaddleMotion } from "../lib/table-tennis/physics.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"

const groups = {}
for (const actor of ["me", "opponent"]) for (const hand of ["left", "right"]) {
  const server = actor === "me" ? "opponent" : "me"
  const d = direction(actor)
  for (const family of ["hook", "pendulum"]) for (const spin of ["sideUnder", "sideTop", "side"]) {
    for (const wing of ["bh", "fh"]) for (const strength of ["medium", "heavy"]) {
      const hands = { hand, myHand: "right" }
      const b = simulateServe(serveShot(family, spin, wing + "-short", strength), server, hands)
      assert.ok(b.valid)
      const neutral = { ...b, reboundStates: b.reboundStates.map(s => ({ ...s, w: [s.w[0], s.w[1], 0] })) }
      for (const contactTime of [.075, .105, .135]) {
        const at = contactAt(b, contactTime)
        const control = contactAt(neutral, contactTime)
        assert.deepEqual(control.p, at.p)
        assert.deepEqual(control.v, at.v)
        assert.equal(control.side, 0)
        const step = { tech: wing + "Block", zone: "mid-long", contactTime }
        const motion = { normal: [0, d, 0], velocity: [0, 1.5 * d, 0] }
        for (const rubber of Object.keys(RUBBERS)) {
          const h = { ...hands, rubbers: { [actor]: { [wing]: rubber } } }
          const hit = input => simulateWithPaddleMotion(input, step, motion, actor, h)
          const [a, c] = [hit(b), hit(neutral)]
          const side = at.side < 0 ? "left" : "right"
          const row = groups[rubber + "/" + side] ??= { n: 0, unavailable: 0, min: Infinity, max: -Infinity }
          if (!a?.contacted || !c?.contacted) {
            row.unavailable++
            continue
          }
          // Positive points to the receiver's right, irrespective of handedness.
          const dv = d * (a.points[0].v[0] - c.points[0].v[0])
          row.min = Math.min(row.min, dv)
          row.max = Math.max(row.max, dv)
          row.n++
          assert.ok(dv * at.side < 0)
        }
      }
    }
  }
}
assert.equal(Object.keys(groups).length, 14)
assert.ok(Object.values(groups).every(row => row.n))
console.log(JSON.stringify(groups, null, 2))
