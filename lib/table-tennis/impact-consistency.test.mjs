import test from "node:test"
import assert from "node:assert/strict"
import { pointZone, serveShot } from "./catalog.mjs"
import { buildNeighborScenarios, evaluatePerturbationRobustness } from "./in-play-decision.mjs"
import { COURT, contactAt, simulateServe, simulateReturn, simulateWithPaddleMotion, spinAt, spinStages } from "./physics.mjs"
import { describeBallState } from "./trajectory.mjs"

const hands = { myHand: "right", hand: "right", rubbers: { me: { fh:"longOx", bh:"inverted" } } }
const fast = serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast")
const incoming = simulateServe(fast, "opponent", hands)
const shot = { tech:"bhBlock", face:"fh", zone:"mid-long", point:{ lateral:0, depth:.73 } }
const actual = simulateReturn(incoming, shot, "me", hands)
const solved = actual.provenance.solved
const motion = { normal:solved.racketNormal, velocity:solved.racketVelocity }

test("an impact and the reference receiving instant are separate samples", () => {
  for (const ball of [incoming, actual]) {
    assert.deepEqual(ball.provenance.actual.postBounceSpin, spinAt(ball.reboundStates[0]))
    assert.deepEqual(ball.provenance.actual.arrivalSpin, spinAt(ball.contact))
  }
  assert.deepEqual(incoming.provenance.actual.serviceBounceSpin, spinAt(incoming.flightSegments[1][0]))
  assert.deepEqual(actual.provenance.actual.incomingSpin, spinAt(contactAt(incoming, actual.contactTime, {hands})))
})

test("fixed motion requires closing speed and the same valid stroke window as inverse aiming", () => {
  const play = (m, s=shot) => simulateWithPaddleMotion(incoming, s, m, "me", hands)
  assert.ok(actual.valid)
  const exact = play(motion)
  assert.equal(exact.rubber, "longOx")
  assert.ok(Math.abs(exact.top-actual.top)<1e-6)
  assert.equal(play({...motion,normal:motion.normal.map(x=>-x)}).contacted, false)
  assert.equal(play({...motion,normal:[0,0,0]}).contacted, false)
  assert.equal(play({...motion,velocity:[0,NaN,1]}).contacted, false)
  const early = {...shot,contactTime:.025}
  assert.ok(contactAt(incoming,early.contactTime,{hands}).available)
  assert.equal(simulateReturn(incoming,early,"me",hands).valid,false)
  assert.equal(play(motion,early).contacted,false)
})

test("committed and ideal stress comparisons keep the selected face, point and actual perturbation center", () => {
  const { baseBall, scenarios } = buildNeighborScenarios({kind:"serve",serve:fast},"opponent",hands)
  const base = baseBall.landing
  const shifts = scenarios.filter(s=>["length","lateral"].includes(s.category))
  assert.equal(shifts.length,6)
  for (const {ball,serve} of shifts) {
    assert.equal(pointZone(serve.point),serve.zone)
    assert.ok(Math.hypot(ball.landing[0]-base[0],ball.landing[1]-base[1]) < .09)
  }
  const [c] = evaluatePerturbationRobustness(baseBall,shot,[{ball:baseBall,id:"same",category:"timing"}],"me",hands).cases
  for (const sim of [c.idealReSolved,c.committedPrep]) {
    assert.equal(sim.landedIn,true)
    assert.equal(sim.rubber,actual.rubber)
    assert.equal(sim.actualZone,actual.zone)
    assert.ok(Math.abs(sim.netClearanceCm-100*actual.net.clearance)<.06)
    assert.ok(Math.abs(sim.targetErrorM-actual.targetError)<1e-6)
  }
})

test("a controlled deep push uses its stroke-specific target during fixed replay", () => {
  const b = simulateServe(serveShot("hook","sideUnder","fh-short"),"me",hands)
  const plan = { tech:"fhPush", zone:"bh-long" }
  const sim = simulateReturn(b,plan,"opponent",hands)
  const {racketNormal:normal,racketVelocity:velocity} = sim.provenance.solved
  const forward = simulateWithPaddleMotion(b,plan,{normal,velocity},"opponent",hands)
  assert.deepEqual(forward.target,sim.target)
  assert.ok(Math.abs(forward.targetError-sim.targetError)<1e-7)
})

test("short/long divider follows the exact tie rule without moving a modeled landing", () => {
  for (const lateral of [-.334,.334]) for (const depth of [.499,.500,.501]) {
    for (const spin of ["side","sideTop","sideUnder"]) {
      const point = {lateral,depth}
      const s = serveShot("hook",spin,pointZone(point),"medium",-1,point)
      const b = simulateServe(s,"me",hands)
      assert.ok(b.valid)
      assert.equal(b.zone,s.zone)
      assert.deepEqual(b.landing,b.flightSegments.at(-1).at(-1).p)
    }
  }
})

test("timed reception samples the selected next ball and preserves the serve action", () => {
  const h = { myHand:"right", hand:"right", rubbers:{ me:{ fh:"longOx" } } }
  const s = serveShot("plain", "under", "bh-long")
  const b = simulateServe(s, "me", h)
  const { postServiceTarget, firstBounceCompensation } = b.provenance.solved
  const stages = spinStages(b,.09)
  assert.equal(stages.referenceOnly,false)
  assert.equal(stages.reception.top,contactAt(b,.09).top)
  assert.equal(stages.serviceBounce.top,spinAt(b.flightSegments[1][0]).top)
  assert.ok(Math.abs(stages.launch.top + firstBounceCompensation - postServiceTarget.top) < 1e-8)
  assert.equal(spinStages(b).referenceOnly,true)
  assert.equal(spinStages(b,b.playableWindow.end).reception,null)
  assert.equal(b.provenance.specified.spin,"under")
})

test("a sphere can clear a corner before clearing either projected edge alone", () => {
  const corner = d => describeBallState({
    p:[COURT.halfWidth+d,COURT.halfLength+d,.065], v:[.5,1,1], w:[0,0,0],
  }, {travel:1,receiverForehandSign:1,court:COURT})
  assert.equal(corner(.013).overTableBody,true)
  assert.equal(corner(.015).overTableBody,false)
  assert.ok(corner(.015).clearance.endBody<0 && corner(.015).clearance.sideBody<0)
})
