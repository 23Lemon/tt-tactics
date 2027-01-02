import assert from "node:assert/strict"
import test from "node:test"
import { forehand, openingKey, pointZone, servePositionName, serveShot, serveSpinName, shotActor, validateSteps } from "./catalog.mjs"
import { analyze, COURT, secondBounceDescription, serveOrigin, simulateReturn, simulateServe, targetPoint, verticalSpin } from "./physics.mjs"
import { assessStroke, comparePlacement, evaluateStrokePositioning, findIdeas, optionsFor, readIncoming } from "./tactics.mjs"

const rightHands = { myHand: "right", hand: "right" }
const screenshotServe = serveShot("hook", "sideUnder", "fh-short", "heavy", -.75, { lateral: .797, depth: .125 })
const incoming = simulateServe(screenshotServe, "me", rightHands)
const choices = (ball, hands = rightHands) => optionsFor(ball, hands).map(({ tech }) => tech)

test("a backhand-side long underspin can be pivoted with inverted forehand and pips on the backhand", () => {
  for (const hand of ["right", "left"]) for (const bh of ["longOx", "raw"]) {
    const players = { myHand: "right", hand, rubbers: { opponent: { bh } } }
    const ball = simulateServe(serveShot("plain", "under", "bh-long"), "me", players)
    const pivot = optionsFor(ball, players).find(({ tech }) => tech === "pivotHigh" || tech === "pivotRush")
    assert.ok(pivot?.conditional)
    assert.ok(simulateReturn(ball, pivot, "opponent", players)?.valid)
    const nonInverted = { ...players, rubbers: { opponent: { fh: "longOx", bh } } }
    assert.ok(!choices(ball, nonInverted).some(tech => tech.startsWith("pivot")))
  }
})

test("lateral deviation is described in the receiver's handed coordinates", () => {
  const result = { status: "in", receiver: "me", target: [0, -1, .02], landing: [.2, -1, .02] }
  assert.equal(comparePlacement(result, "mid-long", rightHands), "偏向接球方正手侧")
  assert.equal(comparePlacement(result, "mid-long", { ...rightHands, myHand: "left" }), "偏向接球方反手侧")
  assert.equal(comparePlacement({ ...result, receiver: "opponent" }, "mid-long", rightHands), "偏向接球方反手侧")
})

test("a forehand touch can land short and exit sideways while retaining backspin", () => {
  const touch = { tech: "fhTouch", zone: "fh-short", point: { lateral: .629, depth: .287 } }
  const result = simulateReturn(incoming, touch, "opponent", rightHands)
  assert.equal(result.zone, "fh-short")
  assert.equal(result.short, false)
  assert.equal(secondBounceDescription(result), "二跳出台 · 侧边")
  assert.equal(verticalSpin(result), "under")
  assert.ok(Math.abs(result.side) >= 50)
  const found = new Set(choices(result))
  // Side-exiting backspin offers off-side loops AND early on-table returns while the ball is still over the table (~209 ms).
  assert.ok(found.has("fhHighUnder") && found.has("fhRushUnder"))
  assert.ok(found.has("fhTouch") && found.has("fhPushControl") && found.has("fhPush"))
  const opts = optionsFor(result, rightHands)
  assert.equal(opts.find(o => o.tech === "fhTouch").contactRegime, "inTable")
  const next = opts.find(o => o.tech === "fhHighUnder")
  assert.ok(validateSteps("serve", [screenshotServe, touch, next]))
  const reply = simulateReturn(result, next, "me", rightHands)
  assert.ok(reply.valid)
  assert.ok(Math.abs(reply.points[0].p[0]) > COURT.halfWidth)
  assert.ok(Math.abs(reply.points[0].p[1]) < COURT.halfLength)
})

