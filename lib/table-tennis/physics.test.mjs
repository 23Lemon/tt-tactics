import assert from "node:assert/strict"
import test from "node:test"
import { SERVES, SERVE_POSITION_LIMITS, pointZone, snapPoint, serveShot, openingKey, shotName, validateSteps } from "./catalog.mjs"
import { bounce, contactFor, COURT, freeFlight, secondLanding, simulateReturn, simulateServe, spinAt } from "./physics.mjs"
import { assessStroke, optionsFor } from "./tactics.mjs"

const hands = { myHand: "right", hand: "right" }
const energy = b => b.v.reduce((sum, x) => sum + x * x, 0) + (2 / 3) * .02 ** 2 * b.w.reduce((sum, x) => sum + x * x, 0)

test("clicking a short serve preset does not change a short ball into a side exit", () => {
  for (const [family, spin] of [["reverse", "sideTop"], ["topspin", "top"]]) {
    const shot = serveShot(family, spin, "bh-short")
    for (const [actor, matchup] of [["me", hands], ["opponent", { myHand: "left", hand: "right" }]]) {
      const preset = simulateServe(shot, actor, matchup)
      const depth = Math.abs(preset.target[1]) / COURT.halfLength
      const lateral = -Math.abs(preset.target[0]) / COURT.halfWidth
      for (const offset of [-.005, 0, .005]) {
        const precise = simulateServe({ ...shot, point: snapPoint(lateral, depth + offset) }, actor, matchup)
        assert.ok(preset.valid && preset.short && precise.valid && precise.short)
        assert.equal(precise.exit, null)
        assert.ok(Math.abs(preset.serviceBounce[1] - precise.serviceBounce[1]) < .02)
        assert.equal(optionsFor(precise, matchup)[0]?.tech, optionsFor(preset, matchup)[0]?.tech)
      }
    }
  }
})

test("a steep ball can clip the top cord after its center clears the net plane", () => {
  for (const sign of [-1, 1]) {
    const steep = { p: [0, -.006 * sign, .196], v: [0, sign, -3], w: [0, 0, 0] }
    const stopped = freeFlight(steep, { track: true, stopAtNet: true })
    assert.ok(stopped.net.clearance > 0 && stopped.net.blocked)
    assert.equal(stopped.hit, null)
    assert.ok(stopped.states.at(-1).p[1] * sign > 0)
    const cleared = freeFlight({ ...steep, v: [0, sign, 0] }, { stopAtNet: true })
    assert.ok(cleared.hit && !cleared.net.blocked)
  }
})

test("touching either net face counts as contact, while a parallel near miss stays clear", () => {
  for (const sign of [-1, 1]) {
    const drop = distance => freeFlight({ p: [0, sign * distance, .11], v: [0, 0, -1], w: [0, 0, 0] }, { stopAtNet: true })
    assert.equal(drop(.02).net?.blocked, true)
    assert.ok(drop(.02001).hit)
  }
})

test("serve flight time includes the first bounce and the floor projection continues the rebound clock", () => {
  const assertIncreasing = states => {
    assert.equal(states[0].t, 0)
    for (let i = 1; i < states.length; i++) assert.ok(states[i].t > states[i - 1].t)
  }
  for (const [actor, matchup] of [["me", hands], ["opponent", { myHand: "left", hand: "right" }]]) {
    for (const [family, spin, zone] of [["hook", "sideUnder", "fh-short"], ["topspin", "top", "bh-long"]]) {
      const serve = simulateServe(serveShot(family, spin, zone), actor, matchup)
      assertIncreasing(serve.points)
      const first = freeFlight(serve.points[0]).hit
      const second = freeFlight(bounce(first)).hit
      assert.equal(serve.flightTime, first.t + second.t)
      assert.equal(serve.flightTime, serve.points.at(-1).t)
      assert.equal(serve.bounceTime, serve.follow.hit.t)
      const projection = secondLanding(serve)
      assertIncreasing(projection.states)
      assert.equal(projection.floor, zone === "bh-long")
      if (projection.floor) {
        const extra = freeFlight(serve.follow.hit, { surfaceHeight: -.76 }).hit
        assert.equal(projection.states.at(-1).t, serve.bounceTime + extra.t)
      }
    }
  }
})

test("a netted or out-of-bounds return cannot outrank a playable candidate at the selected point", () => {
  for (const [actor, matchup] of [["me", hands], ["opponent", { myHand: "left", hand: "right" }]]) {
    for (const [zone, tech, point] of [
      ["bh-long", "bhHighUnder", { lateral: 0, depth: .05 }],
      ["fh-short", "fhTouch", { lateral: 1, depth: .32 }],
    ]) {
      const serve = simulateServe(serveShot("hook", "sideUnder", zone), actor, matchup)
      const reply = simulateReturn(serve, { tech, zone: pointZone(point), point }, serve.receiver, matchup)
      assert.ok(reply.valid)
      assert.equal(reply.net.blocked, false)
      assert.ok(reply.targetError < .004)
      assert.ok(Math.abs(reply.landing[0]) <= COURT.halfWidth)
    }
  }
})

