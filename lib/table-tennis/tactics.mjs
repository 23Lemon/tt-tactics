import { isInRepertoire, receiveSelection } from "./repertoire.mjs"
import { STROKES, assessRubberFit, forehand, normalizeContactTime, openingKey, patternKey, playerHand, routineRoutes, serveShot, shotActor, strokeEffort, strokeFace, strokeLane, zoneName } from "./catalog.mjs"
import { COURT, contactFor, evaluateContactWindowAt, evaluateContactWindows, hasEarlyInTableWindow, isHalfLong, simulateReturn, simulateServe, spinDescription, verticalSpin } from "./physics.mjs"
import { reserveContactTimes } from "./contact-windows.mjs"
import { sampleTrajectoryAt } from "./trajectory.mjs"
import {
  classifyBodyRelativeSide,
  evaluateStrokePositioning,
  evaluateTwoBranchRecovery as runTwoBranchRecovery,
  recommendClarifyingQuestion,
  resolvePlayerStartState,
  worldToReceiverFrame,
} from "./positioning.mjs"
import {
  classifyLineGeometry,
  classifyRouteFailure,
  compareHighVsForwardLoop as runCompareHighVsForwardLoop,
  compareRouteCandidates,
  compareRoutesForStroke as runCompareRoutesForStroke,
  evaluateLineQuality,
  routeMeetsBounceGoal,
  strokeBounceGoal,
  tacticalZonesForStroke,
} from "./line-quality.mjs"
import {
  IN_PLAY_PROVENANCE,
  assessObservableCues,
  buildNeighborScenarios,
  evaluateDecisionTimeline,
  evaluatePerturbationRobustness as runPerturbationRobustness,
  filterInPlayOptions,
  preparationGroupFor,
  summarizeRiskProfile,
} from "./in-play-decision.mjs"
import {
  RECOMMENDATION_PROVENANCE,
  applyRecommendationPolicy,
  classifyOpportunity,
  evaluateUnderspinLoopFit,
  explainShotChoice,
} from "./recommendation.mjs"
import {
  OPPONENT_PREDICTION_PROVENANCE,
  PUBLIC_VS_OPPONENT_BOUNDARY,
  analyzeBoardRole as runAnalyzeBoardRole,
  buildTwoByTwoRollout as runBuildTwoByTwoRollout,
  predictOpponentResponses as runPredictOpponentResponses,
} from "./opponent-prediction.mjs"
import { ANTI_RUBBERS, LONG_RUBBERS, RUBBERS, SHORT_RUBBERS, rubberFor } from "./rubbers.mjs"

export {
  IN_PLAY_PROVENANCE,
  OPPONENT_PREDICTION_PROVENANCE,
  PUBLIC_VS_OPPONENT_BOUNDARY,
  RECOMMENDATION_PROVENANCE,
  applyRecommendationPolicy,
  assessObservableCues,
  buildNeighborScenarios,
  classifyBodyRelativeSide,
  classifyLineGeometry,
  classifyOpportunity,
  evaluateDecisionTimeline,
  evaluateLineQuality,
  evaluateStrokePositioning,
  evaluateUnderspinLoopFit,
  explainShotChoice,
  filterInPlayOptions,
  preparationGroupFor,
  recommendClarifyingQuestion,
  resolvePlayerStartState,
  routeMeetsBounceGoal,
  strokeBounceGoal,
  summarizeRiskProfile,
}

const intentLabels = { attack: "进攻", control: "控制", neutral: "中性", defense: "防守" }
const isUnderStroke = tech => tech.includes("Under") || ["pivot", "pivotHigh", "pivotRush"].includes(tech)
const isPivot = tech => tech.startsWith("pivot")
const blocks = ["block", "softBlock", "punchBlock", "knock"]
const specialtyText = {
  softBlock: "触球时减力，控制回球的速度和落点。",
  knock: "上旋来得快也可磕。先到位，抢上升期在身前短促向下，打深再往前送。赶不上先挡。",
  scrape: "从球侧面刮出，适合处理下旋和改变回球线路。",
  pipPush: "用小动作迎前送球，适合将下旋球拱深。",
  pipHit: "来球有高度时迎前击打。",
  squeeze: "借来球力量侧向推送，改变落点和节奏。",
  swipe: "从球侧面撇出，改变回球线路。",
  chop: "退台让出挥拍空间，向下削回对手的上旋。",
  antiLift: "调整拍形，向前上方托推下旋球。",
  antiBump: "小幅托送来球，先控制回球的弧线和落点。",
  antiTap: "在身前小幅向前推拨，改变回球速度。",
  antiBrush: "向前上方轻提，适度增加回球旋转。",
  punchBlock: "挡上旋时小幅迎前加力，出球比轻挡更快。",
  antiHit: "来球有高度时主动迎前推打。",
  wipe: "接台内短球时，用反手往侧前方轻轻一带，改变落点和节奏。",
}

export { strokeEffort }
export function techniqueDescription(tech) {
  if (tech === "bhPenhold") return "传统直拍反手推挡使用球拍正面，可借力挡，也可加力推。"
  if (tech === "bhFlatPush") return "反手迎前推送，适合不转或较弱上旋。传统直拍推挡用球拍正面，可在自选技术中选择。"
  if (tech === "fhFlatPush") return "迎前推送，以撞击为主。适合不转或上旋分量不强的台内球。"
  if (tech === "bhRip") return "近台迎上升期，小幅向前摩擦发力，抢一般上旋或不转球的节奏。"
  if (tech === "bhSideBrush") return "也叫侧兜／草莓拧。右手触球右侧外缘向前侧摩，产生与常规拧拉相反的右侧旋（左手镜像），用于台内变线与节奏变化（现实中侧剌可依触球侧双向变化，此预设示范反向侧摩）。"
  if (tech === "banana") return "台内反手摩擦起板，常带侧上旋；接重下旋需要更多向上摩擦。"
  if (tech === "bhTurnFlip") return "台内翻转拍面，改变触球与出球方向；低频变化手段。"
  if (tech === "bhPunch") return "在较高的弱旋转球上短促撞击，突然加速。"
  if (tech === "bhPunchUnder") return "来球较高、下旋可控，抢高点向前上方弹击。低球先提拉或搓深。"
  if (["fhLiftUnder", "bhShortLiftUnder"].includes(tech)) return "正胶用较小的引拍向前上方提拉，先保证出台下旋的过网弧线。"
  if (["bhLiftUnder", "fhRawLiftUnder"].includes(tech)) return "生胶起下旋，先迎住球，再用前臂短促向前上带。球低多提一点，别只往前撞。"
  if (tech === "fhHitUnder") return "正胶在较高击球点主动迎前突击下旋。"
  if (tech === "fhRawHitUnder") return "生胶在较高击球点主动迎前突击下旋。"
  if (tech === "fhHit") return "来球有高度时，用紧凑的正手动作向前击打。"
  const stroke = STROKES[tech]
  if (!stroke) return ""
  if (specialtyText[stroke.kind]) return specialtyText[stroke.kind]
  if (stroke.arc === "high") return "加转拉起，重视弧线和旋转，不等于一味拉高。"
  if (stroke.arc === "forward") return "到位后向前加速摩擦，按下旋强弱调整拍形，给弧线留出过网余量。"
  if (stroke.kind === "short") return "上升期抢早轻触，把第二跳留在对手台内。"
  if (stroke.kind === "push") return tech.includes("Control") ? "以向前下方的摩擦控制落点和下旋，速度通常比劈长慢。" : "抢上升期快速搓长，落点逼近底线，通常比普通搓更顶。"
  if (stroke.kind === "flick") return "在台内主动迎前上手，下旋越重越需要摩擦。"
  if (stroke.kind === "counter") return "对上旋主动摩擦反击，结合借力与发力；需要击球空间。"
  if (stroke.kind === "block") return "在身前迎住来球，快球借力挡，慢球要往前送一点。"
  if (stroke.kind === "cut") return "侧向摩擦控制上旋，改变旋转和节奏。"
  if (stroke.kind === "drive") return "近台小动作迎前，借来球速度快速衔接。"
  return "面对较慢的上旋、侧旋或不转球，发力拉。"
}
// Pressure and arc use simulated trajectory features; names only label intent.
export function readIncoming(incoming, contact = null) {
  if (!incoming) return null
  const stroke = STROKES[incoming.tech]
  const pace = contact?.horizontalSpeed ?? incoming.pace ?? 0
  const top = contact?.top ?? incoming.top ?? 0
  const side = contact?.side ?? incoming.side ?? 0
  const height = incoming.apex?.height ?? incoming.follow?.states.reduce((h, s) => Math.max(h, s.p[2]), 0) ?? .20
  const sideExit = incoming.exit?.edge === "side"
  const nearSideExit = sideExit && Math.abs(incoming.exit.p[1]) < .65 * COURT.halfLength
  const low = height > 0 && height < .17
  const availableTime = contact?.tFromShot ?? (incoming.flightTime != null ? incoming.flightTime + (incoming.contact?.t ?? .1) : null)
  const rushed = pace >= 6.4 || pace >= 5.4 && (low || nearSideExit || availableTime != null && availableTime < .36)
  const spin = verticalSpin({ top })
  const strong = Math.abs(top) >= 190
  const combinedSpin = Math.hypot(top, side)
  const strongSide = Math.abs(side) >= 190
  const highArc = spin === "top" && !rushed &&
    (incoming.net?.clearance >= .14 && height >= .18)
  // Shape and available reaction time are distinct. A flatter strong
  // topspin can still be met early by a prepared blocker.
  const flatTopspin = !incoming.isServe && spin === "top" && (strong || rushed) &&
    incoming.net?.clearance < .14
  const kind = stroke?.kind
  const intent = ["short", "push", "cut", "flatPush", "sideBrush", "wipe", "antiBump"].includes(kind) ? "control" : blocks.includes(kind) || kind === "chop" ? "defense" :
    !incoming.tech || (pace < 4.8 && !strong && !highArc) ? "neutral" : "attack"
  const pressure = rushed ? "来球较快" : strong ? "旋转较强" : nearSideExit ? "需要让位" : strongSide ? "侧旋较强" : low ? "弧线较低" : "来速适中"
  return { spin, top, side, pace, low, rushed, strong, combinedSpin, strongSide, highArc, flatTopspin, sideExit, nearSideExit, halfLong: isHalfLong(incoming), intent, pressure,
    lane: incoming.contactLane ?? incoming.lane ?? "mid", height, availableTime }
}
export const incomingIntentLabel = incoming => incoming?.tech ? intentLabels[readIncoming(incoming).intent] + "回球" : ""

