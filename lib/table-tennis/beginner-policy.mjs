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
import { simulateReturn, spinDescription, verticalSpin } from "./physics.mjs"
import { RUBBERS, rubberFor } from "./rubbers.mjs"
import { receiveSelection } from "./repertoire.mjs"
import { assessStroke, evaluateLineQuality, readIncoming, strokePlacementIssue } from "./tactics.mjs"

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

// Weak underspin boundary calibrated against physical rubber responses:
// - raw/short pips pushes (-46..-69 rad/s) & weak accidental short pushes (-40..-65) -> weak underspin (display 「拉」)
// - inverted pushes/serves (-105..-178) & long-pips knock/block spin reversal (-82..-86) -> clear underspin (display 「拉下旋」)
export const WEAK_UNDERSPIN_MAX_ABS = 80

// Borrowable pace threshold for 反手拨 (bhDrive): below this, ball is too slow for passive borrowing.
const BORROW_DRIVE_MIN_PACE = 4.65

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
  if (!incoming?.valid) return false
  if (verticalSpin(incoming) !== "under") return false
  return Math.abs(incoming.top ?? 0) < WEAK_UNDERSPIN_MAX_ABS
}

function isWeakTopspin(ball) {
  if (!ball || ball.valid === false) return false
  return verticalSpin(ball) === "neutral" && (ball.top ?? 0) >= 30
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
    fhLiftUnder: "正手提拉下旋",
    bhShortLiftUnder: "反手提拉下旋",
    fhRawLiftUnder: "正手提拉下旋",
    bhLiftUnder: "反手提拉下旋",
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
  const raw = opt.condition || ""
  if (/错过|赶大步|大范围移位|偏紧|赶球|侧身|冒高|偏高|低于网高|难度较高|近网小三角/.test(raw)) return false
  if (opt.positioning?.reachStatus === "missed" || opt.positioning?.reachStatus === "insufficientInfo") return false
  if (opt.lineQuality?.isPoorQuality) return false
  if (/持拍肘|追身位|刚过底线/.test(raw)) return true
  return false
}

function isTightReach(opt) {
  const raw = opt.condition || ""
  return opt.positioning?.reachStatus === "missed" ||
    opt.positioning?.reachStatus === "conditional" ||
    /移动到位偏紧|大范围移位|赶球|提前到位/.test(raw)
}

