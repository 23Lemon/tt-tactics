import assert from "node:assert/strict"
import test from "node:test"
import {
  SERVES, STROKE_GROUPS, STROKES, UNVERIFIED_TECHNIQUES,
  assessRubberFit, effectiveStrokeFace, matchesStroke, patternKey, serveMeta,
  serveShot, shotName, strokeFace, strokeFitsRubber, strokeMeta, validateSteps,
} from "./catalog.mjs"
import { RUBBERS } from "./rubbers.mjs"
import { receiveGroups, isInRepertoire, receiveGroupFor } from "./repertoire.mjs"
import { simulateReturn, simulateServe, verticalSpin } from "./physics.mjs"
import { assessStroke, optionsFor } from "./tactics.mjs"
import { exportRoutine, importRoutine } from "./sharing.mjs"
import { chooseStroke, createDraft, getAnalysis, getStatus, goTo, setRubber, toRoutinePayload, updateServe } from "../../app/rally/rally-domain.mjs"

const rightHands = { myHand: "right", hand: "right" }

test("all 76 stroke IDs retain stable definitions, layered taxonomy, and naming conventions", () => {
  const allIds = Object.keys(STROKES)
  assert.equal(allIds.length, 76)
  const inGroups = new Set(STROKE_GROUPS.flatMap(g => g.strokes))
  const inReceive = new Set(receiveGroups.flatMap(([, , list]) => list))
  for (const id of allIds) {
    const stroke = STROKES[id]
    const meta = strokeMeta(id)
    assert.ok(meta, id)
    assert.ok(meta.action && meta.side && meta.defaultFace && meta.grip && meta.footwork && meta.effort && meta.contactStyle && meta.intent, id)
    if (!stroke.legacy && !stroke.menuTech) {
      assert.ok(inGroups.has(id), `${id} missing from STROKE_GROUPS`)
      assert.ok(inReceive.has(id), `${id} missing from receiveGroups`)
      assert.ok(receiveGroupFor(id), `${id} missing receiveGroupFor`)
    }
    // Never introduce a 逆-prefixed banana/flick name or alias.
    if (stroke.kind === "flick" || stroke.kind === "sideBrush") {
      assert.ok(!stroke.name.startsWith("逆"), id)
      assert.ok(!(stroke.aliases ?? []).some(a => a.startsWith("逆")), id)
    }
  }
  assert.equal(STROKES.bhRip.name, "反手撕")
  assert.equal(STROKES.bhDrive.name, "反手拨")
  assert.equal(STROKES.bhSideBrush.name, "反手侧剌")
  assert.ok(matchesStroke("bhRip", "快撕"))
  assert.ok(matchesStroke("bhDrive", "快拨"))
  assert.ok(matchesStroke("bhSideBrush", "侧兜"))
  assert.ok(matchesStroke("bhSideBrush", "草莓拧"))
})

