import test from "node:test"
import assert from "node:assert/strict"
import { SERVES, serveShot } from "./catalog.mjs"
import { simulateServe, simulateReturn, verticalSpin } from "./physics.mjs"
import {
  RECOMMENDATION_PROVENANCE,
  classifyOpportunity,
  evaluateUnderspinLoopFit,
  optionsFor,
} from "./tactics.mjs"
import {
  chooseStroke,
  createDraft,
  getAnalysis,
  getShotExplanation,
  moveLanding,
  updateServe,
} from "../../app/rally/rally-domain.mjs"

const handsRR = { myHand: "right", hand: "right" }

test("fixed upstream candidate set is preserved across feasibleOnly, match, and training modes with provisional provenance", () => {
  assert.equal(RECOMMENDATION_PROVENANCE.calibrationStatus, "provisionalUnvalidated")

  const ballE = simulateServe({ ...serveShot("plain", "dead", "fh-short", "medium", -1), point: { lateral: 0.60, depth: 0.450 } }, "me", handsRR)
  const feas = optionsFor(ballE, handsRR, [], { mode: "feasibleOnly" })
  const match = optionsFor(ballE, handsRR, [], { mode: "match" })
  const train = optionsFor(ballE, handsRR, [], { mode: "training" })

  // Exact same upstream candidate set (never injects or drops candidates)
  const ids = list => [...new Set(list.map(o => o.tech))].sort()
  assert.deepEqual(ids(feas), ids(match))
  assert.deepEqual(ids(match), ids(train))

  // feasibleOnly assigns no priority; match keeps repeatable close-table fhFlatPush first;
  // training surfaces developmental cross-table banana with explicit trainingNote.
  assert.ok(feas.every(o => !o.priority))
  assert.equal(match[0].tech, "fhFlatPush")
  assert.equal(match[0].recommendationStatus, "preferred")
  assert.equal(match[0].priority, true)
  const trainBanana = train.find(o => o.tech === "banana")
  assert.ok(trainBanana?.trainingNote)
  assert.ok(train.indexOf(trainBanana) < match.indexOf(match.find(o => o.tech === "banana")))

  // Structured 4-part advice is present and tagged as provisional.
  assert.ok(match[0].structuredAdvice.whenAndWhat)
  assert.ok(match[0].structuredAdvice.where)
  assert.ok(match[0].structuredAdvice.why)
  for (const option of match) assert.doesNotMatch(option.structuredAdvice.summary, /[。，]{2}|[。）]，。/)
  assert.ok(match[0].structuredAdvice.nextBoardWatch)
  assert.ok(match[0].structuredAdvice.provisionalNote.includes("暂定"))
})

test("Case I: eliminates the 17 cm single-apex cliff across 0.750..0.770 (including 0.758/0.759 and 0.760/0.762)", () => {
  const ballI1 = simulateServe(serveShot("pendulum", "side", "fh-short", "light", -1), "me", handsRR)
  const snapshots = []
  for (const d of [0.750, 0.755, 0.758, 0.759, 0.760, 0.762, 0.765, 0.770]) {
    const b = simulateReturn(ballI1, { tech: "fhPushControl", zone: "mid-long", point: { lateral: 0, depth: d } }, "opponent", handsRR)
    const opts = optionsFor(b, handsRR, [], { previousOrigin: ballI1.origin, previousShot: ballI1 })
    const fhRush = opts.find(o => o.tech === "fhRushUnder")
    assert.ok(fhRush)
    snapshots.push({
      d,
      apexCm: b.apex.height * 100,
      topTech: opts[0].tech,
      fhRushRank: opts.indexOf(fhRush) + 1,
      fhRushCond: fhRush.conditional,
      adv: fhRush.loopFit.forwardAdvantage,
    })
  }
  // Verify the scan actually crosses the old 17.0 cm boundary!
  assert.ok(snapshots[0].apexCm < 17.0 && snapshots.at(-1).apexCm > 17.0)
  // Smooth continuity: ZERO sudden rank cliff or condition jump across 0.758 -> 0.759 -> 0.760 -> 0.762!
  for (let i = 1; i < snapshots.length; i++) {
    assert.equal(snapshots[i].topTech, snapshots[i - 1].topTech, `topTech jumped at d=${snapshots[i].d}`)
    assert.equal(snapshots[i].fhRushRank, snapshots[i - 1].fhRushRank, `fhRushRank jumped at d=${snapshots[i].d}`)
    assert.equal(snapshots[i].fhRushCond, snapshots[i - 1].fhRushCond, `fhRushCond jumped at d=${snapshots[i].d}`)
    assert.ok(Math.abs(snapshots[i].adv - snapshots[i - 1].adv) < 0.03, "forwardAdvantage evolves smoothly")
  }
})

