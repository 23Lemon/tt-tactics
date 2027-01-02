// Teaching text consumes contact, line and equipment facts. No recommendation
// or eligibility rule can depend on wording in this module.
import { STROKES, effectiveStrokeFace, playerHand, strokeFace, zoneName } from "./catalog.mjs"
import { COURT, isHalfLong, secondBounceDescription, spinDescription, spinProfile, spinStages } from "./physics.mjs"
import { ANTI_RUBBERS, LONG_RUBBERS, RUBBERS, SHORT_RUBBERS, rubberFor } from "./rubbers.mjs"

function incomingAdjustment(shot, rubber, contact, q, fit, facts) {
  const { tech } = shot
  const { kind } = STROKES[tech]
  const { spin, weakUnder, weakTop } = spinProfile(contact)
  const under = spin === "under"
  const low = (contact.centerHeight ?? contact.p?.[2] ?? contact.apex?.height) < COURT.net
  const addPace = q?.kinematics?.needsForwardHelp || facts?.slowBorrow
  if (fit) {
    if (fit.heavyHighCoequal) return "下旋重但球也高，可以拉加转，也能迎前冲"
    if (fit.executionStyle === "轻挂") return "缩短引拍，先挂过网"
    if (weakUnder && !low) return "下旋偏弱，稍往上带，别提太多"
    if (fit.isForward && fit.backspinRadS >= 190) return "下旋重，迎到身前加速向前上摩擦，错过高点先拉加转"
    if (fit.isForward) return low ? "击球点偏低，向前发力也得往上摩擦" : "迎到身前，向前上发力，压缩对手的时间"
    return "先向上摩擦拉出弧线，给过网留余量"
  }
  switch (kind) {
    case "knock":
      if (facts?.lateKnock) return "抢不到上升期就先挡"
      if (q?.kinematics?.needsForwardHelp) {
        if (facts?.incoming?.flatTopspin) return "弧线较平，抢早向下短磕，打深时稍往前送，来不及就挡"
        if (facts?.incoming?.highArc) return "弧线高，趁球没跳高向下磕，往前送深"
        return "抢上升期，向下短磕，打深时稍往前送"
      }
      if (facts?.incoming?.flatTopspin) return "弧线较平，拍子提前迎到身前，抢早短磕，来不及就先挡"
      if (facts?.incoming?.highArc) return "弧线高，脚先到位，趁球还没跳高向下短磕"
      return "抢上升期，向下短磕，收住向前的力"
    case "pipPush": return weakUnder ? "下旋轻，少亮拍，主动向前送深" : "借来球的下旋，拍面稍亮，向前拱深"
    case "scrape": return under ? "迎住下旋，向侧前方刮，别只往上托" : "少亮拍，先迎前再向侧面刮"
    case "squeeze": return "在身前向侧前方挤，给横向挥拍留空间"
    case "swipe": return "上步找准球侧，短促向侧前方撇"
    case "chop": return "留出退台和向下挥拍的空间，控制削球的弧线"
    case "softBlock": return addPace ? "借不上多少力，短动作迎前补力" : "触球时松握，减小向前的力"
    case "block":
      if (facts?.isShortDeadForehandTouch) return "上步迎住球，借一点力碰过去，别引拍后再打"
      if (under) return "来球带下旋，拍形稍亮，迎住来球"
      if (addPace && (facts?.incoming?.strong || facts?.incoming?.rushed)) return "缩短引拍，身前迎住，打长时短促前送"
      if (addPace) return "这条线光靠借力不够，稳住拍形，短促往前送"
      return "缩小引拍，借来球的速度挡回"
    case "drive": return addPace ? "在身前迎住球，前臂短促补力" : "借来球速度，短动作迎前"
    case "flatPush": return spin === "top" ? "稍压拍形，向前推送，避免往上托" : "在身前向前送，主动控制长度"
    case "short": return "上步抢早，卸掉向前的力，压低二跳"
    case "push":
      if (!under) return "拍面少亮，向前下摩擦，防止冒高"
      return tech === "fhPush" || tech === "bhPush" ? "向前下方加速摩擦，压到底线" : "摩擦球的中下部，控制弧线高度"
    case "hit":
    case "pipHit":
      return under ? "身前抢高点，稍亮拍，短促向前上击打" : "身前抢高点迎前打，错过高点别硬弹"
    case "loop":
      if (rubber === "short") return "向前上方小提一板，留在近台准备接着快攻"
      if (rubber === "raw" && under) return weakUnder && !low ? "下旋偏弱，稍往上带，别提太多" : "前臂向前上带起球，准备接下一板快挡"
      if (weakTop || spin === "neutral") return "主动迎前摩擦，别等球顶到身上"
      return under ? "从球的中下部起板，先拉出弧线" : "迎前压住弧线，向前摩擦"
    case "counter": return "留出身前挥拍空间，来不及引拍就改借力"
    case "flick": return low || under ? "上步迎球，向前上摩擦，先保证过网" : "上步迎球，抢高点短促发力"
    case "rip": return "近台迎前，在身前短促摩擦"
    case "cut": return "卸掉前冲的力，向侧下方摩擦"
    default: return ""
  }
}