test("layered taxonomy separates footwork, grip/face, timing, effort, execution variants, and group display", () => {
  // Pivot is modeled as footwork on the forehand side; high/forward remain directly selectable with 轻挂/抢冲 variants.
  assert.equal(strokeMeta("pivotHigh").footwork, "pivot")
  assert.equal(strokeMeta("pivotHigh").side, "fh")
  assert.equal(strokeMeta("fhHighUnder").arc, "high")
  assert.equal(strokeMeta("fhRushUnder").arc, "forward")
  assert.ok(strokeMeta("fhHighUnder").executionVariants.some(v => v.id === "lightBrush"))
  assert.ok(strokeMeta("fhRushUnder").executionVariants.some(v => v.id === "earlyRush"))
  assert.ok(matchesStroke("fhHighUnder", "轻挂"))
  assert.ok(matchesStroke("fhRushUnder", "抢冲"))

  // Borrowed transition vs borrowed defense vs active counterattack are split in STROKE_GROUPS.
  const groupNames = STROKE_GROUPS.map(g => g.name)
  assert.ok(groupNames.includes("借力衔接"))
  assert.ok(groupNames.includes("借力防守"))
  assert.ok(groupNames.includes("主动反击 · 发力"))
  assert.notEqual(
    STROKE_GROUPS.find(g => g.strokes.includes("bhDrive")).name,
    STROKE_GROUPS.find(g => g.strokes.includes("bhCounter")).name,
  )

  // Key pairwise technique distinctions.
  assert.equal(strokeMeta("bhPenhold").grip, "penhold")
  assert.equal(strokeMeta("bhPenhold").defaultFace, "fh")
  assert.equal(strokeMeta("bhFlatPush").grip, "any")
  assert.equal(strokeMeta("bhFlatPush").defaultFace, "bh")
  assert.equal(strokeMeta("banana").contactStyle, "brushHeavy")
  assert.equal(strokeMeta("bhFlip").contactStyle, "hitDominant")
  assert.equal(strokeMeta("bhDrive").effort, "borrow")
  assert.equal(strokeMeta("bhRip").effort, "active")
  assert.equal(strokeMeta("bhCounter").timing, "earlyRising")
  assert.equal(strokeMeta("bhCounterLoop").footwork, "retreat")
  assert.equal(strokeMeta("fhKnock").timing, "earlyRising")
  assert.equal(strokeMeta("fhChop").footwork, "retreat")
  assert.equal(strokeMeta("fhChop").timing, "lateFalling")

  // Unverified catalog gaps are tracked explicitly without forging usable STROKES entries.
  assert.deepEqual(UNVERIFIED_TECHNIQUES.map(t => t.id), ["flickLoop", "compactLoop", "smash", "lob", "midFarRetrieve"])
  for (const gap of UNVERIFIED_TECHNIQUES) {
    assert.equal(gap.calibrated, false)
    assert.equal(Object.hasOwn(STROKES, gap.id), false)
  }
})

test("bhSideBrush contacts the right/outer side and produces opposite sidespin to banana, mirrored by hand", () => {
  assert.equal(strokeMeta("banana").contactSide, "leftBack")
  assert.equal(strokeMeta("bhSideBrush").contactSide, "rightBack")
  assert.ok(STROKES.banana.side < 0 && STROKES.bhSideBrush.side > 0)

  const serveR = simulateServe(serveShot("plain", "dead", "bh-short"), "me", rightHands)
  const bananaR = simulateReturn(serveR, { tech: "banana", zone: "mid-long" }, "opponent", rightHands)
  const brushR = simulateReturn(serveR, { tech: "bhSideBrush", zone: "mid-long" }, "opponent", rightHands)
  assert.ok(bananaR.valid && brushR.valid)
  assert.ok(bananaR.side < -40, `right-hand banana should have negative w_z, got ${bananaR.side}`)
  assert.ok(brushR.side > 40, `right-hand bhSideBrush should have positive w_z (opposite to banana), got ${brushR.side}`)

  const leftHands = { myHand: "left", hand: "left" }
  const serveL = simulateServe(serveShot("plain", "dead", "bh-short"), "me", leftHands)
  const brushL = simulateReturn(serveL, { tech: "bhSideBrush", zone: "mid-long" }, "opponent", leftHands)
  assert.ok(brushL.valid)
  assert.ok(Math.abs(brushL.side + brushR.side) < 1, "left/right hands mirror bhSideBrush sidespin")
})

test("serves are layered into motion families, deception pair (转不转), and tactical intent (奔球)", () => {
  assert.equal(SERVES.pendulum.layer, "motion")
  assert.equal(SERVES.reverse.layer, "motion")
  assert.equal(SERVES.hook.layer, "motion")
  assert.equal(SERVES.backhand.layer, "motion")
  assert.equal(SERVES.plain.layer, "deceptionPair")
  assert.equal(SERVES.topspin.layer, "tacticalIntent")

  const players = { ...rightHands, rubbers: { me: { fh: "short", bh: "raw" } } }
  const bhFront = serveMeta({ ...serveShot("backhand", "sideUnder", "bh-short"), face: "fh" }, "me", players)
  assert.equal(bhFront.face, "fh")
  assert.equal(bhFront.rubber, "short")
  const fastDeep = serveMeta(serveShot("topspin", "top", "bh-long"), "me", players)
  assert.equal(fastDeep.layer, "tacticalIntent")
  assert.equal(fastDeep.intent, "speedDepthSurprise")
})

