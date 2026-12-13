import test from "node:test"
import assert from "node:assert/strict"
import { serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn } from "./physics.mjs"
import {
  classifyLineGeometry,
  compareHighVsForwardLoop,
  compareRoutesForStroke,
  evaluateLineQuality,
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

test("Case L: multi-route comparison catches severe pop-up on fh-short and selects low-arc mid-short/bh-short instead", () => {
  const ballL = simulateServe({ ...serveShot("topspin", "top", "fh-long", "heavy", -1), pace: "slow" }, "me", handsRR)
  const cmp = compareRoutesForStroke(ballL, "fhSoftBlock", ["fh-short", "mid-short", "bh-short", "mid-long"], "opponent", handsRR)

  const fhShort = cmp.routes.find(r => r.requestedZone === "fh-short")
  const midShort = cmp.routes.find(r => r.requestedZone === "mid-short")
  const bhShort = cmp.routes.find(r => r.requestedZone === "bh-short")

  // fh-short lands on table and stays short ("能上台"), YET is a severe pop-up ("但质量差")!
  assert.equal(fhShort.valid, true)
  assert.equal(fhShort.lineQuality.secondBounce.staysOnTable, true)
  assert.ok(fhShort.lineQuality.margins.netClearanceM > 0.35)
  assert.ok(fhShort.lineQuality.opponentContact.apexHeightM > 0.60)
  assert.equal(fhShort.lineQuality.opponentContact.popUpSeverity, "severe")
  assert.equal(fhShort.lineQuality.opponentContact.opponentAttackComfort, "easyPunish")
  assert.equal(fhShort.lineQuality.isPoorQuality, true)

  // mid-short and bh-short are drastically lower (> 30cm lower net clearance and bounce apex).
  assert.ok(midShort.lineQuality.margins.netClearanceM < 0.10)
  assert.ok(midShort.lineQuality.opponentContact.apexHeightM < 0.35)
  assert.ok(bhShort.lineQuality.margins.netClearanceM < 0.10)
  assert.notEqual(midShort.lineQuality.opponentContact.popUpSeverity, "severe")

  // optionsFor no longer stops at fh-short; it picks a clean low-arc route (mid-short or bh-short)
  // and keeps fh-short documented in alternativeRoutes!
  const softBlockOpt = optionsFor(ballL, handsRR).find(o => o.tech === "fhSoftBlock")
  assert.ok(softBlockOpt)
  assert.notEqual(softBlockOpt.zone, "fh-short", "must not blindly keep severe 65cm pop-up on fh-short")
  assert.ok(["mid-short", "bh-short"].includes(softBlockOpt.zone))
  assert.ok(softBlockOpt.lineQuality.margins.netClearanceM < 0.10)
  const altFhShort = softBlockOpt.alternativeRoutes.find(a => a.zone === "fh-short")
  assert.ok(altFhShort && altFhShort.lineQuality.opponentContact.popUpSeverity === "severe")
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
