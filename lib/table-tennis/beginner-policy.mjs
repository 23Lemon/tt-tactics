import {
  STROKES,
  effectiveStrokeFace,
  forehand,
  handSign,
  normalizeContactTime,
  playerHand,
  shotActor,
  strokeEffort,
  strokeLane,
  zoneName,
} from "./catalog.mjs"
import { simulateReturn, spinDescription, spinProfile, verticalSpin } from "./physics.mjs"
import { reserveContactTimes } from "./contact-windows.mjs"
import { classifyRouteFailure } from "./line-quality.mjs"
import { evaluateUnderspinLoopFit } from "./recommendation.mjs"
import { RUBBERS, rubberFor } from "./rubbers.mjs"
import { receiveSelection } from "./repertoire.mjs"
import { assessStroke, earlyDriveTime, evaluateLineQuality, readIncoming, strokePlacementIssue } from "./tactics.mjs"

// Strict allowed beginner techniques per actual hitting rubber.
// - No 劈长 (fhPush, bhPush) for either side.
// - No 摆短 (fhTouch, bhTouch), no 拧拉/翻挑/侧剌/侧切/抹/削球/防弧/倒板.
// - fhCounter / bhCounterLoop are allowed ONLY for `me` against slow high-arc loops when well-positioned,
//   and displayed as 「正手拉 / 反手拉」.
export const BEGINNER_ALLOWED_TECHS = Object.freeze({
  inverted: new Set([
    "fhPushControl", "bhPushControl",
    "fhFlatPush", "bhFlatPush",
    "fhBlock", "bhBlock", "fhSoftBlock", "bhSoftBlock",
    "bhDrive", "fhDrive",
    "fhHit",
    "fhLoopTop", "bhLoopTop", "fhLoopNeutral", "bhLoopNeutral",
    "fhHighUnder", "bhHighUnder", "fhRushUnder", "bhRushUnder",
    "fhFlip", "bhFlip",
    // Eligibility ceiling, not the default syllabus. Keep the last two
    // labels readable. Only selected slow long underspin branches rehearse
    // a pivot here. Other pivots stay in the full editor.
    "pivotHigh", "pivotRush", "pivotLoopTop", "pivotLoopNeutral",
    "fhCounter", "bhCounterLoop",
  ]),
  short: new Set([
    "fhPushControl", "bhPushControl",
    "fhBlock", "bhBlock",
    "bhDrive", "fhHit",
    "fhLiftUnder", "bhShortLiftUnder",
    "bhPunch", "bhPunchUnder",
  ]),
  raw: new Set([
    "fhPushControl", "bhPushControl",
    "fhBlock", "bhBlock",
    "bhDrive", "fhHit",
    "fhRawLiftUnder", "bhLiftUnder",
    "bhPunch", "bhPunchUnder",
  ]),
  longOx: new Set([
    "fhPipPush", "bhPipPush",
    "fhBlock", "bhBlock", "fhSoftBlock", "bhSoftBlock",
    "fhKnock", "bhKnock",
    "fhScrape", "bhScrape",
  ]),
})

const PRIMARY_ATTACK_GROUPS = new Set([
  "fhLoop", "bhLoop", "pivotLoop",
  "fhLoopUnder", "bhLoopUnder", "pivotLoopUnder",
  "fhHit", "fhFlip", "bhFlip",
  "fhLiftUnder", "bhLiftUnder", "bhPunch", "bhPunchUnder",
])

export { WEAK_UNDERSPIN_MAX_ABS } from "./physics.mjs"

// Pure short-underspin & BH/mid-short underspin openings where a beginner opponent may occasionally
// accidentally push short (keeping pendulumuf benchmark strictly [中间长, 反手长]).
const ACCIDENTAL_SHORT_FAMILIES = new Set(["plain", "pendulum", "reverse"])

const LONG_ZONES = ["bh-long", "mid-long", "fh-long"]
const SHORT_ZONES = ["bh-short", "mid-short", "fh-short"]

// Per-incoming WeakMap cache so repeated UI renders / previews are instant (<0.05ms).
const boardCache = new WeakMap()

export function isSpecialTouchContext(mode, index, incoming, tech, hands) {
  if (!incoming || tech !== "fhBlock") return false
  if (mode !== "serve" || index !== 1) return false
  if (incoming.receiver !== "opponent" || !incoming.isServe || !incoming.short) return false
  if (incoming.zone !== "fh-short") return false
  if (incoming.provenance?.specified?.spin !== "dead") return false
  const c = readIncoming(incoming)
  if (c.spin !== "neutral" || c.strongSide) return false
  return rubberFor(hands, "opponent", "fh") === "inverted"
}

export function isWeakUnderspin(incoming) {
  return Boolean(incoming?.valid && spinProfile(incoming).weakUnder)
}

function isHalfLongLightLoop(tech, incoming) {
  if (!incoming?.valid) return false
  if (!readIncoming(incoming).halfLong) return false
  return tech === "fhHighUnder" || tech === "bhHighUnder" || tech === "pivotHigh"
}

export function isLongZone(zone) {
  return typeof zone === "string" && zone.endsWith("-long")
}

function isIncomingActiveAttack(incoming) {
  if (!incoming || incoming.isServe || !incoming.tech) return false
  const kind = STROKES[incoming.tech]?.kind
  return ["loop", "drive", "flick", "hit", "counter", "rip", "pipHit", "antiHit", "punchBlock"].includes(kind)
}

function isIncomingSlowHighLoop(incoming) {
  if (!incoming?.valid || incoming.isServe) return false
  const c = readIncoming(incoming)
  if (c.spin !== "top" || c.rushed || !c.highArc) return false
  const tech = incoming.tech
  return tech === "fhHighUnder" || tech === "bhHighUnder" || tech === "pivotHigh" ||
    (STROKES[tech]?.kind === "loop" && c.pace <= 5.35 && c.height >= 0.22)
}

function isWideCornerJump(incoming, prevShot, hands) {
  if (!incoming?.valid || !prevShot?.valid || !incoming.landing || !prevShot.origin) return false
  // Only true corner placements (fh-long / bh-long) count as 大角 — never mid-long!
  if (incoming.zone !== "fh-long" && incoming.zone !== "bh-long") return false
  const fhSign = forehand(incoming.receiver, hands)
  const myPrevX = (prevShot.origin[0] ?? 0) * fhSign
  const inX = (incoming.landing[0] ?? 0) * fhSign
  if ((myPrevX > 0.25 && inX < -0.35) || (myPrevX < -0.25 && inX > 0.35)) return true
  const dx = Math.abs((incoming.landing[0] ?? 0) - (prevShot.origin[0] ?? 0))
  return dx >= 0.90
}

export function beginnerTechDisplayName(tech, { isSpecialTouch = false, incoming = null } = {}) {
  if (isSpecialTouch && tech === "fhBlock") return "正手碰"

  const weakUnder = isWeakUnderspin(incoming)
  const halfHang = isHalfLongLightLoop(tech, incoming)

  if (tech === "fhHighUnder" || tech === "fhRushUnder") {
    if (halfHang) return weakUnder ? "正手挂" : "正手挂下旋"
    return weakUnder ? "正手拉" : "正手拉下旋"
  }
  if (tech === "bhHighUnder" || tech === "bhRushUnder") {
    if (halfHang) return weakUnder ? "反手挂" : "反手挂下旋"
    return weakUnder ? "反手拉" : "反手拉下旋"
  }
  if (tech === "pivotHigh" || tech === "pivotRush") {
    if (halfHang) return weakUnder ? "侧身挂" : "侧身挂下旋"
    return weakUnder ? "侧身拉" : "侧身拉下旋"
  }
  if (tech === "pivotLoopTop" || tech === "pivotLoopNeutral") return "侧身拉"
  if (tech === "fhCounter") return "正手拉"
  if (tech === "bhCounterLoop") return "反手拉"

  const map = {
    fhBlock: "正手挡",
    bhBlock: "反手挡",
    fhSoftBlock: "正手挡",
    bhSoftBlock: "反手挡",
    fhLoopTop: "正手拉",
    fhLoopNeutral: "正手拉",
    bhLoopTop: "反手拉",
    bhLoopNeutral: "反手拉",
    bhDrive: "反手拨",
    fhDrive: "正手快带",
    fhHit: "正手快攻",
    fhFlatPush: "正手推",
    bhFlatPush: "反手推",
    fhPushControl: "正手搓",
    bhPushControl: "反手搓",
    fhFlip: "正手挑打",
    bhFlip: "反手挑打",
    fhLiftUnder: "正手小提拉",
    bhShortLiftUnder: "反手小提拉",
    fhRawLiftUnder: weakUnder ? "正手拉" : "正手拉下旋",
    bhLiftUnder: weakUnder ? "反手拉" : "反手拉下旋",
    bhPunch: "反手弹击",
    bhPunchUnder: "反手弹击下旋",
    fhPipPush: "正手拱",
    bhPipPush: "反手拱",
    fhScrape: "正手刮",
    bhScrape: "反手刮",
    fhKnock: "正手磕",
    bhKnock: "反手磕",
  }
  return map[tech] || STROKES[tech]?.name || tech
}

function techGroupKey(tech, isSpecialTouch = false) {
  if (isSpecialTouch) return "fhTouchBlock"
  if (tech === "fhHighUnder" || tech === "fhRushUnder") return "fhLoopUnder"
  if (tech === "bhHighUnder" || tech === "bhRushUnder") return "bhLoopUnder"
  if (tech === "pivotHigh" || tech === "pivotRush") return "pivotLoopUnder"
  if (tech === "fhLoopTop" || tech === "fhLoopNeutral" || tech === "fhCounter") return "fhLoop"
  if (tech === "bhLoopTop" || tech === "bhLoopNeutral" || tech === "bhCounterLoop") return "bhLoop"
  if (tech === "pivotLoopTop" || tech === "pivotLoopNeutral") return "pivotLoop"
  if (tech === "fhBlock" || tech === "fhSoftBlock") return "fhBlock"
  if (tech === "bhBlock" || tech === "bhSoftBlock") return "bhBlock"
  if (tech === "fhLiftUnder" || tech === "fhRawLiftUnder") return "fhLiftUnder"
  if (tech === "bhShortLiftUnder" || tech === "bhLiftUnder") return "bhLiftUnder"
  return tech
}

function isMildBodyCondition(opt) {
  if (!opt.conditional) return true
  const { facts, lineQuality } = opt
  if (!facts || lineQuality?.isPoorQuality || lineQuality?.requiresPrecision || facts.nearNetSide || facts.lateKnock ||
      facts.marginalHit || facts.incoming.strongSide || opt.tech.startsWith("pivot") || facts.loopUnderPressure ||
      lineQuality?.kinematics?.softBlockNeedsDrive || (facts.technicalCondition && !facts.halfLongSwing)) return false
  if (isTightReach(opt) || opt.clearanceStatus === "unconfirmed") return false
  return facts.elbowJam || facts.halfLongSwing
}

