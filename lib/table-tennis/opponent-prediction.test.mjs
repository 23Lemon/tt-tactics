import assert from "node:assert/strict"
import test from "node:test"
import { routineRoutes, serveShot, validateSteps } from "./catalog.mjs"
import { simulateReturn, simulateServe, spinDescription } from "./physics.mjs"
import { receiveGroups } from "./repertoire.mjs"
import { assessReviewTransferability, openingObservations, resolveObservedServeAttribution, validateRoundReview } from "./round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary } from "./sharing.mjs"
import {
  PUBLIC_VS_OPPONENT_BOUNDARY,
  analyzeBoardRole,
  buildTwoByTwoRollout,
  explainShotChoice,
  optionsFor,
  predictOpponentResponses,
} from "./tactics.mjs"
import {
  buildRoutineSteps,
  checkRoutes,
  chooseStroke,
  createDraft,
  fromRoutine,
  getAnalysis,
  getBoardRoleAnalysis,
  getSuggestions,
  goTo,
  updateServe,
} from "../../app/rally/rally-domain.mjs"

const handsRR = { myHand: "right", hand: "right" }
const handsRL = { myHand: "right", hand: "left" }

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

test("Case M: 13 observations keep technique total (8/13), single combo (5/13), and direction total (9/13) distinct without fake probabilities", () => {
  const serve = serveShot("hook", "sideUnder", "fh-short")
  const plan = [serve, { tech: "fhPushControl", zone: "mid-long" }, { tech: "fhHighUnder", zone: "bh-long" }]
  const review = validateRoundReview({
    id: uuid(1),
    recordedAt: 100,
    entries: [
      { kind: "receive", board: 2, tech: "fhPushControl", zone: "mid-long", count: 4 },
      { kind: "receive", board: 2, tech: "fhPushControl", zone: "bh-long", count: 4 },
      { kind: "receive", board: 2, tech: "fhPush", zone: "bh-long", count: 5 },
    ],
    rally: {
      mode: "serve",
      ...handsRR,
      route: 0,
      plan,
      shots: [{ point: { lateral: 0.60, depth: 0.30 } }],
    },
  })
  assert.ok(review)
  const records = [{ category: "常规球友", reviews: [review] }]
  const obs = openingObservations(records, "serve", handsRR, serve)
  assert.ok(obs)
  assert.equal(obs.total, 13)
  assert.equal(obs.smallSample, true)
  assert.match(obs.sampleSizeNote, /13/)
  assert.match(obs.scopeNote, /可能来自不同对手/)

  // 1) Technique total: fhPushControl 8/13 > fhPush 5/13
  assert.deepEqual(obs.byTechnique, [
    { tech: "fhPushControl", count: 8, denominator: 13 },
    { tech: "fhPush", count: 5, denominator: 13 },
  ])
  // 2) Single (tech, zone) combo: fhPush:bh-long 5/13 > fhPushControl:mid-long 4/13 = fhPushControl:bh-long 4/13
  assert.equal(obs.byCombo[0].tech, "fhPush")
  assert.equal(obs.byCombo[0].zone, "bh-long")
  assert.equal(obs.byCombo[0].count, 5)
  assert.equal(obs.byCombo[0].denominator, 13)
  assert.equal(obs.byCombo.filter(c => c.tech === "fhPushControl" && c.count === 4).length, 2)
  // 3) Direction/zone total: bh-long 9/13 > mid-long 4/13
  assert.deepEqual(obs.byZone, [
    { zone: "bh-long", count: 9, denominator: 13 },
    { zone: "mid-long", count: 4, denominator: 13 },
  ])

  // Verify workbench getSuggestions respects technique total (8/13) while still exposing single-combo count (4/13) and summary
  const draft = goTo(updateServe(createDraft("serve", "right", "right"), serve), 1)
  const suggestions = getSuggestions(draft, 1, [], getAnalysis(draft), records)
  assert.equal(suggestions[0].tech, "fhPushControl")
  assert.equal(suggestions[0].observedTechCount, 8)
  assert.equal(suggestions[0].observedCount, 4)
  assert.equal(suggestions[0].observationTotal, 13)
  assert.equal(suggestions[1].tech, "fhPush")
  assert.equal(suggestions[1].observedTechCount, 5)
  assert.equal(suggestions[1].observedCount, 5)
  assert.equal(suggestions[0].observationSummary.topZone.zone, "bh-long")
  assert.equal(suggestions[0].observationSummary.topZone.count, 9)
})

