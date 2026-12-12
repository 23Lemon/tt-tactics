import { receiveSelection } from "./repertoire.mjs"
import { STROKES, forehand, openingKey, patternKey, playerHand, routineRoutes, serveShot, shotActor, strokeFace, strokeFitsRubber, strokeLane, zoneName } from "./catalog.mjs"
import { COURT, contactFor, isHalfLong, simulateReturn, simulateServe, targetTolerance, verticalSpin } from "./physics.mjs"
import { ANTI_RUBBERS, LONG_RUBBERS, RUBBERS, rubberFor } from "./rubbers.mjs"

const intentLabels = { attack: "进攻", control: "控制", neutral: "中性", defense: "防守" }
const isUnderStroke = tech => tech.includes("Under") || ["pivot", "pivotHigh", "pivotRush"].includes(tech)
const isPivot = tech => tech.startsWith("pivot")
const blocks = ["block", "softBlock", "punchBlock", "knock"]
const specialtyText = {
  softBlock: "触球时减力，控制回球的速度和落点。",
  knock: "在身前向下磕球，适合有旋转、来速可控的上旋。",
  scrape: "从球侧面刮出，适合处理下旋和改变回球线路。",
  pipPush: "用小动作迎前送球，适合将下旋球拱深。",
  pipHit: "来球有高度时迎前击打。",
  squeeze: "借来球力量侧向推送，改变落点和节奏。",
  swipe: "从球侧面撇出，改变回球线路。",
  chop: "退台让出挥拍空间，向下削回对方的上旋。",
  antiLift: "调整拍形，向前上方托推下旋球。",
  antiBump: "小幅托送来球，先控制回球的弧线和落点。",
  antiTap: "在身前小幅向前推拨，改变回球速度。",
  antiBrush: "向前上方轻提，适度增加回球旋转。",
  punchBlock: "挡上旋时小幅迎前加力，出球比轻挡更快。",
  antiHit: "来球有高度时主动迎前推打。",
  wipe: "接台内短球时，用反手往侧前方轻轻一带，改变落点和节奏。",
}

