import assert from "node:assert/strict"
import { SERVES, SERVE_DISTANCE, STROKES, ZONES, serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn, verticalSpin } from "./physics.mjs"
import { optionsFor } from "./tactics.mjs"

function audit(myHand, hand, actor, distance) {
  const hands = { myHand, hand }
  let scenarios = 0, recommendations = 0
  for (const [family, { spins }] of Object.entries(SERVES)) {
    for (const spin of spins) for (const { id: zone } of ZONES) {
      const shot = { ...serveShot(family, spin, zone), distance }
      const label = [myHand, hand, actor, family, spin, zone, distance].join("/")
      const ball = simulateServe(shot, actor, hands)
      assert.ok(ball?.valid, label + " invalid serve")
      const options = optionsFor(ball, hands)
      assert.ok(options.length, label + " no feasible reply")
      // Conditional / missed / insufficientInfo / tied options must NEVER claim sole unconditional priority.
      assert.ok(options.every(o => !(o.priority && (o.conditional || o.positioning?.reachStatus === "missed" || o.positioning?.reachStatus === "insufficientInfo"))), label)
      if (options[0].recommendationStatus === "preferred") assert.equal(options[0].priority, true, label)
      else assert.equal(Boolean(options[0].priority), false, label)
      assert.ok(options.slice(1).every(option => !option.priority), label)
      for (const option of options) {
        const reply = simulateReturn(ball, option, ball.receiver, hands)
        assert.ok(reply?.valid, label + " " + option.tech)
        assert.equal(reply.zone, option.zone, label + " wrong landing zone")
        const kind = STROKES[option.tech].kind
        if (kind === "short") assert.equal(reply.short, true, label + " short touch must stay on table")
        if (["fhPush", "bhPush"].includes(option.tech)) assert.equal(reply.short, false, label + " deep push must exit table")
        if (verticalSpin(ball) === "under" && ["short", "push"].includes(STROKES[option.tech].kind))
          assert.equal(verticalSpin(reply), "under", label + " " + option.tech + " lost backspin")
      }
      scenarios++
      recommendations += options.length
    }
  }
  return { scenarios, recommendations }
}

for (const distance of [SERVE_DISTANCE.min, SERVE_DISTANCE.default, SERVE_DISTANCE.max]) {
  let scenarios = 0, recommendations = 0
  for (const myHand of ["right", "left"]) for (const hand of ["right", "left"]) {
    for (const actor of ["me", "opponent"]) {
      const result = audit(myHand, hand, actor, distance)
      scenarios += result.scenarios
      recommendations += result.recommendations
    }
  }
  console.log(JSON.stringify({ distance, scenarios, recommendations }))
}