test("Case N (part 1): unchecking an inapplicable receive group causes zero expansion of unrelated techniques", () => {
  const allGroupIds = receiveGroups.map(([id]) => id)
  const serves = [
    serveShot("hook", "sideUnder", "fh-short"),
    serveShot("hook", "side", "bh-short"),
    serveShot("pendulum", "sideTop", "fh-short"),
    serveShot("plain", "under", "bh-long"),
  ]
  for (const serve of serves) {
    const incoming = simulateServe(serve, "me", handsRR)
    const base = optionsFor(incoming, handsRR, [])
    const baseTechs = base.map(o => `${o.tech}:${o.zone}`)

    // Unchecking "turn" (bhTurnFlip), "anti", or "pipKnock" (none of which are in base candidates)
    for (const removed of ["turn", "anti", "pipKnock", "wipe", "sideBrush"]) {
      const withoutInapplicable = allGroupIds.filter(id => id !== removed)
      const filtered = optionsFor(incoming, handsRR, withoutInapplicable)
      assert.deepEqual(
        filtered.map(o => `${o.tech}:${o.zone}`),
        baseTechs,
        `unchecking inapplicable group '${removed}' altered options on ${serve.family}/${serve.spin}/${serve.zone}`,
      )
    }
  }

  // Unchecking "push" removes PushControl ONLY, without leaking bhSideBrush / bhWipe / bhTurnFlip / bhPenhold
  const sideServe = simulateServe(serveShot("hook", "side", "bh-short"), "me", handsRR)
  const withoutPush = optionsFor(sideServe, handsRR, allGroupIds.filter(id => id !== "push"))
  assert.ok(!withoutPush.some(o => o.tech.endsWith("PushControl")))
  for (const leaked of ["bhSideBrush", "bhWipe", "bhTurnFlip", "bhPenhold"]) {
    assert.ok(!withoutPush.some(o => o.tech === leaked), `unexpected leaked technique ${leaked}`)
  }

  // Preserve legacy/explicit semantics: [] = all, ["none"] = empty, ["sideBrush"] = explicit uncommon
  assert.deepEqual(optionsFor(sideServe, handsRR, ["none"]), [])
  const [explicitSideBrush] = optionsFor(sideServe, handsRR, ["sideBrush"])
  assert.equal(explicitSideBrush.tech, "bhSideBrush")
})