// Drives meet the ball early. Compact pips lifts and an upward punch
// prefer the apex. Try an existing screened sample before
// the nominal delay, leaving the default untouched for saved strokes. An
// earlier point still needs its own reach, clearance and quality assessment.
export function earlyDriveTime(incoming, tech, assessment) {
  const apex = incoming.apex?.time
  const ev = assessment.contactEval
  if (!Number.isFinite(apex) || !ev?.feasibleTimes?.length) return null
  if (["bhLiftUnder", "bhShortLiftUnder", "fhLiftUnder", "fhRawLiftUnder", "bhPunchUnder"].includes(tech)) {
    const peak = ev.feasibleTimes.find(t => t === Math.round(apex * 2000) / 2000)
    return peak === ev.best.t ? null : peak ?? null
  }
  if (STROKES[tech]?.kind !== "drive" || ev.best.state?.verticalPhase === "rising") return null
  const target = apex - .020
  const rising = ev.feasibleTimes.filter(t => t < apex)
  return rising.sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0] ?? null
}

// One eligibility policy for both the automatic suggestions and manual menu.
export function assessStroke(incoming, tech, hands, previousOrigin, { face, preferences, playerContext, previousShot, contactTime } = {}) {
  const stroke = STROKES[tech]
  const fail = (reason, extra = {}) => ({ allowed: false, reason, effort: strokeEffort(tech), conditional: false, ...extra })
  if (!stroke || !incoming?.valid) return fail("先选好有效的上一板")
  const inRep = preferences ? isInRepertoire(tech, preferences) : true
  const rubberFit = assessRubberFit(tech, incoming.receiver, hands, { face, inRepertoire: inRep })
  const rubber = rubberFit.rubber
  if (!rubberFit.supported) return fail(rubberFit.reason, { rubberFit, rejectionKind: rubberFit.status })
  const kind = stroke.kind, fh = strokeLane(tech) === "fh"
  const contactEval = evaluateContactWindows(incoming, tech, hands)
  if (!contactEval.allowed && contactTime == null) {
    return fail(contactEval.rejectionReason, { rubberFit, contactEval, rejectionKind: contactEval.rejectionKind })
  }
  let bestWindow = contactEval.best
  if (contactTime != null) {
    const explicitWin = evaluateContactWindowAt(incoming, tech, contactTime, hands)
    if (!explicitWin.allowed) {
      return fail(explicitWin.rejectionReason, { rubberFit, contactEval, rejectionKind: explicitWin.rejectionKind })
    }
    bestWindow = explicitWin.window
  }
  const contact = bestWindow?.state ?? null
  const c = readIncoming(incoming, contact)
  const contactRegime = bestWindow?.regime ?? (incoming.short ? "inTable" : "offTable")
  const inTableContact = contactRegime === "inTable"
  const prevRef = previousShot ?? previousOrigin
  const positioning = evaluateStrokePositioning(incoming, tech, bestWindow, hands, prevRef, playerContext)
  const isChopperStyle = playerContext?.style === "chopper"
  const effectiveClearanceStatus = bestWindow?.clearanceStatus ?? contactEval.clearanceStatus
  const effectiveClearanceNote = bestWindow?.clearanceNote ?? contactEval.clearanceNote
  let reason = effectiveClearanceStatus === "unconfirmed" ? effectiveClearanceNote : ""
  if (rubberFit.difficult && !(kind === "chop" && isChopperStyle)) {
    reason = [reason, rubberFit.reason].filter(Boolean).join(" ")
  }
  const contactHeight = contact?.centerHeight ?? contact?.p?.[2] ?? c.height
  const highEnough = contactHeight >= COURT.net
  const isShortDeadForehandTouch =
    tech === "fhBlock" &&
    rubber === "inverted" &&
    incoming.receiver === "opponent" &&
    incoming.isServe &&
    incoming.short &&
    incoming.zone === "fh-short" &&
    incoming.provenance?.specified?.spin === "dead" &&
    c.spin === "neutral" &&
    !c.strongSide &&
    inTableContact &&
    highEnough
  if (inTableContact && rubber === "inverted" && [...blocks, "drive"].includes(kind)) {
    if (isShortDeadForehandTouch) {
      reason = [reason, "需及时上步，轻碰微补力控制拍形和回球长度"].filter(Boolean).join(" ")
    } else {
      if (c.spin !== "top" || !highEnough) return fail("台内借力需要够得着的较高上旋球", { rubberFit, contactEval, rejectionKind: "tooLow" })
      reason = [reason, "需及时上步，在身前控制拍形和回球长度"].filter(Boolean).join(" ")
    }
  }
  if (kind === "flatPush") {
    // A high arc alone can also come from a slow, lightly spinning
    // block. Use the slow-ball and spin caution bands below, and keep
    // this early control option conditional even when the ball is high.
    if (c.spin === "under" || c.strong || c.rushed || (c.highArc && (c.pace >= 4.5 || c.combinedSpin >= 130)))
      return fail("推接适合不转或较弱上旋，遇下旋需搓或摩擦起球，强上旋需调拍借力", { rubberFit, contactEval })
    if (c.highArc) reason = [reason, "球慢但弧线高，推接要收小动作、压住拍形，有空间可直接上手。"].filter(Boolean).join(" ")
    if (
      Math.abs(c.side) >= 250 ||
      (c.strongSide && c.top >= 130) ||
      contactHeight < COURT.net - .035
    )
      reason = [reason, "侧旋较强或击球点偏低，推接需充分校正拍形防冒高或偏出"].filter(Boolean).join(" ")
  }
  if (kind === "rip") {
    if (inTableContact || c.spin === "under" || c.rushed || c.strong || c.highArc)
      return fail("反手撕适合近台、来速适中的出台上旋或不转球", { rubberFit, contactEval })
    if (contact && Math.abs(contact.p[1]) > COURT.halfLength + .45)
      return fail("击球位置已远离端线，宜用反手拉", { rubberFit, contactEval })
    if (c.nearSideExit || c.strongSide) reason = [reason, "跟着球往侧面移动，在身前击球。"].filter(Boolean).join(" ")
  }
  if (kind === "sideBrush") {
    if (c.rushed) return fail("此处的侧剌是台内接发变化，需要上步侧向摩擦", { rubberFit, contactEval })
    reason = [reason, "变化接法，需上步从球侧部摩擦，按来球调节摩擦方向"].filter(Boolean).join(" ")
  }
  if (kind === "wipe") {
    if (c.spin === "under" || c.rushed || c.strong) return fail("反手抹适合不转或带轻微上旋的台内短球", { rubberFit, contactEval })
    reason = [reason, "变化手法，需在身前留出侧向动作空间"].filter(Boolean).join(" ")
  }
  const isHit = ["hit", "pipHit", "antiHit"].includes(kind)
  if (isHit) {
    // The upward pips punch has lift. If the ball straddles net
    // height at its peak, keep it as a conditional alternative only.
    // This is a teaching margin (one radius), not a physical cutoff.
    const peakPunch = tech === "bhPunchUnder" && c.spin === "under" && !inTableContact &&
      !incoming.short && contact?.verticalPhase === "apex" && contactHeight + COURT.radius >= COURT.net &&
      c.combinedSpin < 190 && !c.rushed
    if ((!highEnough && !peakPunch) || c.strongSide || c.combinedSpin >= (tech === "bhPunch" || tech === "bhPunchUnder" ? 190 : 200))
      return fail("这项击打需要较高、旋转可控的击球点", { rubberFit, contactEval })
    if (!highEnough && peakPunch) reason = [reason, "球心略低于网，须在高点稍亮拍向前上弹，错过就提拉。"].filter(Boolean).join(" ")
    if (inTableContact && contactHeight < COURT.net + .055)
      return fail("台内击打需要明显冒高的球，低球可挑打或控制", { rubberFit, contactEval })
    if (inTableContact) reason = [reason, "球明显冒高，需上步并缩短引拍"].filter(Boolean).join(" ")
  }
  if (["scrape", "swipe"].includes(kind) && c.spin !== "under") {
    if (c.rushed) return fail("来球太快，侧向处理需要更多准备时间", { rubberFit, contactEval })
    reason = [reason, "非下旋来球，需调整拍形和侧向发力"].filter(Boolean).join(" ")
  }
  if (["pipPush", "antiLift"].includes(kind) && c.spin !== "under")
    return fail("这项手法主要用于下旋来球", { rubberFit, contactEval })
  if (["knock", "chop", "punchBlock"].includes(kind) && c.spin !== "top")
    return fail("这项手法主要用于上旋来球", { rubberFit, contactEval })
  const lateKnock = kind === "knock" && (
    positioning.readiness === "rushing" || contact?.verticalPhase === "falling" ||
    (c.rushed && positioning.reachStatus !== "reachable")
  )
  if (lateKnock) reason = [reason, "抢不到上升期时，缩短动作先挡。"].filter(Boolean).join(" ")
  if (kind === "squeeze" || kind === "swipe") reason = [reason, kind === "squeeze" && c.spin !== "top" ? "借力有限，需迎前补力，侧向动作要留出空间。" : "侧向变化需在身前留出挥拍空间。"].filter(Boolean).join(" ")
  if (kind === "chop" && !(isChopperStyle && positioning.reachStatus === "reachable")) {
    const chopNote = isChopperStyle
      ? "削攻打法需留出退台与向下挥拍空间"
      : (playerContext?.depth === "mid" || playerContext?.depth === "far")
        ? "已退至中远台，可作为削防过渡方案"
        : "变化手法，需要合适的击球空间"
    reason = [reason, chopNote].filter(Boolean).join(" ")
  }
  if (c.spin === "under") {
    if (["drive", "block", "softBlock", "counter", "cut"].includes(kind) && !LONG_RUBBERS.includes(rubber) && !ANTI_RUBBERS.includes(rubber) ||
        kind === "loop" && !isUnderStroke(tech) || kind === "hit" && !isUnderStroke(tech))
      return fail(kind === "loop" ? "来球有下旋，请选拉下旋（高吊或前冲）" : "来球仍有下旋，需要摩擦提拉，不能按上旋借力", { rubberFit, contactEval })
    if (kind === "flick" && (c.strong || contactHeight < COURT.net)) reason = [reason, "需充分摩擦提起；强下旋或低球难度较高"].filter(Boolean).join(" ")
    if (stroke.arc === "forward") {
      // R08: replace the single 17 cm apex cutoff with smooth multi-factor actual-contact assessment!
      const loopFit = evaluateUnderspinLoopFit(incoming, tech, {
        contactState: contact,
        positioning,
        clearanceStatus: effectiveClearanceStatus,
        contactRegime,
        playerContext,
      })
      if (loopFit?.forwardConditions?.length) {
        reason = [reason, ...loopFit.forwardConditions].filter(Boolean).join(" ")
      }
    }
  } else {
    if (isUnderStroke(tech)) return fail("当前不是下旋，选“正手拉”或“反手拉”", { rubberFit, contactEval })
    if (c.spin === "top" && kind === "push") reason = [reason, "这球容易冒高，搓接时要压住拍形，主动摩擦。"].filter(Boolean).join(" ")
    if (c.spin === "neutral" && kind === "counter") return fail("缺少可反拉的上旋，宜主动拉球", { rubberFit, contactEval })
    if (c.spin === "top" && !c.strong && !c.highArc && c.pace < 4.5 && ["drive", "block"].includes(kind) && tech !== "bhPunch")
      reason = [reason, "来球有上旋，速度不快。想回深，别只等球撞拍。"].filter(Boolean).join(" ")
    if (c.spin === "neutral" && ["drive", "block"].includes(kind) && c.pace < 4.5) {
      if (rubber === "inverted" && !isShortDeadForehandTouch) return fail("来球较慢，可自行发力拉球或控制", { rubberFit, contactEval })
      if (!isShortDeadForehandTouch) reason = [reason, "来球速度较慢，需要短促补力"].filter(Boolean).join(" ")
    }
    if (inTableContact && kind === "short" && c.spin === "top") reason = [reason, "需早触球、卸力和控制拍形，容易冒高"].filter(Boolean).join(" ")
  }
  if (kind === "short" && !incoming.short && c.strongSide) {
    reason = [reason, "侧旋强，抢早摆短要调好拍形，收住向侧面弹出的力量。"].filter(Boolean).join(" ")
  }
  const loopUnderPressure = kind === "loop" && c.spin === "top" && !isUnderStroke(tech) &&
    (c.rushed || c.strong && c.low && positioning.frontSpaceStatus !== "ample")
  if (loopUnderPressure) {
    reason = [reason, c.rushed ? "来球顶得快，提前让出引拍空间，来不及先挡。" :
      "来球低、上旋强，要留出引拍空间，迎前拉住弧线。"].filter(Boolean).join(" ")
  }
  if (kind === "flick" && contactHeight < COURT.net)
    reason = [reason, c.spin === "under" ? "触球点低于网高，又带下旋。需调好拍形、摩擦起球。" : "触球点低于网高，需上步摩擦过网，直接向前挑容错较小。"].filter(Boolean).join(" ")
  if (kind === "flick" && c.strongSide)
    reason = (reason ? reason + " " : "") + (tech === "banana"
      ? "侧旋较强，先判断触球侧，再用摩擦起球。"
      : "侧旋较强，撞击较多的挑打更吃拍形，需对准触球侧并充分补偿。")
  if (kind === "cut" && c.spin !== "top") return fail("侧切用来卸掉上旋来球的冲力，并改变回球节奏", { rubberFit, contactEval })
  if (tech === "bhCounterLoop" && c.rushed)
    reason = [reason, "来球节奏快，需预判落点并留出完整引拍空间；近台也可反撕。"].filter(Boolean).join(" ")
  if (tech === "bhCounter" && c.spin === "top" && !c.strong && !c.highArc && !c.rushed && c.pace < 5.5 && Math.abs(c.top) < 135)
    return fail("上旋分量不足，近台可撕；来球较快可拨或防", { rubberFit, contactEval })
  if (kind === "counter" && !c.rushed && !c.strong && !c.highArc && c.pace < 5.8)
    return fail("弧圈质量偏低，可用常规拉球", { rubberFit, contactEval })
  if (kind === "counter" && c.rushed && tech !== "bhCounterLoop") reason = [reason, "需提前到位、紧凑引拍；通常先快带或防更稳"].filter(Boolean).join(" ")
  // “抢高点” is a movement cue. It becomes a condition when the actual
  // contact is marginal or the player is rushed, not on every punch.
  const marginalHit = isHit &&
    (contactHeight < COURT.net + COURT.radius || c.rushed || contact?.verticalPhase === "falling" && contact.v[2] < -.5)
  if (marginalHit && highEnough) reason = [reason, "击打余量较小，须在身前抢高点，赶不上就改用控制。"].filter(Boolean).join(" ")
  if (c.lane === "fh" && !fh) {
    if (tech === "banana" && (inTableContact || contactRegime === "edge")) reason = (reason ? reason + " " : "") + "需提前上步到正手位，给反手拧拉留出空间。"
    else return fail("来球在正手侧，这项需要额外跨区站位", { rubberFit, contactEval })
  }
  if (c.lane === "bh" && fh && !isPivot(tech)) return fail("来球在反手侧；用正手请选侧身技术", { rubberFit, contactEval })
  if (isPivot(tech) && c.lane === "fh") return fail("正手位不需要侧身", { rubberFit, contactEval })
  if (isPivot(tech)) reason = [reason, c.rushed ? "来球较快，需提前移动，侧身后注意正手空当" : "先侧身让出空间，再准备扑正手"].filter(Boolean).join(" ")
  if (tech === "bhTurnFlip") reason = (reason ? reason + " " : "") + "低频变化手段，按自己的熟练程度选择。"
  if (tech === "bhPenhold") reason = [reason, "仅适用于用球拍正面击球的传统直拍反手推挡"].filter(Boolean).join(" ")
  if (kind === "cut") reason = [reason, "控制变化手段，需要熟练的侧向摩擦"].filter(Boolean).join(" ")
  if (c.halfLong && ["loop", "counter"].includes(kind)) {
    reason = [reason, "来球刚过底线，缩短引拍，在台外留出触球空间。"].filter(Boolean).join(" ")
  }
  // Clearing the sideline frees the racket but does not put the player
  // beside a short, wide ball. A compact hit still needs the step forward.
  const nearNetSide = (["loop", "counter"].includes(kind) || (isHit && c.nearSideExit)) &&
    contact?.clearance?.sideCenter > 0 && contact?.distToEndline > .35
  if (nearNetSide) {
    const stepCue = isHit ? "球从近网侧边出台，先往侧前方上步，能在身前抢到高点再打。" :
      "球从近网小三角出台，离底线还远。要完整引拍，得快速上步并避开台角。"
    reason = [reason, stepCue].filter(Boolean).join(" ")
  }
  const bodyCondition = positioning.reachStatus !== "reachable"
  const facts = {
    incoming: c, contactHeight, phase: contact?.verticalPhase, nearNetSide, inTableContact, highEnough,
    lateKnock, marginalHit, loopUnderPressure, bodyCondition, isShortDeadForehandTouch, technicalCondition: Boolean(reason),
    elbowJam: positioning.bodyRelativeSide?.zone === "jammedElbow",
    halfLongSwing: c.halfLong && ["loop", "counter"].includes(kind),
    requiresStep: inTableContact && [...blocks, "drive", "hit", "pipHit"].includes(kind),
    slowBorrow: ["block", "drive"].includes(kind) && !c.strong && !c.highArc && c.pace < 4.5,
  }
  if (bodyCondition) reason = [reason, positioning.note || "移动时间偏紧，需提前到位。"].filter(Boolean).join(" ")
  return {
    allowed: true,
    conditional: Boolean(reason),
    facts,
    contactState: contact,
    reason,
    effort: strokeEffort(tech),
    rubberFit,
    contactEval,
    positioning,
    contactTime: bestWindow?.t ?? null,
    defaultContactTime: contactEval.best?.t ?? null,
    contactRange: contactEval.windowRange,
    contactRegime,
    clearanceStatus: effectiveClearanceStatus,
    clearanceNote: effectiveClearanceNote,
  }
}
const optionCache = new WeakMap()