test("the 300 mm vertical drop meets the table rebound range while fast and oblique impacts keep their restitution", () => {
  const rest = { p: [0, .4, .32], v: [0, 0, 0], w: [0, 0, 0] }
  const impact = freeFlight(rest).hit
  const rebound = freeFlight(bounce(impact), { track: true })
  const bottomAtApex = Math.max(...rebound.states.map(state => state.p[2])) - .02
  assert.ok(bottomAtApex >= .230 && bottomAtApex <= .260)
  for (const v of [[0, 0, -4], [2, 0, -1.5], [0, -1.5, -1.5]]) {
    assert.ok(Math.abs(bounce({ ...impact, v }).v[2] + .895 * v[2]) < 1e-12)
  }
})

test("a low return must clear the physical table edge on its way up", () => {
  const launch = (p, v) => freeFlight({ p, v, w: [0, 0, 0] }, { stopAtNet: true })
  for (const side of [-1, 1]) {
    assert.equal(launch([0, side * 1.42, -.08], [0, -side * 5, 1.2]).hit, null)
    assert.equal(launch([side * .81, .4, -.08], [-side * 5, 0, 1.2]).hit, null)
    assert.equal(launch([0, side * 1.9, -.08], [0, -side * 5, 0]).hit, null)
    const clean = launch([0, side * 1.9, -.08], [0, -side * 5, 3])
    assert.ok(clean.hit && clean.hit.p[1] * side < 0 && clean.net.clearance > 0)
  }
})

test("a fast sidespin-topspin serve permits a low chop after the endline until the ball reaches the floor", () => {
  for (const hand of ["right", "left"]) {
    const matchup = { ...hands, hand }
    const serve = simulateServe(serveShot("pendulum", "sideTop", "bh-long", "medium", -1, undefined, "fast"), "me", matchup)
    assert.equal(serve.exit.edge, "end")
    const floor = secondLanding(serve).states.at(-1)
    const contact = contactFor(serve, "bhChop")
    assert.ok(contact.available && contact.t > serve.follow.hit.t && contact.t < floor.t)
    assert.ok(contact.p[2] < 0 && Math.abs(contact.p[1]) >= COURT.halfLength + .06)
    const assessment = assessStroke(serve, "bhChop", matchup)
    assert.ok(assessment.allowed && assessment.conditional)
    assert.match(assessment.reason, /触球点低/)
    const returned = simulateReturn(serve, { tech: "bhChop", zone: "bh-long" }, "opponent", matchup)
    assert.ok(returned.valid)
    assert.deepEqual(returned.points[0].p, contact.p)
    assert.equal(contactFor(serve, { kind: "chop", delay: floor.t + .1 }).available, false)
    assert.equal(contactFor(serve, { kind: "short", delay: contact.t }).available, false)

    const short = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", matchup)
    assert.ok(short.short)
    assert.equal(contactFor(short, "bhChop").available, false)
  }
})

test("table bounce dissipates total energy and vertical sidespin cannot itself kick the ball sideways", () => {
  for (const top of [-500, 0, 500]) for (const side of [-500, 0, 500]) {
    const ball = { p: [0, .4, .02], v: [0, 6, -2], w: [top, 0, side] }
    const after = bounce(ball)
    assert.ok(after.v[2] > 0)
    assert.ok(energy(after) <= energy(ball) + 1e-8)
    assert.equal(after.v[0], 0)
    assert.equal(after.w[2], side)
  }
})

test("sidespin bends flight in mirrored directions rather than an invented table kick", () => {
  const initial = { p: [0, .3, .4], v: [0, 4, 1], w: [0, 0, 240] }
  const a = freeFlight(initial).hit, b = freeFlight({ ...initial, w: [0, 0, -240] }).hit
  assert.ok(Math.abs(a.p[0]) > .005)
  assert.ok(Math.abs(a.p[0] + b.p[0]) < 1e-9)
  assert.ok(Math.abs(a.p[1] - b.p[1]) < 1e-9)
})

test("incoming spin is sampled after the bounce and contact stays before the next bounce", () => {
  const serve = simulateServe(serveShot("plain", "under", "fh-long"), "me", hands)
  assert.deepEqual({ top: serve.top, side: serve.side }, spinAt(serve.contact))
  assert.notEqual(serve.top, serve.beforeBounce.top)
  const contact = contactFor(serve, "fhHighUnder")
  assert.ok(contact.available)
  assert.ok(contact.t < serve.follow.hit.t)
  assert.ok(contact.height > .015)
})