function isTightReach(opt) {
  const pos = opt.positioning
  return Boolean(opt.facts?.lateKnock || pos?.movementTight || pos?.reachStatus === "missed" ||
    pos?.reachStatus === "insufficientInfo" || pos?.frontSpaceStatus === "cramped" ||
    (pos?.reachStatus === "conditional" && !opt.facts?.elbowJam))
}

// A slow blocked ball and an actively driven ball can have the same reference
// pace. Use the speed at this stroke's contact, incoming spin, and whether
// the solved blade needs to supply most of the forward normal velocity.
function supportsBeginnerDrive(opt) {
  if (opt.tech !== "bhDrive") return true
  const { incoming, slowBorrow } = opt.facts
  if ((opt.actualRubber === "short" || opt.actualRubber === "raw") && incoming.spin === "neutral") {
    // A compact active drive is still useful when there is too little pace
    // to borrow and too little height to punch. Keep the footwork condition.
    return !opt.facts.inTableContact && !incoming.strongSide && !isTightReach(opt) &&
      !opt.lineQuality?.isPoorQuality && opt.lineQuality?.margins.netRisk !== "tight"
  }
  if (incoming.spin !== "top" || slowBorrow) return false
  return incoming.intent !== "defense" || incoming.rushed || incoming.strong ||
    !opt.lineQuality?.kinematics.needsForwardHelp
}

// One cue at a time. In the opponent's turn the player observes the
// simulated return. In our turn use the contact selected for this stroke.
function longPipsSource(kind) {
  return { pipPush: "拱回", scrape: "刮回", knock: "磕回", block: "挡回", softBlock: "挡回" }[kind]
}

// A large recovery after the previous shot may be the only uncertainty.
// An opponent who has recovered normally can still open, even if a late
// starter would struggle. Rehearse this branch after the control replies.
function preparedOpening(opt) {
  const pos = opt.positioning
  const states = pos?.readinessHypotheses
  return opt.conditional && opt.actualRubber === "inverted" && STROKES[opt.tech].arc === "high" &&
    opt.facts?.bodyCondition && !opt.facts.technicalCondition && !opt.facts.incoming.strongSide &&
    !opt.facts.incoming.rushed && !opt.facts.incoming.sideExit && !opt.tech.startsWith("pivot") &&
    opt.clearanceStatus === "clear" && !opt.lineQuality?.requiresPrecision && !opt.lineQuality?.isPoorQuality &&
    pos.reachStatus === "conditional" && pos.frontSpaceStatus !== "cramped" &&
    states?.prePositioned.reachStatus === "reachable" && states.normalReady.reachStatus === "reachable" &&
    states.rushing.reachStatus === "conditional"
}

function buildOpponentCoachTip(opt, { incoming, hands, isSpecialTouch, isAccidentalShort }) {
  if (isSpecialTouch) return "对方轻碰回长，准备上手"
  if (isAccidentalShort) return "对方搓短，注意上步"
  const sim = opt.simBall
  if (!sim?.valid) return ""
  const kind = STROKES[opt.tech]?.kind
  const rb = opt.actualRubber ?? sim.rubber
  const { spin, weakTop, weakUnder, hasSide } = spinProfile(sim)
  const c = readIncoming(sim)
  if (sim.short) {
    if (hasSide) return "回短带侧旋，准备上步"
    return spin === "under" ? "短球带下旋，准备上步" : "对方回短，准备上步"
  }
  if (c.nearSideExit) return "盯住侧边，准备上步让位"
  if (preparedOpening(opt) && spin === "top") {
    return "对方若到位，防拉" + (c.lane === "fh" ? "正手" : c.lane === "bh" ? "反手" : "中路")
  }

  // This is our preparation while observing the opponent's shot. For a
  // mixed racket the middle is undecided. Do not assume a specific wing.
  const ourLong = hands && (c.lane === "mid"
    ? ["fh", "bh"].every(wing => rubberFor(hands, "me", wing) === "longOx")
    : rubberFor(hands, "me", c.lane) === "longOx")
  const src = rb === "longOx" && longPipsSource(kind)
  if (ourLong && !hasSide) {
    if (spin === "top") {
      if (c.rushed) return "上旋快，赶不上就挡"
      if (kind === "drive") return opt.tech === "bhDrive" ? "拨来上旋，准备早磕" : "快带是上旋，准备早磕"
      if (kind === "flatPush") return "推来带上旋，准备早磕"
      return "盯住上旋，准备抢早磕"
    }
    if (spin === "under") return weakUnder ? "下旋偏弱，准备迎前" : "看清下旋，准备拱或刮"
  }
  if (src) {
    if (hasSide) {
      if (weakTop) return src + "带侧旋和弱上旋"
      if (weakUnder) return src + "带侧旋和弱下旋"
      if (spin === "top") return src + "侧上旋，防侧偏"
      if (spin === "under") return src + "侧下旋，防侧偏"
      return src + "带侧旋，盯落点"
    }
    if (spin === "under") return src + (weakUnder ? "弱下旋，准备迎前" : "是下旋，准备起板")
    if (spin === "top") return src + "是上旋，准备压拍"
    return src + (weakTop ? "弱上旋，准备迎前" : "近似不转，准备迎前")
  }
  if (isWideCornerJump(sim, incoming, hands) && (isIncomingActiveAttack(sim) || c.rushed)) {
    return "盯住大角来球，准备移脚"
  }
  if (c.strongSide) return "侧旋强，盯住落台方向"
  if (isIncomingSlowHighLoop(sim)) return "弧线偏高，盯住上旋"
  if (c.rushed) return "来球快，准备借力挡"
  if (hasSide && spin === "neutral") return "回球带侧旋，先看落点"
  if (spin === "under") {
    if (weakUnder) return c.lane === "mid" ? "中路弱下旋，准备让位" : "回球下旋偏弱，准备迎前"
    if (c.halfLong) return "刚出台，准备小动作起板"
    if (sim.zone === "mid-long") return "中路带下旋，让开再起板"
    return sim.zone === "fh-long" ? "下旋到正手，准备移脚" : "长球带下旋，准备起板"
  }
  if (rb === "short" || rb === "raw") {
    if (spin === "top") {
      if (opt.tech === "bhPunch" || opt.tech === "bhPunchUnder") return "弹来带上旋，准备压拍"
      if (c.lane === "mid") return "上旋到中路，准备让位"
      if (kind === "drive") return opt.tech === "bhDrive" ? "拨来带上旋，准备借力" : "快带是上旋，准备借力"
      return "回球带上旋，准备压拍"
    }
    if (c.lane === "mid") return weakTop ? "中路弱上旋，准备让位" : "中路近似不转，准备让位"
    return weakTop ? "回球弱上旋，准备迎前" : "回球近似不转，准备迎前"
  }
  if (sim.zone === "mid-long") return "回到中路，预留出手空间"
  if (spin === "top") return c.strong ? "上旋较强，准备压拍" : "长球带上旋，准备迎前"
  return weakTop ? "弱上旋，准备主动迎前" : "近似不转，准备上手"
}

function againstLongPips(src, profile, kind, tech, middleVariant) {
  const { spin, weakUnder, weakTop, hasSide } = profile
  if (hasSide) {
    if (spin === "under") return src + "侧下旋，先调拍形"
    if (kind === "flatPush") return src + (spin === "top" ? "侧上旋，压拍推深" : "带侧旋，调拍推稳")
    if (spin === "top") return src + "侧上旋，压拍防偏"
    return src + "带侧旋，先调拍形"
  }
  const prefix = src + (spin === "under" ? (weakUnder ? "弱下旋，" : "是下旋，") :
    spin === "top" ? "是上旋，" : weakTop ? "弱上旋，" : "近似不转，")
  const top = spin === "top"
  if (kind === "loop" || kind === "counter") {
    if (spin === "under") return prefix + (weakUnder ? "稍往上带" : "多加摩擦")
    return prefix + (top ? "压拍迎前拉" : "迎前加摩擦")
  }
  if (kind === "block" || kind === "softBlock") {
    if (top && middleVariant) return prefix + "压拍挡中路"
    return prefix + (top ? "压拍挡稳" : "迎前补力")
  }
  if (kind === "flatPush") return prefix + (top ? "压拍推送" : "迎前推稳")
  if (kind === "drive") return prefix + (tech === "bhDrive" ? "压拍迎前拨" : "压拍快带")
  if (kind === "push") return prefix + (spin === "under" ? "搓稳送长" : "压拍搓稳")
  if (kind === "hit") return prefix + (tech === "bhPunch" || tech === "bhPunchUnder" ? "高点弹击" : "迎前击打")
  if (kind === "flick") return prefix + "抢高点挑"
  if (kind === "knock") return prefix + "抢早下磕"
  if (kind === "pipPush") return prefix + "向前拱"
  return prefix + "调拍侧刮"
}

// The target wing is a training intention. It does not tell us which
// rubber the opponent will actually use after stepping round or twiddling.
function placementCue(opt, hands) {
  const wing = opt.lineQuality?.geometry.opponentWing ?? opt.zone?.split("-")[0]
  const pushing = STROKES[opt.tech]?.kind === "push"
  if (opt.simBall?.short) return "压低回短，守住近台"
  if (wing === "mid") return pushing ? "搓深中路，限制抢攻" : "压住中路，限制变线"
  const target = hands && wing ? rubberFor(hands, "opponent", wing) : null
  if (target === "longOx" && opt.simBall?.valid) {
    const spin = verticalSpin(opt.simBall)
    if (spin === "top") return "盯住长胶，防磕回下旋"
    if (spin === "under") return "搓深后防长胶拱回来"
  }
  if ((target === "raw" || target === "short") && !pushing) return "压深后防对方快挡"
  if (pushing) return wing === "fh" ? "搓深调正手，防斜线" : "搓深压反手，防侧身"
  if (opt.lineQuality?.geometry.type === "downTheLine") return "变直线，回位防大角"
  return wing === "fh" ? "调开正手，防斜线回球" : "压深反手，防对方侧身"
}

