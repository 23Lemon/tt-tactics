import test from "node:test"
import assert from "node:assert/strict"
import { commonRoutineBoards, patternKey, routineRoutes, serveShot, validateSteps } from "./catalog.mjs"
import { COURT, simulateServe, simulateReturn, evaluateContactWindowAt, evaluateContactWindows, hasEarlyInTableWindow } from "./physics.mjs"
import { latestRatedRally, resolveReviewRouteMatch, validateRoundReview } from "./round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary } from "./sharing.mjs"
import { assessStroke, buildTwoByTwoRollout, findIdeas, optionsFor } from "./tactics.mjs"
import {
  addRoute,
  chooseStroke,
  createDraft,
  fromRoutine,
  getAnalysis,
  getShotExplanation,
  getStatus,
  getSuggestions,
  goTo,
  hasUnsavedWork,
  toRoutinePayload,
  updateServe,
} from "../../app/rally/rally-domain.mjs"

const handsRR = { myHand: "right", hand: "right" }
const handsLL = { myHand: "left", hand: "left" }
const handsRL = { myHand: "right", hand: "left" }

test("Cases A, B, E, F expose continuous early in-table windows without empty dead zones across short-to-half-long transitions", () => {
  // Case A (me -> opponent) and Case B (opponent -> me) across the historical 0.39-0.41 dead zone and into half-long
  for (const depth of [.34, .39, .40, .41, .42, .44, .46]) {
    for (const server of ["me", "opponent"]) {
      const ball = simulateServe({ ...serveShot("hook", "sideUnder", "fh-short"), point: { lateral: .6, depth } }, server, handsRR)
      const opts = optionsFor(ball, handsRR)
      assert.ok(opts.length >= 5, `Case A/B (${server}, d=${depth}) should never collapse`)
      for (const tech of ["fhPushControl", "fhPush", "fhTouch", "fhFlip", "banana"]) {
        const opt = opts.find(o => o.tech === tech)
        assert.ok(opt, `${tech} should remain available at d=${depth} (${server})`)
        assert.equal(opt.contactRegime, "inTable")
      }
      if (ball.short) {
        assert.equal(evaluateContactWindows(ball, "fhHighUnder", handsRR).rejectionKind, "realSecondBounce")
      } else {
        assert.ok(opts.some(o => o.tech === "fhHighUnder"))
      }
    }
  }

  // Case E (plain/dead/fh-short): monotonicity across 0.430 -> 0.470
  let prevEarlyE = null
  for (const depth of [.430, .435, .440, .445, .450, .455, .460, .465, .470]) {
    const ball = simulateServe({ ...serveShot("plain", "dead", "fh-short"), point: { lateral: .60, depth } }, "me", handsRR)
    const opts = optionsFor(ball, handsRR)
    assert.ok(opts.length >= 6, `Case E d=${depth} must not collapse to empty`)
    const early = new Set(opts.filter(o => o.contactRegime === "inTable").map(o => o.tech))
    if (prevEarlyE) {
      for (const tech of prevEarlyE) assert.ok(early.has(tech), `Case E early ${tech} vanished at d=${depth}`)
    }
    prevEarlyE = early
  }

  // Case F (reverse/sideTop/fh-short): monotonicity across 0.350 -> 0.390
  let prevEarlyF = null
  for (const depth of [.350, .355, .360, .365, .370, .375, .380, .385, .390]) {
    const ball = simulateServe({ ...serveShot("reverse", "sideTop", "fh-short"), point: { lateral: .60, depth } }, "me", handsRR)
    const opts = optionsFor(ball, handsRR)
    assert.ok(opts.length >= 4, `Case F d=${depth} must not collapse to empty`)
    const early = new Set(opts.filter(o => o.contactRegime === "inTable").map(o => o.tech))
    if (prevEarlyF) {
      for (const tech of prevEarlyF) assert.ok(early.has(tech), `Case F early ${tech} vanished at d=${depth}`)
    }
    prevEarlyF = early
  }
})