export function strokeEffort(tech) {
  const kind = STROKES[tech]?.kind
  if (["block", "softBlock", "knock", "drive", "cut"].includes(kind)) return "借力"
  if (["counter", "loop", "flick", "rip", "hit", "pipPush", "pipHit", "antiTap", "antiBrush", "antiHit", "punchBlock"].includes(kind)) return "发力"
  return "控制"
}
export function techniqueDescription(tech) {
  if (tech === "bhPenhold") return "传统直拍反手推挡使用球拍正面，可借力挡，也可加力推。"
  if (tech === "bhFlatPush") return "反手迎前推送，适合不转或较弱上旋。传统直拍推挡用球拍正面，可在自选技术中选择。"
  if (tech === "fhFlatPush") return "迎前推送，以撞击为主。适合不转或上旋分量不强的台内球。"
  if (tech === "bhRip") return "近台迎上升期，小幅向前摩擦发力，抢一般上旋或不转球的节奏。"
  if (tech === "bhSideBrush") return "也叫侧兜。台内反手侧向摩擦改变线路；此处示范稍向前上的一种，实际出球随触球方向变化。"
  if (tech === "banana") return "台内反手摩擦起板，常带侧上旋；接重下旋需要更多向上摩擦。"
  if (tech === "bhTurnFlip") return "台内翻转拍面，改变触球与出球方向；低频变化手段。"
  if (tech === "bhPunch") return "在较高的弱旋转球上短促撞击，突然加速。"
  if (tech === "bhPunchUnder") return "反手颗粒胶在身前抢较高的击球点，短促向前上方弹击下旋。"
  if (["fhLiftUnder", "bhShortLiftUnder"].includes(tech)) return "正胶用较小的引拍向前上方提拉，先保证出台下旋的过网弧线。"
  if (["bhLiftUnder", "fhRawLiftUnder"].includes(tech)) return "有引拍空间时，向前上方带起出台下旋。"
  if (tech === "fhHitUnder") return "正胶在较高击球点主动迎前突击下旋。"
  if (tech === "fhHit") return "来球有高度时，用紧凑的正手动作向前击打。"
  const stroke = STROKES[tech]
  if (!stroke) return ""
  if (specialtyText[stroke.kind]) return specialtyText[stroke.kind]
  if (stroke.arc === "high") return "加转拉起，重视弧线和旋转，不等于一味拉高。"
  if (stroke.arc === "forward") return "到位后向前加速摩擦，按下旋强弱调整拍形，给弧线留出过网余量。"
  if (stroke.kind === "short") return "上升期抢早轻触，把第二跳留在对方台内。"
  if (stroke.kind === "push") return tech.includes("Control") ? "以向前下方的摩擦控制落点和下旋，速度通常比劈长慢。" : "抢上升期快速搓长，落点逼近底线，通常比普通搓更顶。"
  if (stroke.kind === "flick") return "在台内主动迎前上手，下旋越重越需要摩擦。"
  if (stroke.kind === "counter") return "对上旋主动摩擦反击，结合借力与发力；需要击球空间。"
  if (stroke.kind === "block") return "稳住拍面，借来球速度防回，优先保证稳定。"
  if (stroke.kind === "cut") return "侧向摩擦控制上旋，改变旋转和节奏。"
  if (stroke.kind === "drive") return "近台小动作迎前，借来球速度快速衔接。"
  return "面对较慢的上旋、侧旋或不转球，发力拉。"
}
// Pressure and arc use simulated trajectory features; names only label intent.
export function readIncoming(incoming) {
  if (!incoming) return null
  const stroke = STROKES[incoming.tech]
  const pace = incoming.pace ?? 0
  const height = incoming.apex?.height ?? incoming.follow?.states.reduce((h, s) => Math.max(h, s.p[2]), 0) ?? .20
  const sideExit = incoming.exit?.edge === "side"
  const nearSideExit = sideExit && Math.abs(incoming.exit.p[1]) < .65 * COURT.halfLength
  const low = height > 0 && height < .17
  const availableTime = incoming.flightTime != null ? incoming.flightTime + (incoming.contact?.t ?? .1) : null
  const rushed = pace >= 6.4 || pace >= 5.4 && (low || nearSideExit || availableTime != null && availableTime < .36)
  const spin = verticalSpin(incoming)
  const strong = Math.abs(incoming.top) >= 190
  const combinedSpin = Math.hypot(incoming.top ?? 0, incoming.side ?? 0)
  const strongSide = Math.abs(incoming.side ?? 0) >= 190
  const highArc = spin === "top" && !rushed &&
    (incoming.net?.clearance >= .14 && height >= .18)
  const kind = stroke?.kind
  const intent = ["short", "push", "cut", "flatPush", "sideBrush", "wipe", "antiBump"].includes(kind) ? "control" : blocks.includes(kind) || kind === "chop" ? "defense" :
    !incoming.tech || (pace < 4.8 && !strong && !highArc) ? "neutral" : "attack"
  const pressure = rushed ? "来球较快" : strong ? "旋转较强" : nearSideExit ? "需要让位" : Math.abs(incoming.side) >= 190 ? "侧旋较强" : low ? "弧线较低" : "有发力时间"
  return { spin, pace, low, rushed, strong, combinedSpin, strongSide, highArc, sideExit, nearSideExit, halfLong: isHalfLong(incoming), intent, pressure,
    lane: incoming.contactLane ?? incoming.lane ?? "mid", height, availableTime }
}
export const incomingIntentLabel = incoming => incoming?.tech ? intentLabels[readIncoming(incoming).intent] + "回球" : ""

