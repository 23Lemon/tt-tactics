import test from "node:test"
import assert from "node:assert/strict"
import { compareRouteCandidates, evaluateLineQuality } from "./line-quality.mjs"
import { serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn, simulateWithPaddleMotion } from "./physics.mjs"
import {
  compareHighVsForwardLoop,
  compareRoutesForStroke,
  optionsFor,
  routeMeetsBounceGoal,
  strokePlacementIssue,
} from "./tactics.mjs"

const handsRR = { myHand: "right", hand: "right" }
const handsRL = { myHand: "right", hand: "left" }

test("Case K: shallow spinny loop decouples first-bounce short zone from second-bounce exit, contrasted with touch", () => {
  const ballK = simulateServe(serveShot("plain", "under", "bh-long", "medium", -1), "me", handsRR)
  const cmp = compareRoutesForStroke(
    ballK,
    "bhHighUnder",
    [{ zone: "bh-short", point: { lateral: -0.65, depth: 0.43 } }, "bh-short", "mid-short", "fh-short", "bh-long", "mid-long", "fh-long"],
    "opponent",
    handsRR,
  )
  assert.equal(cmp.solveCalls, 7)
  assert.ok(cmp.totalSolveMs >= 0)

  // Exact shallow point (-0.65, 0.43): lands in bh-short, exits sideways, next board continuable.
  const exact = cmp.routes[0]
  assert.equal(exact.usable, true)
  assert.equal(exact.lineQuality.firstBounceZone, "bh-short")
  assert.equal(exact.lineQuality.secondBounce.staysOnTable, false)
  assert.equal(exact.lineQuality.secondBounce.exitEdge, "side")
  assert.equal(exact.lineQuality.shallowAttackExit, true)
  assert.equal(exact.nextBoardContinuable, true)

  // All 3 short zones are valid shallow loops that exit table and continue to next board.
  for (const r of cmp.routes.slice(1, 4)) {
    assert.equal(r.usable, true, `${r.requestedZone} shallow loop should be usable`)
    assert.equal(r.lineQuality.firstBounceZone, r.requestedZone)
    assert.equal(r.lineQuality.secondBounce.staysOnTable, false)
    assert.equal(r.lineQuality.shallowAttackExit, true)
    assert.equal(r.nextBoardContinuable, true)
  }

  // optionsFor with allPlacements=true now exposes shallow loop targets rather than dropping them.
  const allLoopZones = optionsFor(ballK, handsRR, [], { allPlacements: true })
    .filter(o => o.tech === "bhHighUnder")
    .map(o => o.zone)
  assert.ok(allLoopZones.includes("bh-short") && allLoopZones.includes("mid-short") && allLoopZones.includes("fh-short"))
  assert.ok(allLoopZones.includes("bh-long") && allLoopZones.includes("mid-long") && allLoopZones.includes("fh-long"))

  // Default optionsFor keeps ONE representative entry per technique (no first-screen flooding)
  // while attaching alternativeRoutes and failedRoutes.
  const defaultOpts = optionsFor(ballK, handsRR)
  const techCounts = new Map()
  for (const o of defaultOpts) techCounts.set(o.tech, (techCounts.get(o.tech) ?? 0) + 1)
  assert.ok([...techCounts.values()].every(c => c === 1), "first screen must not be flooded by duplicate techniques")
  const bhLoopDefault = defaultOpts.find(o => o.tech === "bhHighUnder")
  assert.ok(bhLoopDefault.lineQuality)
  assert.ok(bhLoopDefault.alternativeRoutes.length >= 2, "compares multiple tactical zones before selecting representative route")

  // Contrast: explicit touch (摆短) that exits sideways MUST report failure to keep second bounce on table.
  const serveShort = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", handsRR)
  const touchExiting = simulateReturn(serveShort, { tech: "fhTouch", zone: "fh-short", point: { lateral: 0.629, depth: 0.287 } }, "opponent", handsRR)
  assert.equal(touchExiting.short, false)
  assert.equal(routeMeetsBounceGoal({ tech: "fhTouch", zone: "fh-short" }, touchExiting).ok, false)
  assert.match(strokePlacementIssue({ tech: "fhTouch", zone: "fh-short" }, touchExiting), /摆短预计从侧边出台/)
})