test("standard short and deep serves favor opposite halves of the server's side for their first bounce", () => {
  const cases = [
    ["topspin", "top", "mid"], ["hook", "side", "bh"],
    ["plain", "dead", "fh"], ["reverse", "sideUnder", "fh"],
  ]
  for (const [actor, match] of [["me", hands], ["opponent", { myHand: "left", hand: "right" }]]) {
    for (const [family, spin, lane] of cases) {
      const short = simulateServe(serveShot(family, spin, lane + "-short"), actor, match)
      const long = simulateServe(serveShot(family, spin, lane + "-long"), actor, match)
      const label = [actor, family, spin, lane].join("/")
      assert.ok(short.valid && short.short && long.valid && !long.short, label)
      assert.ok(Math.abs(short.serviceBounce[1]) < COURT.halfLength / 2, label)
      assert.ok(COURT.halfLength - Math.abs(long.serviceBounce[1]) < .15, label)
    }
  }
})

test("fast deep placements use both end lines, gain speed and clear the net lower", () => {
  const point = { lateral: .886, depth: .912 }
  const families = [["hook", "sideTop"], ["pendulum", "sideUnder"], ["topspin", "dead"], ["topspin", "top"]]
  for (const [actor, match] of [["me", hands], ["opponent", { myHand: "right", hand: "left" }]]) {
    for (const [family, spin] of families) for (const distance of [25, 30, 45]) {
      let previous
      for (const pace of ["slow", "normal", "fast"]) {
        const shot = serveShot(family, spin, "fh-long", "heavy", -.48, point, pace, distance)
        const ball = simulateServe(shot, actor, match)
        const label = [actor, family, spin, distance, pace].join("/")
        assert.ok(ball.valid && !ball.short && ball.targetError < .001, label)
        const inset = COURT.halfLength - Math.abs(ball.serviceBounce[1])
        const speed = Math.hypot(...ball.points[0].v)
        const duration = ball.points.find(state => state.p === ball.serviceBounce).t + ball.flightTime
        assert.ok(inset > .02 && inset < (pace === "slow" ? .20 : .13), label)
        assert.ok(ball.net.clearance > 0 && ball.net.clearance < .08, label)
        if (previous) {
          assert.ok(inset < previous.inset && ball.net.clearance < previous.clearance, label)
          assert.ok(speed > previous.speed && duration < previous.duration, label)
        }
        previous = { inset, speed, duration, clearance: ball.net.clearance }
      }
    }
  }
})

test("moving a selected landing across the short/long line changes the physical arc continuously", () => {
  for (const [family, spin, actor, match] of [
    ["pendulum", "side", "me", hands],
    ["hook", "sideTop", "opponent", { myHand: "right", hand: "left" }],
    ["pendulum", "sideUnder", "me", hands], ["topspin", "dead", "me", hands],
  ]) {
    let previous
    // Actual millimetres on the receiving half. Include the netward and deep
    // ends of the transition, the 685 mm zone boundary and the reported line.
    for (let mm = 300; mm <= 1160; mm++) {
      const point = { lateral: .04, depth: mm / (1000 * COURT.halfLength) }
      const shot = serveShot(family, spin, pointZone(point), "medium", -.96, point)
      const ball = simulateServe(shot, actor, match)
      const label = [family, spin, actor, mm].join("/")
      assert.ok(ball.valid && ball.targetError < .001 && ball.net.clearance > 0, label)
      if (previous) {
        assert.ok(Math.hypot(...ball.serviceBounce.map((v, i) => v - previous.serviceBounce[i])) < .004, label)
        assert.ok(Math.abs(ball.flightTime - previous.flightTime) < .003, label)
        assert.ok(Math.abs(ball.net.clearance - previous.net.clearance) < .001, label)
        assert.ok(Math.abs(ball.points[0].w[2] - previous.points[0].w[2]) < .01, label)
      }
      previous = ball
    }
  }
})

test("shallow sidespin and float serves retain a continuous first bounce while clearing the cord", () => {
  for (const [family, spin] of [["pendulum", "side"], ["topspin", "dead"]]) {
    let previous
    for (let mm = 90; mm <= 180; mm++) {
      const point = { lateral: .04, depth: mm / (1000 * COURT.halfLength) }
      const shot = serveShot(family, spin, pointZone(point), "medium", -.96, point)
      const ball = simulateServe(shot, "me", hands)
      const label = `${spin}/${mm}`
      assert.ok(ball.valid && !ball.net.blocked && ball.targetError < .004, label)
      if (previous) assert.ok(Math.hypot(...ball.serviceBounce.map((value, axis) => value - previous[axis])) < .004, label)
      previous = ball.serviceBounce
    }
  }
})