function targetPurpose(result, q) {
  if (result.short) return result.zone === "mid-short" ? "控住中路短球，限制两侧借角度" : "回短调动上步，限制对手完整引拍"
  if (q?.shallowAttackExit) return "首落点浅但二跳出台，留心对手提早借力"
  if (result.zone.endsWith("-short") && result.exit?.edge === "end") return "首落点浅，二跳仍出台，要防对手起板"
  if (result.exit?.edge === "side") return "把球送出侧边，调动对手横向移动"
  if (isHalfLong(result)) return "二跳刚过底线，让对手在上步和让位之间作选择"
  if (result.zone === "mid-long") return "把球送到中路深处，限制回球角度"
  if (q?.geometry?.type === "downTheLine") return "变直线调动对手，出手后尽快回位"
  return result.zone === "bh-long" ? "压深反手，限制对手从容侧身" : "拉开正手位，给下一板变线腾出空当"
}

// A saved route is a rehearsal. Once a reply is chosen, its actual blade
// face and contact supersede any best guess based on the landing lane.
function plannedAction(reply) {
  const { step, result, assessment } = reply
  const rubber = RUBBERS[result.rubber]
  const surface = rubber.shortName ?? rubber.name
  const change = result.face !== strokeFace(step.tech) ? "倒板" : ""
  const name = assessment.facts?.isShortDeadForehandTouch ? "正手碰" : STROKES[step.tech].name
  return change + "用" + surface + "打" + name
}

// A ball down the middle does not identify a wing. When both surfaces
// use the same preset we can still give equipment-specific advice.
function expectedSurface(hands, actor, lane) {
  if (lane === "fh" || lane === "bh") return rubberFor(hands, actor, lane)
  const fh = rubberFor(hands, actor, "fh")
  return fh === rubberFor(hands, actor, "bh") ? fh : null
}