test("Case N (part 2): deviated actual serve does not reinforce planned serve, while plan-only legacy records stay preserved with note", () => {
  const plannedServe = serveShot("hook", "sideUnder", "fh-short")
  const plan = [plannedServe, { tech: "fhPushControl", zone: "mid-long" }, { tech: "fhHighUnder", zone: "bh-long" }]

  // 1) Actual serve deviated to bh-long (shots[0].point in bh-long), actual receive corrected to bhHighUnder
  const deviatedByPoint = validateRoundReview({
    id: uuid(10),
    recordedAt: 200,
    entries: [{ kind: "receive", board: 2, tech: "bhHighUnder", zone: "bh-long", count: 4 }],
    rally: {
      mode: "serve",
      ...handsRR,
      route: 0,
      plan,
      shots: [
        { point: { lateral: -0.70, depth: 0.85 } }, // actual serve landed bh-long!
        { tech: "bhHighUnder", point: { lateral: -0.65, depth: 0.80 } },
      ],
    },
  })
  const attrPoint = resolveObservedServeAttribution(deviatedByPoint.rally)
  assert.equal(attrPoint.status, "reattributedActualZone")
  assert.equal(attrPoint.actualZone, "bh-long")

  // Must NOT pollute fh-short!
  assert.equal(openingObservations([{ reviews: [deviatedByPoint] }], "serve", handsRR, plannedServe), null)
  // Instead attributed to actual bh-long opening!
  const actualLongServe = { ...plannedServe, zone: "bh-long" }
  const reattributedObs = openingObservations([{ reviews: [deviatedByPoint] }], "serve", handsRR, actualLongServe)
  assert.ok(reattributedObs)
  assert.equal(reattributedObs.total, 4)
  assert.equal(reattributedObs.reattributedCount, 4)

  // 2) Actual serve bounce conflicted with planned short serve (bounce: "end", no point) -> excluded, never reinforces plan
  const deviatedByBounce = validateRoundReview({
    id: uuid(11),
    recordedAt: 201,
    entries: [{ kind: "receive", board: 2, tech: "fhPushControl", zone: "mid-long", count: 3 }],
    rally: {
      mode: "serve",
      ...handsRR,
      route: 0,
      plan,
      shots: [{ bounce: "end" }],
    },
  })
  assert.equal(resolveObservedServeAttribution(deviatedByBounce.rally).status, "excludedBounceConflict")
  assert.equal(openingObservations([{ reviews: [deviatedByBounce] }], "serve", handsRR, plannedServe), null)

  // 3) Legacy plan-only record (shots: []) stays preserved with explicit planOnly attribution note
  const legacyPlanOnly = validateRoundReview({
    id: uuid(12),
    recordedAt: 202,
    entries: [{ kind: "receive", board: 2, tech: "fhPushControl", zone: "mid-long", count: 2 }],
    rally: { mode: "serve", ...handsRR, route: 0, plan, shots: [] },
  })
  const planOnlyObs = openingObservations([{ reviews: [legacyPlanOnly] }], "serve", handsRR, plannedServe)
  assert.ok(planOnlyObs)
  assert.equal(planOnlyObs.total, 2)
  assert.equal(planOnlyObs.planOnlyCount, 2)
  assert.match(planOnlyObs.attributionNote, /都按计划发球统计/)
  const bounceOnly = validateRoundReview({
    ...legacyPlanOnly, id: uuid(13),
    rally: { ...legacyPlanOnly.rally, shots: [{ bounce: "short" }] },
  })
  const mixed = openingObservations([{ reviews: [legacyPlanOnly, bounceOnly] }], "serve", handsRR, plannedServe)
  assert.equal(mixed.total, 4)
  assert.equal(mixed.byCombo[0].denominator, 4)
  assert.match(mixed.attributionNote, /2 次.*二跳核对过.*2 次按计划发球统计/)
  assert.doesNotMatch(mixed.attributionNote, /都按计划/)
})