export function buildCoachTip(opt, {
  incoming = null,
  prevShot = null,
  hands = null,
  isSpecialTouch = false,
  isAccidentalShort = false,
  compareTargets = false,
  actor = "me",
} = {}) {
  if (actor === "opponent") {
    return buildOpponentCoachTip(opt, { incoming, hands, isSpecialTouch, isAccidentalShort })
  }
  if (!incoming) return ""
  const { tech, facts, lineQuality } = opt
  const { kind, arc } = STROKES[tech]
  const c = facts?.incoming ?? readIncoming(incoming)
  const profile = spinProfile(c)
  const { spin, weakUnder, weakTop, hasSide } = profile
  const loop = kind === "loop" || kind === "counter"
  const block = kind === "block" || kind === "softBlock"
  const mine = opt.actualRubber ?? opt.rubber
  const inKind = STROKES[incoming.tech]?.kind
  const fromPips = incoming.rubber === "raw" || incoming.rubber === "short"
  const needsHelp = lineQuality?.kinematics.needsForwardHelp || facts?.slowBorrow
  const carryFast = block && needsHelp && spin === "top" && (c.rushed || c.strong || c.highArc)
  const short = incoming.short

  // Keep the agreed short title. Distinguish a counter-loop by its
  // space and racket angle cues without adding advanced terms.
  if (kind === "counter") return isWideCornerJump(incoming, prevShot, hands)
    ? "大角先移脚，压拍迎着拉" : "让开身位，压拍迎着拉"
  if (tech.startsWith("pivot")) return "提前到位才侧身拉"
  if (facts?.nearNetSide) return loop ? "上步让开台角再拉" : "侧前上步，抢到高点再打"
  if (facts?.elbowJam) {
    if (loop) {
      if (facts.halfLongSwing) return "让开身位，缩短引拍"
      if (mine === "short") return "让开身位，小提拉起板"
      if (mine === "raw") return weakUnder ? "让开身位，稍往上带" : "让开身位，向前上带"
      if (spin === "under") return weakUnder ? "让开身位，稍往上带" : "让开身位，摩擦起板"
      return opt.zone === "mid-long" ? "让开身位，拉深中路" : "让开身位，迎前拉深"
    }
    if (carryFast) return opt.zone === "mid-long" ? "让开肘，轻送到中路" : "让开身位，迎住挡深"
    if (block && needsHelp) return opt.zone === "mid-long" ? "先让开，补力挡深中路" : "让开身位，迎前补力挡"
    if (block) return opt.zone === "mid-long" ? "让开身位，挡深中路" : "先让开，短动作挡"
    if (kind === "pipPush") return "让开持拍肘，迎前拱"
    if (kind === "scrape") return "让开持拍肘，再侧刮"
    if (kind === "knock") return "先让开，赶不上就挡"
    if (tech === "bhPunch" || tech === "bhPunchUnder") return "先让开，抢到高点再弹"
    if (kind === "push" && short) return opt.zone === "mid-long" ? "上步让开肘，搓深中路" : "上步让开肘，搓低送深"
    if (kind === "push") return opt.zone === "mid-long" ? "让开肘，搓深中路" : "先让开，再搓低送深"
    if (kind === "flatPush") return opt.zone === "mid-long" ? "让开身位，推深中路" : "让开身位，迎前推深"
    if (kind === "drive") return tech === "bhDrive" ? "让开身位，短动作拨" : "让开身位，迎前快带"
    return "球顶身，先让开再接"
  }
  if (isWideCornerJump(incoming, prevShot, hands)) {
    if (loop) return "大角先移脚到位再拉"
    if (carryFast) return opt.zone === "mid-long" ? "移脚迎住，挡到中路" : "移脚迎住，稍往前送"
    if (block && needsHelp && opt.zone === "mid-long") return "移脚补力，挡深中路"
    if (block) return needsHelp ? "大角移脚，迎前补力挡" : "大角移脚，短动作挡"
    if (kind === "flatPush") return opt.zone === "mid-long" ? "大角移脚，推深中路" : "移脚到位，迎前推深"
    if (kind === "drive" && opt.zone === "mid-long") return tech === "bhDrive" ? "移脚到位，拨深中路" : "移脚到位，带到中路"
    if (kind === "drive") return tech === "bhDrive" ? "移脚到位，迎前快拨" : "移脚到位，迎前快带"
    if (kind === "knock") return "先移脚，来得及再磕"
    if (kind === "pipPush") return "大角移脚，迎住球拱深"
    if (kind === "scrape") return "大角移脚，再向侧前刮"
    return "大角球先移脚到位"
  }
  if (facts?.lateKnock) return "抢不到上升期就改挡"
  if (isTightReach(opt)) return block ? "来不及就缩短动作挡" : "步法偏紧，提前移脚"
  if (c.strongSide) {
    // In the receiver's frame, a square passive blade deflects a positive
    // vertical spin to the left. Offset relative to the intended line.
    const aim = c.side > 0 ? "右" : "左"
    if (kind === "flick") return "侧旋，拍面稍朝" + aim + "再挑"
    if (kind === "pipPush") return "朝" + aim + "补侧旋，迎前拱"
    if (kind === "scrape") return "看准侧旋，向侧前刮"
    if (kind === "flatPush") return "往" + aim + "补侧旋，" +
      (opt.zone === "mid-long" ? "推深中路" : opt.zone === "bh-long" ? "推深反手" : "迎前推稳")
    if (loop && spin === "under") return "侧下旋，调拍后向上拉"
    if (kind === "push" && spin === "under") return "侧下旋，朝" + aim + "补，" +
      (opt.zone === "mid-long" ? "搓中路" : opt.zone === "bh-long" ? "搓反手" : "搓低")
    if (loop) return "朝" + aim + "稍补，迎前摩擦"
    if (kind === "drive") return "拍面稍朝" + aim + (tech === "bhDrive" ? "，迎前拨" : "，迎前带")
    if (block) return "挡侧旋，拍面稍朝" + aim
    return "看准侧旋，拍面稍朝" + aim
  }
  if (!incoming.isServe && short && inKind === "push") {
    if (kind === "pipPush") return "及时上步，向前拱"
    if (kind === "scrape") return "上步到位，再刮过去"
    if (kind === "push") return opt.zone === "mid-long" ? "回短了，上步搓深中路" : "对方回短，上步搓稳"
    return "对方回短，及时上步"
  }
  if (facts?.halfLongSwing || isHalfLongLightLoop(tech, incoming)) {
    return arc === "forward" ? "球刚出台，缩短引拍" : "球刚出台，短引拍轻挂"
  }
  if (tech === "bhPunchUnder") return "高点亮拍，向前上弹"
  if (tech === "bhPunch") return spin === "top" ? "迎住上旋，高点短促弹" : "身前抢高点，短促弹击"
  if (kind === "loop" && mine === "short") return "小动作提起，接着快攻"
  if (kind === "loop" && mine === "raw") return weakUnder ? "稍往上带，别提太多" : "向前上带，起板后防快挡"
  if (incoming.rubber === "longOx") {
    const src = incoming.isServe ? "来球" : longPipsSource(inKind)
    if (src && mine !== "longOx") return againstLongPips(src, profile, kind, tech, compareTargets && opt.zone === "mid-long")
  }
  if (kind === "knock") {
    if (c.flatTopspin) return "抢早短磕，来不及就挡"
    if (!incoming.isServe && c.highArc) return "趁球没跳高，抢早下磕"
    if (needsHelp) return "抢早向下磕，略往前送"
    return c.rushed ? "来球偏快，抢早向下磕" : "抢上升期，向下磕稳"
  }
  if (kind === "pipPush") return weakUnder ? "下旋轻，少亮拍往前拱" :
    short ? "及时上步，亮拍向前拱" : "亮拍迎前，把下旋拱深"
  if (kind === "scrape") {
    if (spin !== "under") return "先迎前，再向侧面刮"
    if (short) return "上步到位，亮拍侧刮"
    if (weakUnder) return "下旋轻，少亮拍侧刮"
    if (opt.zone === "mid-long") return "亮拍侧刮，送深中路"
    return lineQuality?.geometry.type === "downTheLine" ? "亮拍侧刮，变直线" : "亮拍侧刮，送深斜线"
  }
  if (block) {
    if (kind === "softBlock" && !needsHelp) return "放松握拍，轻挡减力"
    if (carryFast) {
      if (facts?.requiresStep) return "上步迎住，轻送过网"
      if (c.highArc) return "抢早挡住，稍往前送"
      return "立稳拍形，短促前送"
    }
    if (facts?.requiresStep) return needsHelp ? "上步迎前，补力挡回" : "上步到位，身前挡稳"
    if (spin === "under") return "看清下旋，稍亮拍形"
    if (mine === "longOx" && spin === "top") {
      if (c.flatTopspin) return needsHelp ? "缩短动作，迎前补力挡" : "来球冲，身前借力挡"
      if (!incoming.isServe && c.highArc) return "抢上升期，控制弧线"
      return needsHelp ? "立稳拍形，迎前补力" : "抢早迎住，借力挡稳"
    }
    if (spin === "neutral") return opt.zone === "mid-long" ? "拍形少压，补力挡中路" : "拍形少压，迎前补力"
    if (opt.zone === "mid-long") return needsHelp ? "迎前补力，挡深中路" : "短动作借力挡中路"
    return needsHelp ? "稳住拍形，迎前补力" : "稳住拍形，借力挡回"
  }
  if (kind === "flick") return facts?.highEnough ? "上步抢高点，挑完回位" : "球低，上步向前上挑"
  if (tech === "bhDrive" && spin === "neutral") return "主动迎球，向前上拨"
  if (kind === "drive") return tech === "bhDrive"
    ? (needsHelp ? "迎前快拨，别只借力" : "借来球力量，短促拨回")
    : facts?.phase === "rising" ? (opt.zone === "mid-long" ? "抢上升期，带到中路" : "抢上升期，压拍快带") : "身前迎球，短动作快带"
  if (kind === "hit") return "身前抢高点，紧凑快攻"
  if (kind === "push" && spin !== "under") {
    if (hasSide) return "侧旋球，调拍压低回球"
    return spin === "top" || weakTop ? "来球带上旋，拍形少亮" : "搓不转球，拍形少亮"
  }
  if (kind === "flatPush") {
    if (hasSide) return "看准侧旋调好拍形"
    if (short) return "上步推深，防对方抢拉"
    if (spin === "top") return opt.zone === "bh-long" ? "压拍推深，防快拨"
      : opt.zone === "mid-long" ? "压拍推到中路深处" : "压拍推深，防快攻"
    return opt.zone === "mid-long" ? "推深中路，限制变线" : "推深压住，防对方起板"
  }
  if (loop) {
    if (weakUnder) return c.low ? "来球低，先向上带过网" : "稍往上带，别提太多"
    if (fromPips && spin === "under") return "这板是下旋，多加摩擦"
    if (fromPips && spin === "neutral") return "主动迎前加摩擦"
    if (spin === "under" && arc === "high") return "加摩擦起板，防快挡"
    if (spin === "under" && arc === "forward" && c.low) return "身前迎球，向前上发力"
    if (hasSide) return "迎前拉，给侧偏留余量"
  }
  return placementCue(opt, hands)
}

function candidateQualityScore(opt) {
  let score = 0
  if (!opt.conditional) score += 100
  else if (isMildBodyCondition(opt)) score += 60
  if (!opt.lineQuality?.isPoorQuality) score += 40
  const comfort = opt.lineQuality?.opponentContact?.opponentAttackComfort
  if (comfort === "pressured") score += 12
  else if (comfort === "neutral") score += 6
  else if (comfort === "easyPunish") score -= 25
  if (opt.positioning?.reachStatus === "reachable") score += 10
  else if (opt.positioning?.reachStatus === "missed") score -= 35
  if (STROKES[opt.tech]?.kind === "counter") score += 15
  if (STROKES[opt.tech]?.arc === "high") score += 5
  if (STROKES[opt.tech]?.kind === "block") score += 8
  return score
}