test("low/edge half-long loops are marked unconfirmed (净空待确认) and conditional rather than unconditional priority", () => {
  const halfDead = simulateServe({ ...serveShot("plain", "dead", "fh-short"), point: { lateral: .60, depth: .450 } }, "me", handsRR)
  assert.equal(halfDead.short, false)
  assert.equal(hasEarlyInTableWindow(halfDead, handsRR), true)
  const loopEval = evaluateContactWindows(halfDead, "fhLoopTop", handsRR)
  assert.equal(loopEval.allowed, true)
  assert.equal(loopEval.clearanceStatus, "unconfirmed")
  assert.ok(loopEval.clearanceNote.includes("净空待确认"))
  const opts = optionsFor(halfDead, handsRR)
  const loopOpt = opts.find(o => o.tech === "fhLoopTop")
  assert.ok(loopOpt)
  assert.equal(loopOpt.conditional, true)
  assert.ok(!loopOpt.priority)
  assert.ok(loopOpt.condition.includes("净空待确认"))
})

test("corner clearance differentiates BH inward backswing vs FH outward backswing and mirrors by handedness", () => {
  // Case C: BH corner side-exit (righty receiver -> BH backswing pulls inward toward tabletop)
  const bhCornerRR = simulateServe({ ...serveShot("hook", "sideUnder", "bh-short"), point: { lateral: -.91, depth: .25 } }, "me", handsRR)
  assert.equal(bhCornerRR.short, false)
  assert.ok(bhCornerRR.exits?.side?.centerCross?.tFromBounce < .08)
  const bhLoop = evaluateContactWindows(bhCornerRR, "bhHighUnder", handsRR)
  const bhEdgeWin = bhLoop.windows.find(w => w.regime === "edge")
  assert.ok(bhEdgeWin, "BH corner loop should expose an edge window")
  assert.equal(bhEdgeWin.clearanceStatus, "unconfirmed")
  assert.ok(bhEdgeWin.clearanceNote.includes("净空待确认"))

  // Symmetric FH corner side-exit: opponent (lefty in handsRL) receives the same physical +x corner ball on their FOREHAND
  // so FH backswing opens OUTWARD away from the table at the same edge position!
  const fhCornerRL = simulateServe({ ...serveShot("hook", "sideUnder", "fh-short"), point: { lateral: .91, depth: .25 } }, "me", handsRL)
  assert.equal(fhCornerRL.short, false)
  assert.ok(fhCornerRL.exits?.side?.centerCross?.tFromBounce < .08)
  const fhLoop = evaluateContactWindows(fhCornerRL, "fhHighUnder", handsRL)
  const fhEdgeWin = fhLoop.windows.find(w => w.regime === "edge")
  assert.ok(fhEdgeWin, "FH corner loop should expose an edge window")
  assert.equal(fhEdgeWin.clearanceStatus, "clear", "FH outward opening at same corner edge has clearer path than BH inward opening")

  // Mirror to double-left (LL): BH corner side-exit still flags inward clearance
  const bhCornerLL = simulateServe({ ...serveShot("hook", "sideUnder", "bh-short"), point: { lateral: -.91, depth: .25 } }, "me", handsLL)
  const bhLoopLL = evaluateContactWindows(bhCornerLL, "bhHighUnder", handsLL)
  const bhEdgeLL = bhLoopLL.windows.find(w => w.regime === "edge")
  assert.ok(bhEdgeLL)
  assert.equal(bhEdgeLL.clearanceStatus, "unconfirmed")
})

