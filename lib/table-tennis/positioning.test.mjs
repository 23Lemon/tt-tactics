import test from "node:test"
import assert from "node:assert/strict"
import { serveShot } from "./catalog.mjs"
import { COURT, simulateServe, simulateReturn } from "./physics.mjs"
import {
  POSITIONING_PROVENANCE,
  classifyBodyRelativeSide,
  estimatePreviousBodyState,
  evaluateStrokePositioning,
  resolvePlayerStartState,
} from "./positioning.mjs"
import {
  assessStroke,
  evaluateTwoBranchRecovery,
  optionsFor,
  recommendClarifyingQuestion,
} from "./tactics.mjs"

const handsRR = { myHand: "right", hand: "right" }
const handsLL = { myHand: "left", hand: "left" }
const handsRL = { myHand: "right", hand: "left" }
const handsLR = { myHand: "left", hand: "right" }

test("previous contact point is separated from body center, playing elbow, and feet (feet never enter the table)", () => {
  const serve = simulateServe(serveShot("pendulum", "sideUnder", "fh-short", "medium", -1), "me", handsRR)
  const flip = simulateReturn(serve, { tech: "fhFlip", zone: "fh-long" }, "opponent", handsRR)

  // Serve contact is at far BH corner (-76.25cm, +10cm behind endline), NOT the player's torso or feet.
  const prevServe = estimatePreviousBodyState(serve, flip, handsRR)
  assert.equal(prevServe.source, "previousServe")
  assert.ok(Math.abs(prevServe.previousContact.fhX - (-COURT.halfWidth)) < 1e-3)
  assert.ok(prevServe.body.fhX > prevServe.previousContact.fhX + 0.15, "serve torso sits inward from outstretched contact")
  assert.ok(prevServe.body.depth > prevServe.previousContact.depth + 0.20, "serve torso stands behind contact setback")
  assert.ok(prevServe.feet.depth >= prevServe.body.depth)
  assert.ok(Math.abs(prevServe.elbowFhX - (prevServe.body.fhX + POSITIONING_PROVENANCE.constants.elbowOffsetFhM)) < 1e-9)

  // In-table touch: contact is deep inside table (depth < 0), yet feet MUST remain outside the endline (> 0).
  const touchReply = simulateReturn(serve, { tech: "fhTouch", zone: "mid-short" }, "opponent", handsRR)
  const thirdBall = simulateReturn(touchReply, { tech: "fhPushControl", zone: "bh-long" }, "me", handsRR)
  const prevInTable = estimatePreviousBodyState(touchReply, thirdBall, handsRR)
  assert.equal(prevInTable.source, "previousInTable")
  assert.ok(prevInTable.previousContact.depth < 0, "touch contact occurs over the table")
  assert.ok(prevInTable.feet.depth >= POSITIONING_PROVENANCE.constants.minFootBehindEndlineM, "feet stay behind endline")
})