export function strokePlacementIssue(shot, result) {
  if (!result?.valid) return ""
  if (STROKES[shot.tech]?.kind === "short" && !result.short) {
    const edge = result.exit?.edge === "side" ? "侧边" : "底线"
    return "这板摆短预计从" + edge + "出台。请把落点往网前移，或改选普通搓。"
  }
  if (["fhPush", "bhPush"].includes(shot.tech) &&
      (result.short || result.zone?.endsWith("-short") || Math.abs(result.landing?.[1]) < .62 * COURT.halfLength)) {
    return "这板劈长预计落得不够深。请把落点移向底线，或改选普通搓。"
  }
  return ""
}

function defaultTarget(tech) {
  return ["short", "softBlock", "wipe", "antiBump"].includes(STROKES[tech].kind) ? "mid-short" : "mid-long"
}

function receiveFilter(incoming, preferences) {
  return incoming.isServe && incoming.receiver === "opponent" ? receiveSelection(preferences) : null
}

export function emptySuggestionReason(incoming, hands, preferences) {
  if (!incoming?.valid) return "上一板待调整。"
  const selected = receiveFilter(incoming, preferences)
  if (!selected) return "这球暂时没有推荐接法。可以调整上一板，或点「自选技术」。"
  if (!selected.size) return "对手常用解法未勾选，可在双方设置修改。"
  return [...selected].some(tech => assessStroke(incoming, tech, hands).allowed)
    ? "这些接法能用，但还没找到能上台的落点。试试调整来球或自己选落点。"
    : "勾选的接法不适合这球或这面胶皮，试试其他接法。"
}