test("Case J: off-table backspin presets naturally differentiate light, medium, and heavy without 100% HighUnder lock-in", () => {
  let rushFirst = 0, highFirst = 0, tiedPairs = 0
  let lightRushOrTied = 0, heavyHigh = 0
  for (const [family, { spins }] of Object.entries(SERVES)) {
    for (const spin of spins) {
      for (const strength of (spin === "dead" ? ["medium"] : ["light", "medium", "heavy"])) {
        for (const zone of ["bh-long", "mid-long", "fh-long"]) {
          const b = simulateServe(serveShot(family, spin, zone, strength, -1), "me", handsRR)
          if (!b?.valid || b.short || verticalSpin(b) !== "under") continue
          const opts = optionsFor(b, handsRR)
          for (const side of ["fh", "bh"]) {
            const hi = opts.find(o => o.tech === side + "HighUnder")
            const ru = opts.find(o => o.tech === side + "RushUnder")
            if (!hi || !ru) continue
            if (ru.loopFit.pairPreference === "tied") {
              tiedPairs++
              if (strength === "light") lightRushOrTied++
            } else if (opts.indexOf(ru) < opts.indexOf(hi)) {
              rushFirst++
              if (strength === "light") lightRushOrTied++
            } else {
              highFirst++
              if (strength === "heavy") heavyHigh++
            }
          }
        }
      }
    }
  }
  assert.ok(rushFirst > 0, "clean light backspin surfaces forward rush")
  assert.ok(tiedPairs > 0, "transition band produces genuine ties rather than arbitrary single winners")
  assert.ok(highFirst > 0 && heavyHigh > 0, "heavy low backspin retains spinny/high-arc preference")
  assert.ok(lightRushOrTied > 0)
})

test("counterexamples: jammed elbow (追身), strong sidespin weak backspin (强侧弱下), heavy-high (重下偏高), and weak-jammed (弱下快顶)", () => {
  // 1. 追身 (Case G+ center stance): full loops become conditional 轻挂, compact controls lead.
  const ballGp = simulateServe(serveShot("reverse", "sideUnder", "mid-long", "medium", 0.50), "me", handsRR)
  const gCenter = optionsFor(ballGp, handsRR, [], { playerContext: { stance: "center" } })
  assert.equal(gCenter[0].tech, "bhPushControl")
  const fhLoopCenter = gCenter.find(o => o.tech === "fhHighUnder")
  assert.equal(fhLoopCenter.conditional, true)
  assert.equal(fhLoopCenter.loopFit.executionStyle, "轻挂")

  // 2. 强侧弱下: strong sidespin prevents treating weak backspin as an unconditional easy rush.
  const sswu = evaluateUnderspinLoopFit({ top: -95, side: 245, pace: 4.0 }, "bhRushUnder", {
    contactState: { centerHeight: 0.165, bottomHeight: 0.145, verticalPhase: "falling" },
  })
  assert.equal(sswu.pairPreference, "high")
  assert.ok(sswu.forwardConditions.some(c => c.includes("侧旋")))

  // 3. 重下偏高: heavy backspin at high contact (17.5 cm) with clean space ties forward rush & spinny loop.
  const heavyHigh = evaluateUnderspinLoopFit({ top: -230, side: 30, pace: 4.0 }, "bhRushUnder", {
    contactState: { centerHeight: 0.175, bottomHeight: 0.155, verticalPhase: "falling" },
  })
  assert.equal(heavyHigh.heavyHighCoequal, true)
  assert.equal(heavyHigh.pairPreference, "tied")
  assert.equal(heavyHigh.forwardConditions.length, 0)

  // 4. 弱下快顶: weak backspin coming fast/cramped flags jammedOrCrowded and favors compact light brush.
  const weakJammed = evaluateUnderspinLoopFit({ top: -85, side: 20, pace: 6.0 }, "bhRushUnder", {
    contactState: { centerHeight: 0.165, bottomHeight: 0.145, verticalPhase: "rising" },
    positioning: { reachStatus: "conditional", frontSpaceStatus: "cramped", bodyRelativeSide: { zone: "jammedElbow" } },
  })
  assert.equal(weakJammed.jammedOrCrowded, true)
  assert.equal(weakJammed.pairPreference, "high")
  assert.ok(weakJammed.forwardConditions.some(c => c.includes("轻挂")))

  // 5. Opportunity classification separates openUp, pressure, and finish.
  const finishOpp = classifyOpportunity({ top: 30, side: 20, pace: 3.5 }, "fhHit", {
    contactState: { centerHeight: 0.24 },
    positioning: { reachStatus: "reachable", frontSpaceStatus: "ample" },
  })
  const openOpp = classifyOpportunity({ top: -200, side: 40, pace: 4.0 }, "bhHighUnder", {
    contactState: { centerHeight: 0.14 },
  })
  const pressureOpp = classifyOpportunity({ top: -80, side: 20, pace: 3.8 }, "bhRushUnder", {
    contactState: { centerHeight: 0.16 },
    positioning: { reachStatus: "reachable", frontSpaceStatus: "ample" },
  })
  assert.equal(finishOpp.type, "finish")
  assert.equal(openOpp.type, "openUp")
  assert.equal(pressureOpp.type, "pressure")
})