test("side-exiting backspin leads to a lift while an endline exit keeps its own label", () => {
  const side = simulateReturn(incoming, {
    tech: "fhPushControl", zone: "fh-short", point: { lateral: .94, depth: .40 },
  }, "opponent", rightHands)
  const end = simulateReturn(incoming, { tech: "fhPushControl", zone: "fh-long" }, "opponent", rightHands)
  assert.equal(side.zone, "fh-short")
  assert.equal(secondBounceDescription(side), "二跳出台 · 侧边")
  assert.equal(verticalSpin(side), "under")
  const sideOpts = optionsFor(side, rightHands)
  const sideSet = new Set(sideOpts.map(o => o.tech))
  // The centre leaves the sideline early. A compact push can still use
  // the edge window. A full loop needs the space off the table.
  assert.ok(sideSet.has("fhHighUnder") && sideSet.has("fhRushUnder"))
  assert.ok(!sideSet.has("fhTouch") && !sideSet.has("fhFlip") && !sideSet.has("banana"))
  for (const option of sideOpts) {
    assert.ok(option.contactTime > side.exit.t && Math.abs(option.contactState.p[0]) > COURT.halfWidth)
    assert.ok(["offTable", "edge"].includes(option.contactRegime))
    if (option.tech.endsWith("Under")) assert.equal(option.contactRegime, "offTable")
    const at = assessStroke(side, option.tech, rightHands, undefined, { contactTime: option.contactTime })
    assert.equal(at.contactRegime, option.contactRegime)
    assert.equal(at.positioning.reachStatus, option.positioning.reachStatus)
    assert.equal(option.priority, false)
  }
  assert.equal(secondBounceDescription(end), "二跳出台 · 底线")
  assert.equal(verticalSpin(end), "under")
  assert.ok(choices(end).includes("fhPushControl"))
})

test("a forehand touch whose second bounce stays on the table offers in-table forehand choices", () => {
  const serve = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", rightHands)
  const result = simulateReturn(serve, { tech: "fhTouch", zone: "fh-short" }, "opponent", rightHands)
  assert.equal(secondBounceDescription(result), "二跳台内")
  assert.equal(verticalSpin(result), "under")
  assert.equal(choices(result)[0], "fhTouch")
  assert.ok(choices(result).includes("fhTouch"))
  assert.ok(choices(result).includes("fhPush"))
  assert.ok(choices(result).every(tech => !/Under|Counter|Loop/.test(tech)))
})

test("actual arc and pressure change the preferred topspin response", () => {
  const longUnder = simulateServe(serveShot("plain", "under", "fh-long"), "me", rightHands)
  const replies = (tech, zone) => {
    const result = simulateReturn(longUnder, { tech, zone }, "opponent", rightHands)
    assert.ok(result.valid && !result.short)
    assert.equal(verticalSpin(result), "top")
    return optionsFor(result, rightHands)
  }
  const high = replies("fhHighUnder", "fh-long")
  assert.ok(high.find(o => o.tech === "fhCounter")?.facts.incoming.highArc)
  assert.equal(high.find(o => o.tech === "fhCounter").positioning.frontSpaceStatus, "tight")
  assert.ok(["fhCounter", "fhBlock", "fhDrive"].includes(high[0].tech) && !high[0].conditional)
  // Same incoming action, more room in front: countering becomes a
  // realistic first choice. A penetrating loop calls for a compact stroke.
  const roomy = replies("fhHighUnder", "fh-short")
  assert.equal(roomy.find(o => o.tech === "fhCounter").positioning.frontSpaceStatus, "ample")
  assert.equal(roomy[0].tech, "fhCounter")
  const fast = replies("fhRushUnder", "fh-long")
  assert.ok(["fhDrive", "fhBlock"].includes(fast[0].tech))
  const neutral = { valid: true, lane: "fh", short: false, top: 105, side: 0, pace: 5.2 }
  assert.equal(choices(neutral)[0], "fhLoopTop")
  // A technique name alone must not invent the height, speed or time of a ball.
  for (const tech of ["fhBlock", "fhRushUnder", "fhHighUnder"])
    assert.equal(choices({ ...neutral, tech })[0], "fhLoopTop")
  assert.equal(choices({ ...neutral, pace: 9 })[0], "fhBlock")
  assert.equal(choices({ ...neutral, top: 0, pace: 9 })[0], "fhBlock")
  assert.equal(choices({ ...neutral, top: 260, net: { clearance: .23 }, apex: { height: .3 } })[0], "fhCounter")
})