function rubberOptions(add, rubber, lane, diagonal, incoming, c, hands) {
  const short = incoming.short
  const earlyTable = !short && hasEarlyInTableWindow(incoming, hands)
  const under = c.spin === "under"
  const shortTarget = lane + "-short"
  const offer = (suffix, zone = diagonal) => {
    const tech = lane + suffix
    add(tech, zone, techniqueDescription(tech))
  }
  if (LONG_RUBBERS.includes(rubber)) {
    if (under) {
      for (const suffix of short || earlyTable ? ["Scrape", "PipPush"] : ["PipPush", "Scrape"]) offer(suffix)
      if (!short || c.height >= COURT.net + .055) offer("PipHit")
      if ((short || earlyTable) && c.strongSide) offer("Swipe", "mid-long")
      offer("SoftBlock", shortTarget)
    } else {
      if (c.spin === "top") offer("Knock", "mid-long")
      offer("Block")
      offer("SoftBlock", shortTarget)
      if (!short || c.height >= COURT.net + .055) offer("PipHit")
      if (c.spin === "neutral" && !c.rushed) offer("Scrape", "mid-long")
      if (c.strongSide && c.spin === "top") offer("Squeeze", "mid-long")
    }
  } else if (ANTI_RUBBERS.includes(rubber)) {
    if (under) {
      offer("AntiLift")
      offer("AntiBump", shortTarget)
    } else {
      offer("Block")
      offer("SoftBlock", shortTarget)
      offer("PunchBlock")
      if (!c.rushed) {
        offer("AntiTap")
        offer("AntiBrush", short || earlyTable ? shortTarget : diagonal)
      }
    }
    if (!c.rushed) offer("AntiHit")
  } else if (short) {
    if (!under && !c.strongSide) offer("Flip")
    offer("Touch", shortTarget)
    offer("PushControl", diagonal)
    offer("Push", "mid-long")
    if (under || c.strongSide) offer("Flip")
    if (!under) offer(lane === "fh" ? "Hit" : "Punch")
    // A popped-up short push can be hit on the rise. assessStroke still
    // checks actual height, total spin, space and preparation.
    else if (c.height >= COURT.net + .055) {
      offer(lane === "bh" ? "PunchUnder" : rubber === "short" ? "HitUnder" : "RawHitUnder")
    }
    offer("Block")
  } else if (under) {
    // R10/P1-2: remove legacy c.low (17cm) cliff on short pips FH underspin & wire early in-table windows!
    if (lane === "fh" && rubber === "short") {
      offer("LiftUnder")
      offer("HitUnder")
    }
    if (lane === "fh" && rubber === "raw") {
      offer("RawLiftUnder")
      offer("RawHitUnder")
    }
    if (lane === "bh") {
      offer(rubber === "raw" ? "LiftUnder" : "ShortLiftUnder")
      offer("PunchUnder")
    }
    offer("PushControl", "mid-long")
    if (c.sideExit || earlyTable || hasEarlyInTableWindow(incoming, hands, lane + "Push")) offer("Push", "bh-long")
    if (earlyTable || hasEarlyInTableWindow(incoming, hands, lane + "Touch")) offer("Touch", "mid-short")
    if (earlyTable) offer("Flip", diagonal)
  } else {
    if (earlyTable) {
      if (!c.strongSide) offer("Flip")
      offer("Touch", "mid-short")
      if (c.spin === "neutral") {
        offer("PushControl", "mid-long")
        offer("Push", "bh-long")
      }
      if (c.strongSide) offer("Flip")
    }
    if (c.rushed) offer("Block")
    if (lane === "fh") offer("Hit")
    else {
      if (rubber === "short") offer("FlatPush")
      offer("Drive")
      offer("Punch")
      offer("LoopTop")
    }
    if (!c.rushed) offer("Block")
  }
}