test("Case G: middle-long ball differentiates FH pocket, playing-elbow jam, and BH pocket by contact drift and stance, mirrored by hand", () => {
  const servePos = serveShot("reverse", "sideUnder", "mid-long", "medium", 0.50)
  const serveNeg = serveShot("reverse", "sideUnder", "mid-long", "medium", -1.00)

  for (const hands of [handsRR, handsLL]) {
    const ballPos = simulateServe(servePos, "me", hands)
    const ballNeg = simulateServe(serveNeg, "me", hands)

    // Default BH-biased stance: +0.50 drifts to FH pocket -> FH leads; -1.00 drifts to BH pocket -> BH leads.
    const optsPosDefault = optionsFor(ballPos, hands)
    const optsNegDefault = optionsFor(ballNeg, hands)
    assert.equal(optsPosDefault[0].tech, "fhHighUnder")
    assert.equal(optsPosDefault[0].positioning.bodyRelativeSide.zone, "fhPocket")
    assert.equal(optsNegDefault[0].tech, "bhHighUnder")
    assert.equal(optsNegDefault[0].positioning.bodyRelativeSide.zone, "bhPocket")

    // Unknown stance on stance-sensitive mid-long ball recommends ONE stance question (not reaction time / running speed).
    const q = recommendClarifyingQuestion(optsPosDefault, ballPos)
    assert.equal(q?.field, "stance")

    // Changing receiver stance on the SAME +0.50 ball flips FH pocket -> jammedElbow -> BH pocket.
    const optsCenter = optionsFor(ballPos, hands, [], { playerContext: { stance: "center" } })
    const fhLoopCenter = optsCenter.find(o => o.tech === "fhHighUnder")
    const bhLoopCenter = optsCenter.find(o => o.tech === "bhHighUnder")
    assert.equal(fhLoopCenter.positioning.bodyRelativeSide.zone, "jammedElbow")
    assert.equal(bhLoopCenter.positioning.bodyRelativeSide.zone, "jammedElbow")
    assert.equal(fhLoopCenter.positioning.reachStatus, "conditional")
    assert.equal(bhLoopCenter.positioning.reachStatus, "conditional")
    assert.ok(fhLoopCenter.condition.includes("持拍肘"))

    const optsFhBias = optionsFor(ballPos, hands, [], { playerContext: { stance: "fhBias" } })
    assert.equal(optsFhBias[0].tech, "bhHighUnder")
    assert.equal(optsFhBias[0].positioning.bodyRelativeSide.zone, "bhPocket")

    // On -1.00 ball, starting from bhCorner puts ball in FH pocket.
    const optsBhCorner = optionsFor(ballNeg, hands, [], { playerContext: { stance: "bhCorner" } })
    assert.equal(optsBhCorner[0].tech, "fhHighUnder")
    assert.equal(optsBhCorner[0].positioning.bodyRelativeSide.zone, "fhPocket")
  }

  // Opposite-hand symmetry check (RL vs LR)
  const ballRL = simulateServe(servePos, "me", handsRL)
  const ballLR = simulateServe(servePos, "me", handsLR)
  assert.equal(
    optionsFor(ballRL, handsRL, [], { playerContext: { stance: "center" } })[0].tech,
    optionsFor(ballLR, handsLR, [], { playerContext: { stance: "center" } })[0].tech,
  )
})