test("short backspin needs table techniques and cannot be looped through the tabletop", () => {
  const short = simulateServe(serveShot("plain", "under", "fh-short"), "me", rightHands)
  assert.ok(short.short)
  assert.equal(verticalSpin(short), "under")
  assert.equal(choices(short)[0], "fhTouch")
  assert.ok(!assessStroke(short, "fhHighUnder").allowed)
  assert.equal(simulateReturn(short, { tech: "fhHighUnder", zone: "fh-long" }, "opponent", rightHands).status, "unavailable")
  assert.ok(assessStroke(short, "banana").conditional)
})

test("manual choices apply the same spin, reach and effort restrictions", () => {
  const under = { valid: true, short: false, lane: "fh", top: -100, side: 180, pace: 4 }
  for (const tech of ["fhDrive", "fhCounter", "fhBlock", "fhLoopTop", "bhHighUnder"])
    assert.equal(assessStroke(under, tech).allowed, false, tech)
  assert.ok(assessStroke(under, "fhHighUnder").allowed)
  const middle = { ...under, lane: "mid" }
  assert.ok(choices(middle).slice(0, 2).some(x => x.startsWith("bh")))
  assert.ok(choices(middle).slice(0, 2).some(x => x.startsWith("fh")))
  const shortTop = { ...under, lane: "bh", short: true, top: 100 }
  assert.ok(assessStroke(shortTop, "bhTurnFlip").allowed)
  assert.ok(!choices(shortTop).includes("bhTurnFlip"))
  assert.ok(assessStroke(shortTop, "bhPushControl").conditional)
  assert.ok(assessStroke({ ...under, top: 240, pace: 8 }, "fhCounter").conditional)
  assert.equal(readIncoming({ ...under, top: 240, pace: 8 }).rushed, true)
})

const matchups = ["right", "left"].flatMap(myHand => ["right", "left"].map(hand => ({ myHand, hand })))

test("serve and receive routines stay valid through the third and fourth boards for all matchups", () => {
  const serve = serveShot("hook", "sideUnder", "fh-short")
  for (const mode of ["serve", "receive"]) {
    for (const hands of matchups) {
      const { steps } = findIdeas(mode, hands, serve, []).branches[0]
      assert.equal(steps.length, mode === "receive" ? 4 : 3)
      assert.ok(validateSteps(mode, steps))
      for (const [index, result] of analyze(mode, hands, steps).entries()) {
        assert.ok(result.valid)
        const receiver = shotActor(mode, index + 1)
        assert.equal(result.zone, pointZone({
          lateral: result.landing[0] * forehand(receiver, hands) / COURT.halfWidth,
          depth: Math.abs(result.landing[1]) / COURT.halfLength,
        }))
      }
    }
  }
})

test("the side stance includes the first quarter of the table width", () => {
  assert.equal(servePositionName(-1), "侧身位")
  assert.equal(servePositionName(-.50), "侧身位")
  assert.equal(servePositionName(-.49), "中间位")
})