export function optionsFor(incoming, hands, preferences = [], { expanded = false, twiddle = false, allPlacements = false, previousOrigin, previousShot, playerContext, observedTechniques = [], tDecisionFromShot = null, mode = "match" } = {}) {
  if (!incoming?.valid) return []
  const selected = receiveFilter(incoming, preferences)
  const prevRef = previousShot ?? previousOrigin
  const prevKey = previousShot ? [previousShot.origin, previousShot.tech, previousShot.isServe] : previousOrigin
  const key = JSON.stringify([hands.myHand ?? "right", hands.hand, hands.rubbers ?? hands.steps?.[0]?.rubbers, selected && [...selected], expanded, twiddle, allPlacements, prevKey, playerContext ?? null, observedTechniques, tDecisionFromShot, mode])
  if (optionCache.get(incoming)?.has(key)) return optionCache.get(incoming).get(key)
  const c = readIncoming(incoming), mixed = playerHand("me", hands) !== playerHand("opponent", hands)
  // R08/R10: do NOT gate HighUnder vs RushUnder (or pivotHigh vs pivotRush) on a single 17 cm cliff;
  // both are evaluated smoothly by `applyRecommendationPolicy` using actual contact & multi-factor fit.
  const isChopperStyle = playerContext?.style === "chopper"
  // For middle-lane balls, determine body/elbow-relative hitting side from actual contact coordinates.
  let midSide = { zone: "unknown", relBody: 0, relElbow: 0 }
  if (c.lane === "mid" && (incoming.reboundStates?.length || incoming.contact?.p)) {
    const startState = resolvePlayerStartState(playerContext, incoming, hands, prevRef, playerContext?.readiness ?? "normalReady")
    const probeT = incoming.short ? .11 : Math.min(incoming.apex?.time ? incoming.apex.time + .04 : .19, (incoming.playableWindow?.end ?? .30) - .02)
    const probeState = incoming.reboundStates?.length
      ? sampleTrajectoryAt(incoming, Math.max(.07, probeT), {
        clock: "bounce",
        travel: incoming.travel ?? (incoming.actor ? (incoming.actor === "me" ? 1 : -1) : 1),
        receiverForehandSign: hands && incoming.receiver ? forehand(incoming.receiver, hands) : (incoming.receiverForehandSign ?? 1),
        court: COURT,
      })
      : null
    const sampleP = probeState?.p ?? incoming.contact?.p
    const frame = sampleP ? worldToReceiverFrame(sampleP, incoming, hands) : null
    if (frame) midSide = classifyBodyRelativeSide(frame.fhX, startState.body.fhX)
  }
  const preferFhOnMid = c.lane === "mid" && midSide.zone === "fhPocket"
  const lanes = c.lane === "mid" ? (preferFhOnMid ? ["fh", "bh"] : ["bh", "fh"]) : [c.lane]
  // Twiddling changes the rubber, never the body side or the ball's frame.
  const hittingFace = face => twiddle ? (face === "fh" ? "bh" : "fh") : face
  const candidates = [], add = (tech, zone, reason) => candidates.push({ tech, zone, reason })
  for (const lane of lanes) {
    const fh = lane === "fh", diagonal = (mixed ? fh ? "bh" : "fh" : lane) + "-long"
    const side = c.sideExit ? "先跟住出边方向，让出空间。" : ""
    const rubber = rubberFor(hands, incoming.receiver, hittingFace(lane))
    if (rubber !== "inverted") {
      const canChop = LONG_RUBBERS.includes(rubber) && !incoming.short && c.spin === "top"
      const chop = () => add(lane + "Chop", "mid-long", techniqueDescription(lane + "Chop"))
      if (canChop && isChopperStyle) chop()
      rubberOptions(add, rubber, lane, diagonal, incoming, c, hands)
      if (canChop && !isChopperStyle) chop()
      continue
    }
    if (incoming.short) {
      if (c.spin === "under") {
        const flip = lane + "Flip"
        const height = contactFor(incoming, flip)?.p[2] ?? incoming.apex?.height
        // A high contact alone does not make a heavily sidespinning serve easy to flick.
        const manageableSpin = Math.abs(incoming.top) < 100 && c.combinedSpin < 190
        if (manageableSpin && height >= COURT.net + .04)
          add(flip, diagonal, "下旋较轻、触球点较高，可迎前挑打。")
        const deepForehandReceive = incoming.isServe && fh && c.lane === "fh" && Math.abs(incoming.side) >= 50
        const touch = [lane + "Touch", "mid-short", "抢上升期轻触，控低、控短，限制对手直接上手。"]
        const fastPush = [lane + "Push", "bh-long", "抢上升期迎前，劈到底线，压缩对手起板时间。"]
        const push = [lane + "PushControl", deepForehandReceive ? "bh-long" : "mid-long", "来球带下旋，摩擦送深，比劈长更容易控制节奏。"]
        // Against a short sidespin-backspin serve to the forehand, prepare the two
        // deep backhand replies first. Each must still pass the trajectory checks.
        const controlOptions = deepForehandReceive ? [push, fastPush, touch] : [touch, fastPush, push]
        for (const option of controlOptions) add(...option)
        add(fh ? "fhFlip" : "banana", diagonal, "到位后主动摩擦，台内抢先上手。")
        if (!fh) add("bhFlip", diagonal, "在高点附近挑打；低而转的下旋需要更多向上摩擦。")
        else add("banana", diagonal, "提前移动到正手位，留出反手拧拉空间。")
      } else {
        const flatPush = [lane + "FlatPush", "bh-long", "在上升期迎前推向反手底线；有侧旋时先校正拍形。"]
        const firstPush = incoming.isServe && c.spin === "top" && !c.strong && !c.rushed
        if (firstPush) add(...flatPush)
        add(fh ? "fhFlip" : "banana", diagonal, "上步迎高点，主动发力。")
        if (!fh) add("bhFlip", "mid-long", "小动作向前，抢节奏。")
        else add("banana", diagonal, "提前移动到正手位，反手摩擦上手。")
        add(lane + "Touch", "mid-short", "抢早卸力，控制回球高度。")
        if (!firstPush) add(...flatPush)
        if (c.spin === "neutral") {
          add(lane + "PushControl", "mid-long", "拍形少后仰，主动摩擦控低。")
          add(lane + "Push", "bh-long", "收住拍形，快速送深。")
        }
        if (!fh && c.spin === "top") add("bhSideCut", "mid-long", "侧向摩擦，改变旋转与节奏。")
        if (c.spin === "top") add(lane + "SoftBlock", lane + "-short", "在身前减力，控制回球长度。")
      }
      if (!fh) add("bhPunch", diagonal, "台内来球明显冒高且旋转较弱时，可抢点弹击。")
      else add("fhHit", diagonal, "台内来球明显冒高且旋转较弱时，可迎前快攻。")
    } else if (c.spin === "under") {
      const high = [lane + "HighUnder", diagonal, side + "以摩擦提拉为主，先稳住弧线。"]
      const rush = [lane + "RushUnder", "mid-long", side + "到位后向前加速，冲击衔接点。"]
      // Add both HighUnder and RushUnder without gating on the legacy 17 cm cliff;
      // R08 applyRecommendationPolicy orders or ties them smoothly from actual contact & multi-factor fit.
      add(...high); add(...rush)
      add(lane + "PushControl", "mid-long", "不便上手或早接控制时搓深，先稳住这一板。")
      const earlyTable = hasEarlyInTableWindow(incoming, hands)
      if (c.sideExit || earlyTable || hasEarlyInTableWindow(incoming, hands, lane + "Push"))
        add(lane + "Push", "bh-long", "抢上升期迎前劈深，不一定要等球完全出台。")
      if (earlyTable || hasEarlyInTableWindow(incoming, hands, lane + "Touch"))
        add(lane + "Touch", "mid-short", "球尚在台面上方时抢早轻触摆短，限制对手直接上手。")
      if (earlyTable) {
        add(fh ? "fhFlip" : "banana", diagonal, "球仍在台内高点时段时可主动摩擦上手。")
        if (fh) add("banana", diagonal, "球仍在台内时可跨步正手位反手拧拉。")
      }
    } else if (!c.rushed && (c.spin === "neutral" || (!c.highArc && c.pace < 5.8 && !c.strong))) {
      const earlyTable = hasEarlyInTableWindow(incoming, hands)
      if (earlyTable) {
        add(lane + "FlatPush", "bh-long", "球在台面上方时迎前推长；有侧旋时先校正拍形。")
        add(lane + "Touch", "mid-short", "球尚在台内上升期时抢早卸力摆短。")
        add(fh ? "fhFlip" : "banana", diagonal, "球仍在台内高点时迎前主动上手。")
        if (fh) add("banana", diagonal, "提前跨步正手位，趁球未出台反手拧拉。")
        if (c.spin === "neutral") {
          add(lane + "PushControl", "mid-long", "拍形少后仰，台上早搓控低。")
          add(lane + "Push", "bh-long", "收住拍形，台上早劈送深。")
        }
      }
      add(lane + "LoopTop", diagonal, side + "来球冲力不强，发力拉。")
      if (!fh) {
        add("bhRip", diagonal, "近台迎前摩擦，抢在来球上升阶段发力。")
        add("bhFlatPush", "bh-long", "来球冲力不大，可小动作迎前推深。")
      }
      if (!fh) add("bhPunch", "bh-long", "较高的弱旋转球可短促弹击。")
      if (fh) add("fhHit", diagonal, "来球有高度，可以紧凑地向前快攻。")
      if (c.pace >= 4.5) add(lane + "Drive", diagonal, "有一定来速时，小动作迎前。")
    } else {
      const drive = [lane + "Drive", diagonal, "紧凑引拍，借来球速度衔接。"]
      const block = [lane + "Block", "mid-long", "稳住拍面，小动作防回去。"]
      const counter = [fh ? "fhCounter" : "bhCounter", diagonal, c.rushed ? "若已判断好线路，可在身前紧凑反击。" : "来球留有时间，主动摩擦反击。"]
      const chop = [lane + "Chop", "mid-long", isChopperStyle ? "削攻打法主动退步，向下削防转下旋。" : "已退台且留有挥拍空间时，可向下削防转下旋。"]
      if (isChopperStyle && c.spin === "top") add(...chop)
      if (c.rushed) { add(...block); add(...drive); add(...counter) }
      else if (c.highArc) { add(...counter); add(...block); add(...drive) }
      else { add(...drive); add(...block); add(...counter) }
      if (!fh) {
        add("bhCounterLoop", diagonal, "对手拉起后，有空间可用较完整的反手弧圈反击。")
        add("bhSideCut", "mid-long", "熟练时用侧切改变节奏。")
      }
      // The 180 ms reference can still be rushed while a later legal
      // contact has slowed down. Strong spin is a reason to prepare,
      // not a reason to drop a stroke before its own assessment.
      const loop = lane + "LoopTop"
      const late = incoming.follow && contactFor(incoming, loop, hands)
      if (late?.available) {
        const actual = readIncoming(incoming, late)
        if (!actual.rushed && !actual.highArc && actual.pace < 5.8) {
          add(loop, diagonal, "有引拍空间时迎前拉，先压住回球弧线。")
        }
      }
      add(lane + "SoftBlock", lane + "-short", "减力控短，改变下一板的节奏。")
      if (!isChopperStyle && c.spin === "top") add(...chop)
    }
  }
  if (!incoming.short && c.lane !== "fh") {
    // A pivot uses the forehand face even when the ball arrives on the backhand side.
    if (c.spin === "under") {
      if (!c.rushed && !c.sideExit) {
        add("pivotHigh", "fh-long", "提前侧身，用正手加转起板。")
        add("pivotRush", "fh-long", "提前侧身，用正手前冲抢攻。")
      }
    } else {
      add("pivotLoopTop", "fh-long", "侧身让出正手空间，抢拉反手侧的长球。")
    }
  }
  if (c.lane === "mid") {
    const secondPrefix = preferFhOnMid ? "bh" : "fh"
    const firstAlt = candidates.findIndex(x => x.tech.startsWith(secondPrefix))
    if (firstAlt > 1) candidates.splice(1, 0, ...candidates.splice(firstAlt, 1))
  }
  const activeGroupCount = Array.isArray(preferences) && !preferences.includes("none") ? preferences.length : 0
  const hasDefaultMatch = selected ? candidates.some(cand => selected.has(cand.tech)) : true
  // Only expand non-default/uncommon techniques from `selected` when:
  // 1) caller explicitly requested `expanded`, OR
  // 2) user explicitly narrowed preferences to a focused subset (<= 3 groups) or none of the default candidates matched.
  // Unchecking an inapplicable group (leaving most groups checked) acts purely as a filter and never expands unrelated strokes.
  const explicitTargetedFocus = Boolean(selected && selected.size > 0 && (!hasDefaultMatch || (activeGroupCount > 0 && activeGroupCount <= 3)))
  if (expanded && incoming.follow) {
    const techniques = selected ?? Object.keys(STROKES).filter(tech => !STROKES[tech].legacy && !STROKES[tech].menuTech)
    for (const tech of techniques) add(tech, defaultTarget(tech), techniqueDescription(tech))
  } else if (explicitTargetedFocus) {
    for (const tech of selected) add(tech, defaultTarget(tech), techniqueDescription(tech))
  }
  const observedSet = new Set(observedTechniques)
  for (const tech of observedSet) if (STROKES[tech]) add(tech, defaultTarget(tech), techniqueDescription(tech))
  const seen = new Set()
  const evaluate = candidate => {
    const tech = candidate.tech
    if ((selected && !selected.has(tech)) || seen.has(tech)) return []
    const face = hittingFace(strokeFace(tech))
    const primary = assessStroke(incoming, tech, hands, previousOrigin, { playerContext, previousShot, face })
    const bestWin = primary.contactEval?.best
    const timing = earlyDriveTime(incoming, tech, primary)
    const defaults = primary.contactEval?.windows ?? []
    const windows = timing == null ? defaults : [{ t: timing }, ...defaults.filter(w => w.t !== timing)]
    // A different time can change contact height, spin, arm space AND the
    // relevant technique conditions. Cache complete checks within this call.
    const checks = new Map([[bestWin?.t, primary]])
    const checkWindow = win => {
      if (!checks.has(win?.t)) checks.set(win?.t, assessStroke(incoming, tech, hands, previousOrigin, {
        playerContext, previousShot, face, contactTime: win.t,
      }))
      return checks.get(win?.t)
    }
    const assessment = primary.allowed ? primary : windows.map(checkWindow).find(check => check.allowed)
    if (!assessment) return []
    seen.add(tech)
    const option = {
      ...candidate,
      face: assessment.rubberFit.face,
      effort: assessment.effort,
      allowed: true,
      conditional: assessment.conditional,
      condition: assessment.reason,
      pressure: c.pressure,
      positioning: assessment.positioning,
      contactTime: assessment.contactTime,
      defaultContactTime: assessment.defaultContactTime,
      facts: assessment.facts,
      contactRange: assessment.contactRange,
      contactRegime: assessment.contactRegime,
      clearanceStatus: assessment.clearanceStatus,
      clearanceNote: assessment.clearanceNote,
    }
    if (!incoming.follow) return [option]
    if (!incoming.receiver) return []
    const zonesToTry = tacticalZonesForStroke(tech, candidate.zone, {
      allPlacements,
      includeShallow: Boolean(explicitTargetedFocus || candidate.fallback || observedSet.has(tech)),
    })
    const orderedWindows = windows.length ? windows : [bestWin]
    const validRoutes = []
    const failedRoutes = []
    function evaluateZone(zone, times, initial = null) {
      let matched = initial
      let lastFailure = null
      for (const win of times) {
        const check = checkWindow(win)
        if (!check.allowed) {
          lastFailure = { kind: check.rejectionKind || "inapplicable", reason: check.reason }
          continue
        }
        const shot = { tech, zone, ...(twiddle ? { face } : {}), ...(win?.t != null ? { contactTime: win.t } : {}) }
        const result = simulateReturn(incoming, shot, incoming.receiver, hands)
        const failure = classifyRouteFailure(shot, result, zone)
        if (result?.valid && failure.kind === "none" && !strokePlacementIssue(shot, result)) {
          const pos = check.positioning
          const lineQuality = evaluateLineQuality(incoming, shot, result, hands, { positioning: pos })
          const st = check.contactState
          const qualityWarn = lineQuality?.isPoorQuality ? lineQuality.qualityFlags[0] : ""
          const cond = check.conditional || Boolean(lineQuality?.isPoorQuality || lineQuality?.requiresPrecision || lineQuality?.kinematics.softBlockNeedsDrive)
          const condText = [check.reason, lineQuality?.executionCaveat, qualityWarn].filter(Boolean).join(" ")
          const route = {
            ...option,
            zone,
            conditional: cond,
            condition: condText,
            positioning: pos,
            pressure: check.facts.incoming.pressure,
            facts: check.facts,
            lineQuality,
            _simResult: result,
            contactTime: result.contactTime ?? win?.t ?? null,
            contactRange: check.contactRange,
            contactRegime: check.contactRegime,
            clearanceStatus: check.clearanceStatus,
            clearanceNote: check.clearanceNote,
            contactState: st ? {
              t: st.tFromBounce,
              tFromShot: st.tFromShot,
              p: st.p,
              centerHeight: st.centerHeight,
              horizontalSpeed: st.horizontalSpeed,
              top: st.top,
              side: st.side,
              bottomHeight: st.bottomHeight,
              verticalPhase: st.verticalPhase,
              overTableCenter: st.overTableCenter,
              overTableBody: st.overTableBody,
            } : null,
          }
          if (!matched || compareRouteCandidates(route, matched, zone) < 0) matched = route
          // Try a different contact when the first one is late, cramped or
          // poor. A stroke-specific caveat alone is not a timing failure.
          if (!lineQuality?.isPoorQuality && !lineQuality?.requiresPrecision && !lineQuality?.kinematics.softBlockNeedsDrive &&
              pos.reachStatus === "reachable" &&
              !(timing === win.t && check.conditional && !primary.conditional) &&
              !check.facts.lateKnock && !check.facts.marginalHit && check.clearanceStatus !== "unconfirmed") break
          continue
        }
        lastFailure = failure
      }
      if (!matched && lastFailure) {
        failedRoutes.push({ zone, kind: lastFailure.kind, reason: lastFailure.reason })
      }
      return matched
    }
    for (const zone of zonesToTry) {
      const matched = evaluateZone(zone, orderedWindows)
      if (matched) validRoutes.push(matched)
    }
    // Representative times can all fail the spin or bounce goal. Pay for
    // a second pass only if no viable line exists. Keep the same targets,
    // checks and actual contact times in the menu and recommendations.
    if (validRoutes.every(route => route.lineQuality.isPoorQuality || route.lineQuality.requiresPrecision)) {
      const extra = reserveContactTimes(primary.contactEval, orderedWindows.map(w => w.t)).map(t => ({ t }))
      if (extra.length) {
        const earlier = new Map(validRoutes.map(r => [r.zone, r]))
        validRoutes.length = failedRoutes.length = 0
        for (const zone of zonesToTry) {
          const found = evaluateZone(zone, extra, earlier.get(zone))
          if (found) validRoutes.push(found)
        }
      }
    }
    if (!validRoutes.length) return []
    // Compare all tactically distinct routes BEFORE picking the representative route for this technique
    // (removes early-stop on first legal zone without flooding the first screen with duplicates).
    validRoutes.sort((a, b) => compareRouteCandidates(a, b, candidate.zone))
    if (allPlacements) {
      return validRoutes.map(r => ({ ...r, failedRoutes }))
    }
    const [best, ...others] = validRoutes
    return [{
      ...best,
      alternativeRoutes: others.map(o => ({
        zone: o.zone,
        contactTime: o.contactTime,
        defaultContactTime: o.defaultContactTime,
        contactRegime: o.contactRegime,
        conditional: o.conditional,
        lineQuality: o.lineQuality,
      })),
      failedRoutes,
    }]
  }
  const options = candidates.flatMap(evaluate)
  if (!options.length && selected && !explicitTargetedFocus && !expanded) {
    // A nominal group match may have failed reach/spin/placement checks.
    // Retry only explicitly selected groups, still using the same checks.
    for (const tech of selected) {
      options.push(...evaluate({ tech, zone: defaultTarget(tech), reason: techniqueDescription(tech), fallback: true }))
    }
  }
  if (!options.length && !selected) {
    for (const lane of lanes) {
      if (!["short", "raw"].includes(rubberFor(hands, incoming.receiver, hittingFace(lane)))) continue
      for (const suffix of ["PushControl", "Push", "Touch", "Flip", "Block"]) {
        const tech = lane + suffix
        // The conservative fallback may need to search both lengths.
        seen.delete(tech)
        options.push(...evaluate({ tech, zone: defaultTarget(tech), reason: techniqueDescription(tech), fallback: true }))
      }
    }
  }
  // Attach lightweight per-option decision timeline (initiation deadline, shared preparation group, switch window).
  for (const opt of options) {
    opt.decisionTimeline = evaluateDecisionTimeline(opt, incoming, options, { tDecisionFromShot })
    if (tDecisionFromShot != null && opt.decisionTimeline?.liveStatus === "replayOnlyMissed") {
      opt.conditional = true
      opt.condition = [opt.condition, opt.decisionTimeline.liveNote].filter(Boolean).join(" ")
    }
  }
  const ranked = applyRecommendationPolicy(options, incoming, hands, {
    mode,
    playerContext,
    tDecisionFromShot,
  })
  if (!optionCache.has(incoming)) optionCache.set(incoming, new Map())
  optionCache.get(incoming).set(key, ranked)
  return ranked
}