test("assessReviewTransferability explicitly reports usable vs excluded records across opponent, mode, hands, and rubbers", () => {
  const serve = serveShot("hook", "sideUnder", "fh-short")
  const makeRecord = (idNum, category, mode, hands, rubbers) => {
    const step0 = rubbers ? { ...serve, rubbers } : serve
    const steps = mode === "serve"
      ? [step0, { tech: "fhPushControl", zone: "mid-long" }, { tech: "fhHighUnder", zone: "bh-long" }]
      : [step0, { tech: "fhPushControl", zone: "mid-long" }, { tech: "fhHighUnder", zone: "bh-long" }, { tech: "fhBlock", zone: "mid-long" }]
    const review = validateRoundReview({
      id: uuid(idNum),
      recordedAt: 300 + idNum,
      entries: [{ kind: "receive", board: 2, tech: "fhPushControl", zone: "mid-long", count: 2 }],
      rally: { mode, ...hands, route: 0, plan: steps, shots: [] },
    })
    return { category, reviews: [review] }
  }

  const records = [
    makeRecord(20, "球友A", "serve", handsRR, null), // matches
    makeRecord(21, "球友B", "serve", handsRR, null), // different opponent category
    makeRecord(22, "球友A", "receive", handsRR, null), // switched server/mode
    makeRecord(23, "球友A", "serve", handsRL, null), // changed handedness
    makeRecord(24, "球友A", "serve", handsRR, { opponent: { bh: "longOx" } }), // changed rubber
  ]

  const specific = assessReviewTransferability(records, "serve", handsRR, serve, { opponentCategory: "球友A" })
  assert.equal(specific.usableCount, 1)
  assert.equal(specific.excludedCount, 4)
  assert.equal(specific.hasOpponentIdentity, true)
  const reasonSet = new Set(specific.excluded.flatMap(e => e.reasons))
  for (const expected of ["opponentChanged", "serverOrModeChanged", "handednessChanged", "rubberChanged"]) {
    assert.ok(reasonSet.has(expected), `missing transferability exclusion reason: ${expected}`)
  }

  const globalScope = assessReviewTransferability(records, "serve", handsRR, serve)
  assert.equal(globalScope.hasOpponentIdentity, false)
  assert.equal(globalScope.usableCount, 2) // both 球友A and 球友B share same setup when no opponent filter
  assert.match(globalScope.scopeNote, /可能来自不同对手/)
})