test("stance, forehand targets, and sidespin follow the individual hitter or receiver", () => {
  const reference = serveShot("pendulum", "sideUnder", "fh-short")
  for (const hands of matchups) {
    for (const actor of ["me", "opponent"]) {
      const left = (actor === "me" ? hands.myHand : hands.hand) === "left"
      const near = actor === "me"
      const forehandRightOnScreen = near !== left
      assert.equal(serveSpinName(reference, actor, hands), left ? "右侧下旋" : "左侧下旋")
      assert.equal(serveSpinName({ ...reference, family: "hook" }, actor, hands), left ? "左侧下旋" : "右侧下旋")
      assert.equal(serveOrigin(reference, actor, hands)[0] < 0, forehandRightOnScreen)
      const target = targetPoint("fh-short", actor, hands, { lateral: .64, depth: .22 })
      assert.equal(target[0] > 0, forehandRightOnScreen)
      assert.equal(target[1] < 0, near)
    }
    const forehandBall = { valid: true, lane: "fh", short: false, top: 105, side: 0, pace: 5.2 }
    assert.equal(optionsFor(forehandBall, hands)[1].zone, hands.myHand === hands.hand ? "fh-long" : "bh-long")
    assert.equal(optionsFor({ ...forehandBall, lane: "bh" }, hands)[1].zone, hands.myHand === hands.hand ? "bh-long" : "fh-long")
  }
  assert.equal(openingKey("serve", { hand: "left" }, reference),
    openingKey("serve", { myHand: "right", hand: "left" }, reference))
  assert.notEqual(openingKey("serve", rightHands, reference),
    openingKey("serve", { myHand: "left", hand: "right" }, reference))
})

test("flipping both hands mirrors the serve and sidespin returns including fixed-paddle comparisons", () => {
  const steps = [
    serveShot("hook", "sideUnder", "mid-short", "medium", -.72, { lateral: -.15, depth: .32 }),
    { tech: "banana", zone: "mid-long" },
    { tech: "bhSideCut", zone: "mid-long" },
    { tech: "bhHighUnder", zone: "bh-long" },
  ]
  for (const mode of ["serve", "receive"]) {
    for (const hand of ["right", "left"]) {
      const right = { myHand: "right", hand }
      const left = { myHand: "left", hand: hand === "right" ? "left" : "right" }
      const route = steps.slice(0, mode === "serve" ? 3 : 4)
      for (const adjustment of ["read", "fixed"]) {
        const first = analyze(mode, right, route, adjustment, route.length - 1)
        const mirrored = analyze(mode, left, route, adjustment, route.length - 1)
        for (const [index, ball] of first.entries()) {
          assert.ok(ball?.valid || (adjustment === "fixed" && index === route.length - 1))
          const otherBall = mirrored[index]
          assert.equal(ball?.status, otherBall?.status)
          if (!ball?.landing) continue
          assert.equal(ball.zone, otherBall.zone)
          assert.equal(ball.exit?.edge, otherBall.exit?.edge)
          assert.ok(Math.abs(ball.landing[0] + otherBall.landing[0]) < 1e-3)
          assert.ok(Math.abs(ball.landing[1] - otherBall.landing[1]) < 1e-3)
          assert.ok(Math.abs(ball.side + otherBall.side) < .01)
          assert.ok(Math.abs(ball.top - otherBall.top) < .01)
        }
      }
    }
  }
})

test("backhand short pips can push a long float serve", () => {
  const hands = { ...rightHands, rubbers: { opponent: { bh: "short" } } }
  const serve = simulateServe(serveShot("plain", "dead", "bh-long"), "me", hands)
  const [first] = optionsFor(serve, hands)
  assert.equal(first.tech, "bhFlatPush")
  const reply = simulateReturn(serve, first, "opponent", hands)
  assert.ok(reply.valid && !reply.short)
  assert.equal(reply.zone, first.zone)

  const backspin = simulateServe(serveShot("plain", "under", "bh-long"), "me", hands)
  assert.ok(!optionsFor(backspin, hands).some(option => option.tech === "bhFlatPush"))
})

