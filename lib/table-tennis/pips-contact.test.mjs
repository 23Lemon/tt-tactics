import assert from "node:assert/strict"
import test from "node:test"
import { serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn, simulateWithPaddleMotion, contactAt } from "./physics.mjs"
import { evaluateLineQuality } from "./line-quality.mjs"
import { beginnerServesFor } from "./beginner-serves.mjs"

const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0)
const dist = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]))
const shot = tech => ({ tech, zone: "bh-long" })
const equipment = bh => ({ hand: "right", myHand: "right", rubbers: { me: { bh } } })

test("motion-driven strokes replay with identical net, landing and spin without an outgoing spin target", () => {
  for (const rubber of ["longOx", "longSponge"]) {
    const hands = equipment(rubber)
    for (const [spin, actions] of [
      ["sideTop", ["Knock", "Block", "SoftBlock", "Squeeze", "Chop"]],
      ["sideUnder", ["PipPush", "Scrape", "Swipe"]],
    ]) {
      const ball = simulateServe(serveShot("hook", spin, "bh-long"), "opponent", hands)
      for (const action of actions) {
        const plan = shot("bh" + action)
        const result = simulateReturn(ball, plan, "me", hands)
        assert.ok(result.valid, rubber + " " + action)
        const { racketNormal: normal, racketVelocity: velocity, intendedSpin, passiveNormal, addedNormal } = result.provenance.solved
        assert.equal(intendedSpin, null)
        assert.ok(Math.abs(passiveNormal + addedNormal - dot(normal, result.points[0].v)) < 1e-8)
        const replay = simulateWithPaddleMotion(ball, plan, { normal, velocity }, "me", hands)
        assert.ok(replay.valid && dist(replay.landing, result.landing) < 1e-8)
        assert.ok(Math.abs(replay.net.clearance - result.net.clearance) < 1e-8)
        assert.ok(dist(replay.points[0].w, result.points[0].w) < 1e-8)
        assert.ok(Math.abs(replay.top - result.top) < 1e-8 && Math.abs(replay.side - result.side) < 1e-8)
      }
    }
  }
})

test("coaching preset: against a fast topspin serve 磕 takes a rising ball and cuts down, 挡 has no deliberate sweep", () => {
  for (const bh of ["longOx", "longSponge"]) {
    const hands = equipment(bh)
    const ball = beginnerServesFor("receive", hands).find(s => s.key === "topspinab").outcome
    const [knock, block] = ["bhKnock", "bhBlock"].map(t => simulateReturn(ball, shot(t), "me", hands))
    const contact = contactAt(ball, knock.contactTime, { hands })
    assert.ok(contact.available && contact.v[2] > 0 && knock.contactTime < block.contactTime)
    assert.ok(knock.provenance.solved.racketVelocity[2] < 0)
    assert.ok(knock.provenance.solved.sweep.up < block.provenance.solved.sweep.up)
    assert.ok(knock.top < block.top)
    assert.ok(!evaluateLineQuality(ball, shot("bhKnock"), knock, hands).isPoorQuality)
    assert.ok(evaluateLineQuality(ball, shot("bhBlock"), block, hands).kinematics.needsForwardHelp)
    const variation = simulateReturn(ball, { tech: "bhSoftBlock", zone: "bh-short" }, "me", hands)
    assert.ok(variation.pace < block.pace && variation.racketSpeed < block.racketSpeed)
  }
})

test("a neutral in-table touch does not require brushing like a topspin drive", () => {
  const hands = equipment("inverted")
  const ball = beginnerServesFor("serve", hands).find(s => s.key === "plainnf").outcome
  const reply = simulateReturn(ball, { tech: "fhBlock", zone: "mid-long", point: { lateral: .18, depth: .65 } }, "opponent", hands)
  assert.ok(reply.valid && reply.zone === "mid-long")
  const { racketNormal, racketVelocity } = reply.provenance.solved
  assert.ok(Math.abs(dot(racketNormal, racketVelocity) - reply.racketSpeed) < 1e-8)
})

test("挡不转长球不模拟大幅上拉，强上旋防守仍以短动作为主，换胶面用相同的碰撞检查", () => {
  for (const bh of ["inverted", "short", "raw", "longOx", "longSponge", "softAnti", "hardAnti"]) {
    const hands = equipment(bh)
    for (const serve of [serveShot("plain", "dead", "bh-long"),
      serveShot("topspin", "top", "bh-long", "heavy", -1, undefined, "fast"),
      serveShot("hook", "sideTop", "bh-long")]) {
      const ball = simulateServe(serve, "opponent", hands)
      const plan = shot("bhBlock")
      const r = simulateReturn(ball, plan, "me", hands)
      assert.ok(r.valid, bh + " " + serve.spin)
      const { racketVelocity: velocity, racketNormal: normal, sweep, intendedSpin } = r.provenance.solved
      assert.equal(intendedSpin, null)
      const tangential = dist(velocity, normal.map(x => x * dot(normal, velocity)))
      assert.ok(tangential <= sweep.up + 1e-7 && sweep.up <= 2)
      if (serve.spin === "dead" || ["longOx", "longSponge", "softAnti", "hardAnti"].includes(bh)) {
        assert.ok(tangential < 1e-7)
      }
      const replay = simulateWithPaddleMotion(ball, plan, { normal, velocity }, "me", hands)
      assert.ok(replay.valid && dist(replay.landing, r.landing) < 1e-8)
      assert.ok(dist(replay.points[0].w, r.points[0].w) < 1e-8)
    }
  }
})

test("普通搓不强求生胶达到正胶的目标旋转，真实下旋仍需回出下旋", () => {
  const shotIn = serveShot("plain", "under", "bh-short", "medium", -1)
  const ball = simulateServe(shotIn, "opponent", equipment("inverted"))
  const results = ["short", "raw"].map(bh => simulateReturn(ball, shot("bhPushControl"), "me", equipment(bh)))
  assert.ok(results.every(r => r.valid && r.top < -10))
  const [short, raw] = results
  // Local coaching preset only. Neither an all-gear ranking nor a measured ratio.
  assert.ok(Math.abs(raw.top) < Math.abs(short.top))
  assert.ok(raw.racketSpeed < short.racketSpeed)
})