test("role separation along both serve (1-3) and receive (1-4) modes isolates mostCommon, highestCostIfUnprepared, and myRecommendation", () => {
  const serve = serveShot("hook", "sideUnder", "fh-short")
  const serveBall = simulateServe(serve, "me", handsRR)

  // No observations -> mostCommon must be null (never fabricated or copied from me's #1),
  // while primaryDirectionsToPrepare, highThreatVariations, and highestCostIfUnprepared are populated.
  const noObsPred = predictOpponentResponses(serveBall, handsRR, {
    mode: "serve",
    opening: serve,
    opponentHabits: [{ tech: "fhFlip", zone: "bh-long", note: "爱挑反手" }],
  })
  assert.equal(noObsPred.mostCommon, null)
  assert.match(noObsPred.noObservationNote, /还没有实战记录.*暂时看不出/)
  assert.ok(noObsPred.primaryDirectionsToPrepare.length >= 2)
  assert.ok(noObsPred.highestCostIfUnprepared.length >= 2)
  assert.equal(noObsPred.evidenceLayers.manualFilter.mode, "all")
  assert.equal(noObsPred.evidenceLayers.personalHabits.provided, true)
  assert.equal(noObsPred.evidenceLayers.actualObservations.hasData, false)
  assert.equal(noObsPred.boundary, PUBLIC_VS_OPPONENT_BOUNDARY)

  // Regression: highestCostIfUnprepared & highThreatVariations use positioning.moveDist, Chinese strokeEffort, and lineQuality.geometry
  const validEfforts = new Set(["发力", "借力", "控制"])
  const validLineTypes = new Set(["crosscourt", "downTheLine", "toMiddle"])
  const validLineLabels = new Set(["斜线", "直线", "中路"])
  for (const entry of noObsPred.highestCostIfUnprepared) {
    assert.ok(validEfforts.has(entry.effort), `expected Chinese effort enum, got ${entry.effort}`)
    assert.ok(Number.isFinite(entry.myBestMoveDistM) && entry.myBestMoveDistM >= 0, `expected finite moveDist on ${entry.tech}, got ${entry.myBestMoveDistM}`)
    assert.ok(validLineTypes.has(entry.lineType), `expected resolved geometry type on ${entry.tech}, got ${entry.lineType}`)
    assert.ok(validLineLabels.has(entry.lineLabel), `expected resolved geometry label on ${entry.tech}, got ${entry.lineLabel}`)
    assert.ok(entry.costReason.includes(`（${entry.lineLabel}）`), `costReason should include lineLabel: ${entry.costReason}`)
  }
  assert.ok(noObsPred.highestCostIfUnprepared.some(e => e.myBestMoveDistM > 0.05), "real replies must require non-zero body repositioning")
  const activeCostEntries = noObsPred.highestCostIfUnprepared.filter(e => e.effort === "发力")
  assert.ok(activeCostEntries.length >= 1, "hook sideUnder fh-short has active attack options (e.g. fhFlip/banana)")
  assert.ok(activeCostEntries.some(e => e.drivers.some(d => d.includes("发力"))), "active options should surface 发力 driver in explanation")
  assert.ok(
    noObsPred.highThreatVariations.some(v => v.effort === "发力"),
    "highThreatVariations must include Chinese '发力' threats",
  )

  // Same-hand (RR) vs opposite-hand (RL) 3D line geometry on the same hook sideUnder fh-short serve:
  // Opponent FH push/chop-push to my bh-long is down-the-line in RR (-x -> -x), but crosscourt in RL (+x -> -x).
  const serveBallRL = simulateServe(serve, "me", handsRL)
  const noObsPredRL = predictOpponentResponses(serveBallRL, handsRL, { mode: "serve", opening: serve })
  const fhToMyBhRR = noObsPred.highestCostIfUnprepared.find(e => e.tech.startsWith("fh") && e.zone === "bh-long")
  const fhToMyBhRL = noObsPredRL.highestCostIfUnprepared.find(e => e.tech.startsWith("fh") && e.zone === "bh-long")
  assert.ok(fhToMyBhRR && fhToMyBhRL)
  assert.equal(fhToMyBhRR.lineType, "downTheLine")
  assert.equal(fhToMyBhRR.lineLabel, "直线")
  assert.equal(fhToMyBhRL.lineType, "crosscourt")
  assert.equal(fhToMyBhRL.lineLabel, "斜线")
  const toMyFhRR = noObsPred.highestCostIfUnprepared.find(e => e.zone === "fh-long")
  const toMidShortRL = noObsPredRL.highestCostIfUnprepared.find(e => e.zone === "mid-short")
  assert.ok(toMyFhRR && toMidShortRL)
  assert.equal(toMyFhRR.lineType, "crosscourt")
  assert.equal(toMyFhRR.lineLabel, "斜线")
  assert.equal(toMidShortRL.lineType, "toMiddle")
  assert.equal(toMidShortRL.lineLabel, "中路")
  assert.ok(
    toMyFhRR.myBestMoveDistM > fhToMyBhRR.myBestMoveDistM + 0.20,
    `after BH-corner serve, reply to open fh-long (${toMyFhRR.myBestMoveDistM} m) must require more movement than reply to bh-long (${fhToMyBhRR.myBestMoveDistM} m)`,
  )
  assert.ok(toMidShortRL.myBestMoveDistM > 0, `stepping in to mid-short requires positive movement (${toMidShortRL.myBestMoveDistM} m)`)

  // Check serve mode board-by-board (1: me serve, 2: opponent receive, 3: me 3rd board)
  const b1 = analyzeBoardRole("serve", 0, null, handsRR)
  const b2 = analyzeBoardRole("serve", 1, serveBall, handsRR, { opening: serve })
  assert.equal(b1.actor, "me")
  assert.equal(b2.actor, "opponent")
  assert.ok(b2.opponentPrediction)
  assert.equal(b2.myRecommendation, null)

  const oppReply = b2.opponentPrediction.feasibleOptions[0]
  const oppBall = simulateReturn(serveBall, oppReply, "opponent", handsRR)
  const b3 = analyzeBoardRole("serve", 2, oppBall, handsRR, { previousShot: serveBall })
  assert.equal(b3.actor, "me")
  assert.ok(b3.myRecommendation?.options.length > 0)
  assert.equal(b3.opponentPrediction, null)

  // Check receive mode board-by-board (1: opp serve, 2: me receive, 3: opp 3rd, 4: me 4th) with opposite hands (RL)
  const oppServe = serveShot("pendulum", "sideUnder", "mid-short")
  const oppServeBall = simulateServe(oppServe, "opponent", handsRL)
  const r2 = analyzeBoardRole("receive", 1, oppServeBall, handsRL, { opening: oppServe })
  assert.equal(r2.actor, "me")
  assert.ok(r2.myRecommendation?.options.length > 0)
  const myReceive = r2.myRecommendation.options[0]
  const myReceiveBall = simulateReturn(oppServeBall, myReceive, "me", handsRL)
  const r3 = analyzeBoardRole("receive", 2, myReceiveBall, handsRL, { previousShot: oppServeBall, myPreviousShot: myReceiveBall })
  assert.equal(r3.actor, "opponent")
  assert.ok(r3.opponentPrediction?.highestCostIfUnprepared.length > 0)
  assert.ok(r3.opponentPrediction.highestCostIfUnprepared.every(e => Number.isFinite(e.myBestMoveDistM) && validLineLabels.has(e.lineLabel)))
  const oppThird = r3.opponentPrediction.feasibleOptions[0]
  const oppThirdBall = simulateReturn(myReceiveBall, oppThird, "opponent", handsRL)
  const r4 = analyzeBoardRole("receive", 3, oppThirdBall, handsRL, { previousShot: myReceiveBall })
  assert.equal(r4.actor, "me")
  assert.ok(r4.myRecommendation?.options.length > 0)

  // Verify workbench helper getBoardRoleAnalysis (including receive mode board 3 myPreviousShot = board 2)
  const draft = goTo(updateServe(createDraft("serve", "right", "right"), serve), 1)
  const wbRole = getBoardRoleAnalysis(draft, 1)
  assert.equal(wbRole.actor, "opponent")
  assert.equal(wbRole.opponentPrediction.mostCommon, null)

  let rcvDraft = goTo(updateServe(createDraft("receive", "right", "left"), oppServe), 1)
  rcvDraft = goTo(chooseStroke(rcvDraft, 1, myReceive), 2)
  const wbRcvB3 = getBoardRoleAnalysis(rcvDraft, 2)
  assert.equal(wbRcvB3.actor, "opponent")
  assert.deepEqual(
    wbRcvB3.opponentPrediction.highestCostIfUnprepared.map(e => ({ tech: e.tech, move: e.myBestMoveDistM, tier: e.costTier })),
    r3.opponentPrediction.highestCostIfUnprepared.map(e => ({ tech: e.tech, move: e.myBestMoveDistM, tier: e.costTier })),
  )
})