function watchAfterMyShot(result, out, hands, positioning, reply) {
  const lane = result.contactLane ?? result.lane
  const target = expectedSurface(hands, "opponent", lane)
  const { spin } = spinProfile(out)
  const mixed = playerHand("me", hands) !== playerHand("opponent", hands)
  const diagonal = (lane === "fh") !== mixed ? "正手" : "反手"
  const recovery = {
    fh: "往中间收一步，留出扑正手的余地",
    bh: "往中间收一步，别让反手空出来",
    fhAndShort: "回到近台，护住正手",
    bhAndShort: "回到近台，护住反手",
    short: "重心跟上，防突然放短",
    deep: result.short ? "" : "台内出手后退半步，防压底线",
  }[positioning?.recovery?.exposedSide]
  const back = recovery ? recovery + "。" : ""
  if (reply) {
    const ball = reply.result
    const returned = spinStages(ball, reply.followingTime)?.reception ?? ball
    return "我方" + back + "看对手是否" + plannedAction(reply) + "。这条线路回到我方" +
      zoneName(ball.zone) + "，模拟为" + spinDescription(returned) + "。"
  }
  let watch
  if (lane === "mid" && !target) {
    watch = "先看对手用哪一面，碰上倒板或侧身要重新判断回球"
  } else if (LONG_RUBBERS.includes(target)) {
    watch = spin === "under"
      ? "若长胶拱回，防球顶过来。看清上旋或不转再迎前，刮回还要防侧偏"
      : spin === "top"
        ? "若长胶早磕，先防下旋。若只是挡，别照搬提拉幅度，先看球长短"
        : "盯长胶是主动刮还是轻挡，先防侧偏和突然回短"
  } else if (SHORT_RUBBERS.includes(target)) {
    const high = result.apex?.height >= COURT.net + COURT.radius &&
      Math.hypot(out.top, out.side) < 190
    if (result.short) {
      watch = high ? "守住近台，留意高点挑打" : "先看对手回短还是送长，出台再迎前起板"
    } else if (spin === "under") {
      const opener = target === "short" ? "小提拉" : "提打"
      const hit = high ? lane === "fh" ? "或突击" : "或弹击" : ""
      watch = "先防对手" + opener + hit + "。若搓回，看来球下旋还剩多少，再决定向上带多少"
    } else {
      const compact = lane === "fh" ? high ? "快攻" : "快带或挡" : high ? "拨或弹击" : "拨或挡"
      watch = "先防近台" + compact + "。若挡回偏慢，主动迎前，别只借力"
    }
  } else if (ANTI_RUBBERS.includes(target)) {
    watch = "先看来球长短和弹起方向，防突然减速，别预设每一板都反旋转"
  } else if (result.short) {
    watch = "留在近台防回摆，看到对手向前加速，再退半步防劈长"
  } else if (lane === "mid") {
    watch = "看对手让位方向，防拨挡到两角"
  } else {
    watch = "防斜线到" + diagonal + "，也要看住直线"
  }
  return "我方" + back + watch + "。"
}

// A read-error cue answers a different question from "can I get there?"
// Use the sampled spins even for a twiddled face or a manually edited line.
export function spinReadingCue(contact, out) {
  if (!Number.isFinite(contact?.top) || !Number.isFinite(out?.top)) return null
  const before = spinProfile(contact)
  const after = spinProfile(out)
  const cue = (kind, advice) => ({ kind, advice, received: spinDescription(out) })
  if (before.spin === "top" && after.spin === "under") {
    return after.weakUnder
      ? cue("overLift", "下旋轻，按重下旋往上提容易冒高或出界")
      : cue("underLift", "别当上旋压拍，照不转往前打容易下网")
  }
  if (before.spin === "under" && (after.spin === "top" || after.weakTop)) {
    return cue("overLift", "别再按下旋往上提，防回球出界")
  }
  if (before.spin !== "neutral" && after.spin === "neutral" && !after.weakTop) {
    return cue("littleVerticalSpin", after.hasSide ? "上下旋分量小，仍要防侧偏" : "球不太转，别照搬上一板的拍形")
  }
  return null
}