test("legacy stroke IDs keep unspecified arc/effort without being silently rewritten on validate or share", () => {
  for (const legacyTech of ["fhLoopUnder", "bhLoopUnder", "pivot"]) {
    assert.equal(STROKES[legacyTech].legacy, true)
    assert.equal(strokeMeta(legacyTech).arc, null)
    const steps = [
      serveShot("plain", "under", "bh-long"),
      { tech: legacyTech, zone: "bh-long" },
      { tech: "bhBlock", zone: "mid-long" },
    ]
    const validated = validateSteps("serve", steps)
    assert.equal(validated[1].tech, legacyTech)
    const roundTrip = importRoutine(exportRoutine({
      ...rightHands, mode: "serve", status: "practice", title: "旧记录", steps,
    }))
    assert.equal(roundTrip.steps[1].tech, legacyTech)
    assert.equal(roundTrip.steps[1].face, undefined)
  }
})

test("equipment suitability distinguishes supported, difficult, uncalibrated, unsupportedFace, and playerNotInRepertoire across all 7 rubbers", () => {
  assert.equal(Object.keys(RUBBERS).length, 7)

  // 1. supported
  const ok = assessRubberFit("fhHighUnder", "opponent", rightHands)
  assert.equal(ok.status, "supported")
  assert.equal(ok.supported, true)

  // 2. difficult (calibrated & supported, but harder to control)
  const diff = assessRubberFit("bhLoopTop", "opponent", { ...rightHands, rubbers: { opponent: { bh: "raw" } } })
  assert.equal(diff.status, "difficult")
  assert.equal(diff.supported, true)
  assert.match(diff.reason, /较难/)

  // 3. uncalibrated (real-world possibility whose preset is not calibrated yet — never forged)
  const uncal = assessRubberFit("banana", "opponent", { ...rightHands, rubbers: { opponent: { bh: "short" } } })
  assert.equal(uncal.status, "uncalibrated")
  assert.equal(uncal.supported, false)
  assert.match(uncal.reason, /尚未标定/)

  // 4. unsupportedFace (mechanism does not exist on this rubber)
  const unsup1 = assessRubberFit("bhKnock", "opponent", rightHands)
  assert.equal(unsup1.status, "unsupportedFace")
  assert.equal(unsup1.supported, false)
  assert.match(unsup1.reason, /该拍面不存在/)

  const unsup2 = assessRubberFit("bhHighUnder", "opponent", { ...rightHands, rubbers: { opponent: { bh: "hardAnti" } } })
  assert.equal(unsup2.status, "unsupportedFace")
  assert.equal(unsup2.supported, false)

  // 5. playerNotInRepertoire (equipment supports it, player excluded it in preferences)
  const notInRep = assessRubberFit("banana", "opponent", rightHands, { inRepertoire: isInRepertoire("banana", ["push"]) })
  assert.equal(notInRep.status, "playerNotInRepertoire")
  assert.equal(notInRep.supported, false)
  assert.match(notInRep.reason, /该人不会/)
})

