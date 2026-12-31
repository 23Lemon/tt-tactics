import assert from "node:assert/strict"
import test from "node:test"
import { SERVES, SERVE_POSITION_LIMITS, pointZone, snapPoint, serveShot, openingKey, shotName, validateSteps } from "./catalog.mjs"
import { bounce, contactAt, contactFor, COURT, formatEventTimeline, freeFlight, sampleBallAt, sampleBallTimes, secondLanding, simulateReturn, simulateServe, spinAt } from "./physics.mjs"
import { optionsFor } from "./tactics.mjs"

const hands = { myHand: "right", hand: "right" }
const energy = b => b.v.reduce((sum, x) => sum + x * x, 0) + (2 / 3) * .02 ** 2 * b.w.reduce((sum, x) => sum + x * x, 0)

test("moving a short serve back 1 cm keeps the intended arc around the preset", () => {
  const players = { ...hands, rubbers: { opponent: { fh: "raw" } } }
  for (const point of [undefined, { lateral: 0, depth: .24 }]) {
    const ball = distance => simulateServe(
      serveShot("reverse", "dead", "mid-short", "light", 0, point, "normal", distance), "opponent", players)
    const a = ball(30), b = ball(31)
    assert.ok(a.valid && b.valid)
    assert.ok(Math.abs(b.points[0].p[1] - a.points[0].p[1] - .01) < 1e-8)
    // Guard this observed solver jump (over 17 cm). The tolerances describe
    // a small local adjustment of this setup, not a universal racket limit.
    assert.ok(Math.abs(a.serviceBounce[1] - b.serviceBounce[1]) < .025)
    assert.ok(Math.abs(a.net.clearance - b.net.clearance) < .01)
    assert.ok(Math.abs(a.pace - b.pace) < .1)
  }
})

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

test("rebound trajectory separates real second bounce from off-table virtual projection and floor impact", () => {
  const shortServe = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", hands)
  assert.ok(shortServe.secondBounce?.isRealCollision)
  assert.equal(shortServe.secondBounce.isProjection, false)
  assert.equal(shortServe.tablePlaneCrossing, null)
  assert.equal(shortServe.floorImpact, null)
  assert.equal(shortServe.playableWindow.endEvent, "secondBounce")
  assert.equal(shortServe.events.some(e => e.type === "secondBounce" && e.isRealCollision), true)
  assert.equal(shortServe.events.some(e => e.type === "tablePlaneCrossing"), false)

  const sideExitServe = simulateServe(serveShot("reverse", "sideUnder", "bh-short", "medium", -1, { lateral: -.60, depth: .34 }), "me", hands)
  assert.equal(sideExitServe.secondBounce, null)
  assert.ok(sideExitServe.tablePlaneCrossing?.isProjection)
  assert.equal(sideExitServe.tablePlaneCrossing.isRealCollision, false)
  assert.ok(sideExitServe.floorImpact?.isRealCollision)
  assert.equal(sideExitServe.floorImpact.isProjection, false)
  assert.equal(sideExitServe.playableWindow.endEvent, "floorImpact")
  assert.ok(sideExitServe.playableWindow.end > sideExitServe.tablePlaneCrossing.tFromBounce)

  const timeline = formatEventTimeline(sideExitServe)
  assert.equal(timeline.find(e => e.event === "receiverBounce").tag, "实际碰撞")
  assert.equal(timeline.find(e => e.event === "tablePlaneCrossing").tag, "假想投影")
  assert.equal(timeline.find(e => e.event === "floorImpact").tag, "实际碰撞")
  for (let i = 1; i < sideExitServe.events.length; i++) {
    assert.ok(sideExitServe.events[i].tFromShot >= sideExitServe.events[i - 1].tFromShot)
  }
})