test("secondary-window positioning is reused per tech/window across placements without win._posCache or cross-context leakage", () => {
  const handPairs = [
    { myHand: "right", hand: "right" },
    { myHand: "left", hand: "left" },
    { myHand: "right", hand: "left" },
    { myHand: "left", hand: "right" },
  ]
  // A long carry can require forward help at the default soft-block
  // time. That prompts real checks at the earlier edge window.
  const serve = serveShot("topspin", "top", "mid-long", "medium", -1, undefined, "slow")

  for (const hands of handPairs) {
    const ball = simulateServe(serve, "me", hands)
    assert.ok(ball?.valid)

    const allOpts = optionsFor(ball, hands, [], { allPlacements: true })
    const secondaryByTech = new Map()
    for (const tech of ["fhSoftBlock", "bhSoftBlock"]) {
      const assessment = assessStroke(ball, tech, hands)
      assert.ok(assessment.allowed)
      for (const win of assessment.contactEval?.windows ?? []) {
        assert.equal(Object.hasOwn(win, "_posCache"), false, `${tech} window must not allocate _posCache`)
      }

      const secondaryRoutes = allOpts.filter(
        o => o.tech === tech && o.contactTime != null && o.defaultContactTime != null && Math.abs(o.contactTime - o.defaultContactTime) > 1e-6,
      )
      assert.ok(secondaryRoutes.length >= 2, `expected >=2 secondary-window routes for ${tech} (${hands.myHand}/${hands.hand})`)
      const distinctZones = new Set(secondaryRoutes.map(r => r.zone))
      assert.ok(distinctZones.size >= 2, `expected distinct zones for ${tech} secondary window`)

      // Group by secondary window contactTime: every route hitting the same (tech, win) must reuse the exact positioning object
      const byWinTime = new Map()
      for (const route of secondaryRoutes) {
        const key = route.contactTime.toFixed(4)
        if (!byWinTime.has(key)) byWinTime.set(key, [])
        byWinTime.get(key).push(route)
      }
      for (const [timeKey, routes] of byWinTime) {
        if (routes.length < 2) continue
        assert.equal(
          new Set(routes.map(r => r.positioning)).size,
          1,
          `expected single reused positioning object for ${tech}@${timeKey} across ${routes.length} zones`,
        )
        const matchingWin = assessment.contactEval.windows.find(w => Math.abs(w.t - routes[0].contactTime) < 1e-6)
        assert.ok(matchingWin, `expected matching contact window for ${tech}@${timeKey}`)
        assert.equal(Object.hasOwn(matchingWin, "_posCache"), false)
        const directPos = evaluateStrokePositioning(ball, tech, matchingWin, hands)
        assert.deepEqual(routes[0].positioning, directPos)
        secondaryByTech.set(tech, routes[0].positioning)
      }
    }
    // Different techniques in the same optionsFor call must not share positioning objects
    assert.notEqual(secondaryByTech.get("fhSoftBlock"), secondaryByTech.get("bhSoftBlock"))

    // Different playerContext on the same ball must not leak cached secondary-window positioning across contexts
    const ctxPre = { stance: "bhCorner", readiness: "prePositioned" }
    const ctxRush = { stance: "fhCorner", readiness: "rushing" }
    const preRoutes = optionsFor(ball, hands, [], { allPlacements: true, playerContext: ctxPre })
      .filter(o => o.tech === "bhSoftBlock" && Math.abs(o.contactTime - o.defaultContactTime) > 1e-6)
    const rushRoutes = optionsFor(ball, hands, [], { allPlacements: true, playerContext: ctxRush })
      .filter(o => o.tech === "bhSoftBlock" && Math.abs(o.contactTime - o.defaultContactTime) > 1e-6)
    assert.ok(preRoutes.length >= 2 && rushRoutes.length >= 2)
    assert.equal(new Set(preRoutes.map(r => r.positioning)).size, 1)
    assert.equal(new Set(rushRoutes.map(r => r.positioning)).size, 1)
    assert.notEqual(preRoutes[0].positioning, rushRoutes[0].positioning)
    assert.notDeepEqual(preRoutes[0].positioning.startBody, rushRoutes[0].positioning.startBody)
    const bhWin = assessStroke(ball, "bhSoftBlock", hands, undefined, { playerContext: ctxRush }).contactEval.windows
      .find(w => Math.abs(w.t - rushRoutes[0].contactTime) < 1e-6)
    assert.deepEqual(
      rushRoutes[0].positioning,
      evaluateStrokePositioning(ball, "bhSoftBlock", bhWin, hands, undefined, ctxRush),
    )
  }
})