test("must-exclude counterexamples reject physically impossible contact windows with explicit reasons", () => {
  // 1. True short ball rejects full loops and chop via realSecondBounce
  const trueShort = simulateServe(serveShot("hook", "sideUnder", "mid-short"), "me", handsRR)
  assert.equal(trueShort.short, true)
  for (const tech of ["fhHighUnder", "fhRushUnder", "bhHighUnder", "bhRushUnder", "fhChop", "bhChop"]) {
    const cw = evaluateContactWindows(trueShort, tech, handsRR)
    assert.equal(cw.allowed, false, `${tech} must be rejected on true short ball`)
    assert.equal(cw.rejectionKind, "realSecondBounce")
    assert.equal(assessStroke(trueShort, tech, handsRR).allowed, false)
  }

  // 2. Fast deep long serves reject pure in-table strokes via noInTableWindow
  const fastLongBh = simulateServe({ ...serveShot("plain", "under", "bh-long"), pace: "fast" }, "me", handsRR)
  for (const tech of ["bhTouch", "fhTouch", "bhFlip", "fhFlip", "banana", "bhSideBrush", "bhWipe", "fhFlatPush"]) {
    const cw = evaluateContactWindows(fastLongBh, tech, handsRR)
    assert.equal(cw.allowed, false, `${tech} must be rejected on fast deep BH long serve`)
    assert.equal(cw.rejectionKind, "noInTableWindow")
  }
  const fastLongTop = simulateServe({ ...serveShot("topspin", "top", "bh-long"), pace: "fast" }, "me", handsRR)
  for (const tech of ["bhTouch", "bhFlip", "banana", "fhFlatPush"]) {
    const cw = evaluateContactWindows(fastLongTop, tech, handsRR)
    assert.equal(cw.allowed, false, `${tech} must be rejected on fast deep topspin long serve`)
    assert.equal(cw.rejectionKind, "noInTableWindow")
  }

  // 3. Explicit contactTime after real second bounce or floor impact is rejected by simulateReturn
  const afterSecond = simulateReturn(trueShort, { tech: "fhPushControl", zone: "mid-long", contactTime: trueShort.secondBounce.tFromBounce + .04 }, "opponent", handsRR)
  assert.equal(afterSecond.valid, false)
  const afterFloor = simulateReturn(fastLongBh, { tech: "bhHighUnder", zone: "bh-long", contactTime: fastLongBh.floorImpact.tFromBounce + .04 }, "opponent", handsRR)
  assert.equal(afterFloor.valid, false)
})

test("contact state is strictly identical across optionsFor, simulateReturn, and rally-domain analysis", () => {
  const probes = [
    { ...serveShot("hook", "sideUnder", "fh-short"), point: { lateral: .60, depth: .44 } },
    { ...serveShot("plain", "dead", "fh-short"), point: { lateral: .60, depth: .45 } },
    { ...serveShot("reverse", "sideTop", "fh-short"), point: { lateral: .60, depth: .37 } },
    { ...serveShot("hook", "sideUnder", "bh-short"), point: { lateral: -.91, depth: .25 } },
  ]
  for (const serve of probes) {
    const ball = simulateServe(serve, "me", handsRR)
    const opts = optionsFor(ball, handsRR)
    assert.ok(opts.length > 0)
    for (const opt of opts) {
      const sim = simulateReturn(ball, opt, "opponent", handsRR)
      assert.ok(sim.valid, `${opt.tech} must remain valid in simulateReturn`)
      assert.ok(Math.abs(sim.contactTime - opt.contactTime) < 1e-6, `${opt.tech} contactTime mismatch`)
      if (opt.contactState?.p) {
        const err = Math.hypot(
          sim.origin[0] - opt.contactState.p[0],
          sim.origin[1] - opt.contactState.p[1],
          sim.origin[2] - opt.contactState.p[2],
        )
        assert.ok(err < 1e-6, `${opt.tech} contact origin mismatch (${err})`)
      }
    }

    // End-to-end rally-domain check: picking an option from getSuggestions produces exact same contactTime & origin in getAnalysis
    let draft = updateServe(createDraft("serve"), serve)
    const suggestions = getSuggestions(draft, 1)
    const chosen = suggestions.find(o => o.contactRegime === "edge") ?? suggestions[0]
    draft = chooseStroke(draft, 1, chosen)
    const [, reply] = getAnalysis(draft)
    assert.ok(reply.valid)
    assert.ok(Math.abs(reply.contactTime - chosen.contactTime) < 1e-6)
    const err = Math.hypot(
      reply.origin[0] - chosen.contactState.p[0],
      reply.origin[1] - chosen.contactState.p[1],
      reply.origin[2] - chosen.contactState.p[2],
    )
    assert.ok(err < 1e-6)
    assert.ok(Math.abs(reply.origin[0]) <= COURT.halfWidth + 1.5)
  }
})