test("Case H: compares block, drive, counter, and chop across readiness, movement direction, retreat depth, and chopper style", () => {
  const serveH = { ...serveShot("pendulum", "sideUnder", "fh-short", "medium", -1), pace: "slow" }
  const ballH1 = simulateServe(serveH, "me", handsRR)
  const ballH2 = simulateReturn(ballH1, { tech: "fhFlip", zone: "fh-long" }, "opponent", handsRR)

  // 1. Unknown player state compares prePositioned / normalReady / rushing and asks readiness question.
  const unknownOpts = optionsFor(ballH2, handsRR, [], { previousOrigin: ballH1.origin, previousShot: ballH1 })
  const blockUnknown = unknownOpts.find(o => o.tech === "fhBlock")
  const driveUnknown = unknownOpts.find(o => o.tech === "fhDrive")
  const chopUnknown = unknownOpts.find(o => o.tech === "fhChop")
  assert.ok(blockUnknown && driveUnknown && chopUnknown)
  assert.equal(blockUnknown.positioning.reachStatus, "insufficientInfo")
  assert.equal(blockUnknown.positioning.readinessHypotheses.prePositioned.reachStatus, "reachable")
  assert.equal(blockUnknown.positioning.readinessHypotheses.rushing.reachStatus, "missed")
  assert.equal(recommendClarifyingQuestion(unknownOpts, ballH2)?.field, "readiness")

  // 2. Late chop gives MORE time than early block, YET requires running FARTHER for a close-table player!
  assert.ok(chopUnknown.positioning.tFromShot > blockUnknown.positioning.tFromShot + 0.10, "chop is >100ms later than block")
  assert.ok(chopUnknown.positioning.moveDist > blockUnknown.positioning.moveDist + 0.25, "chop requires running substantially farther than block for a close-table player")

  // 3. Early block can ALSO be missed when moving the wrong way (toBh) or already retreated far (depth: far),
  //    while remaining physically allowed (no uncalibrated hard ban!).
  const wrongWayCtx = { style: "attacker", stance: "bhCorner", depth: "close", movement: "toBh", readiness: "rushing" }
  const wrongWayAssess = assessStroke(ballH2, "fhBlock", handsRR, ballH1.origin, { previousShot: ballH1, playerContext: wrongWayCtx })
  assert.equal(wrongWayAssess.allowed, true, "physically legal trajectory is not hard-banned without measured human limits")
  assert.equal(wrongWayAssess.positioning.reachStatus, "missed")
  assert.equal(wrongWayAssess.conditional, true)

  const farCtx = { style: "attacker", depth: "far", readiness: "normalReady" }
  const farOpts = optionsFor(ballH2, handsRR, [], { previousOrigin: ballH1.origin, previousShot: ballH1, playerContext: farCtx })
  const farBlock = farOpts.find(o => o.tech === "fhBlock")
  const farSoft = farOpts.find(o => o.tech === "fhSoftBlock")
  const farChop = farOpts.find(o => o.tech === "fhChop")
  assert.equal(farBlock.positioning.reachStatus, "missed")
  assert.equal(farSoft.positioning.reachStatus, "missed")
  assert.notEqual(farChop.positioning.reachStatus, "missed")
  assert.ok(farOpts.indexOf(farChop) < farOpts.indexOf(farBlock), "missed early block drops below reachable/conditional chop")

  // 4. Close-table double-inverted attacker vs chopper specialist do NOT share the same default.
  const attackerOpts = optionsFor(ballH2, handsRR, [], {
    previousOrigin: ballH1.origin, previousShot: ballH1,
    playerContext: { style: "attacker", depth: "close", readiness: "normalReady" },
  })
  const chopperOpts = optionsFor(ballH2, handsRR, [], {
    previousOrigin: ballH1.origin, previousShot: ballH1,
    playerContext: { style: "chopper", readiness: "normalReady" },
  })
  assert.notEqual(attackerOpts[0].tech, "fhChop", "close-table double-inverted attacker does not default to chop")
  assert.equal(chopperOpts[0].tech, "fhChop", "chopper specialist promotes fhChop to primary reachable choice")
  assert.equal(chopperOpts[0].positioning.reachStatus, "reachable")
  assert.equal(chopperOpts[0].priority, true)

  // 5. Same chopper caught jammed in-table + steppingIn + rushing falls back to close block ahead of chop.
  const jammedChopperOpts = optionsFor(ballH2, handsRR, [], {
    previousOrigin: ballH1.origin, previousShot: ballH1,
    playerContext: { style: "chopper", stance: "inTableFh", movement: "steppingIn", readiness: "rushing" },
  })
  assert.ok(["fhSoftBlock", "fhBlock", "fhDrive"].includes(jammedChopperOpts[0].tech))
  assert.notEqual(jammedChopperOpts[0].tech, "fhChop")
})

test("two-branch next-board recovery traces opponent natural and punishing replies for Case H and Case G pivot", () => {
  // Case H two-branch rollout
  const serveH = { ...serveShot("pendulum", "sideUnder", "fh-short", "medium", -1), pace: "slow" }
  const ballH1 = simulateServe(serveH, "me", handsRR)
  const ballH2 = simulateReturn(ballH1, { tech: "fhFlip", zone: "fh-long" }, "opponent", handsRR)

  const driveRollout = evaluateTwoBranchRecovery(
    ballH2, { tech: "fhDrive", zone: "fh-long" }, "me", handsRR,
    { style: "attacker", depth: "close", readiness: "normalReady" },
    { previousShotOrOrigin: ballH1 },
  )
  assert.equal(driveRollout.valid, true)
  assert.equal(driveRollout.branches.length, 2, "evaluates at least two distinct opponent reply directions")
  assert.notEqual(driveRollout.branches[0].opponentShot.zone, driveRollout.branches[1].opponentShot.zone)
  assert.ok(driveRollout.branches.every(b => b.valid && b.bestNext))

  const chopRollout = evaluateTwoBranchRecovery(
    ballH2, { tech: "fhChop", zone: "mid-long" }, "me", handsRR,
    { style: "chopper", readiness: "normalReady" },
    { previousShotOrOrigin: ballH1 },
  )
  assert.equal(chopRollout.valid, true)
  assert.equal(chopRollout.branches.length, 2)
  assert.equal(chopRollout.ourPositioning.recovery.exposedSide, "bhAndShort")

  // Case G pivot vs BH: pivot leaves wide FH exposed and forces substantially longer recovery move on FH counter.
  const ballG = simulateServe(serveShot("reverse", "sideUnder", "mid-long", "medium", -1.00), "me", handsRR)
  const bhRollout = evaluateTwoBranchRecovery(ballG, { tech: "bhHighUnder", zone: "bh-long" }, "opponent", handsRR, { style: "attacker", stance: "bhBias" })
  const pivotRollout = evaluateTwoBranchRecovery(ballG, { tech: "pivotHigh", zone: "fh-long" }, "opponent", handsRR, { style: "attacker", stance: "bhBias" })
  assert.equal(pivotRollout.ourPositioning.recovery.exposedSide, "fh")
  assert.equal(pivotRollout.ourPositioning.recovery.level, "high")
  assert.ok(pivotRollout.branches[0].bestNext.moveDist > bhRollout.branches[1].bestNext.moveDist, "pivoting forces longer recovery run than staying on BH")
})