// The board chooses a role. A feasible opponent reply is a branch to
// rehearse, not our match choice or an inferred usage frequency.
function preparationTier(option) {
  if (option.positioning?.reachStatus === "missed" || option.decisionTimeline?.liveStatus === "replayOnlyMissed") return 3
  if (option.lineQuality?.isPoorQuality) return 2
  return Number(Boolean(option.conditional))
}

export function boardOptions(incoming, hands, preferences = [], opts = {}) {
  if (incoming?.receiver !== "opponent") return optionsFor(incoming, hands, preferences, opts)
  const feasible = optionsFor(incoming, hands, preferences, { ...opts, mode: "feasibleOnly" })
  // Preserve the generator's stable order inside each tier. Do not mutate
  // the shared feasible-only cache (also used by prediction and training).
  return [...feasible].sort((a, b) => preparationTier(a) - preparationTier(b))
}

export function evaluateTwoBranchRecovery(incoming, shot, actor, hands, playerContext, { previousShotOrOrigin } = {}) {
  return runTwoBranchRecovery(incoming, shot, actor, hands, playerContext, {
    optionsForFn: optionsFor,
    previousShotOrOrigin,
  })
}

export function compareRoutesForStroke(incoming, tech, targets, actor, hands, opts = {}) {
  return runCompareRoutesForStroke(incoming, tech, targets, actor, hands, { ...opts, optionsForFn: optionsFor })
}