function invitesAttack(opt) {
  return opt.lineQuality.opponentContact.opponentAttackComfort === "comfortableAttack"
}

// Compare variants sharing one beginner label and target. Do not silently
// turn a control block into a high, slow float, or every opening into a rush.
function preferVariant(next, current) {
  const nextStroke = STROKES[next.tech]
  const prevStroke = STROKES[current.tech]
  if (nextStroke.kind === "softBlock" || prevStroke.kind === "softBlock") {
    if (!isTightReach(next) && !isTightReach(current)) {
      if (invitesAttack(next) !== invitesAttack(current)) return !invitesAttack(next)
      const forced = opt => opt.lineQuality.kinematics.softBlockNeedsDrive
      if (forced(next) !== forced(current)) return !forced(next)
    }
  }
  if (nextStroke.arc && prevStroke.arc && nextStroke.arc !== prevStroke.arc &&
      next.conditional === current.conditional) {
    const rush = nextStroke.arc === "forward" ? next : current
    // With comparable readiness a tie goes to the spinny opening. Use the
    // pressure line only with clear support at the actual forward contact.
    const useRush = rush.loopFit?.pairPreference === "forward" && !isTightReach(rush) &&
      !rush.facts.halfLongSwing && rush.lineQuality.margins.netRisk !== "tight"
    return next === rush ? useRush : !useRush
  }
  return candidateQualityScore(next) > candidateQualityScore(current)
}

function zoneOrderForNaturalReply(actor, strokeTech, incoming, hands) {
  const sameHand = playerHand("me", hands) === playerHand("opponent", hands)
  const lane = strokeTech.startsWith("fh") || strokeTech.startsWith("pivot") ? "fh" : "bh"
  const crosscourt = (sameHand ? lane : (lane === "fh" ? "bh" : "fh")) + "-long"
  const straight = (sameHand ? (lane === "fh" ? "bh" : "fh") : lane) + "-long"

  if (actor === "opponent") {
    const kind = STROKES[strokeTech]?.kind
    if (kind === "push" || kind === "flatPush") {
      if (lane === "bh") {
        return sameHand ? ["bh-long", "mid-long", "fh-long"] : ["mid-long", "fh-long", "bh-long"]
      }
      // Benchmark: 顺旋左侧下旋正手短（按发球方/我方持拍手坐标判断侧旋偏转）-> 先正手搓中间长，再反手长
      // 固定拍面碰撞实测：无论同手(RR/LL)或异手(RL/LR)，顺旋均向我方反手侧偏转，瞄反手长易出界、瞄中间长更自然。
      if (kind === "push" && incoming.short && incoming.zone === "fh-short" && (incoming.side ?? 0) * handSign(incoming.actor, hands) < -100) {
        return ["mid-long", "bh-long", "fh-long"]
      }
      return ["bh-long", "mid-long", "fh-long"]
    }
    if (kind === "block" || kind === "knock") {
      return ["mid-long", crosscourt, straight]
    }
    return [crosscourt, "mid-long", straight]
  }

  const kind = STROKES[strokeTech]?.kind
  if (kind === "flatPush" || strokeTech === "fhPushControl" || strokeTech === "bhPushControl") {
    return ["bh-long", "mid-long", "fh-long"]
  }
  if (kind === "block") {
    return ["mid-long", "bh-long", "fh-long"]
  }
  return [crosscourt, "bh-long", "fh-long", "mid-long"]
}

function pickBestZone(candidates, preferredZones, excludeZones = new Set(), { preferClean = true } = {}) {
  const pool = candidates.filter(o => !excludeZones.has(o.zone))
  if (!pool.length) return null
  const clean = pool.filter(o => !o.conditional && !o.lineQuality?.isPoorQuality)
  const mild = pool.filter(o => isMildBodyCondition(o) && !o.lineQuality?.isPoorQuality)
  const activePool = preferClean && clean.length ? clean : (preferClean && mild.length ? mild : pool)
  for (const z of preferredZones) {
    const found = activePool.find(o => o.zone === z)
    if (found) return found
  }
  return activePool.sort((a, b) => candidateQualityScore(b) - candidateQualityScore(a))[0]
}

function preferredSideOnMid(verified, incoming, hands) {
  const receiverFh = forehand(incoming.receiver, hands)
  const lx = (incoming.landing?.[0] ?? 0) * receiverFh
  if (lx > 0.06) return "fh"
  if (lx < -0.06) return "bh"
  const firstClean = verified.find(o => !o.conditional)
  if (firstClean) return firstClean.tech.startsWith("fh") ? "fh" : "bh"
  return "bh"
}

function preferredLoopSideOnMid(incoming, hands, primarySide, altSide, { respectOffset = false } = {}) {
  if (respectOffset) {
    const receiverFh = forehand(incoming.receiver, hands)
    const lx = (incoming.landing?.[0] ?? 0) * receiverFh
    if (lx > 0.06) return "fh"
    if (lx < -0.06) return "bh"
  }
  const side = incoming.side ?? 0
  if (Math.abs(side) >= 100) {
    const breakToFh = side * forehand(incoming.receiver, hands) > 0
    return breakToFh ? "fh" : "bh"
  }
  return primarySide === "bh" ? "fh" : altSide
}

function shouldOfferAccidentalShortPush(mode, index, incoming) {
  if (mode !== "serve" || index !== 1) return false
  if (!incoming?.isServe || !incoming.short) return false
  if (verticalSpin(incoming) !== "under") return false
  const fam = incoming.provenance?.specified?.family
  if (!ACCIDENTAL_SHORT_FAMILIES.has(fam)) return false
  if (fam === "pendulum" && incoming.zone === "fh-short") return false
  return fam === "plain" || incoming.zone === "bh-short" || incoming.zone === "mid-short"
}

function simulateCandidate(tech, zone, assess, incoming, actor, hands, {
  point = null,
  label = null,
  isSpecialTouch = false,
  isAccidentalShort = false,
  actualRubber,
} = {}) {
  const stepSpec = { tech, zone }
  if (point) stepSpec.point = { lateral: point.lateral, depth: point.depth }
  if (label) stepSpec.label = label
  if (
    assess.contactTime != null &&
    assess.defaultContactTime != null &&
    Math.abs(assess.contactTime - assess.defaultContactTime) > 1e-4
  ) {
    stepSpec.contactTime = normalizeContactTime(assess.contactTime)
  }
  const simBall = simulateReturn(incoming, stepSpec, actor, hands)
  if (classifyRouteFailure(stepSpec, simBall, zone).kind !== "none") return null
  if (strokePlacementIssue(stepSpec, simBall)) return null
  const lineQuality = evaluateLineQuality(incoming, stepSpec, simBall, hands, { positioning: assess.positioning })
  const pos = assess.positioning
  const posCond = pos?.reachStatus === "missed" || pos?.reachStatus === "insufficientInfo" || pos?.reachStatus === "conditional"
  const qualityWarn = lineQuality?.isPoorQuality ? lineQuality.qualityFlags[0] : ""
  const conditional = Boolean(assess.conditional || posCond || lineQuality?.isPoorQuality || lineQuality?.requiresPrecision ||
    lineQuality?.kinematics.softBlockNeedsDrive)
  const condition = [
    assess.reason,
    lineQuality?.executionCaveat,
    qualityWarn,
  ].filter(Boolean).join(" ")

  return {
    tech,
    zone,
    effort: assess.effort,
    allowed: true,
    conditional,
    condition,
    positioning: pos,
    facts: assess.facts,
    loopFit: STROKES[tech].arc === "forward" ? evaluateUnderspinLoopFit(incoming, tech, assess) : null,
    clearanceStatus: assess.clearanceStatus,
    lineQuality,
    contactTime: simBall.contactTime ?? assess.contactTime,
    defaultContactTime: assess.defaultContactTime,
    contactRegime: assess.contactRegime,
    isSpecialTouch,
    isAccidentalShort,
    actualRubber,
    stepSpec,
    simBall,
  }
}