// Coach-voice short tips: 6-12 chars (strictly <= 16), omitted when unneeded, ZERO numbers.
// Strict perspective split:
// - actor === "opponent": ONLY observe/prepare cues for `me` grounded in the simulated reply (`opt.simBall`),
//   never coaching the opponent on how to hit and never making ungrounded probability claims.
// - actor === "me": actionable cue aligned with actual incoming spin, pace, and stroke mechanics.
// Priority (me): 1. 到位  2. 旋转误判  3. 动作  4. 衔接
// Latest terminology enforced:
// 侧身拉 (no 侧身正手拉), 挂 (half-long), 侧旋 (no 侧拐), 是下旋 (no 有转),
// 摩擦 (no 蹭), 别压太多 (no 别压太死), 加摩擦 / 多加摩擦.
function buildOpponentCoachTip(opt, {
  incoming = null,
  hands = null,
  isSpecialTouch = false,
  isAccidentalShort = false,
} = {}) {
  if (isSpecialTouch) return "对方轻碰回长，准备上手"
  if (isAccidentalShort) return "对方搓短，注意上步"

  const sim = opt.simBall
  if (!sim?.valid) return ""

  const kind = STROKES[opt.tech]?.kind
  const outRubber = opt.actualRubber ?? sim.rubber ?? "inverted"
  const outVSpin = verticalSpin(sim)
  const outWeakTop = isWeakTopspin(sim)
  const outWeakUnder = isWeakUnderspin(sim)
  const outPace = sim.pace ?? 0

  if (sim.short) {
    return (kind === "block" || kind === "softBlock")
      ? "对方挡短偏慢，注意上步"
      : "对方回短，注意上步"
  }

  // Opponent long-pips reply: tell `me` the actual simulated spin to watch and prepare for.
  if (outRubber === "longOx") {
    if (kind === "pipPush" || kind === "scrape") {
      const src = kind === "pipPush" ? "拱回" : "刮回"
      if (outVSpin === "top") return src + "是上旋，准备压拍"
      if (outWeakTop) return src + "弱上旋，准备迎前"
      if (outVSpin === "neutral") return src + "近似不转，盯球准备"
      if (outVSpin === "under") return outWeakUnder ? src + "弱下旋，准备迎前" : src + "是下旋，准备亮拍"
    }
    if (kind === "knock" || kind === "block" || kind === "softBlock") {
      const src = kind === "knock" ? "磕回" : "挡回"
      if (outVSpin === "under") return outWeakUnder ? src + "弱下旋，准备迎前" : src + "是下旋，准备亮拍"
      if (outWeakTop) return src + "弱上旋，准备迎前"
      if (outVSpin === "neutral") return src + "近似不转，准备迎前"
      if (outVSpin === "top") return src + "带上旋，准备压拍"
    }
  }

  // Opponent short/raw pips reply: only note weak underspin or genuinely neutral sinking replies.
  if (outRubber === "short" || outRubber === "raw") {
    if (kind === "push" && outWeakUnder) return "搓回下旋偏弱，准备迎前"
    if ((kind === "block" || kind === "drive") && outVSpin === "neutral") return "来球偏沉，准备迎前"
  }

  // Opponent forces a wide corner recovery or fast/high-arc attack against `me`.
  if (incoming && isWideCornerJump(sim, incoming, hands) && (isIncomingActiveAttack(sim) || outPace >= 5.0)) {
    return "盯住大角来球，准备移脚"
  }
  if (isIncomingActiveAttack(sim)) {
    if (isIncomingSlowHighLoop(sim)) return "来球弧高偏慢，准备压拍"
    if (readIncoming(sim).rushed || outPace >= 5.35) return "对手上手偏快，准备借力"
  }

  return ""
}

