import test from "node:test"
import assert from "node:assert/strict"
import { serveShot } from "./catalog.mjs"
import { COURT, simulateServe, simulateReturn, evaluateContactWindows, hasEarlyInTableWindow } from "./physics.mjs"
import { assessStroke, optionsFor } from "./tactics.mjs"
import { createDraft, updateServe, getAnalysis, getSuggestions, chooseStroke } from "../../app/rally/rally-domain.mjs"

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