test("retains BH pivot and FH-short cross-table banana with explicit movement and recovery costs", () => {
  // FH-short cross-table banana
  const shortFh = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", handsRR)
  const banana = optionsFor(shortFh, handsRR).find(o => o.tech === "banana")
  assert.ok(banana, "cross-table banana remains available on FH short")
  assert.equal(banana.conditional, true)
  assert.equal(banana.positioning.recovery.exposedSide, "bh")
  assert.equal(banana.positioning.recovery.level, "high")

  // BH-long pivot
  const longBh = simulateServe(serveShot("plain", "under", "bh-long"), "me", handsRR)
  const pivot = optionsFor(longBh, handsRR).find(o => o.tech === "pivotHigh" || o.tech === "pivotRush")
  assert.ok(pivot, "BH-side pivot remains available")
  assert.equal(pivot.conditional, true)
  assert.equal(pivot.positioning.recovery.exposedSide, "fh")
  assert.equal(pivot.positioning.recovery.level, "high")
})

test("same ball invariant example: true short heavy backspin and comfortable BH-long under do not arbitrarily flip by player profile", () => {
  // 1. Physical invariance: true short heavy backspin rejects chop and full loops for BOTH attacker and chopper.
  const trueShort = simulateServe(serveShot("hook", "sideUnder", "fh-short", "heavy"), "me", handsRR)
  assert.equal(trueShort.short, true)
  const attShort = optionsFor(trueShort, handsRR, [], { playerContext: { style: "attacker", depth: "close" } })
  const chopShort = optionsFor(trueShort, handsRR, [], { playerContext: { style: "chopper", depth: "close" } })
  assert.equal(attShort[0].tech, chopShort[0].tech)
  assert.ok(!chopShort.some(o => o.tech.includes("Chop") || o.tech.includes("HighUnder")))
  assert.equal(assessStroke(trueShort, "fhChop", handsRR, null, { playerContext: { style: "chopper" } }).allowed, false)

  // 2. Comfortable BH-long underspin: prePositioned and normalReady close-table attackers agree on #1 -> no unnecessary clarifying question.
  const bhLong = simulateServe(serveShot("plain", "under", "bh-long"), "me", handsRR)
  const preOpts = optionsFor(bhLong, handsRR, [], { playerContext: { style: "attacker", readiness: "prePositioned" } })
  const normOpts = optionsFor(bhLong, handsRR, [], { playerContext: { style: "attacker", readiness: "normalReady" } })
  const defaultOpts = optionsFor(bhLong, handsRR)
  assert.equal(preOpts[0].tech, "bhHighUnder")
  assert.equal(normOpts[0].tech, "bhHighUnder")
  assert.equal(preOpts[0].positioning.reachStatus, "reachable")
  assert.equal(normOpts[0].positioning.reachStatus, "reachable")
  assert.equal(recommendClarifyingQuestion(defaultOpts, bhLong), null, "when assumptions agree, do not prompt the user with an unnecessary question")
})