function preparation(result, out, hands, reply) {
  const { spin, weakUnder, weakTop, hasSide } = spinProfile(out)
  const lane = result.contactLane ?? result.lane
  const rubber = expectedSurface(hands, "me", lane)
  const move = result.exit?.edge === "side" ? "向侧边跟步让开台角，"
    : result.short ? "及时上步，"
      : lane === "mid" ? "先让开持拍肘，" : ""
  const strongSide = Math.abs(out.side) >= 190
  let action
  if (reply) {
    const { step, assessment } = reply
    const adjustment = incomingAdjustment(step, reply.result.rubber, assessment.contactState ?? out,
      reply.quality, null, assessment.facts)
    action = plannedAction(reply) + (adjustment ? "，" + adjustment : "")
  } else if (lane === "mid" && !rubber) {
    action = spin === "under" ? "看清下旋轻重，选好拍面再迎球" :
      spin === "top" ? "选好拍面，在身前迎住上旋" : "看清球往哪边走，别等球顶住身体"
  } else if (result.short) {
    action = LONG_RUBBERS.includes(rubber)
      ? spin === "under" ? "迎前拱或刮，别只向上托" : "在台内迎住球，控制拍形和长度"
      : spin === "under" ? "先低搓或摆短，球短不勉强拉" : "够得着高点可挑，球低先控制"
  } else if (LONG_RUBBERS.includes(rubber)) {
    action = spin === "top" ? "到位早可磕，抢不到上升期先挡"
      : spin === "under" ? "迎前拱深，也可向侧前方刮" : "主动迎前补力，别等球撞拍"
  } else if (ANTI_RUBBERS.includes(rubber)) {
    action = spin === "under" ? "迎前提起过渡，先控制落点" : "用挡变节奏，慢球要主动补力"
  } else if (isHalfLong(result) && spin === "under") {
    action = "确认出台，缩短引拍，先把球带过网"
  } else if (SHORT_RUBBERS.includes(rubber)) {
    action = spin === "under" ? "低球先提起，来球高、旋转轻再考虑突击"
      : "快球先挡，来球高且旋转弱再抢点击打"
  } else if (spin === "under") {
    action = weakUnder ? (result.apex?.height < COURT.net ? "迎前向上带，低球先保过网" : "稍往上带，别提太多")
      : "有空间就向上摩擦起板，赶不及先搓深"
  } else if ((out.horizontalSpeed ?? result.pace) >= 5.4 || (spin === "top" && out.top >= 190)) {
    action = lane === "fh" ? "缩短动作，准备快带或挡" : lane === "bh"
      ? "在身前准备拨或挡，来不及引拍就借力" : "缩短动作迎住球，来不及引拍就挡"
  } else {
    action = spin === "top" ? "稍压拍形，在身前迎住球"
      : weakTop ? "主动迎前加摩擦，别把拍形压得过低" : "迎前主动发力，别按重下旋往上托"
  }
  const side = strongSide ? "侧旋强，被动接球时拍面可比原目标稍朝" + (out.side > 0 ? "右" : "左") + "。" :
    hasSide ? "给侧偏留出余量。" : ""
  return "对手" + (result.short ? "回短。" : "回球出台。") + "我方" + move + action + "。" + side
}