// One eligibility policy for both the automatic suggestions and manual menu.
export function assessStroke(incoming, tech, hands, previousOrigin) {
  const stroke = STROKES[tech]
  const fail = reason => ({ allowed: false, reason, effort: strokeEffort(tech), conditional: false })
  if (!stroke || !incoming?.valid) return fail("先选好有效的上一板")
  const rubber = rubberFor(hands, incoming.receiver, strokeFace(tech))
  if (!strokeFitsRubber(tech, incoming.receiver, hands)) return fail("当前击球面为" + RUBBERS[rubber].name + "，请选择该胶面的技术")
  const c = readIncoming(incoming), kind = stroke.kind, fh = strokeLane(tech) === "fh", short = incoming.short
  let reason = ""
  if (short && ["loop", "counter", "chop"].includes(kind)) return fail("二跳仍在台内，没有完整引拍空间")
  if (!short && kind === "flick") return fail("来球已出台，改用拉球更合适")
  const contact = contactFor(incoming, stroke)
  if (contact && !contact.available) return fail("当前击球窗口过低或过晚，换更早触球的技术")
  const contactHeight = contact?.p[2] ?? c.height
  const highEnough = contactHeight >= COURT.net
  if (short && rubber === "inverted" && [...blocks, "drive"].includes(kind)) {
    if (c.spin !== "top" || !highEnough) return fail("台内借力需要够得着的较高上旋球")
    reason = "需及时上步，在身前控制拍形和回球长度"
  }
  if (!short && kind === "short") return fail("来球已出台，摆短不是稳定的常规处理")
  if (kind === "flatPush") {
    if (fh && !short) return fail("正手推用于台内球，出台后可用正手拉")
    if (c.spin === "under" || c.strong || c.rushed || c.highArc) return fail("推接适合不转或较弱上旋，遇下旋需搓或摩擦起球，强上旋需调拍借力")
    if (Math.abs(incoming.side ?? 0) >= 290 || contactHeight < COURT.net - .035)
      reason = "侧旋较强或击球点偏低，需调好拍形并留出过网弧线"
  }
  if (kind === "rip") {
    if (short || c.spin === "under" || c.rushed || c.strong || c.highArc)
      return fail("反手撕适合近台、来速适中的出台上旋或不转球")
    if (contact && Math.abs(contact.p[1]) > COURT.halfLength + .45)
      return fail("击球位置已远离端线，宜用反手拉")
    if (c.nearSideExit || Math.abs(incoming.side ?? 0) >= 190) reason = "需先跟住侧向偏移，找到身前的击球点"
  }
  if (kind === "sideBrush") {
    if (!short || c.rushed) return fail("此处的侧剌是台内接发变化，需要上步侧向摩擦")
    reason = "变化接法，需上步从球侧部摩擦，按来球调节摩擦方向"
  }
  if (kind === "wipe") {
    if (!short || c.spin === "under" || c.rushed || c.strong) return fail("反手抹适合不转或带轻微上旋的台内短球")
    reason = "变化手法，需在身前留出侧向动作空间"
  }
  if (["hit", "pipHit", "antiHit"].includes(kind)) {
    if (!highEnough || c.combinedSpin >= (tech === "bhPunch" ? 190 : 200))
      return fail("这项击打需要较高、旋转可控的击球点")
    if (short && contactHeight < COURT.net + .055)
      return fail("台内击打需要明显冒高的球，低球可挑打或控制")
    if (short) reason = "球明显冒高，需上步并缩短引拍"
  }
  if (["scrape", "swipe"].includes(kind) && c.spin !== "under") {
    if (c.rushed) return fail("来球太快，侧向处理需要更多准备时间")
    reason = "非下旋来球，需调整拍形和侧向发力"
  }
  if (["pipPush", "antiLift"].includes(kind) && c.spin !== "under")
    return fail("这项手法主要用于下旋来球")
  if (["knock", "chop", "punchBlock"].includes(kind) && c.spin !== "top")
    return fail("这项手法主要用于上旋来球")
  if (kind === "knock" && c.rushed) reason = "来球较快，需要提前到位，常规挡球更稳"
  if (kind === "chop" || kind === "squeeze" || kind === "swipe") reason = "变化手法，需要合适的击球空间"
  if (c.spin === "under") {
    if (["drive", "block", "softBlock", "counter", "cut"].includes(kind) && !LONG_RUBBERS.includes(rubber) && !ANTI_RUBBERS.includes(rubber) ||
        kind === "loop" && !isUnderStroke(tech) || kind === "hit" && !isUnderStroke(tech))
      return fail(kind === "loop" ? "来球有下旋，请选拉下旋（高吊或前冲）" : "来球仍有下旋，需要摩擦提拉，不能按上旋借力")
    if (kind === "flick" && (c.strong || c.low)) reason = "需充分摩擦提起；强下旋或低球难度较高"
    if (stroke.arc === "forward" && (c.low || c.nearSideExit || c.rushed)) reason = "需先到位并留出向前挥拍空间"
  } else {
    if (isUnderStroke(tech)) return fail("当前不是下旋，选“正手拉”或“反手拉”")
    if (c.spin === "top" && kind === "push") reason = "进阶控制：需收拍形并主动摩擦；容易冒高，不作常规首选"
    if (c.spin === "neutral" && kind === "counter") return fail("缺少可反拉的上旋，宜主动拉球")
    if (c.spin === "top" && !c.strong && !c.highArc && c.pace < 4.5 && ["drive", "block"].includes(kind) && tech !== "bhPunch")
      reason = "来球较慢且上旋较弱，借力回球容易过短，需自己补力。"
    if (c.spin === "neutral" && ["drive", "block"].includes(kind) && c.pace < 4.5) {
      if (rubber === "inverted") return fail("来球较慢，可自行发力拉球或控制")
      reason = "来球速度较慢，需要短促补力"
    }
    if (short && kind === "short" && c.spin === "top") reason = "需早触球、卸力和控制拍形，容易冒高"
  }
  if (kind === "flick" && contactHeight < COURT.net)
    reason = c.spin === "under" ? "触球点低于网高，又带下旋。需调好拍形、摩擦起球。" : "触球点低于网高，需上步摩擦过网，直接向前挑容错较小。"
  if (kind === "flick" && c.strongSide)
    reason = (reason ? reason + " " : "") + (tech === "banana"
      ? "侧旋较强，先判断触球侧，再用摩擦起球。"
      : "侧旋较强，撞击较多的挑打更吃拍形，需对准触球侧并充分补偿。")
  if (kind === "cut" && c.spin !== "top") return fail("侧切用来卸掉上旋来球的冲力，并改变回球节奏")
  if (tech === "bhCounterLoop" && c.rushed)
    reason = "来球节奏快，需预判落点并留出完整引拍空间；近台也可反撕。"
  if (tech === "bhCounter" && c.spin === "top" && !c.strong && !c.highArc && !c.rushed && c.pace < 5.5 && Math.abs(incoming.top) < 135)
    return fail("上旋分量不足，近台可撕；来球较快可拨或防")
  if (kind === "counter" && !c.rushed && !c.strong && !c.highArc && c.pace < 5.8)
    return fail("弧圈质量偏低，可用常规拉球")
  if (kind === "counter" && c.rushed && tech !== "bhCounterLoop") reason = "需提前到位、紧凑引拍；通常先快带或防更稳"
  if (tech === "bhPunch") reason = "在高点短促发力，先确保击球高度"
  if (c.lane === "fh" && !fh) {
    if (tech === "banana" && short) reason = (reason ? reason + " " : "") + "需提前上步到正手位，给反手拧拉留出空间。"
    else return fail("来球在正手侧，这项需要额外跨区站位")
  }
  if (c.lane === "bh" && fh && !isPivot(tech)) return fail("来球在反手侧；用正手请选侧身技术")
  if (isPivot(tech) && c.lane === "fh") return fail("正手位不需要侧身")
  if (isPivot(tech)) reason = c.rushed ? "来球较快，需提前移动，侧身后注意正手空当" : "先侧身让出空间，再准备扑正手"
  if (tech === "bhTurnFlip") reason = (reason ? reason + " " : "") + "低频变化手段，按自己的熟练程度选择。"
  if (tech === "bhPenhold") reason = "仅适用于用球拍正面击球的传统直拍反手推挡"
  if (kind === "cut") reason = "控制变化手段，需要熟练的侧向摩擦"
  if (c.halfLong && ["loop", "counter"].includes(kind)) {
    reason = [reason, "来球刚过底线，缩短引拍，在台外留出触球空间。"].filter(Boolean).join(" ")
  }
  if (incoming.exit && contactHeight < .035)
    reason = [reason, "出台后触球点低，需退让并留足过网高度。"].filter(Boolean).join(" ")
  if (previousOrigin && contact) {
    const gap = Math.abs(contact.p[0] - previousOrigin[0])
    const recoveryTime = (c.availableTime ?? .45) + (incoming.origin ? .22 : .32)
    const crossing = gap >= COURT.halfWidth * .85 && gap / recoveryTime > 1.5
    const cramped = c.rushed && gap < .22 && Math.abs(contact.p[0]) < COURT.halfWidth * .50 &&
      ["loop", "counter", "rip"].includes(kind)
    if (crossing || cramped) reason = [reason, crossing
      ? "上一板触球点在另一侧，先移动到位再出手。"
      : "来球快且靠近上一板触球位置，先让开持拍侧空间。"].filter(Boolean).join(" ")
  }
  return { allowed: true, conditional: !!reason, reason, effort: strokeEffort(tech) }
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
  if (!selected) return "暂无可行建议，可调整上一板或自选技术。"
  if (!selected.size) return "对手常用解法未勾选，可在双方设置修改。"
  return [...selected].some(tech => assessStroke(incoming, tech, hands).allowed)
    ? "已选接法适用，但当前未算出可行回球落点，可调整来球或自选落点。"
    : "已选的对手接法不适用于当前来球或胶面。"
}