test("non-inverted rubbers (short/raw pips) expose early in-table windows on half-long and side-exit serves (P1-2)", () => {
  for (const rubber of ["short", "raw"]) {
    const hands = { myHand: "right", hand: "right", rubbers: { me: { fh: "inverted", bh: "inverted" }, opponent: { fh: rubber, bh: rubber } } }
    // Case E half-long dead serve (d=0.450, ~305 ms over table)
    const ballE = simulateServe({ ...serveShot("plain", "dead", "fh-short"), point: { lateral: .60, depth: .450 } }, "me", hands)
    const optsE = optionsFor(ballE, hands)
    assert.ok(optsE.length >= 3, `${rubber} on Case E should expose early in-table options, got ${optsE.map(o => o.tech)}`)
    assert.ok(optsE.some(o => o.tech === "fhTouch" && o.contactRegime === "inTable"), `${rubber} Case E exposes fhTouch`)
    assert.ok(optsE.some(o => o.tech === "fhFlip" && o.contactRegime === "inTable"), `${rubber} Case E exposes fhFlip`)

    // Case A late side-exit underspin serve (d=0.420, ~243 ms over table)
    const ballA = simulateServe({ ...serveShot("reverse", "sideUnder", "bh-short"), point: { lateral: -.60, depth: .420 } }, "me", hands)
    const optsA = optionsFor(ballA, hands)
    assert.ok(optsA.some(o => o.tech === "bhTouch" && o.contactRegime === "inTable"), `${rubber} Case A exposes bhTouch`)
    assert.ok(optsA.some(o => o.tech === "bhPush" && o.contactRegime === "inTable"), `${rubber} Case A exposes bhPush`)
  }
})

test("Case B razor-close sideline edge and Cases C/D small-triangle side-exit loops stay conditional behind control (P2-1)", () => {
  const handsLR = { myHand: "left", hand: "right" }
  // Case B (d=0.42): ball body only ~0.55 cm outside sideline at edge loop contact
  const ballB = simulateServe({ ...serveShot("reverse", "sideUnder", "fh-short"), point: { lateral: .60, depth: .420 } }, "me", handsLR)
  const optsB = optionsFor(ballB, handsLR)
  const fhLoopB = optsB.find(o => o.tech === "fhHighUnder")
  assert.ok(fhLoopB && fhLoopB.conditional, "Case B d=0.42 edge fhHighUnder must be conditional")
  assert.equal(fhLoopB.clearanceStatus, "unconfirmed")
  assert.equal(optsB[0].contactRegime, "inTable")

  // Case C (d=0.25) & Case D (d=0.28): early small-triangle side-exit far inside endline
  const ballC = simulateServe({ ...serveShot("reverse", "sideUnder", "bh-short"), point: { lateral: -.91, depth: .250 } }, "me", handsRR)
  const optsC = optionsFor(ballC, handsRR)
  const bhLoopC = optsC.find(o => o.tech === "bhHighUnder")
  assert.ok(bhLoopC && bhLoopC.conditional && !bhLoopC.priority, "Case C small-triangle bhHighUnder must be conditional")
  assert.equal(optsC[0].tech, "bhPushControl")

  const ballD = simulateServe({ ...serveShot("reverse", "sideUnder", "fh-short"), point: { lateral: .91, depth: .280 } }, "me", handsLR)
  const optsD = optionsFor(ballD, handsLR)
  const fhLoopD = optsD.find(o => o.tech === "fhHighUnder")
  assert.ok(fhLoopD && fhLoopD.conditional && !fhLoopD.priority, "Case D small-triangle fhHighUnder must be conditional")
  assert.equal(optsD[0].tech, "fhPushControl")
})