// Fast direct assessment & simulation of ONLY the allowed beginner techniques for this board's actual hitting rubber(s).
// Avoids evaluating dozens of advanced/excluded strokes (banana/sideCut/chop/rip/etc.) -> ~8x faster!
function gatherAllowedCandidates(mode, index, incoming, hands, prevShot, preferences) {
  const actor = shotActor(mode, index)
  const prevOrigin = prevShot?.origin
  const c = readIncoming(incoming)
  const repFilter = mode === "serve" && index === 1 ? receiveSelection(preferences) : null

  if (repFilter && repFilter.size === 0) {
    return { verified: [], accidentalShort: null, repFilteredEmpty: true }
  }

  const lanes = c.lane === "mid" ? ["bh", "fh"] : [c.lane]
  const slowHighLoop = actor === "me" && isIncomingSlowHighLoop(incoming)
  const techSet = new Set()

  for (const lane of lanes) {
    const rb = rubberFor(hands, actor, lane)
    const allowed = BEGINNER_ALLOWED_TECHS[rb]
    if (!allowed) continue
    for (const tech of allowed) {
      if (tech.startsWith("pivot")) continue
      if (strokeLane(tech) !== lane) continue
      // Skip legacy / neutral profile aliases (menuTech already covers neutral via LoopTop/physics)
      if (STROKES[tech]?.menuTech) continue
      if ((tech === "fhCounter" || tech === "bhCounterLoop") && !slowHighLoop) continue
      if (tech.endsWith("Flip") && (c.spin === "under" || !incoming.short)) continue
      if (repFilter && !repFilter.has(tech)) continue
      techSet.add(tech)
    }
  }

  // Pivot for `me` on backhand long underspin (evaluated strictly by readiness/speed in selectMyOptions)
  if (actor === "me" && !incoming.short && c.lane === "bh" && c.spin === "under" && rubberFor(hands, "me", "fh") === "inverted") {
    if (!repFilter || repFilter.has("pivotHigh")) techSet.add("pivotHigh")
    if (!repFilter || repFilter.has("pivotRush")) techSet.add("pivotRush")
  }

  const suitable = (tech, check) => {
    if (!check?.allowed || check.positioning.reachStatus === "missed") return false
    if (tech === "bhPunchUnder" && !check.facts.highEnough) return false
    if (STROKES[tech].kind === "flatPush" && check.facts.incoming.highArc) return false
    if (tech.endsWith("Flip")) return check.contactRegime === "inTable" && check.facts.incoming.spin !== "under"
    if (STROKES[tech].kind === "counter") return !check.conditional && !isTightReach(check)
    if (tech.startsWith("pivot")) return !check.facts.incoming.rushed && !c.sideExit &&
      check.positioning.reachStatus === "reachable"
    return true
  }
  const assessed = []
  for (const tech of techSet) {
    const initial = assessStroke(incoming, tech, hands, prevOrigin, { previousShot: prevShot })
    const timing = earlyDriveTime(incoming, tech, initial)
    const early = timing == null ? null :
      assessStroke(incoming, tech, hands, prevOrigin, { previousShot: prevShot, contactTime: timing })
    const assess = early?.allowed && early.positioning.reachStatus === "reachable" &&
      (!early.conditional || !initial.allowed || initial.conditional) ? early : initial
    if (!suitable(tech, assess)) continue
    const actualRubber = rubberFor(hands, actor, effectiveStrokeFace(tech, undefined))
    assessed.push({ tech, assess, actualRubber, alternate: assess !== initial && suitable(tech, initial) ? initial : null })
  }

  const sameHand = playerHand("me", hands) === playerHand("opponent", hands)
  const bestByGroupZone = new Map()

  const recordCandidate = cand => {
    if (!cand || cand.positioning?.reachStatus === "missed" || cand.lineQuality?.isPoorQuality || !supportsBeginnerDrive(cand)) return false
    const gk = `${techGroupKey(cand.tech, cand.isSpecialTouch)}:${cand.zone}`
    const prev = bestByGroupZone.get(gk)
    if (!prev || preferVariant(cand, prev)) {
      bestByGroupZone.set(gk, cand)
    }
    // Retain the fallback, but keep looking for a flatter option if this
    // is the only usable time and a soft block simply invites an attack.
    return !cand.lineQuality?.requiresPrecision && (STROKES[cand.tech].kind !== "softBlock" || !invitesAttack(cand))
  }

  // A theoretically possible stroke may fail every target. Defer the
  // inverted soft block until we have an actual playable alternative.
  const reserveSoft = a => a.actualRubber === "inverted" && STROKES[a.tech].kind === "softBlock"
  assessed.sort((a, b) => Number(reserveSoft(a)) - Number(reserveSoft(b)))
  for (const entry of assessed) {
    const { tech, assess, actualRubber, alternate } = entry
    if (reserveSoft(entry) && [...bestByGroupZone.values()].some(o =>
      o.actualRubber === "inverted" && !reserveSoft(o))) continue
    const specialTouch = isSpecialTouchContext(mode, index, incoming, tech, hands)
    if (specialTouch) {
      const point = { lateral: sameHand ? 0.18 : -0.18, depth: 0.65 }
      const cand = simulateCandidate(tech, "mid-long", assess, incoming, actor, hands, {
        point,
        label: "正手碰",
        isSpecialTouch: true,
        actualRubber,
      })
      recordCandidate(cand)
      continue
    }

    const isSoftBlock = STROKES[tech].kind === "softBlock"
    function tryTiming(primary, backup) {
      const attempt = (zone, at) => recordCandidate(simulateCandidate(tech, zone, at, incoming, actor, hands, { actualRubber }))
      let success = false
      for (const zone of isSoftBlock ? [...SHORT_ZONES, ...LONG_ZONES] : LONG_ZONES) {
        if (attempt(zone, primary) || backup && attempt(zone, backup)) success = true
      }
      if (!success && !isSoftBlock) success = SHORT_ZONES.some(z => attempt(z, primary))
      return success
    }
    if (tryTiming(assess, alternate)) continue
    // A high representative does not disqualify the entire window.
    // Retry only screened times. Re-check timing, reach, bounce and quality.
    const extra = reserveContactTimes(assess.contactEval, [assess.contactTime, alternate?.contactTime])
    for (const contactTime of extra) {
      const retry = assessStroke(incoming, tech, hands, prevOrigin, { previousShot: prevShot, contactTime })
      if (suitable(tech, retry) && retry.positioning.reachStatus === "reachable" &&
          retry.clearanceStatus === "clear" && tryTiming(retry)) break
    }
  }

  const playable = [...bestByGroupZone.values()]
  const verified = playable.filter(o => {
    if (STROKES[o.tech].kind !== "softBlock") return true
    // Keep a genuine short variation, not a slower, easier second attack for the receiver.
    const block = playable.find(b => STROKES[b.tech].kind === "block" &&
      strokeLane(b.tech) === strokeLane(o.tech) && !isTightReach(b) &&
      !invitesAttack(b))
    return !block || !invitesAttack(o)
  })

  // Probe optional real accidental short push for opponent on selected short underspin serves.
  let accidentalShort = null
  if (shouldOfferAccidentalShortPush(mode, index, incoming)) {
    const lane = c.lane === "mid" ? preferredSideOnMid(verified, incoming, hands) : c.lane
    const rb = rubberFor(hands, "opponent", lane)
    const shortTech = lane + "PushControl"
    const entry = assessed.find(a => a.tech === shortTech)
    if (rb === "inverted" && entry) {
      for (const sz of SHORT_ZONES) {
        const cand = simulateCandidate(shortTech, sz, entry.assess, incoming, actor, hands, {
          actualRubber: rb,
          isAccidentalShort: true,
        })
        if (cand && !cand.lineQuality?.isPoorQuality && cand.positioning?.reachStatus !== "missed" &&
            cand.simBall.short && verticalSpin(cand.simBall) === "under") {
          accidentalShort = cand
          break
        }
      }
    }
  }

  return { verified, accidentalShort, repFilteredEmpty: false }
}