test("Case L: a soft block can exit after a shallow bounce without buying two bounces with a pop-up", () => {
  const incoming = simulateServe({ ...serveShot("topspin", "top", "fh-long", "heavy", -1), pace: "slow" }, "me", handsRR)
  const shot = { tech: "fhSoftBlock", zone: "fh-short" }
  // Replay the old motion independently. It really lands twice, but it lifts
  // the ball far above the net. Keep that negative example for the comparator.
  const old = simulateWithPaddleMotion(incoming, shot, {
    normal: [.0508883978, -.9984511100, -.0224889271],
    velocity: [.82300147, .60021640, 3.77849145],
  }, "opponent", handsRR)
  assert.ok(old.valid && old.short)
  const pop = evaluateLineQuality(incoming, shot, old, handsRR)
  assert.ok(pop.margins.netClearanceM > .35 && pop.opponentContact.apexHeightM > .60)
  assert.equal(pop.opponentContact.popUpSeverity, "severe")
  assert.equal(pop.opponentContact.opponentAttackComfort, "easyPunish")
  assert.equal(pop.isPoorQuality, true)

  const next = simulateReturn(incoming, shot, "opponent", handsRR)
  assert.ok(next.valid && !next.short)
  assert.ok(routeMeetsBounceGoal(shot, next).ok)
  const low = evaluateLineQuality(incoming, shot, next, handsRR)
  assert.ok(low.margins.netClearanceM < .10 && low.opponentContact.apexHeightM < .35)
  assert.ok(compareRouteCandidates({ ...shot, lineQuality: low }, { ...shot, lineQuality: pop }, shot.zone) < 0)
  const selected = optionsFor(incoming, handsRR).find(o => o.tech === shot.tech)
  assert.ok(selected && !selected.lineQuality.isPoorQuality)
  assert.ok(new Set([selected, ...selected.alternativeRoutes].map(r => r.zone)).size >= 3)
})

test("geometric line classification distinguishes crosscourt vs down-the-line by real 3D geometry on same-hand and opposite-hand matchups", () => {
  // Same-hand (RR): opponent's FH (-x) to my FH (+x) crosses centerline -> crosscourt; to my BH (-x) -> downTheLine.
  const ballRR = simulateServe(serveShot("plain", "under", "fh-long"), "me", handsRR)
  const cmpRR = compareRoutesForStroke(ballRR, "fhHighUnder", ["fh-long", "mid-long", "bh-long"], "opponent", handsRR)
  assert.equal(cmpRR.routes[0].lineQuality.geometry.type, "crosscourt")
  assert.equal(cmpRR.routes[1].lineQuality.geometry.type, "toMiddle")
  assert.equal(cmpRR.routes[2].lineQuality.geometry.type, "downTheLine")
  assert.equal(cmpRR.routes[0].lineQuality.geometry.sameHandMatchup, true)

  // Opposite-hand (RL): opponent (lefty) FH (+x) to my (righty) FH (+x) stays on +x -> downTheLine;
  // to my BH (-x) crosses centerline -> crosscourt!
  const ballRL = simulateServe(serveShot("plain", "under", "fh-long"), "me", handsRL)
  const cmpRL = compareRoutesForStroke(ballRL, "fhHighUnder", ["fh-long", "mid-long", "bh-long"], "opponent", handsRL)
  assert.equal(cmpRL.routes[0].lineQuality.geometry.type, "downTheLine")
  assert.equal(cmpRL.routes[1].lineQuality.geometry.type, "toMiddle")
  assert.equal(cmpRL.routes[2].lineQuality.geometry.type, "crosscourt")
  assert.equal(cmpRL.routes[0].lineQuality.geometry.sameHandMatchup, false)
})

test("high-arc vs forward loop on same ball, same side, and same target separates launch speed, arrival speed, and racket speed", () => {
  const ballK = simulateServe(serveShot("plain", "under", "bh-long", "medium", -1), "me", handsRR)
  for (const zone of ["bh-long", "mid-long", "fh-long"]) {
    const cmp = compareHighVsForwardLoop(ballK, "bh", zone, "opponent", handsRR)
    assert.ok(cmp.high.usable && cmp.forward.usable)
    assert.ok(cmp.differences)
    // High-arc loop clears higher over the net, takes longer to reach opponent, and requires HIGHER
    // racket speed despite LOWER ball launch speed ("球慢不等于拍速低").
    assert.ok(cmp.differences.netClearanceDiffCm > 5, `${zone}: high loop clears higher over net`)
    assert.ok(cmp.differences.flightTimeDiffMs > 40, `${zone}: high loop takes longer flight time`)
    assert.equal(cmp.differences.highMoreRacketSpeedDespiteSlowerBall, true, `${zone}: slower launch does not mean lower racket speed`)
    assert.ok(cmp.high.lineQuality.kinematics.launchSpeedMps !== cmp.high.lineQuality.kinematics.arrivalHorizontalSpeedMps)
  }
})