export function buildCoachTip(opt, {
  incoming = null,
  prevShot = null,
  hands = null,
  isSpecialTouch = false,
  isAccidentalShort = false,
  actor = "me",
  onlyPush = false,
} = {}) {
  if (actor === "opponent") {
    return buildOpponentCoachTip(opt, { incoming, hands, isSpecialTouch, isAccidentalShort })
  }

  const raw = opt.condition || ""
  const tech = opt.tech
  const stroke = STROKES[tech]
  const kind = stroke?.kind
  const isLoop = kind === "loop" || kind === "counter"
  const isFlip = kind === "flick"
  const isBlock = kind === "block" || kind === "softBlock"
  const myRubber = opt.actualRubber ?? (hands ? rubberFor(hands, "me", effectiveStrokeFace(tech, undefined)) : "inverted")
  const inVSpin = incoming ? verticalSpin(incoming) : null
  const isUnder = inVSpin === "under"
  const isTop = inVSpin === "top"
  const isNeutral = inVSpin === "neutral"
  const isWeakTop = isWeakTopspin(incoming)
  const weakUnder = isWeakUnderspin(incoming)
  const strongSide = Math.abs(incoming?.side ?? 0) >= 190
  const inRubber = incoming?.rubber ?? "inverted"
  const inKind = incoming?.tech ? STROKES[incoming.tech]?.kind : null
  const inPace = incoming?.pace ?? 0
  const halfHang = isHalfLongLightLoop(tech, incoming)

  if (incoming && !incoming.isServe && incoming.short && incoming.tech?.includes("PushControl")) {
    if (kind === "pipPush") return "及时上步，向前拱"
    if (kind === "scrape") return "上步到位，再刮过去"
    if (isFlip) return "上步抢高点挑打"
    return kind === "push" ? "对方回短，上步搓稳" : "对方回短，及时上步"
  }

  // ---- Priority 1: 到位 / 步法 ----
  if (tech.startsWith("pivot")) {
    return "提前到位才侧身拉"
  }
  if (/持拍肘|追身位/.test(raw)) {
    return isLoop ? "先让开一点再拉" : "偏追身，让开一点控稳"
  }
  if (isWideCornerJump(incoming, prevShot, hands)) {
    return isLoop ? "大角先移脚到位再拉" : "大角球先移脚到位"
  }
  if (/近网小三角/.test(raw)) {
    return "顺侧旋跟步避台角"
  }
  if (/移动到位偏紧|大范围移位|提前到位|赶球/.test(raw)) {
    return "步法偏紧，提前移脚"
  }

  // ---- Priority 2: 旋转误判 ----
  if (incoming?.isServe && inRubber === "longOx") {
    const spin = spinDescription(incoming)
    if (spin === "上旋" || isTop) {
      if (isBlock) return "来球是上旋，压拍挡稳"
      if (kind === "knock") return "来球是上旋，抢早下磕"
      if (tech === "bhDrive") return "来球是上旋，压拍迎前拨"
      if (kind === "flatPush") return "来球是上旋，压拍推稳"
      return isLoop ? "压好拍形，迎前拉" : "压好拍形，迎前打"
    }
    if (spin === "弱上旋" || isWeakTop) {
      if (kind === "push") return "来球带弱上旋，压拍搓稳"
      if (isBlock) return "弱上旋偏慢，稳拍迎前"
      if (kind === "flatPush") return "来球带弱上旋，迎前推稳"
      return "主动迎前，别压太多"
    }
    if (spin === "近似不转") {
      if (kind === "push") return "来球近似不转，压拍搓稳"
      if (isBlock) return "来球近似不转，迎前补力"
      if (kind === "flatPush") return "来球近似不转，迎前推稳"
      return "来球近似不转，别提太多"
    }
    if (isUnder) return "看清下旋，调好拍形"
  }

  if (inRubber === "longOx" && !incoming?.isServe && ["pipPush", "scrape", "knock", "block", "softBlock"].includes(inKind)) {
    const src = inKind === "pipPush"
      ? "拱回"
      : inKind === "scrape"
        ? "刮回"
        : inKind === "knock"
          ? "磕回"
          : "挡回"
    if (isTop) {
      const prefix = (inKind === "pipPush" || inKind === "scrape") ? src + "是上旋，" : src + "带上旋，"
      if (isBlock) return prefix + "压拍挡稳"
      if (isLoop) return prefix + "压拍迎前拉"
      if (kind === "flatPush") return prefix + "压拍推送"
      if (tech === "bhDrive") return prefix + "压拍迎前拨"
      if (kind === "drive") return prefix + "压拍快带"
      if (kind === "hit") return prefix + (tech === "bhPunch" ? "压拍弹击" : "压拍快攻")
      if (isFlip) return prefix + "抢高点挑打"
      if (kind === "knock") return prefix + "抢早下磕"
      if (kind === "push") return prefix + "压拍搓稳"
      if (kind === "scrape") return prefix + "调拍侧刮"
    }
    if (isWeakTop) {
      if (isBlock) return src + "弱上旋，稳拍迎前"
      if (isLoop) return src + "弱上旋，迎前加摩擦"
      if (kind === "flatPush") return src + "弱上旋，迎前推稳"
      if (isFlip) return src + "弱上旋，抢高点挑打"
      if (tech === "bhDrive") return src + "弱上旋，迎前拨稳"
      if (kind === "drive") return src + "弱上旋，迎前快带"
      if (kind === "hit") return src + (tech === "bhPunch" ? "弱上旋，迎前弹击" : "弱上旋，迎前击打")
      if (kind === "push") return src + "弱上旋，压拍搓稳"
      if (kind === "scrape") return src + "弱上旋，调拍侧刮"
      if (kind === "knock") return src + "弱上旋，抢早下磕"
    }
    if (isNeutral) {
      if (isBlock) return src + "近似不转，别压太多"
      if (isLoop) return src + "近似不转，迎前加摩擦"
      if (kind === "flatPush") return src + "近似不转，迎前推稳"
      if (isFlip) return src + "近似不转，抢高点挑打"
      if (tech === "bhDrive") return src + "近似不转，迎前拨稳"
      if (kind === "drive") return src + "近似不转，迎前快带"
      if (kind === "hit") return src + (tech === "bhPunch" ? "近似不转，迎前弹击" : "近似不转，迎前击打")
      if (kind === "push") return src + "近似不转，压拍搓稳"
      if (kind === "scrape") return src + "近似不转，调拍侧刮"
    }
    if (isUnder) {
      if (!weakUnder) {
        const cue = isLoop ? "多加摩擦" : ({
          push: "搓稳送长",
          pipPush: "向前拱",
          scrape: "迎前刮",
          hit: tech === "bhPunchUnder" ? "亮拍弹击" : "亮拍击打",
          block: "调好拍形",
          softBlock: "调好拍形",
        })[kind] || "调好拍形"
        return src + "是下旋，" + cue
      }
      if (isLoop) return src + "弱下旋，稍往上带"
      if (kind === "push") return src + "弱下旋，搓稳送长"
      if (kind === "pipPush") return src + "弱下旋，迎前拱"
      if (kind === "scrape") return src + "弱下旋，迎前刮"
      if (kind === "hit") return src + (tech === "bhPunchUnder" ? "弱下旋，迎前弹击" : "弱下旋，迎前击打")
      if (isBlock) return src + "弱下旋，调好拍形"
    }
  }

  if (isBlock) {
    if (isUnder) return "注意下旋，调好拍形"
    if (isNeutral && inRubber !== "inverted") return "球沉，拍形别压太多"
    if (myRubber === "longOx" && isTop) {
      if (kind === "softBlock") return "放松手腕，轻挡卸力"
      return "稳住拍形，借力挡回"
    }
    if (inPace >= 5) return "稳住拍形，借力挡"
    if (kind === "softBlock") return "放松手腕，轻挡回去"
    return isTop ? "压稳拍形，迎前补力" : "迎前补一点力"
  }

  if (inRubber !== "inverted" && ["block", "drive", "softBlock"].includes(inKind) && isNeutral) {
    if (isLoop) return inPace < 5.0 ? "球沉偏慢，迎前加摩擦" : "发沉非下旋，迎前加摩擦"
    if (kind === "flatPush") return "球沉偏慢，迎前推稳"
    if (isFlip) return "球沉偏慢，抢高点挑打"
    if (tech === "bhDrive") return "球沉偏慢，迎前拨稳"
    if (kind === "drive") return "球沉偏慢，迎前快带"
    if (kind === "hit") return "球沉偏慢，迎前击打"
    if (kind === "push") return "球沉偏不转，压拍搓稳"
    if (kind === "pipPush") return "球沉偏慢，迎前轻拱"
    if (kind === "scrape") return "球沉偏慢，调拍侧刮"
  }

  if (weakUnder && isLoop) {
    return "稍往上带，别提太多"
  }
  if ((inRubber === "raw" || inRubber === "short") && inKind === "push" && isUnder && !weakUnder) {
    if (isLoop) return "这板是下旋，多加摩擦"
  }
  if (/侧旋较强|侧旋比较强|往侧面移动/.test(raw) || (kind === "flatPush" && strongSide)) {
    return isFlip ? "看准侧旋调拍形再挑" : "看准侧旋调好拍形"
  }

  // ---- Priority 3: 动作 ----
  if (halfHang || (isLoop && /刚过底线/.test(raw))) {
    return "球刚出台，短引拍轻挂"
  }
  if (tech === "fhCounter" || tech === "bhCounterLoop") {
    return "球高偏慢，到位压拍拉"
  }
  if (kind === "pipPush") {
    return incoming?.short ? "及时上步，亮拍向前拱" : "亮拍迎前，把下旋拱深"
  }
  if (kind === "scrape") {
    if (/非下旋来球/.test(raw)) return "非下旋，调拍形侧刮"
    return incoming?.short ? "上步到位，亮拍侧刮" : "亮拍侧刮，送深变线"
  }
  if (kind === "knock") {
    return /来球较快/.test(raw) ? "来球偏快，抢早向下磕" : "抢上升期，向下磕稳"
  }
  if (/容易冒高|弧线偏高|压住拍形/.test(raw)) {
    return "稍压拍形，别压太多"
  }
  if (/需自己补力|短促补力|来球较慢/.test(raw)) {
    if (isLoop) return "球偏慢，迎前加摩擦"
    if (kind === "flatPush") return "球偏慢，迎前推送补力"
    if (kind === "hit") return "球偏慢，主动迎前击打"
    return "球偏慢，主动迎前补力"
  }
  if (/需及时上步/.test(raw)) {
    return "及时上步，身前控稳"
  }
  if (/在高点短促发力|明显冒高/.test(raw)) {
    return "抢高点短促发力"
  }
  if (opt.conditional) {
    return "盯球到位，稳住拍形"
  }

  // ---- Priority 4: 衔接 (omit when unnecessary) ----
  if (onlyPush && (tech === "bhPushControl" || tech === "fhPushControl")) {
    return "先搓深，等出台再攻"
  }
  if (tech === "bhHighUnder" || tech === "bhRushUnder") {
    return "先拉起来，别急着冲"
  }
  if (tech === "fhHit") {
    return "球高旋转弱，紧凑快攻"
  }
  return ""
}