export function shotTeaching(incoming, shot, result, hands = {}, {
  assessment, positioning, q, contactState, fit, mode, nextContactTime, plannedReply,
}) {
  const stroke = STROKES[shot.tech]
  const actor = result?.actor ?? incoming?.receiver ?? "me"
  const opponent = actor === "opponent"
  const receiver = opponent ? "我方" : "对手"
  const face = effectiveStrokeFace(shot.tech, shot.face)
  const rubber = result?.rubber ?? rubberFor(hands, actor, face)
  const twiddled = face !== strokeFace(shot.tech)
  const facts = assessment?.facts ?? shot.facts
  const name = facts?.isShortDeadForehandTouch ? "正手碰" : stroke.name
  const phase = { rising: "上升期", apex: "高点期", falling: "下降期" }[contactState?.verticalPhase] ?? ""
  const regime = assessment?.contactRegime ?? shot.contactRegime
  const position = regime === "inTable" ? "台内" : regime === "edge" ? "台边" : regime === "offTable" ? "台外" : ""
  const space = position === "台内" ? "上步到台内" : position === "台边" ? "靠近台边，缩短动作"
    : incoming?.exit?.edge === "side" ? "侧向跟步，给台角让出空间" : "让球出台"
  const faceName = RUBBERS[rubber]?.shortName ?? RUBBERS[rubber]?.name ?? ""
  const prepare = twiddled ? `提前倒板，换到${faceName}。` : ""
  const whenAndWhat = opponent
    ? `盯住对手的${name}。这板在${position}${phase}触球，用的是${twiddled ? "倒板后的" + faceName : faceName}。`
    : `${prepare}${space}，${phase}用${name}。`
  const actualZone = result?.valid ? result.zone : shot.zone
  const line = q?.geometry?.label && q.geometry.label !== "中路" ? "走" + q.geometry.label + "，" : ""
  const where = result?.valid
    ? `${line}打到${receiver}${zoneName(actualZone)}（${secondBounceDescription(result)}）`
    : `计划打到${receiver}${zoneName(actualZone)}`
  const conditional = Boolean(assessment?.conditional || q?.isPoorQuality || q?.requiresPrecision || q?.kinematics?.softBlockNeedsDrive || result?.valid === false)
  const condition = opponent
    ? conditional ? "这一路受触球时机、动作空间或回球质量限制，作为备选变化来练。" : ""
    : shot.condition ?? [assessment?.reason, q?.executionCaveat, q?.isPoorQuality && q.qualityFlags[0]].filter(Boolean).join(" ")
  const contact = contactState?.top != null ? contactState : incoming
  const inSpin = contact ? spinDescription(contact) : ""
  const out = nextContactTime == null ? result : spinStages(result, nextContactTime)?.reception
  const risk = q?.opponentContact
  const parts = []
  let nextBoardWatch
  if (!result?.valid || !out) {
    parts.push(result?.issue || "还没有可核对的完整回球轨迹")
    nextBoardWatch = "先核对这一板的触球点和落点。"
  } else if (opponent) {
    parts.push(`我方送出${inSpin}，模拟回球是${spinDescription(out)}`)
    const read = spinReadingCue(contact, out)
    if (read) parts.push(read.advice)
    if (Math.abs(contact?.side ?? 0) >= 190) parts.push("原球侧旋强，盯住对手触球侧和实际出球方向")
    if (q?.shallowAttackExit) parts.push("首落点浅，二跳仍会出台")
    if (risk?.popUpSeverity === "severe" || risk?.opponentAttackComfort === "comfortableAttack") {
      parts.push("回球有上手空间，先看旋转再迎前")
    }
    nextBoardWatch = preparation(result, out, hands, plannedReply)
  } else {
    parts.push(`来球是${inSpin}，回球落台后是${spinDescription(out)}`)
    const adjustment = incomingAdjustment(shot, rubber, contact ?? {}, q, fit, facts)
    if (adjustment) parts.push(adjustment)
    if (Math.abs(contact?.side ?? 0) >= 190) {
      const deflect = contact.side > 0 ? "左" : "右"
      const offset = contact.side > 0 ? "右" : "左"
      parts.push("侧旋强，直着挡容易往" + deflect + "偏，拍面可比原目标稍朝" + offset + "，主动摩擦时少调些")
    }
    if (q?.isPoorQuality || risk?.popUpSeverity === "moderate" || risk?.opponentAttackComfort === "comfortableAttack") {
      parts.push(q.kinematics.liftedDefense ? "这条线的挥拍方向和动作要求不符" : "回球偏高，给了对手迎前抢攻的空间")
    } else {
      parts.push(targetPurpose(result, q))
    }
    if (q?.requiresPrecision) parts.push("过网余量小，别再压低弧线")
    if (mode === "training" && conditional) parts.push("先用定点球练到位和还原，再加变线")
    nextBoardWatch = watchAfterMyShot(result, out, hands, positioning, plannedReply)
  }
  const why = parts.join("。") + "。"
  return {
    whenAndWhat, where, why, nextBoardWatch, conditional, condition,
    summary: whenAndWhat + where + "。" + why + nextBoardWatch,
    provisionalNote: opponent ? "这是备战预案，顺序暂定。只在有匹配实战记录时显示次数。" : "推荐顺序暂定，实战中还要看能否到位、胶皮和动作熟练度。",
  }
}