// ============================================================================
// OPPONENT SELECTION
// ============================================================================
function selectOpponentOptions(mode, index, incoming, hands, verified, accidentalShort) {
  if (!verified.length) return []
  const c = readIncoming(incoming)
  const picks = []
  const usedKeys = new Set()

  const addPick = opt => {
    if (!opt || picks.length >= 3) return false
    const k = `${techGroupKey(opt.tech, opt.isSpecialTouch)}:${opt.zone}`
    if (usedKeys.has(k)) return false
    const isBlockOrFlat = k2 => ["block", "softBlock", "flatPush"].includes(STROKES[k2]?.kind)
    if (!opt.isSpecialTouch && isBlockOrFlat(opt.tech)) {
      const dup = picks.find(p => !p.isSpecialTouch && isBlockOrFlat(p.tech) && p.zone === opt.zone &&
        Math.abs((p.simBall.top ?? 0) - (opt.simBall.top ?? 0)) < 60 &&
        Math.abs((p.simBall.pace ?? 0) - (opt.simBall.pace ?? 0)) < 1.8)
      if (dup) return false
    }
    usedKeys.add(k)
    picks.push(opt)
    return true
  }

  const byGroup = gk => verified.filter(o => techGroupKey(o.tech, o.isSpecialTouch) === gk)
  const byGroups = gks => verified.filter(o => gks.includes(techGroupKey(o.tech, o.isSpecialTouch)))
  const pickFromGroup = (gk, excludeZones = new Set(), customZones = null, opts = {}) => {
    const list = byGroup(gk)
    if (!list.length) return null
    const zones = customZones || zoneOrderForNaturalReply("opponent", list[0].tech, incoming, hands)
    return pickBestZone(list, zones, excludeZones, opts)
  }

  const primarySide = c.lane === "mid" ? preferredSideOnMid(verified, incoming, hands) : c.lane
  const altSide = primarySide === "bh" ? "fh" : "bh"
  const primaryRubber = rubberFor(hands, "opponent", primarySide)

  // SPECIAL CASE: plainnf serve mode -> opponent inverted fh receives fh-short dead serve.
  // Order: 1. 正手碰 → 中间长, 2. 正手搓 → 中间长, 3. 正手推 → 反手长
  const specialTouch = verified.find(o => o.isSpecialTouch)
  if (specialTouch) {
    addPick(specialTouch)
    addPick(pickFromGroup("fhPushControl", new Set(), ["mid-long", "bh-long", "fh-long"]))
    addPick(pickFromGroup("fhFlatPush", new Set(), ["bh-long", "mid-long", "fh-long"]))
    return picks
  }

  // Opponent: rehearse the short block motion first, then check the cost of
  // overlooking an early downward chop-block. This is not a frequency estimate.
  if (primaryRubber === "longOx") {
    if (c.spin === "under") {
      const p1 = pickFromGroup(primarySide + "PipPush")
      const p2 = pickFromGroup(primarySide + "Scrape", new Set(p1 ? [p1.zone] : [])) || pickFromGroup(primarySide + "Scrape")
      addPick(p1)
      addPick(p2)
      if (picks.length < 3) {
        const usedZ = new Set(picks.map(p => p.zone))
        addPick(pickFromGroup(primarySide + "PipPush", usedZ) || pickFromGroup(primarySide + "Scrape", usedZ) || pickFromGroup(primarySide + "Block"))
      }
    } else if (c.spin === "top") {
      const b1 = pickFromGroup(primarySide + "Block")
      const k1 = pickFromGroup(primarySide + "Knock", new Set(b1 ? [b1.zone] : [])) || pickFromGroup(primarySide + "Knock")
      addPick(b1)
      addPick(k1)
      if (picks.length < 3) {
        const usedZ = new Set(picks.map(p => p.zone))
        addPick(pickFromGroup(primarySide + "Block", usedZ) || pickFromGroup(primarySide + "Knock", usedZ))
      }
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      addPick(pickFromGroup(primarySide + "Scrape"))
      const shortChange = pickBestZone(byGroup(primarySide + "Block").filter(o => o.simBall.short), SHORT_ZONES)
      if (shortChange && !shortChange.conditional) addPick(shortChange)
    }
    if (c.lane === "mid" && picks.length < 3) {
      const altClean = verified.find(o => o.tech.startsWith(altSide) && !o.conditional && !o.lineQuality?.isPoorQuality)
      addPick(altClean)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // SHORT / RAW PIPS (no 劈长)
  if (primaryRubber === "short" || primaryRubber === "raw") {
    if (c.spin === "under") {
      if (incoming.short) {
        const push1 = pickFromGroup(primarySide + "PushControl")
        addPick(push1)
        const usedZ = new Set(picks.map(p => p.zone))
        addPick(pickFromGroup(primarySide + "PushControl", usedZ))
      } else {
        const push1 = pickFromGroup(primarySide + "PushControl")
        addPick(push1)
        const lift1 = pickFromGroup(primarySide + "LiftUnder")
        const punchU = primarySide === "bh" ? pickFromGroup("bhPunchUnder") : null
        const off1 = (punchU && !punchU.conditional && (!lift1 || lift1.conditional)) ? punchU : (lift1 || punchU)
        const off2 = off1 === punchU ? lift1 : (punchU && !punchU.conditional ? punchU : null)
        const usedPushZ = new Set(picks.filter(p => p.tech.includes("Push")).map(p => p.zone))
        const push2 = pickFromGroup(primarySide + "PushControl", usedPushZ)
        // A genuine high-point punch is a distinct threat. Cover it before
        // repeating the push to another zone. Do not assume a use frequency.
        addPick(off1)
        addPick(off2)
        addPick(push2)
      }
    } else if (primarySide === "bh") {
      addPick(pickFromGroup("bhBlock"))
      addPick(pickFromGroup("bhDrive"))
      if (c.spin === "neutral") {
        const punch = pickFromGroup("bhPunch")
        if (punch && !punch.conditional) addPick(punch)
        addPick(pickFromGroup("bhPushControl"))
      } else {
        const punch = pickFromGroup("bhPunch")
        if (punch && !punch.conditional) addPick(punch)
        else if (c.lane === "mid") {
          const altClean = verified.find(o => o.tech.startsWith(altSide) && !o.conditional && !o.lineQuality?.isPoorQuality)
          addPick(altClean || pickFromGroup("bhBlock", new Set(picks.map(p => p.zone))))
        } else {
          addPick(pickFromGroup("bhBlock", new Set(picks.map(p => p.zone))))
        }
      }
    } else if (incoming.short) {
      addPick(pickFromGroup("fhBlock"))
      addPick(pickFromGroup("fhPushControl"))
      if (picks.length < 3) {
        const usedZ = new Set(picks.map(p => p.zone))
        const p2 = pickFromGroup("fhPushControl", usedZ)
        if (p2 && !p2.conditional) addPick(p2)
      }
    } else {
      addPick(pickFromGroup("fhBlock"))
      addPick(pickFromGroup("fhHit"))
      if (picks.length < 3 && c.lane === "mid") {
        const altClean = verified.find(o => o.tech.startsWith(altSide) && !o.conditional && !o.lineQuality?.isPoorQuality)
        addPick(altClean)
      }
      if (picks.length < 3) {
        const usedZ = new Set(picks.map(p => p.zone))
        addPick(pickFromGroup("fhBlock", usedZ) || pickFromGroup("fhPushControl"))
      }
    }
    if (c.lane === "mid" && picks.length < 3) {
      const altClean = verified.find(o => o.tech.startsWith(altSide) && !o.conditional && !o.lineQuality?.isPoorQuality)
      addPick(altClean)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // INVERTED (双反 / 反胶面)
  const sameHand = playerHand("me", hands) === playerHand("opponent", hands)

  if (incoming.short) {
    if (c.spin === "under") {
      const p1 = pickFromGroup(primarySide + "PushControl")
      addPick(p1)
      const usedZ = new Set(picks.map(p => p.zone))
      const p2 = pickFromGroup(primarySide + "PushControl", usedZ)
      addPick(p2)
      if (accidentalShort && picks.length < 3) {
        addPick(accidentalShort)
      }
      return picks.length ? picks : fallbackPicks(verified, addPick, picks)
    }

    if (c.spin === "top") {
      const fp1 = pickFromGroup(primarySide + "FlatPush")
      addPick(fp1)
      const usedZ = new Set(picks.map(p => p.zone))
      const fp2 = pickFromGroup(primarySide + "FlatPush", usedZ)
      if (fp2 && !fp2.conditional) addPick(fp2)
      const flipZones = primarySide === "fh"
        ? (sameHand ? ["fh-long", "mid-long", "bh-long"] : ["bh-long", "mid-long", "fh-long"])
        : (sameHand ? ["bh-long", "mid-long", "fh-long"] : ["fh-long", "mid-long", "bh-long"])
      const fl = pickFromGroup(primarySide + "Flip", new Set(), flipZones, { preferClean: false })
      if (fl && fl.positioning?.reachStatus !== "missed" && !fl.lineQuality?.isPoorQuality) {
        addPick(fl)
      }
      if (picks.length < 3) {
        const blk = pickFromGroup(primarySide + "Block", usedZ) || pickFromGroup(primarySide + "Block")
        if (blk && !blk.conditional) addPick(blk)
      }
      return picks.length ? picks : fallbackPicks(verified, addPick, picks)
    }

    // Other short dead balls
    addPick(pickFromGroup(primarySide + "PushControl"))
    addPick(pickFromGroup(primarySide + "FlatPush"))
    const fl = pickFromGroup(primarySide + "Flip")
    if (fl && !fl.conditional) addPick(fl)
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // LONG BALLS — INVERTED
  if (c.spin === "under") {
    if (c.lane === "mid") {
      const p1 = pickFromGroup(primarySide + "PushControl", new Set(), sameHand ? ["mid-long", "bh-long", "fh-long"] : ["mid-long", "fh-long", "bh-long"])
      addPick(p1)
      const usedZ = new Set(picks.map(p => p.zone))
      const p2 = pickFromGroup(primarySide + "PushControl", usedZ) || pickFromGroup(altSide + "PushControl", usedZ)
      addPick(p2)
      const loopCandidates = byGroups([primarySide + "LoopUnder", altSide + "LoopUnder"]).filter(o => !o.conditional || isMildBodyCondition(o))
      if (loopCandidates.length) {
        const bestLoop = loopCandidates.sort((a, b) => candidateQualityScore(b) - candidateQualityScore(a))[0]
        addPick(bestLoop)
      }
    } else {
      const pushZones = primarySide === "bh"
        ? (sameHand ? ["bh-long", "mid-long", "fh-long"] : ["fh-long", "mid-long", "bh-long"])
        : ["bh-long", "mid-long", "fh-long"]
      const p1 = pickFromGroup(primarySide + "PushControl", new Set(), pushZones)
      addPick(p1)
      const usedZ = new Set(picks.map(p => p.zone))
      const p2 = pickFromGroup(primarySide + "PushControl", usedZ, pushZones)
      addPick(p2)
      const loop = pickFromGroup(primarySide + "LoopUnder")
      if (loop && (!loop.conditional || isMildBodyCondition(loop))) {
        addPick(loop)
      }
    }
    if (picks.length && picks.length < 3 && picks.every(o => STROKES[o.tech].kind === "push")) {
      const threat = verified.filter(preparedOpening)
      if (threat.length) {
        const zones = zoneOrderForNaturalReply("opponent", threat[0].tech, incoming, hands)
        addPick(pickBestZone(threat, zones))
      }
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  if (c.spin === "neutral") {
    const loop = pickFromGroup(primarySide + "Loop")
    const flat = pickFromGroup(primarySide + "FlatPush")
    const push = pickFromGroup(primarySide + "PushControl")
    const hit = primarySide === "fh" ? pickFromGroup("fhHit") : null
    if (loop && (!loop.conditional || isMildBodyCondition(loop))) addPick(loop)
    if (flat && !flat.conditional) addPick(flat)
    if (push && !push.conditional) addPick(push)
    if (picks.length < 3 && hit && !hit.conditional) addPick(hit)
    if (picks.length < 3 && loop) addPick(loop)
    if (picks.length < 3 && flat) addPick(flat)
    if (picks.length < 3 && push) addPick(push)
    if (picks.length < 3) addPick(pickFromGroup(primarySide + "Block") || pickFromGroup(primarySide + "Drive"))
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // LONG TOPSPIN / SIDE-TOPSPIN — INVERTED
  const incomingAttack = isIncomingActiveAttack(incoming)

  // A prepared opponent can still open on a low spinning serve. Keep
  // this threat behind the compact replies without declaring it easy for us.
  const plausibleLoop = o => o && (!o.conditional || isMildBodyCondition(o) ||
    o.facts.loopUnderPressure && !o.facts.incoming.rushed && !isTightReach(o) &&
    o.clearanceStatus === "clear" && o.positioning.reachStatus === "reachable")
  if (incoming.isServe && !c.rushed) {
    if (c.lane === "mid") {
      addPick(pickFromGroup(primarySide + "Block", new Set(), ["mid-long", "bh-long", "fh-long"]))
      addPick(pickFromGroup(primarySide + "Drive"))
      const loopSide = preferredLoopSideOnMid(incoming, hands, primarySide, altSide)
      const otherLoopSide = loopSide === "fh" ? "bh" : "fh"
      const l1 = pickFromGroup(loopSide + "Loop")
      const l2 = pickFromGroup(otherLoopSide + "Loop")
      if (plausibleLoop(l1)) addPick(l1)
      else if (plausibleLoop(l2)) addPick(l2)
      else addPick(pickFromGroup(altSide + "Drive") || pickFromGroup(altSide + "Block"))
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      addPick(pickFromGroup(primarySide + "Drive"))
      const loop = pickFromGroup(primarySide + "Loop")
      if (plausibleLoop(loop)) {
        addPick(loop)
      } else {
        const usedZ = new Set(picks.map(p => p.zone))
        const b2 = pickFromGroup(primarySide + "Block", usedZ)
        if (b2 && !b2.conditional && b2.tech === primarySide + "Block") addPick(b2)
      }
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  if (incomingAttack || c.rushed || c.pace >= 5.5) {
    if (c.lane === "mid") {
      addPick(pickFromGroup(primarySide + "Block", new Set(), ["mid-long", "bh-long", "fh-long"]))
      addPick(pickFromGroup(primarySide + "Drive"))
      addPick(pickFromGroup(altSide + "Drive") || pickFromGroup(altSide + "Block"))
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      addPick(pickFromGroup(primarySide + "Drive"))
      const usedZ = new Set(picks.map(p => p.zone))
      const b2 = pickFromGroup(primarySide + "Block", usedZ)
      if (b2 && !b2.conditional && b2.tech === primarySide + "Block") addPick(b2)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Slower non-attack topspin (after my Block / FlatPush)
  const loop = pickFromGroup(primarySide + "Loop")
  if (loop && (!loop.conditional || isMildBodyCondition(loop))) addPick(loop)
  const drv = pickFromGroup(primarySide + "Drive")
  const flt = pickFromGroup(primarySide + "FlatPush")
  const blk = pickFromGroup(primarySide + "Block")
  if (drv && !drv.conditional) addPick(drv)
  if (flt && !flt.conditional) addPick(flt)
  if (blk && !blk.conditional) addPick(blk)
  if (c.lane === "mid") {
    if (picks.length < 3) {
      const altLoop = pickFromGroup(altSide + "Loop")
      if (altLoop && (!altLoop.conditional || isMildBodyCondition(altLoop))) addPick(altLoop)
    }
    if (picks.length < 3) {
      const altFlat = pickFromGroup(altSide + "FlatPush")
      if (altFlat && !altFlat.conditional) addPick(altFlat)
    }
    if (picks.length < 3 && rubberFor(hands, "opponent", altSide) !== "inverted") {
      const altClean = verified.find(o => o.tech.startsWith(altSide) && !o.conditional && !o.lineQuality?.isPoorQuality)
      const altOk = altClean || verified.find(o => o.tech.startsWith(altSide) && o.positioning?.reachStatus !== "missed" && !o.lineQuality?.isPoorQuality)
      if (altOk) addPick(altOk)
    }
  }
  if (picks.length < 3 && drv) addPick(drv)
  if (picks.length < 3 && blk) addPick(blk)
  if (picks.length < 3 && flt) addPick(flt)
  if (picks.length < 3 && loop && loop.positioning?.reachStatus !== "missed") addPick(loop)
  return picks.length ? picks : fallbackPicks(verified, addPick, picks)
}

function fallbackPicks(verified, addPick, picks) {
  const sorted = [...verified].sort((a, b) => candidateQualityScore(b) - candidateQualityScore(a))
  for (const o of sorted) {
    if (addPick(o) && picks.length >= 2) break
  }
  return picks
}

// ============================================================================
// MY SELECTION (supports right/left hand AND inverted/short/raw/longOx)
// ============================================================================
function selectMyOptions(mode, index, incoming, hands, verified) {
  if (!verified.length) return []
  const c = readIncoming(incoming)
  const picks = []
  const usedGroups = new Set()
  const usedKey = new Set()
  let hasPrimaryAttack = false

  const addPick = (opt, { allowSecondAttack = false } = {}) => {
    if (!opt || picks.length >= 3) return false
    const gk = techGroupKey(opt.tech, false)
    const k = `${gk}:${opt.zone}`
    if (usedKey.has(k)) return false
    if (PRIMARY_ATTACK_GROUPS.has(gk) && hasPrimaryAttack && !allowSecondAttack) return false
    if (usedGroups.has(gk) && picks.length >= 2) return false
    usedKey.add(k)
    usedGroups.add(gk)
    if (PRIMARY_ATTACK_GROUPS.has(gk)) hasPrimaryAttack = true
    picks.push(opt)
    return true
  }

  const byGroup = gk => verified.filter(o => techGroupKey(o.tech, false) === gk)
  const pickFromGroup = (gk, excludeZones = new Set(), customZones = null, opts = {}) => {
    const list = byGroup(gk)
    if (!list.length) return null
    const zones = customZones || zoneOrderForNaturalReply("me", list[0].tech, incoming, hands)
    return pickBestZone(list, zones, excludeZones, opts)
  }

  const primarySide = c.lane === "mid" ? preferredSideOnMid(verified, incoming, hands) : c.lane
  const altSide = primarySide === "bh" ? "fh" : "bh"
  const primaryRubber = rubberFor(hands, "me", primarySide)

  // ---- MY LONG PIPS (longOx) ----
  if (primaryRubber === "longOx") {
    if (c.spin === "under") {
      addPick(pickFromGroup(primarySide + "PipPush"))
      addPick(pickFromGroup(primarySide + "Scrape"))
      if (!incoming.short && primarySide === "bh" && rubberFor(hands, "me", "fh") === "inverted" && c.pace < 4.8 && !c.rushed) {
        const piv = pickFromGroup("pivotLoopUnder", new Set(), ["fh-long", "mid-long", "bh-long"], { preferClean: false })
        if (piv && piv.positioning?.reachStatus === "reachable" && !piv.lineQuality?.isPoorQuality) {
          addPick(piv)
        }
      }
    } else if (c.spin === "top") {
      const knock = pickFromGroup(primarySide + "Knock")
      const block = pickFromGroup(primarySide + "Block")
      const early = knock && !isTightReach(knock)
      addPick(early ? knock : block)
      addPick(early ? block : knock)
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      addPick(pickFromGroup(primarySide + "Scrape"))
    }
    if (c.lane === "mid" && picks.length < 3 && rubberFor(hands, "me", altSide) === "inverted") {
      const altLoop = pickFromGroup(altSide + (c.spin === "under" ? "LoopUnder" : "Loop"))
      if (altLoop && (!altLoop.conditional || isMildBodyCondition(altLoop))) addPick(altLoop)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // ---- MY SHORT / RAW PIPS ----
  if (primaryRubber === "short" || primaryRubber === "raw") {
    if (incoming.short && c.spin === "under") {
      const p1 = pickFromGroup(primarySide + "PushControl", new Set(), ["bh-long", "mid-long", "fh-long"])
      addPick(p1)
      const p2 = pickFromGroup(primarySide + "PushControl", new Set(p1 ? [p1.zone] : []), ["mid-long", "bh-long", "fh-long"])
      if (p2) addPick(p2)
      return picks.length ? picks : fallbackPicks(verified, addPick, picks)
    }
    if (c.spin === "under") {
      const lift = pickFromGroup(primarySide + "LiftUnder")
      const punchU = primarySide === "bh" ? pickFromGroup("bhPunchUnder") : null
      if (lift && (!lift.conditional || isMildBodyCondition(lift))) addPick(lift)
      else if (punchU && !punchU.conditional) addPick(punchU)
      if (!hasPrimaryAttack && lift) addPick(lift)
      addPick(pickFromGroup(primarySide + "PushControl", new Set(), ["bh-long", "mid-long", "fh-long"]))
      if (punchU && !punchU.conditional && !isTightReach(punchU) &&
          !punchU.facts.incoming.strongSide && punchU.facts.highEnough) {
        addPick(punchU, { allowSecondAttack: true })
      }
      return picks.length ? picks : fallbackPicks(verified, addPick, picks)
    }
    if (primarySide === "fh") {
      const hit = pickFromGroup("fhHit")
      const blk = pickFromGroup("fhBlock")
      if (!c.rushed && hit && (!hit.conditional || isMildBodyCondition(hit))) addPick(hit)
      addPick(blk)
      if (!picks.length && hit) addPick(hit)
    } else {
      const punch = pickFromGroup("bhPunch")
      const drv = pickFromGroup("bhDrive")
      const blk = pickFromGroup("bhBlock")
      const canPunch = !c.rushed && punch && !punch.conditional
      const compact = [drv, blk].find(o => o && !o.conditional && o.positioning.frontSpaceStatus === "ample")
      if (canPunch && compact && punch.positioning.frontSpaceStatus !== "ample") addPick(compact)
      if (canPunch) addPick(punch)
      if (c.rushed) {
        addPick(blk)
        if (drv) addPick(drv)
      } else {
        if (drv) addPick(drv)
        addPick(blk)
      }
    }
    if (c.lane === "mid" && picks.length < 3 && rubberFor(hands, "me", altSide) === "inverted") {
      const altLoop = pickFromGroup(altSide + "Loop")
      if (altLoop && (!altLoop.conditional || isMildBodyCondition(altLoop))) addPick(altLoop)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // ---- MY INVERTED RUBBER ----

  // 1. SHORT IN-TABLE BALLS
  if (incoming.short) {
    if (c.spin === "under") {
      const ctrl1 = pickFromGroup(primarySide + "PushControl", new Set(), ["bh-long", "mid-long", "fh-long"])
      addPick(ctrl1)
      const ctrl2 = pickFromGroup(primarySide + "PushControl", new Set(ctrl1 ? [ctrl1.zone] : []), ["mid-long", "bh-long", "fh-long"])
      if (ctrl2 && (!ctrl1 || ctrl2.zone !== ctrl1.zone)) addPick(ctrl2)
      return picks.length ? picks : fallbackPicks(verified, addPick, picks)
    }

    const flip = pickFromGroup(primarySide + "Flip")
    const flat = pickFromGroup(primarySide + "FlatPush", new Set(), ["bh-long", "mid-long", "fh-long"])
    const blk = pickFromGroup(primarySide + "Block", new Set(), ["mid-long", "bh-long", "fh-long"])
    const ctrl = c.spin === "neutral" && incoming.isServe
      ? pickFromGroup(primarySide + "PushControl", new Set(), ["mid-long", "bh-long", "fh-long"])
      : null

    if (flip && !flip.conditional) addPick(flip)
    if (flat && !flat.conditional) addPick(flat)
    if (blk && !blk.conditional && (!flat || blk.zone !== flat.zone)) addPick(blk)
    if (ctrl && !ctrl.conditional) addPick(ctrl)

    if (picks.length === 1 && flat && !flat.conditional) {
      const flat2 = pickFromGroup(primarySide + "FlatPush", new Set([flat.zone]), ["mid-long", "bh-long", "fh-long"])
      if (flat2 && !flat2.conditional) addPick(flat2)
    }
    if (picks.length < 3 && flip && flip.positioning?.reachStatus !== "missed" && !flip.lineQuality?.isPoorQuality) {
      addPick(flip)
    }
    if (picks.length < 3 && flat) addPick(flat)
    if (picks.length < 3 && blk) addPick(blk)
    if (picks.length < 3 && ctrl) addPick(ctrl)
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // 2. LONG UNDERSPIN / SIDE-UNDERSPIN
  if (c.spin === "under") {
    let bestLoop = null
    if (c.lane === "mid") {
      const fhL = pickFromGroup("fhLoopUnder")
      const bhL = pickFromGroup("bhLoopUnder")
      const receiverFh = forehand(incoming.receiver, hands)
      const lx = (incoming.landing?.[0] ?? 0) * receiverFh
      const attackSide = lx < -0.06 ? "bh" : "fh"
      const candidates = [fhL, bhL].filter(Boolean).filter(o => !o.conditional || isMildBodyCondition(o))
      if (candidates.length) {
        candidates.sort((a, b) => {
          const ca = (!a.conditional ? 2 : 1) + (a.tech.startsWith(attackSide) ? 0.5 : 0)
          const cb = (!b.conditional ? 2 : 1) + (b.tech.startsWith(attackSide) ? 0.5 : 0)
          return cb - ca || candidateQualityScore(b) - candidateQualityScore(a)
        })
        bestLoop = candidates[0]
      }
    } else {
      const l = pickFromGroup(primarySide + "LoopUnder")
      if (l && (!l.conditional || isMildBodyCondition(l))) bestLoop = l
    }

    if (bestLoop) addPick(bestLoop)

    const isLongPipsReversal = incoming.rubber === "longOx" && (STROKES[incoming.tech]?.kind === "knock" || STROKES[incoming.tech]?.kind === "block")
    if (bestLoop && !isLongPipsReversal && c.lane === "bh" && !incoming.isServe && c.pace < 4.75 && !c.rushed && !c.sideExit) {
      const piv = pickFromGroup("pivotLoopUnder", new Set(), ["fh-long", "mid-long", "bh-long"], { preferClean: false })
      if (piv && piv.positioning?.reachStatus === "reachable" && !piv.lineQuality?.isPoorQuality) {
        addPick(piv, { allowSecondAttack: true })
      }
    }

    const loopSide = bestLoop ? (bestLoop.tech.startsWith("fh") ? "fh" : "bh") : primarySide
    const ctrl1 = pickFromGroup(loopSide + "PushControl", new Set(), ["bh-long", "mid-long", "fh-long"])
      || pickFromGroup(primarySide + "PushControl", new Set(), ["bh-long", "mid-long", "fh-long"])
    addPick(ctrl1)

    if (!bestLoop) {
      const ctrl2 = pickFromGroup(loopSide + "PushControl", new Set(ctrl1 ? [ctrl1.zone] : []), ["mid-long", "bh-long", "fh-long"])
      if (ctrl2 && !ctrl2.conditional) addPick(ctrl2)
      if (picks.length < 3) {
        const condLoop = pickFromGroup(primarySide + "LoopUnder", new Set(), null, { preferClean: false })
        if (condLoop && condLoop.positioning?.reachStatus !== "missed") addPick(condLoop)
      }
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // 3. LONG TOPSPIN / NEUTRAL
  const fhLoop = pickFromGroup("fhLoop")
  const bhLoop = pickFromGroup("bhLoop")
  const fhDrive = pickFromGroup("fhDrive")
  const bhDrive = pickFromGroup("bhDrive")
  const fhBlock = pickFromGroup("fhBlock")
  const bhBlock = pickFromGroup("bhBlock")
  const fhFlat = pickFromGroup("fhFlatPush")
  const bhFlat = pickFromGroup("bhFlatPush")

  const midLoopPref = c.lane === "mid"
    ? preferredLoopSideOnMid(incoming, hands, primarySide, altSide, { respectOffset: true })
    : primarySide
  const usableLoops = [
    ...(c.lane === "mid" ? [fhLoop, bhLoop] : [primarySide === "fh" ? fhLoop : bhLoop]),
  ].filter(o => o && (!o.conditional || isMildBodyCondition(o)))
  usableLoops.sort((a, b) => {
    const sa = (!a.conditional ? 2 : 1) + (a.tech.startsWith(midLoopPref) ? 0.5 : 0) + (a.tech.startsWith(primarySide) ? 0.2 : 0)
    const sb = (!b.conditional ? 2 : 1) + (b.tech.startsWith(midLoopPref) ? 0.5 : 0) + (b.tech.startsWith(primarySide) ? 0.2 : 0)
    return sb - sa || candidateQualityScore(b) - candidateQualityScore(a)
  })
  const primaryLoop = usableLoops[0] || null

  const incomingAttack = isIncomingActiveAttack(incoming)
  const slowHighLoop = isIncomingSlowHighLoop(incoming)
  const fastPressuring = c.rushed || c.pace >= 5.35

  // Case 3A: Slow high-arc loop & we are in position -> allow counter-looping (displayed as 「拉」)
  if (incomingAttack && slowHighLoop && primaryLoop && primaryLoop.positioning?.reachStatus === "reachable" && !primaryLoop.lineQuality?.isPoorQuality) {
    const side = primaryLoop.tech.startsWith("fh") ? "fh" : "bh"
    const pDrive = side === "bh" ? bhDrive : fhDrive
    const pBlock = side === "bh" ? bhBlock : fhBlock
    const limited = primaryLoop.positioning.frontSpaceStatus !== "ample" ||
      primaryLoop.positioning.recovery?.level === "high"
    if (limited) {
      const compact = [pDrive, pBlock].find(o => o && !o.conditional && o.positioning.frontSpaceStatus === "ample")
      if (compact) addPick(compact)
    }
    addPick(primaryLoop)
    if (pDrive && !pDrive.conditional) addPick(pDrive)
    if (pBlock && (!pBlock.conditional || picks.length < 2)) addPick(pBlock)
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Case 3B: Incoming active attack (fast/low/pressuring) or rushed fast ball -> 快压身先挡, else 拨/快带 + 挡
  const defensiveOnly = fastPressuring || incomingAttack || (!primaryLoop && c.spin === "top" && c.strong)
  if (defensiveOnly) {
    const pDrive = primarySide === "bh" ? bhDrive : fhDrive
    const pBlock = primarySide === "bh" ? bhBlock : fhBlock
    const aDrive = altSide === "bh" ? bhDrive : fhDrive
    const aBlock = altSide === "bh" ? bhBlock : fhBlock

    const blockFirst = fastPressuring || (pDrive && isTightReach(pDrive)) || !pDrive
    if (blockFirst) {
      if (pBlock) addPick(pBlock)
      if (pDrive && pDrive.positioning?.reachStatus !== "missed" && !pDrive.lineQuality?.isPoorQuality) addPick(pDrive)
    } else {
      if (pDrive && !pDrive.conditional) addPick(pDrive)
      if (pBlock && !pBlock.conditional) addPick(pBlock)
      if (picks.length === 1 && pBlock && pBlock.positioning?.reachStatus !== "missed" && !pBlock.lineQuality?.isPoorQuality) {
        addPick(pBlock)
      }
    }
    if (c.lane === "mid") {
      if (aDrive && !aDrive.conditional) addPick(aDrive)
      if (picks.length < 3 && aBlock && !aBlock.conditional && (!pBlock || aBlock.zone !== pBlock.zone)) addPick(aBlock)
    }
    if (!picks.length) {
      if (pBlock) addPick(pBlock)
      if (pDrive) addPick(pDrive)
      if (primaryLoop) addPick(primaryLoop)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Case 3C: Active attack opportunity (ordinary long neutral & weak topspin do NOT offer regular 搓!)
  if (primaryLoop) {
    addPick(primaryLoop)
    const side = primaryLoop.tech.startsWith("fh") ? "fh" : "bh"
    const ctrlCandidates = incoming.isServe && c.spin === "top"
      ? [
          primarySide === "bh" ? bhDrive : fhDrive,
          side === "fh" ? fhDrive : bhDrive,
          side === "fh" ? fhFlat : bhFlat,
          side === "fh" ? fhBlock : bhBlock,
        ]
      : [
          side === "fh" ? fhFlat : bhFlat,
          side === "fh" ? bhFlat : fhFlat,
          side === "fh" ? fhDrive : bhDrive,
          side === "fh" ? fhBlock : bhBlock,
        ]
    for (const ctrl of ctrlCandidates.filter(o => o && !o.conditional)) {
      if (addPick(ctrl)) break
    }
    if (picks.length < 3 && incoming.isServe && c.spin === "top") {
      const fallbacks = [
        primarySide === "bh" ? bhBlock : fhBlock,
        side === "fh" ? fhBlock : bhBlock,
      ]
      for (const fb of fallbacks.filter(o => o && !o.conditional)) {
        if (addPick(fb)) break
      }
    }
    if (picks.length === 1) {
      const safeFallbacks = [
        side === "fh" ? fhFlat : bhFlat,
        side === "fh" ? fhBlock : bhBlock,
        side === "fh" ? fhDrive : bhDrive,
      ].filter(o => o && o.positioning?.reachStatus !== "missed" && !o.lineQuality?.isPoorQuality)
      for (const fb of safeFallbacks) {
        if (addPick(fb)) break
      }
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Fallback when no clean/mild loop exists (avoid regular PushControl on neutral/topspin)
  const nonPushVerified = verified.filter(o => STROKES[o.tech]?.kind !== "push")
  const pool = nonPushVerified.length ? nonPushVerified : verified
  fallbackPicks(pool, addPick, picks)
  if (picks.length === 1 && hasPrimaryAttack) {
    const side = picks[0].tech.startsWith("fh") ? "fh" : "bh"
    const safeFb = [
      side === "fh" ? fhBlock : bhBlock,
      side === "fh" ? fhFlat : bhFlat,
      side === "fh" ? fhDrive : bhDrive,
    ].find(o => o && o.positioning?.reachStatus !== "missed" && !o.lineQuality?.isPoorQuality)
    if (safeFb) addPick(safeFb)
  }
  return picks
}

// ============================================================================
// PUBLIC BOARD EVALUATOR (Pure engine layer — WeakMap cached)
// ============================================================================
export function evaluateBeginnerBoard({
  mode,
  index,
  hands,
  incoming,
  prevShot = null,
  preferences = [],
}) {
  if (!incoming?.valid) {
    return {
      valid: false,
      actor: shotActor(mode, index),
      cards: [],
      emptyKind: "invalidIncoming",
      emptyReason: incoming?.issue || "上一板球路待调整，请返回上一步重新选择。",
    }
  }

  const cacheKey = JSON.stringify([
    mode,
    index,
    hands.myHand ?? "right",
    hands.hand ?? "right",
    hands.rubbers ?? hands.steps?.[0]?.rubbers ?? null,
    prevShot ? [prevShot.origin, prevShot.tech, prevShot.isServe] : null,
    mode === "serve" && index === 1 ? preferences : null,
  ])
  const cachedMap = boardCache.get(incoming)
  if (cachedMap?.has(cacheKey)) return cachedMap.get(cacheKey)

  const actor = shotActor(mode, index)
  const { verified, accidentalShort, repFilteredEmpty } = gatherAllowedCandidates(
    mode,
    index,
    incoming,
    hands,
    prevShot,
    preferences,
  )

  const selected = actor === "opponent"
    ? selectOpponentOptions(mode, index, incoming, hands, verified, accidentalShort)
    : selectMyOptions(mode, index, incoming, hands, verified)

  const cards = selected.map(opt => {
    const sim = opt.simBall
    const simC = readIncoming(sim)
    const techLabel = beginnerTechDisplayName(opt.tech, {
      isSpecialTouch: opt.isSpecialTouch,
      incoming: { ...incoming, top: opt.facts.incoming.top },
    })
    const targetZone = opt.zone
    const zoneLabel = zoneName(targetZone)
    const tip = buildCoachTip(opt, {
      incoming,
      prevShot,
      hands,
      isSpecialTouch: opt.isSpecialTouch,
      isAccidentalShort: Boolean(opt.isAccidentalShort),
      compareTargets: selected.some(other => other.tech === opt.tech && other.zone !== opt.zone),
      actor,
    })

    return {
      id: `${opt.tech}:${targetZone}:${opt.isSpecialTouch ? "touch" : "std"}`,
      tech: opt.tech,
      name: techLabel,
      zone: targetZone,
      zoneLabel,
      title: `${techLabel} → ${zoneLabel}`,
      effort: strokeEffort(opt.tech),
      conditional: Boolean(opt.conditional),
      tip,
      rubber: opt.actualRubber,
      rubberName: RUBBERS[opt.actualRubber]?.shortName || RUBBERS[opt.actualRubber]?.name || opt.actualRubber,
      isSpecialTouch: Boolean(opt.isSpecialTouch),
      isAccidentalShort: Boolean(opt.isAccidentalShort),
      stepSpec: opt.stepSpec,
      simBall: sim,
      ballSummary: {
        spin: spinDescription(sim),
        vspin: simC.spin,
        short: Boolean(sim.short),
        zone: zoneName(sim.zone),
      },
    }
  })

  let result
  if (!cards.length) {
    const hasPrefFilter = mode === "serve" && index === 1 && Array.isArray(preferences) && preferences.length > 0
    result = {
      valid: true,
      actor,
      cards: [],
      emptyKind: repFilteredEmpty || hasPrefFilter ? "preferencesFiltered" : "noMatch",
      emptyReason: repFilteredEmpty || hasPrefFilter
        ? "已按「对手常用解法」筛选，当前没有匹配的接法。"
        : "当前胶皮配置或来球下暂无新手推荐方案。",
    }
  } else {
    result = {
      valid: true,
      actor,
      cards,
      emptyKind: "",
      emptyReason: "",
    }
  }

  let map = cachedMap
  if (!map) {
    map = new Map()
    boardCache.set(incoming, map)
  }
  map.set(cacheKey, result)
  return result
}