test("table corner exits track both axes independently and distinguish center crossing from full-ball clearance", () => {
  const sideFirst = simulateServe(serveShot("reverse", "sideUnder", "bh-long", "medium", -1, { lateral: -.82, depth: .56 }), "me", hands)
  assert.equal(sideFirst.exits.firstEdge, "side")
  assert.equal(sideFirst.exits.secondEdge, "end")
  assert.equal(sideFirst.exits.side.direction, "bh")
  assert.ok(sideFirst.exits.side.bodyClear.tFromBounce > sideFirst.exits.side.centerCross.tFromBounce)

  const endFirst = simulateServe(serveShot("reverse", "sideUnder", "bh-long", "medium", -1, { lateral: -.78, depth: .88 }), "me", hands)
  assert.equal(endFirst.exits.firstEdge, "end")
  assert.equal(endFirst.exits.secondEdge, "side")
  assert.ok(endFirst.exits.end.bodyClear.tFromBounce > endFirst.exits.end.centerCross.tFromBounce)

  // Between center crossing and full-ball clearance, center is off-table while ball body still overhangs tabletop.
  const midCrossT = (sideFirst.exits.side.centerCross.tFromBounce + sideFirst.exits.side.bodyClear.tFromBounce) / 2
  const overhang = sampleBallAt(sideFirst, midCrossT)
  assert.equal(overhang.overTableCenter, false)
  assert.equal(overhang.overTableBody, true)
  assert.ok(overhang.clearance.sideCenter > 0 && overhang.clearance.sideBody < 0)

  const fullyClear = sampleBallAt(sideFirst, sideFirst.exits.side.bodyClear.tFromBounce + .01)
  assert.equal(fullyClear.overTableBody, false)
  assert.ok(fullyClear.clearance.sideBody > 0)
  assert.ok(Number.isFinite(fullyClear.clearance.endBody))
})

test("multi-time sampling queries pre-bounce flight, rebound phases and provenance distinctions", () => {
  const serve = simulateServe(serveShot("reverse", "sideUnder", "bh-short", "medium", -1, { lateral: -.60, depth: .34 }), "me", hands)
  assert.equal(serve.provenance.specified.family, "reverse")
  assert.ok(serve.provenance.solved.launchVelocity && serve.provenance.actual.landing)

  const serverBounceT = serve.events.find(e => e.type === "serverBounce").tFromShot
  const beforeServerBounce = sampleBallAt(serve, serverBounceT * .5, { clock: "shot" })
  const afterServerBounce = sampleBallAt(serve, (serverBounceT + serve.flightTime) * .5, { clock: "shot" })
  assert.equal(beforeServerBounce.phase, "preServerBounce")
  assert.equal(beforeServerBounce.playable, false)
  assert.equal(afterServerBounce.phase, "toReceiver")
  assert.ok(afterServerBounce.v[2] !== beforeServerBounce.v[2])

  const [early, peak, belowTable] = sampleBallTimes(serve, [.05, serve.apex.time, serve.tablePlaneCrossing.tFromBounce + .05])
  assert.equal(early.verticalPhase, "rising")
  assert.equal(early.playable, true)
  assert.equal(peak.verticalPhase, "apex")
  assert.ok(Math.abs(peak.centerHeight - serve.apex.height) < 1e-4)
  assert.equal(belowTable.verticalPhase, "falling")
  assert.ok(belowTable.bottomHeight < 0)
  assert.equal(belowTable.playable, true)
  assert.ok(Math.abs(belowTable.tFromShot - (serve.flightTime + belowTable.tFromBounce)) < 1e-9)
})