test("non-default contactTime round-trips consistently across multi-window selection, 2x2 rollout, validateSteps, reopen, sharing/backup, and reviews without format inflation", () => {
  // 1) Real multi-window selection where optionsFor picks a non-default early edge window (bhBlock -> bh-short at 0.075s vs default 0.125s offTable)
  const fastServe = serveShot("topspin", "top", "bh-long")
  const serveBall = simulateServe(fastServe, "me", handsRR)
  const blockCw = evaluateContactWindows(serveBall, "bhBlock", handsRR)
  assert.ok(blockCw.windows.length >= 2, "bhBlock against topspin bh-long has multiple windows")
  const allBlockOpts = optionsFor(serveBall, handsRR, [], { allPlacements: true }).filter(o => o.tech === "bhBlock")
  const nonDefaultOpt = allBlockOpts.find(o => Math.abs(o.contactTime - blockCw.best.t) > 1e-4)
  assert.ok(nonDefaultOpt, "optionsFor finds a real non-default window route for bhBlock")
  assert.equal(nonDefaultOpt.zone, "bh-short")

  // Default window misses the requested bh-short placement (why optionsFor fell back to the non-default 0.075s edge window)
  const withoutContactTime = simulateReturn(serveBall, { tech: nonDefaultOpt.tech, zone: nonDefaultOpt.zone }, "opponent", handsRR)
  assert.ok(
    !withoutContactTime.valid || withoutContactTime.zone !== nonDefaultOpt.zone || withoutContactTime.targetError >= 0.14,
    "default offTable window fails zone/tolerance check for bh-short",
  )

  // Build full 3-board routine in workbench with non-default window on board 2
  let draft = goTo(updateServe(createDraft("serve"), fastServe), 1)
  draft = chooseStroke(draft, 1, nonDefaultOpt)
  assert.equal(draft.steps[1].contactTime, nonDefaultOpt.contactTime)
  // Editing only custom label (keepPlacement) must preserve non-default contactTime
  draft = chooseStroke(draft, 1, { tech: nonDefaultOpt.tech, label: "台边抢早快挡" })
  assert.equal(draft.steps[1].contactTime, nonDefaultOpt.contactTime)
  assert.equal(draft.steps[1].label, "台边抢早快挡")

  const thirdOpt = getSuggestions(goTo(draft, 2), 2)[0]
  assert.ok(thirdOpt)
  draft = chooseStroke(goTo(draft, 2), 2, thirdOpt)
  // Default-window board 3 must NOT store redundant contactTime
  assert.equal(draft.steps[2].contactTime, undefined)
  assert.equal(getStatus(draft).complete, true)
  const beforeOrigin = getAnalysis(draft)[1].origin
  const explanation = getShotExplanation(draft, 1)
  assert.ok(explanation?.whenAndWhat)

  // Changing contactTime on board 2 alters flight and must truncate board 3 (unchangedFlight check)
  const defaultBlockOpt = allBlockOpts.find(o => Math.abs(o.contactTime - blockCw.best.t) < 1e-6)
  assert.ok(defaultBlockOpt)
  const switchedWindowDraft = chooseStroke(goTo(draft, 1), 1, defaultBlockOpt)
  assert.equal(switchedWindowDraft.steps.length, 2, "changing contactTime must invalidate downstream board 3")
  assert.equal(switchedWindowDraft.steps[1].contactTime, undefined)

  // Save -> validateSteps -> reopen -> single-share (stays v1!) -> library backup (with review!)
  const payload = toRoutinePayload(draft, { title: "非默认触球窗快挡短球", note: "测试往返", category: "多窗口", status: "using" })
  assert.equal(payload.steps[1].contactTime, nonDefaultOpt.contactTime)
  assert.equal(payload.steps[2].contactTime, undefined)

  const reopened = fromRoutine(payload)
  assert.equal(hasUnsavedWork(reopened), false)
  assert.equal(getStatus(reopened).complete, true)
  assert.deepEqual(getAnalysis(reopened)[1].origin, beforeOrigin)

  const singleJson = exportRoutine(payload, true)
  assert.equal(JSON.parse(singleJson).version, 1, "must not inflate single-routine format version")
  const importedSingle = importRoutine(singleJson)
  assert.equal(importedSingle.steps[1].contactTime, nonDefaultOpt.contactTime)
  assert.equal(getStatus(fromRoutine(importedSingle)).complete, true)

  // Multi-window routes on the same technique/zone (pendulum sideUnder bh-short d=0.42 -> bhHighUnder at offTable 0.29 vs edge 0.225)
  const halfSideServe = serveShot("pendulum", "sideUnder", "bh-short", "medium", -1, { lateral: -0.60, depth: 0.42 })
  const halfSideBall = simulateServe(halfSideServe, "me", handsRR)
  const loopCw = evaluateContactWindows(halfSideBall, "bhHighUnder", handsRR)
  const edgeWin = loopCw.windows.find(w => w.regime === "edge")
  const offWin = loopCw.windows.find(w => w.regime === "offTable")
  assert.ok(edgeWin && offWin && Math.abs(edgeWin.t - offWin.t) > 0.02)

  let multiDraft = goTo(updateServe(createDraft("serve"), halfSideServe), 1)
  multiDraft = chooseStroke(multiDraft, 1, { tech: "bhHighUnder", zone: "bh-long", contactTime: offWin.t })
  multiDraft = chooseStroke(goTo(multiDraft, 2), 2, getSuggestions(goTo(multiDraft, 2), 2)[0])
  multiDraft = addRoute(multiDraft, { branchAt: 1 })
  multiDraft = chooseStroke(multiDraft, 1, { tech: "bhHighUnder", zone: "bh-long", contactTime: edgeWin.t })
  multiDraft = chooseStroke(goTo(multiDraft, 2), 2, getSuggestions(goTo(multiDraft, 2), 2)[0])
  const multiPayload = toRoutinePayload(multiDraft, { title: "双时段反手拉对照", note: "", category: "", status: "practice" })
  const multiRoutes = routineRoutes(multiPayload.steps)
  assert.equal(multiRoutes[0][1].contactTime, undefined, "primary offTable bestWindow omits default contactTime")
  assert.equal(multiRoutes[1][1].contactTime, edgeWin.t, "secondary edge window persists contactTime")
  assert.equal(commonRoutineBoards(multiRoutes), 1)
  assert.notEqual(patternKey("serve", handsRR, multiRoutes[0]), patternKey("serve", handsRR, multiRoutes[1]))

  // Review route matching & latestRatedRally keep the two windows strictly separated across library export/import
  const edgeReview = validateRoundReview({
    id: "00000000-0000-4000-8000-000000000091",
    recordedAt: 900,
    entries: [{ kind: "receive", board: 2, tech: "bhHighUnder", zone: "bh-long", count: 3 }],
    rally: {
      mode: "serve",
      ...handsRR,
      route: 1,
      plan: multiRoutes[1],
      shots: [null, { estimatedRate: 65 }],
    },
  })
  assert.ok(edgeReview)
  const libRaw = exportRoutineLibrary([{ ...multiPayload, reviews: [edgeReview] }])
  assert.equal(JSON.parse(libRaw).version, 6, "no gratuitous v7 upgrade for standard 3-board multi-window review")
  const [restoredMulti] = importRoutineLibrary(libRaw)
  const restoredRoutes = routineRoutes(restoredMulti.steps)
  assert.equal(resolveReviewRouteMatch(restoredMulti, restoredMulti.reviews[0].rally).routeIndex, 1)
  assert.equal(latestRatedRally(restoredMulti, 0, restoredRoutes[0]), null)
  assert.ok(latestRatedRally(restoredMulti, 1, restoredRoutes[1]))

  // 2x2 rollout preserves non-default contactTime when observed topCombo points to non-default bhBlock:bh-short
  const obsRecord = {
    category: "快挡球友",
    reviews: [validateRoundReview({
      id: "00000000-0000-4000-8000-000000000092",
      recordedAt: 901,
      entries: [{ kind: "receive", board: 2, tech: "bhBlock", zone: "bh-short", count: 4 }],
      rally: { mode: "serve", ...handsRR, route: 0, plan: payload.steps, shots: [] },
    })],
  }
  const rollout = buildTwoByTwoRollout("serve", fastServe, handsRR, { records: [obsRecord] })
  assert.equal(rollout.valid, true)
  const shortBlockRoute = rollout.routes.find(r => r.steps[1].tech === "bhBlock" && r.steps[1].zone === "bh-short")
  assert.ok(shortBlockRoute, "2x2 rollout retains observed non-default-window branch instead of dropping it")
  assert.equal(shortBlockRoute.steps[1].contactTime, nonDefaultOpt.contactTime)
  assert.ok(fromRoutine({ ...payload, steps: rollout.routineSteps }))

  // Legacy & default records keep clean steps without contactTime (including findIdeas)
  const ideas = findIdeas("serve", handsRR, serveShot("hook", "sideUnder", "fh-short"), [])
  assert.ok(ideas.branches.length > 0)
  assert.equal(ideas.branches[0].steps[1].contactTime, undefined)
})