test("2x2 continuous rollout generates valid multi-branch preparation trees compatible with notes, sharing, and reviews", () => {
  for (const [mode, hands, serve] of [
    ["serve", handsRR, serveShot("hook", "sideUnder", "fh-short")],
    ["receive", handsRL, serveShot("pendulum", "sideUnder", "mid-short")],
  ]) {
    const rollout = buildTwoByTwoRollout(mode, serve, hands)
    assert.equal(rollout.valid, true, `${mode} rollout should be valid`)
    assert.equal(rollout.isSingleMatchForecast, false)
    assert.match(rollout.disclaimer, /备战分支/)
    assert.equal(rollout.branchCountBoard2, 2, `${mode} should have 2 distinct board-2 responses`)
    assert.ok(rollout.totalRoutes >= 3, `${mode} should produce multi-branch routes (got ${rollout.totalRoutes})`)
    assert.ok(rollout.branches.every(b => b.children.length >= 1))

    // 1) validateSteps & routineRoutes compatibility
    const checked = validateSteps(mode, rollout.routineSteps)
    assert.ok(checked, `${mode} rollout routineSteps must pass validateSteps`)
    const allRoutes = routineRoutes(checked)
    assert.equal(allRoutes.length, rollout.totalRoutes)

    // 2) Workbench draft & multi-route checkRoutes compatibility
    const routineObj = {
      mode,
      ...hands,
      title: `2x2 备战分支 (${mode})`,
      status: "practice",
      category: "测试对手",
      note: "包含双方两路合理回应的赛前预案",
      steps: checked,
    }
    const draft = fromRoutine(routineObj)
    const routeChecks = checkRoutes(draft)
    assert.equal(routeChecks.length, rollout.totalRoutes)
    assert.ok(routeChecks.every(rc => rc.complete), `${mode} all routes must be complete in workbench`)
    assert.deepEqual(routineRoutes(buildRoutineSteps(draft)), allRoutes)

    // 3) Single-routine sharing (v2 with notes) round-trip
    const imported = importRoutine(exportRoutine(routineObj, true))
    assert.deepEqual(routineRoutes(imported.steps), allRoutes)
    assert.equal(imported.note, routineObj.note)

    // 4) Full library backup (v7) with round review attached round-trip
    const review = validateRoundReview({
      id: uuid(mode === "serve" ? 50 : 51),
      recordedAt: 500,
      summary: "2x2 路线实战复盘",
      entries: [{ kind: "receive", board: 2, tech: allRoutes[0][1].tech, zone: allRoutes[0][1].zone, count: 2 }],
      rally: {
        mode,
        ...hands,
        route: 0,
        plan: allRoutes[0],
        shots: [{ point: { lateral: 0.4, depth: 0.3 } }],
      },
    })
    assert.ok(review)
    const lib = importRoutineLibrary(exportRoutineLibrary([{ ...routineObj, reviews: [review] }]))
    assert.equal(lib.length, 1)
    assert.deepEqual(routineRoutes(lib[0].steps), allRoutes)
    assert.equal(lib[0].reviews.length, 1)
    assert.equal(lib[0].reviews[0].summary, "2x2 路线实战复盘")
  }
})

