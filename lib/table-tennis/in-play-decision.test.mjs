import test from "node:test"
import assert from "node:assert/strict"
import { serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn } from "./physics.mjs"
import {
  IN_PLAY_PROVENANCE,
  assessObservableCues,
  buildNeighborScenarios,
  evaluatePerturbationRobustness,
  filterInPlayOptions,
  optionsFor,
} from "./tactics.mjs"

const handsRR = { myHand: "right", hand: "right" }

test("separates full-replay view from in-play decision cues, shared preparation groups, and missed replay-only reminders", () => {
  const serveE = { ...serveShot("plain", "dead", "fh-short", "medium", -1), point: { lateral: 0.60, depth: 0.450 } }
  const ballE = simulateServe(serveE, "me", handsRR)
  const replayOpts = optionsFor(ballE, handsRR)

  // Replay perspective sees full trajectory and marks all options as replayEvaluated.
  const replayCues = assessObservableCues(ballE, null)
  assert.equal(replayCues.perspective, "replay")
  assert.equal(replayCues.hiddenAtThisMoment.length, 0)
  assert.ok(replayOpts.every(o => o.decisionTimeline?.liveStatus === "replayEvaluated"))

  // Shared preparation groups link fhFlatPush / fhTouch / fhFlip / fhPushControl together,
  // distinct from fhOffTableClear (fhLoopTop) and crossTableBanana (banana).
  const flatPush = replayOpts.find(o => o.tech === "fhFlatPush")
  const loopTop = replayOpts.find(o => o.tech === "fhLoopTop")
  const banana = replayOpts.find(o => o.tech === "banana")
  assert.equal(flatPush.decisionTimeline.preparationGroup, "fhInTableStepIn")
  assert.ok(flatPush.decisionTimeline.sharedPreparationWith.includes("fhTouch"))
  assert.ok(flatPush.decisionTimeline.sharedPreparationWith.includes("fhFlip"))
  assert.equal(loopTop.decisionTimeline.preparationGroup, "fhOffTableClear")
  assert.equal(banana.decisionTimeline.preparationGroup, "crossTableBanana")

  // In-play perspective at early flight vs at bounce separates liveOptions from replayReminders.
  const preBounce = filterInPlayOptions(replayOpts, ballE, ballE.flightTime - 0.16)
  assert.equal(preBounce.cues.perspective, "inPlay")
  assert.equal(preBounce.cues.stage, "preBounce")
  assert.ok(preBounce.cues.hiddenAtThisMoment.length > 0)
  assert.ok(preBounce.liveOptions.some(o => o.tech === "fhFlatPush"))
  assert.ok(preBounce.liveOptions.some(o => o.tech === "fhTouch"))

  // Waiting until bounce means ultra-early in-table options have missed initiation and move strictly to replayReminders!
  const atBounce = filterInPlayOptions(replayOpts, ballE, ballE.flightTime)
  assert.equal(atBounce.cues.stage, "atBounce")
  assert.ok(atBounce.replayReminders.some(o => o.tech === "fhTouch" && o.decisionTimeline.missedByMs > 0))
  assert.ok(atBounce.liveOptions.some(o => o.tech === "fhLoopTop"))
  assert.ok(!atBounce.liveOptions.some(o => o.decisionTimeline.liveStatus === "replayOnlyMissed"))

  // Passing tDecisionFromShot directly to optionsFor never grants priority to a missed option.
  const liveScored = optionsFor(ballE, handsRR, [], { tDecisionFromShot: ballE.flightTime })
  const missedTouch = liveScored.find(o => o.tech === "fhTouch")
  assert.equal(missedTouch.decisionTimeline.liveStatus, "replayOnlyMissed")
  assert.equal(missedTouch.conditional, true)
  assert.ok(!missedTouch.priority)
})

test("Case E: demonstrates length-tolerant yet spin-sensitive plans (fhFlatPush / fhTouch) vs length-fragile off-table loop", () => {
  const serveE = { ...serveShot("plain", "dead", "fh-short", "medium", -1), point: { lateral: 0.60, depth: 0.450 } }
  const { baseBall: ballE, scenarios: scenE } = buildNeighborScenarios({ kind: "serve", serve: serveE }, "me", handsRR)
  const optsE = optionsFor(ballE, handsRR)

  // fhFlatPush: Class 1 ideal re-solve lands all spin misreads (3/3), but Class 2 committed-prep fails 0/3 on backspin
  // while cleanly handling 4/4 length variations!
  const flatOpt = optsE.find(o => o.tech === "fhFlatPush")
  const flatRes = evaluatePerturbationRobustness(ballE, { tech: flatOpt.tech, zone: flatOpt.zone, contactTime: flatOpt.contactTime }, scenE, "opponent", handsRR)
  assert.equal(flatRes.valid, true)
  assert.equal(flatRes.riskProfile.byCategory.length.committedLanded, 4)
  assert.equal(flatRes.riskProfile.byCategory.verticalSpin.idealLanded, 3)
  assert.equal(flatRes.riskProfile.byCategory.verticalSpin.committedLanded, 0)
  assert.equal(flatRes.riskProfile.lengthTolerantSpinSensitive, true)

  // Waiting off-table (fhLoopTop) is fragile to length error (short balls hit tableObstruction).
  const loopOpt = optsE.find(o => o.tech === "fhLoopTop")
  const loopRes = evaluatePerturbationRobustness(ballE, { tech: loopOpt.tech, zone: loopOpt.zone, contactTime: loopOpt.contactTime }, scenE, "opponent", handsRR)
  assert.ok(loopRes.riskProfile.byCategory.length.committedLanded <= 2)
  assert.ok(loopRes.cases.some(c => c.category === "length" && c.committedPrep.missReason === "tableObstruction"))
  assert.equal(loopRes.riskProfile.lengthTolerantSpinSensitive, false)

  // Strictly no fake human probabilities assigned to any uncalibrated perturbation.
  assert.equal(IN_PLAY_PROVENANCE.humanProbabilityAssigned, false)
  assert.equal(flatRes.riskProfile.humanProbabilityAssigned, false)
  assert.ok(flatRes.cases.every(c => c.probability === null))
})