test("low-contact returns succeed when clearing the table and fail when striking table edges, underside, own half, floor or after second bounce", () => {
  // Case H: deep topspin ball falling below table level can still be legally returned before floor impact.
  const serveH = simulateServe(serveShot("pendulum", "sideUnder", "fh-short", "medium", -1, undefined, "slow"), "me", hands)
  const flipH = simulateReturn(serveH, { tech: "fhFlip", zone: "fh-long" }, "opponent", hands)
  const lowT = flipH.tablePlaneCrossing.tFromBounce + .05
  const lowContact = contactAt(flipH, lowT, { hands })
  assert.ok(lowContact.available && lowContact.bottomHeight < 0)

  const lowChop = simulateReturn(flipH, { tech: "fhChop", zone: "bh-long", contactTime: lowT }, "me", hands)
  assert.ok(lowChop.valid && !lowChop.table?.blocked && !lowChop.net?.blocked)
  assert.equal(lowChop.provenance.specified.contactTime, lowT)

  const afterFloor = simulateReturn(flipH, { tech: "fhChop", zone: "bh-long", contactTime: flipH.floorImpact.tFromBounce + .01 }, "me", hands)
  assert.equal(afterFloor.valid, false)
  assert.equal(afterFloor.status, "floor")

  const shortServe = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", hands)
  const afterSecond = simulateReturn(shortServe, { tech: "fhTouch", zone: "mid-short", contactTime: shortServe.secondBounce.tFromBounce + .01 }, "opponent", hands)
  assert.equal(afterSecond.valid, false)
  assert.equal(afterSecond.status, "unavailable")

  // Swept-sphere tabletop collision cases
  const endEdge = freeFlight({ p: [0, -1.45, -.05], v: [0, 6.0, 1.0], w: [0, 0, 0] }, { track: true, stopAtNet: true, stopAtTable: true, travel: 1 })
  assert.equal(endEdge.hit, null)
  assert.equal(endEdge.table?.kind, "endEdge")

  const sideEdge = freeFlight({ p: [.85, -.50, -.04], v: [-4.0, 5.0, .8], w: [0, 0, 0] }, { track: true, stopAtNet: true, stopAtTable: true, travel: 1 })
  assert.equal(sideEdge.hit, null)
  assert.equal(sideEdge.table?.kind, "sideEdge")

  const underside = freeFlight({ p: [0, -1.45, -.25], v: [0, 3.0, 2.8], w: [0, 0, 0] }, { track: true, stopAtNet: true, stopAtTable: true, travel: 1 })
  assert.equal(underside.hit, null)
  assert.equal(underside.table?.kind, "underside")

  const ownHalf = freeFlight({ p: [0, -1.50, .15], v: [0, 5.0, -2.5], w: [0, 0, 0] }, { track: true, stopAtNet: true, stopAtTable: true, travel: 1 })
  assert.equal(ownHalf.hit, null)
  assert.equal(ownHalf.table?.kind, "ownHalf")

  const legalLowArc = freeFlight({ p: [0, -1.75, -.15], v: [0, 5.8, 3.8], w: [-250, 0, 0] }, { track: true, stopAtNet: true, stopAtTable: true, travel: 1 })
  assert.ok(legalLowArc.hit && !legalLowArc.table?.blocked && !legalLowArc.net?.blocked)
})

test("corkscrew roll spin produces a physical bounce side-kick while pure vertical sidespin does not", () => {
  const vertical = bounce({ p: [0, .5, .02], v: [0, 5, -2], w: [0, 0, 300] })
  const corkscrew = bounce({ p: [0, .5, .02], v: [0, 5, -2], w: [0, 300, 0] })
  assert.equal(vertical.v[0], 0)
  assert.ok(Math.abs(corkscrew.v[0]) > .5)
})

test("trajectory observables and exits mirror cleanly under left/right handedness swap", () => {
  const rr = { myHand: "right", hand: "right" }
  const ll = { myHand: "left", hand: "left" }
  const shot = serveShot("reverse", "sideUnder", "bh-short", "medium", -1, { lateral: -.60, depth: .34 })
  const a = simulateServe(shot, "me", rr)
  const b = simulateServe(shot, "me", ll)
  assert.equal(a.exits.firstEdge, b.exits.firstEdge)
  assert.equal(a.exits.side.direction, b.exits.side.direction)
  assert.ok(Math.abs(a.exits.side.centerCross.tFromBounce - b.exits.side.centerCross.tFromBounce) < 1e-4)
  const sa = sampleBallAt(a, .20, { hands: rr })
  const sb = sampleBallAt(b, .20, { hands: ll })
  assert.ok(Math.abs(sa.p[0] + sb.p[0]) < 1e-4)
  assert.ok(Math.abs(sa.p[1] - sb.p[1]) < 1e-4)
  assert.ok(Math.abs(sa.lateral - sb.lateral) < 1e-4)
  assert.ok(Math.abs(sa.depth - sb.depth) < 1e-4)
  assert.ok(Math.abs(sa.side + sb.side) < 1e-3)
  assert.ok(Math.abs(sa.receiverSideSpin - sb.receiverSideSpin) < 1e-3)
})