test("an outside sideline contact cannot shift a deep corner serve for an in-table stance", () => {
  const shot = serveShot("hook", "sideTop", "fh-long", "medium", -.48, { lateral: .886, depth: .912 })
  const outside = simulateServe({ ...shot, position: SERVE_POSITION_LIMITS.min }, "me", hands)
  assert.equal(outside.valid, false)
  assert.match(outside.issue, /边线/)
  assert.equal(outside.follow, null)
  assert.equal(outside.landing, undefined)
  for (const position of [-.98, -.48, 0, .50]) {
    const ball = simulateServe({ ...shot, position }, "me", hands)
    assert.ok(ball.valid && ball.targetError < .001)
    assert.ok(COURT.halfLength - Math.abs(ball.serviceBounce[1]) < .13)
  }
})

test("changing lateral serve position keeps the aimed bounce and the physical trajectory continuous", () => {
  const scenarios = [
    [serveShot("hook", "sideTop", "fh-short", "medium", -1, { lateral: .69, depth: .16 }), "me", hands],
    [serveShot("hook", "sideUnder", "fh-short", "heavy", -1, { lateral: .797, depth: .125 }), "me", hands],
    [serveShot("pendulum", "sideUnder", "bh-short", "medium", -1, { lateral: -.74, depth: .29 }),
      "opponent", { myHand: "right", hand: "left" }],
    [serveShot("topspin", "top", "bh-long", "medium", -1, { lateral: -.7, depth: .81 }), "me", hands],
    [serveShot("plain", "dead", "mid-short"), "me", hands],
  ]
  const horizontalShift = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const { min, max } = SERVE_POSITION_LIMITS
  for (const [shot, actor, match] of scenarios) {
    let previous
    for (let step = Math.round(min * 100); step <= Math.round(max * 100); step++) {
      const position = step / 100
      const label = `${shot.family}/${shot.spin}/${position}`
      const ball = simulateServe({ ...shot, position }, actor, match)
      assert.ok(ball?.valid && ball.targetError < .004, label)
      if (previous) {
        if (!shot.point && shot.zone.endsWith("-short")) assert.equal(ball.points[0].p[2], previous.points[0].p[2], label)
        else assert.ok(Math.abs(ball.points[0].p[2] - previous.points[0].p[2]) < .003, label)
        assert.ok(horizontalShift(ball.landing, previous.landing) < .001, label)
        assert.ok(horizontalShift(ball.serviceBounce, previous.serviceBounce) < .012, label)
        assert.ok(horizontalShift(ball.follow.hit.p, previous.follow.hit.p) < .015, label)
      }
      previous = ball
    }
  }
})

test("old routines gain normal pace without changing identity; invalid new pace is rejected", () => {
  const original = serveShot("plain", "under", "fh-long")
  const legacy = { ...original }; delete legacy.pace
  const tail = [{ tech: "fhHighUnder", zone: "fh-long" }, { tech: "fhCounter", zone: "bh-long" }]
  assert.equal(validateSteps("serve", [legacy, ...tail])[0].pace, "normal")
  assert.equal(openingKey("serve", hands, legacy), openingKey("serve", hands, original))
  assert.equal(validateSteps("serve", [{ ...original, pace: "unbounded" }, ...tail]), null)
  assert.notEqual(openingKey("serve", hands, original), openingKey("serve", hands, { ...original, pace: "fast" }))
})

test("legacy topspin serves open and regroup under 奔球", () => {
  assert.deepEqual(SERVES.plain.spins, ["under", "dead"])
  assert.deepEqual(SERVES.topspin.spins, ["top", "dead"])

  const legacy = serveShot("plain", "top", "fh-long")
  const current = { ...legacy, family: "topspin" }
  const tail = [{ tech: "fhDrive", zone: "fh-long" }, { tech: "fhCounter", zone: "bh-long" }]
  assert.deepEqual(validateSteps("serve", [legacy, ...tail])[0], current)
  assert.equal(openingKey("serve", hands, legacy), openingKey("serve", hands, current))
  assert.equal(shotName(legacy, "me", hands), "奔球 上旋")
  assert.equal(validateSteps("serve", [{ ...current, spin: "under" }, ...tail]), null)

  const float = { ...current, spin: "dead" }
  assert.deepEqual(validateSteps("serve", [float, ...tail])[0], float)
  assert.equal(shotName(float, "me", hands), "奔球 不转")
  assert.notEqual(openingKey("serve", hands, float), openingKey("serve", hands, { ...float, family: "plain" }))
})