test("Case F: reverse sideTop half-long distinguishes length-tolerant early push/touch from sidespin-flip and off-table realSecondBounce risk", () => {
  const serveF = { ...serveShot("reverse", "sideTop", "fh-short", "medium", -1), point: { lateral: 0.60, depth: 0.370 } }
  const { baseBall: ballF, scenarios: scenF } = buildNeighborScenarios({ kind: "serve", serve: serveF }, "me", handsRR)
  const optsF = optionsFor(ballF, handsRR)

  const flatOpt = optsF.find(o => o.tech === "fhFlatPush")
  const flatRes = evaluatePerturbationRobustness(ballF, { tech: flatOpt.tech, zone: flatOpt.zone, contactTime: flatOpt.contactTime }, scenF, "opponent", handsRR)
  assert.equal(flatRes.riskProfile.byCategory.length.committedLanded, 4)
  assert.equal(flatRes.riskProfile.byCategory.sideSpin.committedLanded, 0)
  assert.equal(flatRes.cases.find(c => c.id === "side_flip").committedPrep.flightOutcome, "outSide")
  assert.equal(flatRes.riskProfile.lengthTolerantSpinSensitive, true)

  const loopOpt = optsF.find(o => o.tech === "fhLoopTop")
  const loopRes = evaluatePerturbationRobustness(ballF, { tech: loopOpt.tech, zone: loopOpt.zone, contactTime: loopOpt.contactTime }, scenF, "opponent", handsRR)
  assert.ok(loopRes.cases.some(c => c.id === "spin_sideUnder" && c.committedPrep.missReason === "realSecondBounce"))
})

test("Case I: 0.758 vs 0.759 third-board neighbors show smooth committed-prep physics and separate high-arc vs forward blade tolerance", () => {
  const ballI1 = simulateServe(serveShot("pendulum", "side", "fh-short", "light", -1), "me", handsRR)
  const { baseBall: ballI2, scenarios: scenI } = buildNeighborScenarios({
    kind: "rally",
    prevBall: ballI1,
    secondShot: { tech: "fhPushControl", zone: "mid-long", point: { lateral: 0, depth: 0.758 } },
    secondActor: "opponent",
  }, "opponent", handsRR)
  const optsI = optionsFor(ballI2, handsRR, [], { previousOrigin: ballI1.origin, previousShot: ballI1 })
  const highOpt = optsI.find(o => o.tech === "bhHighUnder")
  const rushOpt = optsI.find(o => o.tech === "bhRushUnder")

  const highRes = evaluatePerturbationRobustness(ballI2, { tech: highOpt.tech, zone: highOpt.zone, contactTime: highOpt.contactTime }, scenI, "me", handsRR, { previousShotOrOrigin: ballI1 })
  const rushRes = evaluatePerturbationRobustness(ballI2, { tech: rushOpt.tech, zone: rushOpt.zone, contactTime: rushOpt.contactTime }, scenI, "me", handsRR, { previousShotOrOrigin: ballI1 })

  // No physical cliff between 0.758 and 0.759 (1.37 mm apart) for either loop!
  const h758 = highRes.cases.find(c => c.id === "depth_758").committedPrep
  const h759 = highRes.cases.find(c => c.id === "depth_759").committedPrep
  const r758 = rushRes.cases.find(c => c.id === "depth_758").committedPrep
  const r759 = rushRes.cases.find(c => c.id === "depth_759").committedPrep
  assert.equal(h758.landedIn, true)
  assert.equal(h759.landedIn, true)
  assert.ok(Math.abs(h758.netClearanceCm - h759.netClearanceCm) < 1.0)
  assert.equal(r758.landedIn, true)
  assert.equal(r759.landedIn, true)
  assert.ok(Math.abs(r758.netClearanceCm - r759.netClearanceCm) < 1.0)

  // Committed-prep catches outOfReach when opponent surprises with fast deep fhPush instead of fhPushControl!
  assert.equal(highRes.cases.find(c => c.id === "push_fast").committedPrep.missReason, "outOfReach")
  assert.equal(rushRes.cases.find(c => c.id === "push_fast").committedPrep.missReason, "outOfReach")

  // Pure -3.5 deg closed blade error separates high-arc margin (survives IN) from flatter forward loop (nets).
  assert.equal(highRes.cases.find(c => c.id === "blade_closed").committedPrep.landedIn, true)
  assert.equal(rushRes.cases.find(c => c.id === "blade_closed").committedPrep.flightOutcome, "net")
})