export function compareHighVsForwardLoop(incoming, side, zone, actor, hands, opts = {}) {
  return runCompareHighVsForwardLoop(incoming, side, zone, actor, hands, { ...opts, optionsForFn: optionsFor })
}

export function evaluatePerturbationRobustness(baseBall, plannedShot, scenarios, actor, hands, opts = {}) {
  return runPerturbationRobustness(baseBall, plannedShot, scenarios, actor, hands, { ...opts, optionsForFn: optionsFor })
}

export function predictOpponentResponses(incoming, hands, opts = {}) {
  return runPredictOpponentResponses(incoming, hands, { ...opts, optionsForFn: optionsFor })
}

export function analyzeBoardRole(mode, boardIndex, incoming, hands, opts = {}) {
  return runAnalyzeBoardRole(mode, boardIndex, incoming, hands, { ...opts, optionsForFn: optionsFor })
}

export function buildTwoByTwoRollout(mode, serve, hands, opts = {}) {
  return runBuildTwoByTwoRollout(mode, serve, hands, { ...opts, optionsForFn: optionsFor })
}
function optionToCleanStep(opt) {
  const step = { tech: opt.tech, zone: opt.zone }
  if (opt.face && opt.face !== strokeFace(opt.tech)) step.face = opt.face
  if (
    opt.contactTime != null &&
    Number.isFinite(opt.contactTime) &&
    (opt.defaultContactTime == null || Math.abs(opt.contactTime - opt.defaultContactTime) > 1e-4)
  ) {
    step.contactTime = normalizeContactTime(opt.contactTime)
  }
  return step
}