test("mixed rubbers and twiddling (倒板) work end-to-end across assess, physics, domain, and JSON round-trip", () => {
  const mixed = { myHand: "right", hand: "right", rubbers: { opponent: { fh: "inverted", bh: "longOx" } } }
  const longUnder = simulateServe(serveShot("plain", "under", "bh-long"), "me", mixed)

  // Default backhand face (longOx) cannot do inverted bhHighUnder, and reports canTwiddle = true.
  const defaultAssess = assessStroke(longUnder, "bhHighUnder", mixed)
  assert.equal(defaultAssess.allowed, false)
  assert.equal(defaultAssess.rubberFit.status, "unsupportedFace")
  assert.equal(defaultAssess.rubberFit.canTwiddle, true)
  assert.equal(defaultAssess.rubberFit.otherFace, "fh")
  assert.match(defaultAssess.reason, /倒板/)

  // Twiddling to forehand face (inverted) makes bhHighUnder legal and simulates with inverted rubber.
  assert.equal(effectiveStrokeFace("bhHighUnder", "fh"), "fh")
  assert.equal(strokeFitsRubber("bhHighUnder", "opponent", mixed, "fh"), true)
  const twiddledAssess = assessStroke(longUnder, "bhHighUnder", mixed, undefined, { face: "fh" })
  assert.equal(twiddledAssess.allowed, true)
  const twiddledReturn = simulateReturn(longUnder, { tech: "bhHighUnder", zone: "bh-long", face: "fh" }, "opponent", mixed)
  assert.ok(twiddledReturn.valid)
  assert.equal(twiddledReturn.face, "fh")
  assert.equal(twiddledReturn.rubber, "inverted")
  assert.equal(verticalSpin(twiddledReturn), "top")

  // Workbench domain flow + JSON round-trip + setRubber invalidation on actual hitting face.
  let draft = updateServe(createDraft("serve", "right", "right", mixed.rubbers), serveShot("plain", "under", "bh-long"))
  draft = goTo(draft, 1)
  draft = chooseStroke(draft, 1, { tech: "bhHighUnder", zone: "bh-long", face: "fh" })
  assert.equal(draft.steps[1].face, "fh")
  assert.match(shotName(draft.steps[1], "opponent", draft), /倒板/)
  assert.equal(getAnalysis(draft)[1].rubber, "inverted")
  draft = chooseStroke(goTo(draft, 2), 2, optionsFor(getAnalysis(draft)[1], draft)[0])
  assert.equal(getStatus(draft).complete, true)

  const payload = toRoutinePayload(draft, { title: "倒板反手拉", note: "", category: "", status: "practice" })
  const restored = importRoutine(exportRoutine(payload))
  assert.equal(restored.steps[1].face, "fh")
  assert.notEqual(
    patternKey("serve", mixed, payload.steps),
    patternKey("serve", rightHands, payload.steps.map(({ face, ...rest }) => rest)),
  )

  // Changing opponent's FH rubber (the twiddled hitting face) invalidates board 2; changing BH does not.
  const changedBh = setRubber(draft, "opponent", "bh", "longSponge")
  assert.equal(changedBh.steps.length, 3)
  const changedFh = setRubber(draft, "opponent", "fh", "longOx")
  assert.equal(changedFh.steps.length, 1)
})

test("rubber names never hardcode outgoing spin direction: same longOx/hardAnti block reacts to incoming spin", () => {
  for (const rubber of ["longOx", "hardAnti"]) {
    const players = { ...rightHands, rubbers: { opponent: { bh: rubber } } }
    const topServe = simulateServe(serveShot("topspin", "top", "bh-long", "heavy", -1, undefined, "fast"), "me", players)
    const underServe = simulateServe(serveShot("plain", "under", "bh-long", "heavy"), "me", players)
    const againstTop = simulateReturn(topServe, { tech: "bhBlock", zone: "bh-long" }, "opponent", players)
    const againstUnder = simulateReturn(underServe, { tech: "bhBlock", zone: "bh-long" }, "opponent", players)
    assert.ok(againstTop.valid && againstUnder.valid)
    // Retaining incoming spin in court coordinates reverses topspin->backspin and backspin->topspin!
    assert.ok(againstTop.top < 0, `${rubber} blocking heavy topspin should produce backspin, got ${againstTop.top}`)
    assert.ok(againstUnder.top > 0, `${rubber} blocking heavy backspin should produce topspin, got ${againstUnder.top}`)
  }
})