test("manual target change synchronizes shot explanation (where, why, nextBoardWatch) using the same engine", () => {
  let draft = updateServe(createDraft("serve"), serveShot("plain", "under", "bh-long"))
  draft = chooseStroke(draft, 1, "bhHighUnder", "bh-long")
  const expLong = getShotExplanation(draft, 1, getAnalysis(draft))
  assert.ok(expLong.where.includes("反手长"))
  assert.ok(expLong.summary.includes("反手长"))

  // Manually move target on receiver 'me' half to shallow fh-short (u=0.75 -> depth=0.25, v=0.85 -> fh)
  const moved = moveLanding(draft, 1, 0.75, 0.85)
  const expMoved = getShotExplanation(moved, 1, getAnalysis(moved))
  assert.ok(expMoved.where.includes("正手短"))
  assert.ok(expMoved.summary.includes("正手短"))
  assert.ok(expMoved.why.includes("首落点浅"))
  assert.notEqual(expLong.where, expMoved.where)
})

test("P1-1 & P2-1: transitive Case I ordering, real second-bounce card advice, pivot pair, Case F sidespin warning, and Case H smoothing", () => {
  // 1. Case I (d=0.758): bhRushUnder must NOT be trapped behind fhTouch; cards carry real second-bounce text
  const sI = simulateServe(serveShot("pendulum", "side", "fh-short", "light", -1), "me", handsRR)
  const rI = simulateReturn(sI, { tech: "fhPushControl", zone: "mid-long", point: { lateral: 0, depth: .758 } }, "opponent", handsRR)
  const optsI = optionsFor(rI, handsRR, [], { previousOrigin: sI.origin, previousShot: sI })
  const bhRushIdx = optsI.findIndex(o => o.tech === "bhRushUnder")
  const fhPushIdx = optsI.findIndex(o => o.tech === "fhPushControl")
  const fhTouchIdx = optsI.findIndex(o => o.tech === "fhTouch")
  assert.ok(bhRushIdx >= 0 && bhRushIdx <= 3, `bhRushUnder should sit in top 4 loops (got #${bhRushIdx})`)
  assert.ok(bhRushIdx < fhPushIdx && bhRushIdx < fhTouchIdx, "bhRushUnder must rank ahead of pushes/touch on long underspin")
  assert.ok(optsI[0].structuredAdvice.where.includes("二跳"), `card advice must include real second-bounce text, got: ${optsI[0].structuredAdvice.where}`)
  for (const opt of optsI) {
    assert.ok(!/（([^（）]+)）（\1）/.test(opt.structuredAdvice.whenAndWhat), `no duplicated style suffix in ${opt.structuredAdvice.whenAndWhat}`)
  }
  assert.ok(optsI.some(o => o.tech === "pivotHigh") && optsI.some(o => o.tech === "pivotRush"), "both pivotHigh and pivotRush are evaluated smoothly")

  // 2. Non-top tied loop pairs retain tied=true (fixes _loopTiedWith destructuring bug on Case I's BH pair)
  const tiedItems = optsI.filter(o => o.tied)
  assert.ok(tiedItems.length >= 2 && tiedItems.some(o => o.tech === "bhHighUnder") && tiedItems.some(o => o.tech === "bhRushUnder"), "non-top tied loop pairs preserve tied=true metadata")

  // 3. Case F (strong sidespin-topspin half-long): fhFlatPush warns about sidespin compensation
  const sF = simulateServe({ ...serveShot("reverse", "sideTop", "fh-short", "medium", -1), point: { lateral: .60, depth: .370 } }, "me", handsRR)
  const optsF = optionsFor(sF, handsRR)
  const flatF = optsF.find(o => o.tech === "fhFlatPush")
  assert.ok(flatF && flatF.conditional, "Case F fhFlatPush is conditional under strong combined sidespin+topspin")
  assert.ok(flatF.structuredAdvice.why.includes("侧旋"), "Case F fhFlatPush explains sidespin compensation")

  // 4. Case H default unknown readiness: fhDrive does not claim unconditional priority while fhBlock/fhCounter are undetermined
  const sH = simulateServe({ ...serveShot("pendulum", "sideUnder", "fh-short", "medium", -1), pace: "slow" }, "me", handsRR)
  const rH = simulateReturn(sH, { tech: "fhFlip", zone: "fh-long" }, "opponent", handsRR)
  const optsH = optionsFor(rH, handsRR, [], { previousOrigin: sH.origin, previousShot: sH })
  const driveH = optsH.find(o => o.tech === "fhDrive")
  assert.ok(driveH && driveH.conditional && !driveH.priority, "Case H default fhDrive is smoothed to conditional")
})