test("freeFlight converges cleanly across time steps dt = 0.005, 0.002 and 0.001", () => {
  const fast = simulateServe(serveShot("topspin", "top", "bh-long", "heavy", -1, undefined, "fast"), "me", hands)
  const after1 = bounce(freeFlight(fast.points[0]).hit)
  const ref = freeFlight(after1, { stepSize: .0005 }).hit
  for (const stepSize of [.005, .002, .001]) {
    const cur = freeFlight(after1, { stepSize }).hit
    const dpMm = Math.hypot(cur.p[0] - ref.p[0], cur.p[1] - ref.p[1]) * 1000
    const dtMs = Math.abs(cur.t - ref.t) * 1000
    assert.ok(dpMm < .5, `dt=${stepSize} dp=${dpMm}mm`)
    assert.ok(dtMs < .1, `dt=${stepSize} dt=${dtMs}ms`)
  }
})

test("RR vs LL serve mirror symmetry stays exact across sideTop and topspin short presets (P1-3)", () => {
  const rr = { myHand: "right", hand: "right" }
  const ll = { myHand: "left", hand: "left" }
  const cases = [
    ["pendulum", "sideTop", "bh-short", "medium", "normal"],
    ["pendulum", "sideTop", "bh-short", "medium", "fast"],
    ["reverse", "sideTop", "mid-short", "medium", "slow"],
    ["hook", "sideTop", "mid-short", "medium", "slow"],
    ["topspin", "top", "mid-short", "heavy", "slow"],
    ["topspin", "top", "mid-short", "medium", "slow"],
    ["topspin", "top", "bh-short", "heavy", "normal"],
  ]
  for (const [family, spin, zone, strength, pace] of cases) {
    const shot = serveShot(family, spin, zone, strength, -1, undefined, pace)
    const a = simulateServe(shot, "me", rr)
    const b = simulateServe(shot, "me", ll)
    assert.ok(a.valid && b.valid, `${family}/${spin}/${zone}`)
    assert.ok(Math.abs(a.landing[0] + b.landing[0]) < 1e-4, `lateral drift on ${family}/${spin}/${zone}`)
    assert.ok(Math.abs(a.landing[1] - b.landing[1]) < 1e-4, `length drift on ${family}/${spin}/${zone}`)
    const sig = list => list.map(o => `${o.tech}:${o.zone}:${o.recommendationStatus}`).join("|")
    assert.equal(sig(optionsFor(a, rr)), sig(optionsFor(b, ll)), `sequence drift on ${family}/${spin}/${zone}`)
  }
})

test("a fast short serve cannot win the pace comparison by falling almost vertically", () => {
  for (const myHand of ["left", "right"]) {
    const players = { hand: myHand, myHand, rubbers: { opponent: { fh: "longOx" } } }
    const simulate = d => simulateServe(
      serveShot("hook", "sideTop", "fh-short", "medium", 0, undefined, "normal", d), "opponent", players)
    const a = simulate(37), b = simulate(38)
    // At 17 -> 18 cm setback the old solver switched from 4 to 33 cm over
    // the net, doubling the contact height available to the receiver.
    assert.ok(a.valid && b.valid && a.short && b.short)
    assert.ok(Math.abs(b.net.clearance - a.net.clearance) < .01)
    assert.ok(Math.abs(b.apex.height - a.apex.height) < .01)
    const fast = simulateServe(
      serveShot("pendulum", "sideTop", "mid-short", "heavy", 0, undefined, "fast"), "opponent", players)
    assert.ok(fast.valid && fast.short)
    assert.ok(fast.net.clearance < COURT.net)
    assert.ok(fast.pace > 1.5)
  }
})

test("a free placement next to a short preset is re-solved without snapping to a different arc", () => {
  const h = { ...hands, rubbers: { me: { fh: "longSponge" } } }
  const samples = new Map()
  for (const i of [-70, -69, -68, -65, -64, -63, -62, -63, -64, -69]) {
    const point = { lateral: i / 1000, depth: .252 }
    const b = simulateServe(serveShot("plain", "dead", "mid-short", "heavy", -1, point, "normal", 45), "me", h)
    assert.ok(b.valid && b.targetError < .001, String(i))
    if (samples.has(i)) assert.deepEqual(b.serviceBounce, samples.get(i))
    if (samples.has(i - 1)) assert.ok(Math.abs(b.serviceBounce[1] - samples.get(i - 1)[1]) < .01)
    samples.set(i, b.serviceBounce)
  }
})