test("the same fast topspin can be chopped early or blocked when a long-pips player is rushing", () => {
  for (const bh of ["longOx", "longSponge"]) {
    const players = { ...rightHands, rubbers: { me: { bh } } }
    const ball = simulateServe(serveShot("topspin", "top", "bh-long", "heavy", -1, undefined, "fast"), "opponent", players)
    const choices = readiness => optionsFor(ball, players, [], { playerContext: { readiness } })
    for (const ready of ["prePositioned", "normalReady", "rushing"]) {
      const opts = choices(ready)
      const knock = opts.find(o => o.tech === "bhKnock")
      const block = opts.find(o => o.tech === "bhBlock")
      assert.ok(knock && block && knock.contactTime < block.contactTime)
      assert.equal(opts.indexOf(knock) < opts.indexOf(block), ready !== "rushing")
      assert.equal(knock.facts.lateKnock, ready === "rushing")
      if (ready === "rushing") assert.ok(knock.conditional && !knock.priority)
    }
    assert.ok(choices("normalReady").some(o => o.tech === "bhChop"))
  }
})

test("alternate windows use their own speed, spin, height and eligibility across rankings", () => {
  const ball = simulateServe(serveShot("topspin", "top", "mid-long", "heavy"), "me", rightHands)
  for (const mode of ["feasibleOnly", "match", "training"]) {
    const opts = optionsFor(ball, rightHands, [], { allPlacements: true, mode })
    assert.ok(opts.some(o => o.contactTime !== o.defaultContactTime))
    for (const o of opts) {
      const check = assessStroke(ball, o.tech, rightHands, undefined, { contactTime: o.contactTime })
      assert.ok(check.allowed)
      assert.equal(o.facts.incoming.pace, check.contactState.horizontalSpeed)
      assert.equal(o.facts.incoming.top, check.contactState.top)
      assert.equal(o.facts.contactHeight, check.contactState.centerHeight)
      assert.equal(o.contactRegime, check.contactRegime)
      if (check.conditional || o.lineQuality.isPoorQuality) assert.ok(!o.priority)
    }
  }
})

test("a raw-pips punch is conditional for low margin, not merely for having a high-point cue", () => {
  const hands = { ...rightHands, rubbers: { me: { bh: "raw" } } }
  const ball = { valid: true, receiver: "me", short: false, lane: "bh", pace: 3.8, top: 48, side: 0, apex: { height: .23 } }
  assert.equal(assessStroke(ball, "bhPunch", hands).conditional, false)
  assert.ok(assessStroke({ ...ball, apex: { height: .16 } }, "bhPunch", hands).conditional)
  assert.ok(!assessStroke({ ...ball, side: -205 }, "bhPunch", hands).allowed)
  assert.ok(!assessStroke({ ...ball, top: -75 }, "bhPunch", hands).allowed)
  assert.ok(assessStroke({ ...ball, top: -75 }, "bhPunchUnder", hands).allowed)
})

test("同一触球区的代表时刻只能托高或挥拍反向时，保留有合理拍路的其他时刻", () => {
  const cases = [
    ["serve", rightHands, { opponent: { fh: "hardAnti" }, me: { bh: "short" } }, "bhChop",
      [serveShot("reverse", "sideTop", "bh-long", "heavy", .25, undefined, "fast", 45)]],
    ["receive", { ...rightHands, hand: "left" },
      { opponent: { bh: "hardAnti" }, me: { bh: "softAnti", fh: "hardAnti" } }, "bhAntiBrush",
      [serveShot("hook", "dead", "bh-long", "heavy", -.25),
        { tech: "bhAntiTap", zone: "fh-long" }, { tech: "fhCounter", zone: "bh-long" }]],
    ["receive", rightHands, { opponent: { bh: "raw", fh: "raw" }, me: { bh: "longSponge", fh: "softAnti" } }, "bhTouch",
      [serveShot("hook", "dead", "bh-short", "medium", .25, undefined, "fast"), { tech: "bhBlock", zone: "bh-long" }]],
  ]
  for (const [mode, pair, rubbers, tech, steps] of cases) {
    const hands = { ...pair, rubbers }
    const balls = analyze(mode, hands, steps)
    const last = balls.at(-1)
    const previousShot = balls.at(-2)
    const o = optionsFor(last, hands, [], { previousShot }).find(c => c.tech === tech)
    assert.ok(o && !o.lineQuality.isPoorQuality, tech)
    const shot = { tech, zone: o.zone, contactTime: o.contactTime }
    const r = simulateReturn(last, shot, last.receiver, hands)
    assert.ok(r.valid && r.zone === o.zone)
    const a = assessStroke(last, tech, hands, undefined, { contactTime: o.contactTime, previousShot })
    assert.ok(a.allowed && a.contactRegime === o.contactRegime)
    assert.equal(a.positioning.reachStatus, o.positioning.reachStatus)
    if (tech === "bhChop") assert.ok(r.provenance.solved.racketVelocity[2] < 0)
    if (tech === "bhTouch") assert.ok(r.short)
  }
})