test("observations distinguish first zone from second bounce and check both supplied fields", () => {
  const serve = serveShot("hook", "sideTop", "bh-short", "medium", -1, { lateral: -.72, depth: .22 })
  const check = shot => resolveObservedServeAttribution({ ...handsRR, plan: [serve], shots: [shot] })
  assert.equal(check({bounce: "side"}).status, "matchedActual")
  assert.equal(check({bounce: "end"}).status, "excludedBounceConflict")
  assert.equal(check({point: serve.point, bounce: "short"}).status, "excludedBounceConflict")
  assert.equal(check({point: serve.point, bounce: "side"}).status, "matchedActual")
})

test("漏防分级假设读对旋转，磕和普通挡的误读风险单独列出并与线路说明同步", () => {
  for (const hand of ["left", "right"]) {
    const hands = { hand, myHand: hand, rubbers: { opponent: { bh: "longOx" } } }
    const first = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"), "me", hands)
    const p = predictOpponentResponses(first, hands)
    assert.equal(p.mostCommon, null)
    for (const tech of ["bhKnock", "bhBlock"]) {
      const opt = p.feasibleOptions.find(o => o.tech === tech)
      const check = p.spinChecks.find(c => c.tech === tech && c.zone === opt.zone)
      const cost = p.highestCostIfUnprepared.find(c => c.tech === tech && c.zone === opt.zone)
      const result = simulateReturn(first, opt, "opponent", hands)
      assert.equal(check.received, spinDescription(result))
      assert.equal(check.kind, tech === "bhKnock" ? "underLift" : "overLift")
      assert.ok(cost.costReason.includes(check.advice))
      assert.ok(explainShotChoice(first, opt, result, hands).why.includes(check.advice))
    }
    const restricted = predictOpponentResponses(first, hands, { preferences: ["block"] })
    assert.ok(restricted.spinChecks.length)
    assert.ok(restricted.spinChecks.every(c => c.tech !== "bhKnock"))
    assert.equal(restricted.mostCommon, null)
  }
})