test("出台弱旋有完整出手空间时，抢早控短不能只靠目录顺序挤掉上手", async () => {
  const { simulateServe, simulateReturn } = await import("./physics.mjs")
  const { serveShot } = await import("./catalog.mjs")
  const { optionsFor, boardOptions } = await import("./tactics.mjs")
  for (const side of ["right", "left"]) {
    const hands = { myHand: side, hand: side }
    const serve = simulateServe(serveShot("plain", "dead", "fh-short"), "me", hands)
    const touch = simulateReturn(serve, {
      tech: "fhBlock", zone: "mid-long", point: { lateral: .18, depth: .65 },
    }, "opponent", hands)
    assert.ok(touch.valid && !touch.short)
    const context = { previousShot: serve, previousOrigin: serve.origin }
    const feasible = optionsFor(touch, hands, [], { ...context, mode: "feasibleOnly" })
    const match = boardOptions(touch, hands, [], context)
    assert.deepEqual(match.map(x => x.tech).sort(), feasible.map(x => x.tech).sort())
    assert.ok(match.some(o => o.tech === "fhTouch" && o.contactRegime === "inTable"))
    const loop = match.find(o => o.tech === "fhLoopTop")
    assert.ok(loop && !loop.conditional && loop.contactRegime === "offTable")
    assert.ok(match.slice(0, 3).includes(loop))
    const rushing = optionsFor(touch, hands, [], { ...context, playerContext: { readiness: "rushing" } })
    assert.ok(rushing.every(o => !o.priority || (!o.conditional && o.positioning.reachStatus === "reachable")))
  }
})

test("碰到中路的慢长球在台边也能起板，四组手别均按实际净空和身前空间判断", () => {
  for (const myHand of ["right", "left"]) for (const hand of ["right", "left"]) {
    const hands = { myHand, hand }
    const same = hand === myHand
    const s = simulateServe(serveShot("plain", "dead", "fh-short", "medium", -1), "me", hands)
    for (const depth of [.62, .65, .69]) {
      const step = { tech: "fhBlock", zone: "mid-long", point: { lateral: same ? .18 : -.18, depth } }
      const b = simulateReturn(s, step, "opponent", hands)
      assert.ok(b.valid && !b.short)
      const opts = optionsFor(b, hands, [], { previousShot: s, previousOrigin: s.origin })
      const open = opts.find(o => o.tech === (same ? "fhLoopTop" : "bhLoopTop"))
      assert.ok(open && !open.conditional)
      assert.equal(open.clearanceStatus, "clear")
      assert.equal(open.contactState.overTableBody, false)
      assert.equal(open.positioning.frontSpaceStatus, "ample")
      if (!same && depth === .65) assert.equal(open.contactRegime, "edge")
      assert.ok(opts.indexOf(open) < 3, [myHand, hand, depth, open.contactRegime].join("/"))
    }
  }
})

test("两个起板窗口都可用时并列不与唯一首选混用，分隔的同侧配对也保留双方标识", () => {
  for (const hand of ["right", "left"]) {
    const hands = { hand, myHand: hand }
    for (const [family, spin, zone, strength, pace, side] of [
      ["plain", "under", "fh-long", "heavy", "slow", "fh"],
      ["pendulum", "sideUnder", "mid-long", "light", "fast", "bh"],
    ]) {
      const ball = simulateServe(serveShot(family, spin, zone, strength, -1, undefined, pace), "opponent", hands)
      const opts = optionsFor(ball, hands)
      const pair = opts.filter(o => [side + "HighUnder", side + "RushUnder"].includes(o.tech))
      assert.equal(pair.length, 2)
      assert.notEqual(pair[0].contactTime, pair[1].contactTime)
      assert.ok(pair.every(o => o.tied && !o.priority && !o.conditional))
      assert.ok(pair[0].lineQuality.margins.netClearanceM >= pair[1].lineQuality.margins.netClearanceM)
      assert.ok(opts.every(o => !(o.priority && o.tied)))
    }
  }
})