test("强上旋长球按本动作时刻评估常规拉，低而转时保留引拍条件", () => {
  for (const [lane, pace] of [["fh", "normal"], ["bh", "slow"]]) {
    const b = simulateServe(serveShot("topspin", "top", lane + "-long", "heavy", -1, undefined, pace), "me", rightHands)
    assert.equal(readIncoming(b).rushed, true)
    const loop = optionsFor(b, rightHands).find(o => o.tech === lane + "LoopTop")
    assert.ok(loop && !loop.facts.incoming.rushed)
    assert.ok(loop.facts.incoming.strong && loop.conditional && !loop.priority)
    assert.ok(simulateReturn(b, loop, "opponent", rightHands).valid)
  }
})

test("强侧下长球有极早的台内摆短窗口，仍需校正拍形并通过二跳和下旋检查", () => {
  for (const family of ["reverse", "hook", "backhand"]) for (const bh of ["inverted", "raw"]) {
    const h = { ...rightHands, rubbers: { opponent: { bh } } }
    const b = simulateServe(serveShot(family, "sideUnder", "bh-long", "heavy", -1, undefined, "slow"), "me", h)
    const t = optionsFor(b, h).find(o => o.tech === "bhTouch")
    assert.ok(t && t.contactTime < .070)
    assert.ok(t.conditional && !t.priority && t.facts.incoming.strongSide)
    assert.match(t.condition, /侧旋/)
    const r = simulateReturn(b, t, "opponent", h)
    assert.ok(r.valid && r.short && verticalSpin(r) === "under")
  }
})

test("a punch just outside the sideline far inside the end line needs a step, even as the ball clears the edge", () => {
  for (const [rb, family, spin, strength, pace, distance, tech, contactTime] of [
    ["raw", "backhand", "under", "heavy", "normal", 25, "fhRawHitUnder", .225],
    ["longSponge", "plain", "under", "medium", "fast", 40, "fhPipHit", .2345],
  ]) for (const myHand of ["right", "left"]) {
    const surface = { fh: rb, bh: rb }
    const players = { myHand, hand: myHand === "right" ? "left" : "right", rubbers: { me: surface, opponent: surface } }
    const point = { lateral: .925, depth: .116 }
    const serve = serveShot(family, spin, pointZone(point), strength, -.25, point, pace, distance)
    const ball = simulateServe(serve, "opponent", players)
    const checked = assessStroke(ball, tech, players, null, { contactTime })
    assert.ok(checked.allowed)
    assert.ok(checked.contactState.clearance.sideBody > 0 && checked.contactState.distToEndline > 1)
    assert.ok(checked.conditional, tech)
    assert.ok(checked.facts.nearNetSide)
    assert.match(checked.reason, /上步/)
    const actual = simulateReturn(ball, { tech, zone: "bh-long", contactTime }, "me", players)
    assert.ok(actual.valid)
    for (const opt of optionsFor(ball, players)) {
      if (opt.tech === tech && opt.facts.nearNetSide) assert.ok(opt.conditional && !opt.priority)
    }
  }
})