test("explicit contactTime validation blocks schema abuse and cannot bypass physical tabletop or window constraints", () => {
  const baseServe = serveShot("hook", "sideUnder", "fh-short", "medium", -1, { lateral: 0.60, depth: 0.44 })
  const halfLongBall = simulateServe(baseServe, "me", handsRR)
  const trueShortServe = serveShot("hook", "sideUnder", "mid-short")
  const trueShortBall = simulateServe(trueShortServe, "me", handsRR)
  const fastLongServe = serveShot("plain", "under", "bh-long", "medium", -1, undefined, "fast")
  const fastLongBall = simulateServe(fastLongServe, "me", handsRR)

  // 1) Schema layer (validateSteps): rejects non-numbers, NaN, negative, or out-of-stroke-bounds contactTime
  for (const bad of [NaN, Infinity, -0.05, 0, 0.02, 0.95, "0.12", null, {}]) {
    const steps = [baseServe, { tech: "fhPushControl", zone: "bh-long", contactTime: bad }, { tech: "fhHighUnder", zone: "bh-long" }]
    assert.equal(validateSteps("serve", steps), null, `validateSteps must reject invalid contactTime: ${String(bad)}`)
  }
  // Out of per-stroke bounds: fhTouch (>0.145s) and fhHighUnder (<0.125s)
  assert.equal(validateSteps("serve", [baseServe, { tech: "fhTouch", zone: "mid-short", contactTime: 0.25 }, { tech: "fhPushControl", zone: "bh-long" }]), null)
  assert.equal(validateSteps("serve", [baseServe, { tech: "fhHighUnder", zone: "bh-long", contactTime: 0.07 }, { tech: "bhBlock", zone: "mid-long" }]), null)

  // 2) Physics & tactics layer: even within [tMin, tMax] (e.g. 0.13s for fhHighUnder, or 0.13s for bhTouch),
  //    explicit contactTime CANNOT bypass tabletop obstruction, real second bounce, or off-table regime rules!
  // a) On half-long ball at t=0.13s, ball is still over the tabletop -> full-swing fhHighUnder must be blocked!
  assert.equal(evaluateContactWindowAt(halfLongBall, "fhHighUnder", 0.13, handsRR).allowed, false)
  assert.equal(simulateReturn(halfLongBall, { tech: "fhHighUnder", zone: "bh-long", contactTime: 0.13 }, "opponent", handsRR).valid, false)
  assert.equal(assessStroke(halfLongBall, "fhHighUnder", handsRR, undefined, { contactTime: 0.13 }).allowed, false)

  const draftHalf = goTo(updateServe(createDraft("serve"), baseServe), 1)
  assert.throws(
    () => chooseStroke(draftHalf, 1, { tech: "fhHighUnder", zone: "bh-long", contactTime: 0.13 }),
    /台面|引拍|空间/,
  )

  // b) Tampered saved record with contactTime=0.13 on fhHighUnder passes schema [0.125..0.420] but fails physics/status on reopen!
  const tamperedSteps = validateSteps("serve", [
    baseServe,
    { tech: "fhHighUnder", zone: "bh-long", contactTime: 0.13 },
    { tech: "bhBlock", zone: "mid-long" },
  ])
  assert.ok(tamperedSteps, "0.13s is syntactically within fhHighUnder [0.125, 0.420]")
  const tamperedDraft = fromRoutine({ title: "篡改测试", mode: "serve", ...handsRR, status: "practice", steps: tamperedSteps })
  const tamperedStatus = getStatus(tamperedDraft)
  assert.equal(tamperedStatus.complete, false)
  assert.equal(tamperedStatus.invalidIndex, 1)

  // c) True short ball at t=0.13s for fhRushUnder -> blocked!
  assert.equal(simulateReturn(trueShortBall, { tech: "fhRushUnder", zone: "bh-long", contactTime: 0.13 }, "opponent", handsRR).valid, false)

  // d) Fast deep long ball at t=0.12s (already off-table) for bhTouch -> blocked!
  assert.equal(simulateReturn(fastLongBall, { tech: "bhTouch", zone: "mid-short", contactTime: 0.12 }, "opponent", handsRR).valid, false)
})