function rubberOptions(add, rubber, lane, diagonal, incoming, c) {
  const short = incoming.short
  const under = c.spin === "under"
  const shortTarget = lane + "-short"
  const offer = (suffix, zone = diagonal) => {
    const tech = lane + suffix
    add(tech, zone, techniqueDescription(tech))
  }
  if (LONG_RUBBERS.includes(rubber)) {
    if (under) {
      for (const suffix of short ? ["Scrape", "PipPush"] : ["PipPush", "Scrape", "PipHit"]) offer(suffix)
      offer("SoftBlock", shortTarget)
    } else {
      if (!c.rushed && c.spin === "top") offer("Knock", "mid-long")
      offer("Block")
      offer("SoftBlock", shortTarget)
      if (!short) offer("PipHit")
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
        offer("AntiBrush", short ? shortTarget : diagonal)
      }
    }
    if (!c.rushed) offer("AntiHit")
  } else if (short) {
    if (!under && !c.strongSide) offer("Flip")
    offer("Touch", shortTarget)
    offer("Push", "mid-long")
    if (under || c.strongSide) offer("Flip")
    if (!under) offer(lane === "fh" ? "Hit" : "Punch")
    offer("Block")
  } else if (under) {
    if (lane === "fh" && rubber === "short") {
      for (const suffix of c.strong || c.low ? ["LiftUnder", "HitUnder"] : ["HitUnder", "LiftUnder"]) offer(suffix)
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
  } else {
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

export function optionsFor(incoming, hands, preferences = [], { expanded = false, allPlacements = false, previousOrigin, observedTechniques = [] } = {}) {
  if (!incoming?.valid) return []
  const selected = receiveFilter(incoming, preferences)
  const key = JSON.stringify([hands.myHand ?? "right", hands.hand, hands.rubbers ?? hands.steps?.[0]?.rubbers, selected && [...selected], expanded, allPlacements, previousOrigin, observedTechniques])
  if (optionCache.get(incoming)?.has(key)) return optionCache.get(incoming).get(key)
  const c = readIncoming(incoming), mixed = playerHand("me", hands) !== playerHand("opponent", hands)
  const favorHigh = c.strong || c.low || c.nearSideExit || c.rushed
  const lanes = c.lane === "mid" ? ["bh", "fh"] : [c.lane]
  const candidates = [], add = (tech, zone, reason) => candidates.push({ tech, zone, reason })
  for (const lane of lanes) {
    const fh = lane === "fh", diagonal = (mixed ? fh ? "bh" : "fh" : lane) + "-long"
    const side = c.sideExit ? "先跟住出边方向，让出空间。" : ""
    const rubber = rubberFor(hands, incoming.receiver, lane)
    if (rubber !== "inverted") {
      rubberOptions(add, rubber, lane, diagonal, incoming, c)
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
        const touch = [lane + "Touch", "mid-short", "抢上升期轻触，控低、控短，限制对方直接上手。"]
        const fastPush = [lane + "Push", "bh-long", "抢上升期迎前，劈到底线，压缩对方起板时间。"]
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
      add(...(favorHigh ? high : rush)); add(...(favorHigh ? rush : high))
      if (!c.sideExit) add(lane + "PushControl", "mid-long", "不便上手时搓低，先稳住这一板。")
    } else if (!c.rushed && (c.spin === "neutral" || (!c.highArc && c.pace < 5.8 && !c.strong))) {
      add(lane + "LoopTop", diagonal, side + "来球冲力不强，发力拉。")
      if (!fh) {
        add("bhRip", diagonal, "近台迎前摩擦，抢在来球上升阶段发力。")
        add("bhFlatPush", "bh-long", "来球冲力不大，可小动作迎前推深。")
      }
      if (!fh) add("bhPunch", "bh-long", "较高的弱旋转球可短促弹击。")
      if (fh && !c.low) add("fhHit", diagonal, "来球有高度，可以紧凑地向前快攻。")
      if (c.pace >= 4.5) add(lane + "Drive", diagonal, "有一定来速时，小动作迎前。")
    } else {
      const drive = [lane + "Drive", diagonal, "紧凑引拍，借来球速度衔接。"]
      const block = [lane + "Block", "mid-long", "稳住拍面，小动作防回去。"]
      const counter = [fh ? "fhCounter" : "bhCounter", diagonal, c.rushed ? "若已判断好线路，可在身前紧凑反击。" : "来球留有时间，主动摩擦反击。"]
      if (c.rushed) { add(...block); add(...drive); add(...counter) }
      else if (c.highArc) { add(...counter); add(...block); add(...drive) }
      else { add(...drive); add(...block); add(...counter) }
      if (!fh) {
        add("bhCounterLoop", diagonal, "对方拉起后，有空间可用较完整的反手弧圈反击。")
        add("bhSideCut", "mid-long", "熟练时用侧切改变节奏。")
      }
      add(lane + "SoftBlock", lane + "-short", "减力控短，改变下一板的节奏。")
    }
  }
  if (!incoming.short && c.lane !== "fh") {
    // A pivot uses the forehand face even when the ball arrives on the backhand side.
    if (c.spin === "under") {
      if (!c.rushed && !c.sideExit) add(favorHigh ? "pivotHigh" : "pivotRush", "fh-long", "提前侧身，用正手起板。")
    } else {
      add("pivotLoopTop", "fh-long", "侧身让出正手空间，抢拉反手侧的长球。")
    }
  }
  if (c.lane === "mid") {
    const firstFh = candidates.findIndex(x => x.tech.startsWith("fh"))
    if (firstFh > 1) candidates.splice(1, 0, ...candidates.splice(firstFh, 1))
  }
  if (selected || expanded && incoming.follow) {
    const techniques = selected ?? Object.keys(STROKES).filter(tech => !STROKES[tech].legacy && !STROKES[tech].menuTech)
    for (const tech of techniques) add(tech, defaultTarget(tech), techniqueDescription(tech))
  }
  for (const tech of observedTechniques) if (STROKES[tech]) add(tech, defaultTarget(tech), techniqueDescription(tech))
  const seen = new Set()
  const evaluate = candidate => {
    const tech = candidate.tech
    if ((selected && !selected.has(tech)) || seen.has(tech)) return []
    const assessment = assessStroke(incoming, tech, hands, previousOrigin)
    if (!assessment.allowed) return []
    seen.add(tech)
    const option = { ...candidate, effort: assessment.effort, allowed: true, conditional: assessment.conditional,
      condition: assessment.reason, pressure: c.pressure }
    if (!incoming.follow) return [option]
    if (!incoming.receiver) return []
    const shortTarget = candidate.zone.endsWith("-short")
    const zones = shortTarget ? ["mid-short", "bh-short", "fh-short"] : ["mid-long", "bh-long", "fh-long"]
    const alternateLength = !["short", "push"].includes(STROKES[tech].kind) || tech.endsWith("PushControl")
    const secondary = (selected || allPlacements || candidate.fallback) && alternateLength
      ? shortTarget ? ["mid-long", "bh-long", "fh-long"] : ["mid-short", "bh-short", "fh-short"] : []
    const found = []
    for (const zone of new Set([candidate.zone, ...zones, ...secondary])) {
      const shot = { tech, zone }
      const result = simulateReturn(incoming, shot, incoming.receiver, hands)
      if (result?.valid && result.zone === zone && result.targetError < targetTolerance &&
          result.short === zone.endsWith("-short") && !strokePlacementIssue(shot, result)) {
        found.push({ ...option, zone })
        if (!allPlacements) break
      }
    }
    return found
  }
  const options = candidates.flatMap(evaluate)
  if (!options.length && !selected) {
    for (const lane of lanes) {
      if (!["short", "raw"].includes(rubberFor(hands, incoming.receiver, lane))) continue
      for (const suffix of ["PushControl", "Push", "Touch", "Flip", "Block"]) {
        const tech = lane + suffix
        // The conservative fallback may need to search both lengths.
        seen.delete(tech)
        options.push(...evaluate({ tech, zone: defaultTarget(tech), reason: techniqueDescription(tech), fallback: true }))
      }
    }
  }
  // Compare ordinary responses first. A cross-table backhand also needs an extra step.
  options.sort((a, b) => Number(a.conditional) - Number(b.conditional) ||
    (c.lane === "fh" ? Number(a.tech === "banana") - Number(b.tech === "banana") : 0))
  if (options.length) options[0].priority = !options[0].conditional
  if (!optionCache.has(incoming)) optionCache.set(incoming, new Map())
  optionCache.get(incoming).set(key, options)
  return options
}
function buildBranches(mode, hands, serve, saved, preferences, limit, preferredTech) {
  const serveActor = shotActor(mode, 0)
  const incoming = simulateServe(serve, serveActor, hands)
  const routes = []
  const options = optionsFor(incoming, hands, preferences, { allPlacements: !!preferredTech, expanded: !!preferredTech })
  const seconds = preferredTech ? options.filter(option => option.tech === preferredTech) : options.slice(0, 4)
  for (const second of seconds) {
    const secondBall = simulateReturn(incoming, second, shotActor(mode, 1), hands)
    const thirdOptions = optionsFor(secondBall, hands, [], { previousOrigin: incoming.origin })
    for (const third of thirdOptions.slice(0, mode === "serve" ? 2 : 1)) {
      const thirdBall = simulateReturn(secondBall, third, shotActor(mode, 2), hands)
      if (!thirdBall?.valid) continue
      const fourth = mode === "receive" ? optionsFor(thirdBall, hands, [], { previousOrigin: secondBall.origin }).find(option =>
        simulateReturn(thirdBall, option, "me", hands)?.valid) : null
      if (mode === "receive" && !fourth) continue
      const steps = fourth ? [serve, second, third, fourth] : [serve, second, third]
      if (!saved.has(patternKey(mode, hands, steps))) {
        const last = fourth || third
        const reason = `接发用${STROKES[second.tech].name}到${zoneName(second.zone)}。${last.condition || last.reason}`
        routes.push({ steps, reason })
        if (routes.length === limit) return routes
        break
      }
    }
  }
  return routes
}

const differentOpeners = (base, mode) => {
  const lane = base.zone.split("-")[0]
  const length = base.zone.endsWith("short") ? "short" : "long"
  const pairedZone = length === "short" ? base.zone : lane + "-short"
  return mode === "serve" ? [
    serveShot("plain", "dead", pairedZone, "medium", base.position),
    serveShot("plain", "under", pairedZone, "medium", base.position),
    serveShot(base.family === "pendulum" ? "reverse" : "pendulum", "sideUnder", "mid-short"),
    serveShot("backhand", "sideTop", "mid-long"),
    serveShot("hook", "sideUnder", "bh-short"),
  ] : [
    serveShot("pendulum", "sideTop", "fh-short"),
    serveShot("plain", "dead", "mid-short"),
    serveShot("backhand", "sideTop", "mid-long"),
    serveShot("hook", "sideUnder", "fh-short"),
  ]
}

export function findIdeas(mode, hands, current, patterns, preferences = [], preferredTech) {
  const saved = new Set(patterns.flatMap(pattern => routineRoutes(pattern.steps)
    .map(steps => patternKey(pattern.mode, pattern, steps))))
  const savedOpeners = new Set(patterns.map(pattern => openingKey(pattern.mode, pattern, pattern.steps[0])))
  const activeOpening = current ? openingKey(mode, hands, current) : null
  const branches = current ? buildBranches(mode, hands, current, saved, preferences, 3, preferredTech) : []
  const reference = current ?? serveShot("pendulum", "sideUnder", "mid-short")
  const openers = []
  for (const candidate of differentOpeners(reference, mode)) {
    const shot = { ...candidate, distance: reference.distance ?? candidate.distance }
    const key = openingKey(mode, hands, shot)
    if (key === activeOpening || savedOpeners.has(key)) continue
    const [route] = buildBranches(mode, hands, shot, saved, preferences, 1)
    if (route) openers.push(route)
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