function candidateQualityScore(opt) {
  let score = 0
  if (!opt.conditional) score += 100
  else if (isMildBodyCondition(opt)) score += 60
  if (!opt.lineQuality?.isPoorQuality) score += 40
  if (opt.lineQuality?.opponentAttackComfort === "pressured") score += 12
  else if (opt.lineQuality?.opponentAttackComfort === "neutral") score += 6
  else if (opt.lineQuality?.opponentAttackComfort === "easyPunish") score -= 25
  if (opt.positioning?.reachStatus === "reachable") score += 10
  else if (opt.positioning?.reachStatus === "missed") score -= 35
  if (STROKES[opt.tech]?.kind === "counter") score += 15
  if (STROKES[opt.tech]?.arc === "high") score += 5
  if (STROKES[opt.tech]?.kind === "block") score += 8
  return score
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
  if (!simBall?.valid) return null
  if (strokePlacementIssue(stepSpec, simBall)) return null
  const lineQuality = evaluateLineQuality(incoming, stepSpec, simBall, hands, { positioning: assess.positioning })
  const pos = assess.positioning
  const posCond = pos?.reachStatus === "missed" || pos?.reachStatus === "insufficientInfo" || pos?.reachStatus === "conditional"
  const qualityWarn = lineQuality?.isPoorQuality ? lineQuality.qualityFlags[0] : ""
  const conditional = Boolean(assess.conditional || posCond || qualityWarn)
  const condition = [
    assess.reason,
    posCond && pos?.note && pos.note !== assess.reason ? pos.note : "",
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

  const assessed = []
  for (const tech of techSet) {
    const assess = assessStroke(incoming, tech, hands, prevOrigin, { previousShot: prevShot })
    if (!assess.allowed) continue
    const actualRubber = rubberFor(hands, actor, effectiveStrokeFace(tech, undefined))
    if (tech.endsWith("Flip") && assess.contactRegime !== "inTable") continue
    if (tech.startsWith("pivot") && (c.rushed || c.sideExit || assess.positioning?.reachStatus !== "reachable")) continue
    assessed.push({ tech, assess, actualRubber })
  }

  // Exclude SoftBlock for inverted whenever any non-SoftBlock beginner stroke is allowed.
  const hasNonSoftInverted = assessed.some(a => a.actualRubber === "inverted" && STROKES[a.tech]?.kind !== "softBlock")
  const filteredAssessed = hasNonSoftInverted
    ? assessed.filter(a => !(a.actualRubber === "inverted" && STROKES[a.tech]?.kind === "softBlock"))
    : assessed

  const sameHand = playerHand("me", hands) === playerHand("opponent", hands)
  const bestByGroupZone = new Map()

  const recordCandidate = cand => {
    if (!cand) return
    const gk = `${techGroupKey(cand.tech, cand.isSpecialTouch)}:${cand.zone}`
    const prev = bestByGroupZone.get(gk)
    if (!prev || candidateQualityScore(cand) > candidateQualityScore(prev)) {
      bestByGroupZone.set(gk, cand)
    }
  }

  for (const { tech, assess, actualRubber } of filteredAssessed) {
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

    const isSoftBlock = STROKES[tech]?.kind === "softBlock"
    const zones = isSoftBlock ? [...SHORT_ZONES, ...LONG_ZONES] : LONG_ZONES
    let foundLong = false
    for (const zone of zones) {
      const cand = simulateCandidate(tech, zone, assess, incoming, actor, hands, { actualRubber })
      if (cand) {
        recordCandidate(cand)
        if (isLongZone(zone)) foundLong = true
      }
    }
    // If no long zone succeeded for a non-softBlock stroke, check short zones as fallback.
    if (!isSoftBlock && !foundLong) {
      for (const zone of SHORT_ZONES) {
        const cand = simulateCandidate(tech, zone, assess, incoming, actor, hands, { actualRubber })
        if (cand) {
          recordCandidate(cand)
          break
        }
      }
    }
  }

  const verified = [...bestByGroupZone.values()]

  // Probe optional real accidental short push for opponent on selected short underspin serves.
  let accidentalShort = null
  if (shouldOfferAccidentalShortPush(mode, index, incoming)) {
    const lane = c.lane === "mid" ? preferredSideOnMid(verified, incoming, hands) : c.lane
    const rb = rubberFor(hands, "opponent", lane)
    const shortTech = lane + "PushControl"
    const entry = filteredAssessed.find(a => a.tech === shortTech)
    if (rb === "inverted" && entry) {
      for (const sz of SHORT_ZONES) {
        const cand = simulateCandidate(shortTech, sz, entry.assess, incoming, actor, hands, {
          actualRubber: rb,
          isAccidentalShort: true,
        })
        if (cand && cand.simBall.short && verticalSpin(cand.simBall) === "under") {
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

  // LONG PIPS (longOx)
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
      if (picks.length < 3) {
        const usedZ = new Set(picks.map(p => p.zone))
        addPick(pickFromGroup(primarySide + "Block", usedZ))
      }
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
        if (push2 && off1) {
          addPick(push2)
          addPick(off1)
        } else {
          addPick(off1)
          addPick(off2)
          addPick(push2)
        }
        if (picks.length < 3 && off2) addPick(off2)
      }
    } else if (primarySide === "bh") {
      addPick(pickFromGroup("bhBlock"))
      if (c.spin === "top" && c.pace >= BORROW_DRIVE_MIN_PACE) addPick(pickFromGroup("bhDrive"))
      if (c.spin === "neutral") {
        addPick(pickFromGroup("bhPushControl") || pickFromGroup("bhPunch"))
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

  if (incoming.isServe && !c.rushed) {
    if (c.lane === "mid") {
      addPick(pickFromGroup(primarySide + "Block", new Set(), ["mid-long", "bh-long", "fh-long"]))
      if (c.pace >= BORROW_DRIVE_MIN_PACE || primarySide === "fh") addPick(pickFromGroup(primarySide + "Drive"))
      const loopSide = preferredLoopSideOnMid(incoming, hands, primarySide, altSide)
      const otherLoopSide = loopSide === "fh" ? "bh" : "fh"
      const l1 = pickFromGroup(loopSide + "Loop")
      const l2 = pickFromGroup(otherLoopSide + "Loop")
      if (l1 && (!l1.conditional || isMildBodyCondition(l1))) addPick(l1)
      else if (l2 && (!l2.conditional || isMildBodyCondition(l2))) addPick(l2)
      else addPick(pickFromGroup(altSide + "Drive") || pickFromGroup(altSide + "Block"))
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      if (c.pace >= BORROW_DRIVE_MIN_PACE || primarySide === "fh") addPick(pickFromGroup(primarySide + "Drive"))
      const loop = pickFromGroup(primarySide + "Loop")
      if (loop && (!loop.conditional || isMildBodyCondition(loop))) {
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
      if (c.pace >= BORROW_DRIVE_MIN_PACE || primarySide === "fh") addPick(pickFromGroup(primarySide + "Drive"))
      addPick(pickFromGroup(altSide + "Drive") || pickFromGroup(altSide + "Block"))
    } else {
      addPick(pickFromGroup(primarySide + "Block"))
      if (c.pace >= BORROW_DRIVE_MIN_PACE || primarySide === "fh") addPick(pickFromGroup(primarySide + "Drive"))
      const usedZ = new Set(picks.map(p => p.zone))
      const b2 = pickFromGroup(primarySide + "Block", usedZ)
      if (b2 && !b2.conditional && b2.tech === primarySide + "Block") addPick(b2)
    }
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Slower non-attack topspin (after my Block / FlatPush)
  const loop = pickFromGroup(primarySide + "Loop")
  if (loop && (!loop.conditional || isMildBodyCondition(loop))) addPick(loop)
  const drv = (c.pace >= BORROW_DRIVE_MIN_PACE || primarySide === "fh") ? pickFromGroup(primarySide + "Drive") : null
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
      if (!incoming.short && primarySide === "bh" && rubberFor(hands, "me", "fh") === "inverted" && c.pace < 4.8 && !c.rushed) {
        const piv = pickFromGroup("pivotLoopUnder", new Set(), ["fh-long", "mid-long", "bh-long"], { preferClean: false })
        if (piv && piv.positioning?.reachStatus === "reachable" && !piv.lineQuality?.isPoorQuality) {
          addPick(piv)
        }
      }
      addPick(pickFromGroup(primarySide + "PipPush"))
      addPick(pickFromGroup(primarySide + "Scrape"))
    } else if (c.spin === "top") {
      addPick(pickFromGroup(primarySide + "Knock"))
      addPick(pickFromGroup(primarySide + "Block"))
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
      if (picks.length < 3 && punchU && !hasPrimaryAttack) addPick(punchU)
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
      const drv = c.spin === "top" && c.pace >= BORROW_DRIVE_MIN_PACE ? pickFromGroup("bhDrive") : null
      const blk = pickFromGroup("bhBlock")
      if (!c.rushed && punch && !punch.conditional) addPick(punch)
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
  const bhDrive = c.spin === "top" && c.pace >= BORROW_DRIVE_MIN_PACE ? pickFromGroup("bhDrive") : null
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
    addPick(primaryLoop)
    const side = primaryLoop.tech.startsWith("fh") ? "fh" : "bh"
    const pDrive = side === "bh" ? bhDrive : fhDrive
    const pBlock = side === "bh" ? bhBlock : fhBlock
    if (pDrive && !pDrive.conditional) addPick(pDrive)
    if (pBlock && (!pBlock.conditional || picks.length < 2)) addPick(pBlock)
    return picks.length ? picks : fallbackPicks(verified, addPick, picks)
  }

  // Case 3B: Incoming active attack (fast/low/pressuring) or rushed fast ball -> 快压身先挡, else 拨/快带 + 挡
  const defensiveOnly = fastPressuring || incomingAttack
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

  const onlyPush = selected.length > 0 && selected.every(o => o.tech === "bhPushControl" || o.tech === "fhPushControl")

  const cards = selected.map(opt => {
    const sim = opt.simBall
    const simC = readIncoming(sim)
    const techLabel = beginnerTechDisplayName(opt.tech, {
      isSpecialTouch: opt.isSpecialTouch,
      incoming,
    })
    const targetZone = opt.zone
    const zoneLabel = zoneName(targetZone)
    const tip = buildCoachTip(opt, {
      incoming,
      prevShot,
      hands,
      isSpecialTouch: opt.isSpecialTouch,
      isAccidentalShort: Boolean(opt.isAccidentalShort),
      actor,
      onlyPush,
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