function openingChoices(incoming, hands, preferences, opts) {
  return boardOptions(incoming, hands, preferences, opts)
    .filter(o => preparationTier(o) < 2)
    .sort((a, b) => preparationTier(a) - preparationTier(b))
}

function replyCue(reply) {
  if (!reply.conditional) return ""
  if (reply.lineQuality?.requiresPrecision) return "这条线贴网，也要防回球稍高。"
  if (reply.facts?.nearNetSide) return "注意对手能不能让开台角。"
  if (reply.facts?.elbowJam) return "先看对手能否让开身位。"
  if (reply.facts?.lateKnock) return "对手抢不到上升期，还要防挡回来。"
  if (reply.facts?.slowBorrow || reply.lineQuality?.kinematics.softBlockNeedsDrive) return "对手若没补上力，还要防短球。"
  if (reply.positioning?.movementTight) return "对手赶球时，别提前押这条线。"
  return "把这条线当作备选变化来练。"
}

function buildBranches(mode, hands, serve, saved, preferences, limit, preferredTech) {
  const serveActor = shotActor(mode, 0)
  const incoming = simulateServe(serve, serveActor, hands)
  const routes = []
  const options = openingChoices(incoming, hands, preferences, { allPlacements: !!preferredTech, expanded: !!preferredTech })
  const seconds = preferredTech ? options.filter(option => option.tech === preferredTech) : options.slice(0, 4)
  for (const second of seconds) {
    const secondStep = optionToCleanStep(second)
    const secondBall = simulateReturn(incoming, secondStep, shotActor(mode, 1), hands)
    if (!secondBall?.valid) continue
    const thirdOptions = openingChoices(secondBall, hands, [], { previousOrigin: incoming.origin, previousShot: incoming })
    for (const third of thirdOptions.slice(0, mode === "serve" ? 2 : 1)) {
      const thirdStep = optionToCleanStep(third)
      const thirdBall = simulateReturn(secondBall, thirdStep, shotActor(mode, 2), hands)
      if (!thirdBall?.valid) continue
      const fourth = mode === "receive" ? openingChoices(thirdBall, hands, [], { previousOrigin: secondBall.origin, previousShot: secondBall }).find(option =>
        simulateReturn(thirdBall, optionToCleanStep(option), "me", hands)?.valid) : null
      if (mode === "receive" && !fourth) continue
      const fourthStep = fourth ? optionToCleanStep(fourth) : null
      const steps = fourthStep ? [serve, secondStep, thirdStep, fourthStep] : [serve, secondStep, thirdStep]
      if (!saved.has(patternKey(mode, hands, steps))) {
        const last = fourth || third
        const reply = fourth ? third : second
        const replyBall = fourth ? thirdBall : secondBall
        const face = RUBBERS[replyBall.rubber]
        const surface = face?.shortName ?? face?.name ?? ""
        const replyName = reply.facts?.isShortDeadForehandTouch ? "正手碰" : STROKES[reply.tech].name
        const requirement = last.conditional && last.condition ? last.condition.trim().replace(/。?$/, "。") : ""
        const aim = last.structuredAdvice
        const read = aim?.why || ("来球是" + spinDescription(last.facts?.incoming ?? replyBall) + "。")
        const reason = `假设对手${replyName}（${surface}），回到我方${zoneName(replyBall.zone)}。` + replyCue(reply) +
          `${fourth ? "第四板" : "第三板"}用${STROKES[last.tech].name}到对手${zoneName(last.zone)}。` +
          read + requirement + (aim?.nextBoardWatch ?? "")
        routes.push({ steps, reason })
        if (routes.length === limit) return routes
        break
      }
    }
  }
  return routes
}

// Drills, not forecasts. Contrast a short serve with a deeper ball and
// a change of wing. Try the receiver's non-inverted surface explicitly;
// the actual board solver is still free to find a pivot or a different face.
function differentOpeners(base, mode, hands) {
  const receiver = shotActor(mode, 1)
  const fh = rubberFor(hands, receiver, "fh")
  const bh = rubberFor(hands, receiver, "bh")
  const wing = bh === "inverted" && fh !== "inverted" ? "fh" : "bh"
  const surface = wing === "fh" ? fh : bh
  const long = LONG_RUBBERS.includes(surface)
  const short = SHORT_RUBBERS.includes(surface)
  const other = wing === "bh" ? "fh" : "bh"
  const pairedZone = base.zone.split("-")[0] + "-short"
  const fast = serveShot("topspin", "top", (short ? "mid" : wing) + "-long", "medium", base.position, undefined, "fast")
  const near = serveShot("plain", short ? "under" : "dead",
    surface === "inverted" ? pairedZone : wing + "-short", "medium", base.position)
  const spin = long ? serveShot("plain", "under", wing + "-long", "medium", base.position)
    : serveShot("pendulum", "sideUnder", other + "-short")
  return [
    near, spin, fast,
    serveShot("backhand", "sideTop", "mid-long"),
    serveShot("hook", "sideUnder", wing + "-short"),
    serveShot("plain", "under", pairedZone, "medium", base.position),
    serveShot("reverse", "sideTop", other + "-long"),
  ]
}

export function findIdeas(mode, hands, current, patterns, preferences = [], preferredTech) {
  const saved = new Set(patterns.flatMap(pattern => routineRoutes(pattern.steps)
    .map(steps => patternKey(pattern.mode, pattern, steps))))
  const savedOpeners = new Set(patterns.map(p => patternKey(p.mode, p, [p.steps[0]])))
  const activeOpening = current ? openingKey(mode, hands, current) : null
  const branches = current ? buildBranches(mode, hands, current, saved, preferences, 3, preferredTech) : []
  const reference = current ?? serveShot("pendulum", "sideUnder", "mid-short")
  const openers = []
  const tried = new Set()
  const continuations = new Set()
  for (const candidate of differentOpeners(reference, mode, hands)) {
    const shot = { ...candidate, distance: reference.distance ?? candidate.distance }
    const key = openingKey(mode, hands, shot)
    if (key === activeOpening || tried.has(key) || savedOpeners.has(patternKey(mode, hands, [shot]))) continue
    tried.add(key)
    const [route] = buildBranches(mode, hands, shot, saved, preferences, 1)
    if (!route) continue
    const signature = route.steps.slice(1).map(s => [s.tech, s.face, s.zone].join("/")).join("|")
    if (continuations.has(signature)) continue
    continuations.add(signature)
    openers.push(route)
    if (openers.length === 3) break
  }
  return { branches, openers }
}

export function comparePlacement(result, goal, hands = {}) {
  if (!result || result.status !== "in" || !result.target) return ""
  const dx = result.landing[0] - result.target[0]
  if (Math.abs(dx) > .09) return dx * forehand(result.receiver, hands) > 0
    ? "偏向接球方正手侧" : "偏向接球方反手侧"
  if (result.zone !== goal && Math.abs(result.landing[1] - result.target[1]) > .09) return "落点偏离目标区"
  return ""
}
