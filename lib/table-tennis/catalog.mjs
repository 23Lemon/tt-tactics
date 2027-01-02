import { ANTI_RUBBERS, LONG_RUBBERS, RUBBERS, SHORT_RUBBERS, classifyRubberFit, normalizeRubbers, rubberFor, serveFace } from "./rubbers.mjs"

export const ZONES = [
  { id: "fh-short", name: "正手短", lane: "fh", length: "short" },
  { id: "mid-short", name: "中间短", lane: "mid", length: "short" },
  { id: "bh-short", name: "反手短", lane: "bh", length: "short" },
  { id: "fh-long", name: "正手长", lane: "fh", length: "long" },
  { id: "mid-long", name: "中间长", lane: "mid", length: "long" },
  { id: "bh-long", name: "反手长", lane: "bh", length: "long" },
]

export const SPINS = {
  sideUnder: { name: "侧下旋", top: -1, side: true },
  sideTop: { name: "侧上旋", top: 1, side: true },
  side: { name: "纯侧旋", top: 0, side: true },
  under: { name: "下旋", top: -1, side: false },
  top: { name: "上旋", top: 1, side: false },
  dead: { name: "不转", top: 0, side: false },
}

// Layered serve catalog: distinguishes motion family, spin-disguise pair (转不转), and tactical intent (奔球).
export const SERVES = {
  pendulum: {
    name: "顺旋", side: -1, spins: ["sideUnder", "side", "sideTop", "dead"],
    layer: "motion", motionFamily: "forehandPendulum", spinSystem: "leftSide", defaultIntent: "spinVariation", faceOptions: ["fh"],
  },
  reverse: {
    name: "逆旋", side: 1, spins: ["sideUnder", "sideTop", "side", "dead"],
    layer: "motion", motionFamily: "forehandReverse", spinSystem: "rightSide", defaultIntent: "spinVariation", faceOptions: ["fh"],
  },
  hook: {
    name: "勾手", side: 1, spins: ["sideUnder", "sideTop", "side", "dead"],
    layer: "motion", motionFamily: "forehandHook", spinSystem: "rightSide", defaultIntent: "spinVariation", faceOptions: ["fh"],
  },
  backhand: {
    name: "反手", side: 1, spins: ["sideUnder", "sideTop", "side", "under", "dead"],
    layer: "motion", motionFamily: "backhand", spinSystem: "rightSide", defaultIntent: "spinVariation", faceOptions: ["bh", "fh"],
  },
  plain: {
    name: "转不转", side: 0, spins: ["under", "dead"],
    layer: "deceptionPair", motionFamily: "disguisedForehand", spinSystem: "verticalDisguise", defaultIntent: "spinDisguise", faceOptions: ["fh"],
  },
  topspin: {
    name: "奔球", side: 0, spins: ["top", "dead"],
    layer: "tacticalIntent", motionFamily: "fastDeep", spinSystem: "fastTopOrFloat", defaultIntent: "speedDepthSurprise", faceOptions: ["fh"],
  },
}

export function serveMeta(shot, actor = "me", hands = {}) {
  const normalized = normalizeServe(shot)
  const spec = SERVES[normalized.family]
  if (!spec) return null
  const face = serveFace(normalized)
  const rubber = rubberFor(hands.rubbers ? hands : { rubbers: normalized.rubbers }, actor, face)
  return {
    family: normalized.family,
    name: spec.name,
    layer: spec.layer,
    motionFamily: spec.motionFamily,
    spin: normalized.spin,
    spinSystem: spec.spinSystem,
    intent: spec.defaultIntent,
    face,
    rubber,
  }
}

// Lateral coordinates are normalized from the center to a sideline, as seen by the server.
export const SERVE_POSITION_LIMITS = { min: -1.08, max: .50 }
export const STARTING_POSITIONS = [
  { value: -1, name: "侧身位" },
  { value: .20, name: "中间位" },
]
export const DEFAULT_POSITION = STARTING_POSITIONS[0].value
// Stored distances keep their v1 share-format encoding. UI and physics use ball-centre setback.
export const SERVE_DISTANCE = { min: 25, default: 30, max: 45 }
export const contactSetbackCm = (stored = SERVE_DISTANCE.default) => stored - 20
export const storedServeDistance = cm => cm + 20
export const servePositionName = position => position <= -.5 ? "侧身位" : "中间位"

export const PACES = { slow: "慢", normal: "中", fast: "快" }

export const STRENGTHS = { light: "弱", medium: "中", heavy: "强" }

const smoothAndShort = ["inverted", ...SHORT_RUBBERS]
const allRubbers = [...smoothAndShort, ...LONG_RUBBERS, ...ANTI_RUBBERS]

function bothFaces(id, name, profile) {
  return {
    ["fh" + id]: { name: "正手" + name, ...profile },
    ["bh" + id]: { name: "反手" + name, ...profile },
  }
}

// Spin presets are in radians per second. Pace is the nominal launch speed in m/s.
// Side spin sign follows world +z right-hand rule for a right-handed hitter moving toward +y:
// negative = clockwise from above (左侧旋, e.g. regular banana flick), positive = counter-clockwise (右侧旋, e.g. strawberry/sideBrush).
export const STROKES = {
  fhTouch: { name: "正手摆短", aliases: ["控短", "摆短"], kind: "short", pace: 3.25, spin: -110, delay: .075, rubbers: smoothAndShort },
  bhTouch: { name: "反手摆短", aliases: ["控短", "摆短"], kind: "short", pace: 3.25, spin: -105, delay: .075, rubbers: smoothAndShort },
  fhPushControl: { name: "正手搓", aliases: ["普通搓", "搓球"], kind: "push", pace: 5.0, spin: -220, delay: .135, depth: 1.04, rubbers: smoothAndShort },
  bhPushControl: { name: "反手搓", aliases: ["普通搓", "搓球"], kind: "push", pace: 4.9, spin: -205, delay: .125, depth: 1.04, rubbers: smoothAndShort },
  fhPush: { name: "正手劈长", aliases: ["快搓长", "搓长"], kind: "push", pace: 6.8, spin: -140, delay: .105, depth: 1.25, clearance: .046, rubbers: smoothAndShort },
  bhPush: { name: "反手劈长", aliases: ["快搓长", "搓长"], kind: "push", pace: 6.6, spin: -135, delay: .105, depth: 1.25, clearance: .046, rubbers: smoothAndShort },
  banana: { name: "反手拧拉", aliases: ["反手拧", "香蕉拧"], kind: "flick", pace: 7.0, spin: 245, side: -125, delay: .155 },
  fhFlip: { name: "正手挑打", aliases: ["挑打"], kind: "flick", pace: 7.1, spin: 150, delay: .165, rubbers: smoothAndShort },
  bhFlip: { name: "反手挑打", aliases: ["挑打"], kind: "flick", pace: 6.8, spin: 170, delay: .150, rubbers: smoothAndShort },
  bhTurnFlip: { name: "反手翻挑", aliases: ["翻挑"], kind: "flick", pace: 6.8, spin: 125, delay: .153 },
  fhHighUnder: { name: "正手拉下旋（高吊）", aliases: ["高吊", "加转", "正手轻挂", "轻挂"], kind: "loop", arc: "high", pace: 6.8, spin: 392, delay: .255, clearance: .22 },
  bhHighUnder: { name: "反手拉下旋（高吊）", aliases: ["高吊", "加转", "反手轻挂", "轻挂"], kind: "loop", arc: "high", pace: 6.3, spin: 358, delay: .225, clearance: .21 },
  pivotHigh: { name: "侧身拉下旋（高吊）", aliases: ["侧身高吊", "侧身加转", "侧身轻挂", "轻挂"], kind: "loop", arc: "high", pace: 6.9, spin: 406, delay: .265, clearance: .22 },
  fhRushUnder: { name: "正手拉下旋（前冲）", aliases: ["前冲", "正手抢冲", "抢冲", "爆冲"], kind: "loop", arc: "forward", pace: 9.7, spin: 300, delay: .208, clearance: .092 },
  bhRushUnder: { name: "反手拉下旋（前冲）", aliases: ["前冲", "反手抢冲", "抢冲"], kind: "loop", arc: "forward", pace: 9.0, spin: 274, delay: .192, clearance: .090 },
  pivotRush: { name: "侧身拉下旋（前冲）", aliases: ["侧身前冲", "侧身抢冲", "抢冲", "侧身冲"], kind: "loop", arc: "forward", pace: 10.1, spin: 325, delay: .240, clearance: .092 },
  fhLoopNeutral: { name: "正手拉", kind: "loop", pace: 8.8, spin: 268, delay: .205, clearance: .10, menuTech: "fhLoopTop" },
  bhLoopNeutral: { name: "反手拉", kind: "loop", pace: 8.1, spin: 242, delay: .186, clearance: .094, menuTech: "bhLoopTop", rubbers: ["inverted", "raw"] },
  pivotLoopNeutral: { name: "侧身正手拉", kind: "loop", pace: 8.8, spin: 268, delay: .230, clearance: .10, menuTech: "pivotLoopTop" },
  pivotLoopTop: { name: "侧身正手拉", kind: "loop", pace: 9.5, spin: 285, delay: .230, clearance: .09, neutralProfile: "pivotLoopNeutral", aliases: ["侧身拉", "侧身抢拉"] },
  fhLoopTop: { name: "正手拉", kind: "loop", pace: 9.5, spin: 285, delay: .205, clearance: .09, neutralProfile: "fhLoopNeutral" },
  bhLoopTop: { name: "反手拉", kind: "loop", pace: 8.8, spin: 260, delay: .186, clearance: .084, neutralProfile: "bhLoopNeutral", rubbers: ["inverted", "raw"] },
  fhDrive: { name: "正手快带", aliases: ["快带", "借力带"], kind: "drive", pace: 9.4, spin: 220, delay: .185 },
  bhDrive: { name: "反手拨", aliases: ["快拨", "反手快拨"], kind: "drive", pace: 8.6, spin: 170, delay: .165, rubbers: smoothAndShort },
  fhCounter: { name: "正手反拉", aliases: ["反拉", "正手对拉"], kind: "counter", pace: 10.3, spin: 345, delay: .205 },
  bhCounterLoop: { name: "反手反拉", aliases: ["反拉", "反手对拉"], kind: "counter", pace: 9.7, spin: 324, delay: .220, clearance: .102 },
  bhCounter: { name: "反手反撕", aliases: ["反撕", "近台反击"], kind: "counter", pace: 9.8, spin: 285, delay: .170 },
  fhFlatPush: { name: "正手推", aliases: ["推接", "平推"], kind: "flatPush", pace: 5.6, spin: 46, delay: .112, depth: 1.24 },
  bhFlatPush: { name: "反手推", aliases: ["推接", "平推"], kind: "flatPush", pace: 5.8, spin: 54, delay: .118, depth: 1.23, rubbers: ["inverted", "short"] },
  bhPenhold: { name: "直拍正面推挡", aliases: ["反手推挡", "直拍推挡", "推挡"], kind: "flatPush", face: "fh", pace: 6.2, spin: 72, delay: .118, rubbers: ["inverted", "short"] },
  bhRip: { name: "反手撕", aliases: ["快撕", "反手快撕"], kind: "rip", pace: 8.5, spin: 225, delay: .14, clearance: .074 },
  // Right-handed bhSideBrush contacts the right/outer-right cheek of the ball -> counter-clockwise (+z, 右侧旋), opposite to regular banana (-z, 左侧上旋).
  bhSideBrush: { name: "反手侧剌", aliases: ["侧兜", "草莓拧"], kind: "sideBrush", pace: 4.8, spin: 38, side: 148, delay: .13, depth: 1.04, rubbers: ["inverted", "raw"] },
  bhPunch: { name: "反手弹击", aliases: ["弹击"], kind: "hit", pace: 10.5, spin: 110, delay: .157, clearance: .05, rubbers: smoothAndShort },
  fhBlock: { name: "正手挡", aliases: ["快挡", "防守"], kind: "block", depth: .92, pace: 7.3, spin: 90, delay: .135, rubbers: allRubbers },
  bhBlock: { name: "反手挡", aliases: ["快挡", "防守"], kind: "block", depth: .92, pace: 7.0, spin: 100, delay: .125, rubbers: allRubbers },
  bhSideCut: { name: "反手侧切", aliases: ["侧切"], kind: "cut", pace: 5.4, spin: -114, side: 157, delay: .112, depth: 1.01 },
  bhWipe: { name: "反手抹", aliases: ["抹球"], kind: "wipe", pace: 4.9, spin: 32, side: 88, delay: .13 },
  fhHit: { name: "正手快攻", aliases: ["快攻", "正手攻球"], kind: "hit", pace: 9.5, spin: 126, delay: .155, clearance: .062, rubbers: smoothAndShort },
  fhLiftUnder: { name: "正手小提拉", kind: "loop", pace: 6.6, spin: 230, delay: .205, clearance: .127, rubbers: ["short"] },
  fhHitUnder: { name: "正手突击下旋", kind: "hit", pace: 9.3, spin: 155, delay: .165, clearance: .08, rubbers: ["short"] },
  fhRawLiftUnder: { name: "正手拉下旋", kind: "loop", pace: 6.9, spin: 236, delay: .212, clearance: .13, rubbers: ["raw"] },
  fhRawHitUnder: { name: "正手突击下旋", kind: "hit", pace: 8.7, spin: 159, delay: .157, clearance: .086, rubbers: ["raw"] },
  bhShortLiftUnder: { name: "反手小提拉", kind: "loop", pace: 6.5, spin: 226, delay: .197, clearance: .125, rubbers: ["short"] },
  bhPunchUnder: { name: "反手弹击下旋", kind: "hit", pace: 8.6, spin: 172, delay: .156, clearance: .095, rubbers: SHORT_RUBBERS },
  bhLiftUnder: { name: "反手拉下旋", kind: "loop", pace: 6.8, spin: 241, delay: .205, clearance: .13, rubbers: ["raw"] },
  ...bothFaces("SoftBlock", "减力挡", { aliases: ["减力防"], kind: "softBlock", pace: 4.3, spin: 42, delay: .095, rubbers: ["inverted", ...LONG_RUBBERS, ...ANTI_RUBBERS] }),
  ...bothFaces("Knock", "磕", { aliases: ["近台磕", "长胶磕"], kind: "knock", depth: .95, pace: 5.1, spin: -66, delay: .107, rubbers: LONG_RUBBERS }),
  ...bothFaces("Scrape", "刮", { aliases: ["长胶刮"], kind: "scrape", pace: 6.0, spin: 38, side: 92, delay: .137, clearance: .09, rubbers: LONG_RUBBERS }),
  ...bothFaces("PipPush", "拱", { aliases: ["长胶拱"], kind: "pipPush", pace: 6.7, spin: 60, delay: .138, depth: 1.17, rubbers: LONG_RUBBERS }),
  ...bothFaces("PipHit", "弹击", { aliases: ["长胶弹击"], kind: "pipHit", pace: 7.6, spin: 72, delay: .153, rubbers: LONG_RUBBERS }),
  ...bothFaces("Squeeze", "侧挤", { aliases: ["长胶侧挤"], kind: "squeeze", pace: 5.2, spin: -40, side: 105, delay: .125, rubbers: LONG_RUBBERS }),
  ...bothFaces("Swipe", "撇", { aliases: ["长胶撇"], kind: "swipe", pace: 5.2, spin: 30, side: -110, delay: .14, rubbers: LONG_RUBBERS }),
  ...bothFaces("Chop", "削球", { aliases: ["退台削", "削防"], kind: "chop", depth: .80, pace: 5.0, spin: -155, delay: .33, clearance: .14, rubbers: ["inverted", ...LONG_RUBBERS] }),
  ...bothFaces("AntiLift", "托推", { aliases: ["防弧托推"], kind: "antiLift", pace: 5.5, spin: 61, delay: .136, clearance: .091, rubbers: ANTI_RUBBERS }),
  ...bothFaces("AntiBump", "托接", { aliases: ["防弧托接"], kind: "antiBump", pace: 4.55, spin: 24, delay: .122, clearance: .069, rubbers: ["softAnti"] }),
  ...bothFaces("AntiTap", "推拨", { aliases: ["防弧推拨"], kind: "antiTap", pace: 6.2, spin: 85, delay: .131, rubbers: ["softAnti"] }),
  ...bothFaces("AntiBrush", "轻提", { aliases: ["防弧轻提"], kind: "antiBrush", pace: 5.0, spin: 183, delay: .144, clearance: .106, rubbers: ["softAnti"] }),
  ...bothFaces("PunchBlock", "加力挡", { aliases: ["防弧加力挡"], kind: "punchBlock", pace: 8.5, spin: 20, delay: .11, rubbers: ["hardAnti"] }),
  ...bothFaces("AntiHit", "推打", { aliases: ["防弧推打"], kind: "antiHit", pace: 7.1, spin: 80, delay: .15, rubbers: ANTI_RUBBERS }),
  // Saved routines made before the high-arc and forward-drive choices were added.
  // Keep arc/effortVariant unspecified (null) so legacy records are never silently rewritten.
  fhLoopUnder: { name: "正手拉下旋", kind: "loop", arc: null, pace: 8.4, spin: 315, delay: .245, legacy: true },
  bhLoopUnder: { name: "反手拉下旋", kind: "loop", arc: null, pace: 7.7, spin: 300, delay: .215, legacy: true },
  pivot: { name: "侧身拉下旋", kind: "loop", arc: null, pace: 9.2, spin: 345, delay: .255, legacy: true },
}

// Audited catalog gaps whose mechanics/clearances are NOT yet calibrated; tracked explicitly without forging trajectories.
export const UNVERIFIED_TECHNIQUES = Object.freeze([
  { id: "flickLoop", name: "挑拉", status: "uncalibrated", calibrated: false, reason: "介于台内挑打与半出台拉球之间的短引拍摩擦提拉，待第 04 轮多时段与净空模型标定。" },
  { id: "compactLoop", name: "紧凑起板", status: "uncalibrated", calibrated: false, reason: "针对底线临界/追身球的缩短引拍起板，待第 04 轮区分紧凑拍路与完整引拍净空后标定。" },
  { id: "smash", name: "扣杀", status: "uncalibrated", calibrated: false, reason: "针对明显高球的大引拍向下重扣（区别于近台快攻），待高点向下击打与拍速上限标定。" },
  { id: "lob", name: "放高球", status: "uncalibrated", calibrated: false, reason: "中远台被动超高弧线防守，待中远台退台状态与高弧线逆解窗口标定。" },
  { id: "midFarRetrieve", name: "中远台救球", status: "uncalibrated", calibrated: false, reason: "退台至台面以下被动兜拉/过渡救球，待第 05 轮退台到位与拍路模型接入后标定。" },
])

export const STROKE_GROUPS = [
  { name: "搓球与控短", strokes: ["fhTouch", "bhTouch", "fhPushControl", "bhPushControl", "fhPush", "bhPush"] },
  { name: "近台推挡", strokes: ["fhFlatPush", "bhFlatPush", "bhPenhold"] },
  { name: "台内上手", strokes: ["banana", "fhFlip", "bhFlip", "bhTurnFlip"] },
  { name: "拉下旋", strokes: ["fhHighUnder", "fhRushUnder", "bhHighUnder", "bhRushUnder", "pivotHigh", "pivotRush"] },
  { name: "颗粒胶起板", strokes: ["fhLiftUnder", "fhHitUnder", "bhLiftUnder", "bhPunchUnder", "fhRawLiftUnder", "fhRawHitUnder", "bhShortLiftUnder"] },
  { name: "借力衔接", strokes: ["fhDrive", "bhDrive"] },
  { name: "借力防守", strokes: ["fhBlock", "bhBlock", "fhSoftBlock", "bhSoftBlock"] },
  { name: "上旋拉撕 · 发力", strokes: ["fhLoopTop", "bhLoopTop", "pivotLoopTop", "bhRip"] },
  { name: "主动反击 · 发力", strokes: ["fhCounter", "bhCounter", "bhCounterLoop"] },
  { name: "机会球击打", strokes: ["fhHit", "bhPunch", "fhPipHit", "bhPipHit"] },
  { name: "长胶变化", strokes: ["fhKnock", "bhKnock", "fhPipPush", "bhPipPush", "fhScrape", "bhScrape", "fhSqueeze", "bhSqueeze", "fhSwipe", "bhSwipe"] },
  { name: "削球防守", strokes: ["fhChop", "bhChop"] },
  { name: "侧向变化", strokes: ["bhSideBrush", "bhSideCut", "bhWipe"] },
  { name: "防弧控制", strokes: ["fhAntiBump", "bhAntiBump", "fhAntiLift", "bhAntiLift"] },
  { name: "防弧起板", strokes: ["fhAntiBrush", "bhAntiBrush"] },
  { name: "防弧加力", strokes: ["fhPunchBlock", "bhPunchBlock", "fhAntiTap", "bhAntiTap", "fhAntiHit", "bhAntiHit"] },
]

const KIND_TAXONOMY = {
  short: { action: "touch", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "absorb", contactLabel: "卸力轻触", effort: "control", effortLabel: "控制", intent: "controlShort", intentLabel: "控短限制上手", footwork: "inTableStep" },
  push: { action: "push", timing: "rising", timingLabel: "上升期", contactStyle: "brushHeavy", contactLabel: "下旋摩擦", effort: "control", effortLabel: "控制", intent: "controlDeep", intentLabel: "控制/送深", footwork: "inTableStep" },
  flatPush: { action: "flatPush", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "hitDominant", contactLabel: "撞击推送", effort: "control", effortLabel: "控制", intent: "controlDeep", intentLabel: "借力/推送", footwork: "inTableStep" },
  flick: { action: "flip", timing: "apex", timingLabel: "高点期", contactStyle: "hitDominant", contactLabel: "迎前挑打", effort: "active", effortLabel: "发力", intent: "startAttack", intentLabel: "台内抢先上手", footwork: "inTableStep" },
  loop: { action: "loop", timing: "apexToEarlyFall", timingLabel: "高点至下降前期", contactStyle: "brushDrive", contactLabel: "撞摩结合", effort: "active", effortLabel: "发力", intent: "pressureAttack", intentLabel: "主动弧圈上手", footwork: "standard" },
  drive: { action: "drive", timing: "rising", timingLabel: "上升期", contactStyle: "hitDominant", contactLabel: "紧凑借力", effort: "borrow", effortLabel: "借力", intent: "transitionBorrow", intentLabel: "借力衔接", footwork: "standard" },
  rip: { action: "rip", timing: "rising", timingLabel: "上升期", contactStyle: "brushDrive", contactLabel: "快速向前摩擦", effort: "active", effortLabel: "发力", intent: "pressureAttack", intentLabel: "近台抢节奏发力", footwork: "standard" },
  counter: { action: "counter", timing: "rising", timingLabel: "上升至高点期", contactStyle: "brushDrive", contactLabel: "借力发力反摩擦", effort: "active", effortLabel: "发力", intent: "counterAttack", intentLabel: "主动反击", footwork: "standard" },
  block: { action: "block", timing: "rising", timingLabel: "上升期", contactStyle: "hitDominant", contactLabel: "稳拍借力", effort: "borrow", effortLabel: "借力", intent: "defense", intentLabel: "借力防守", footwork: "standard" },
  softBlock: { action: "softBlock", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "absorb", contactLabel: "减力缓冲", effort: "borrow", effortLabel: "借力", intent: "defense", intentLabel: "减力控节奏", footwork: "standard" },
  hit: { action: "hit", timing: "apex", timingLabel: "高点期", contactStyle: "hitDominant", contactLabel: "短促撞击", effort: "active", effortLabel: "发力", intent: "finish", intentLabel: "机会球击打", footwork: "standard" },
  cut: { action: "sideCut", timing: "rising", timingLabel: "上升期", contactStyle: "brushHeavy", contactLabel: "侧向下切摩擦", effort: "borrow", effortLabel: "借力", intent: "disrupt", intentLabel: "切卸上旋变节奏", footwork: "standard" },
  sideBrush: { action: "sideBrush", timing: "apex", timingLabel: "高点期", contactStyle: "brushHeavy", contactLabel: "右侧向摩擦", effort: "control", effortLabel: "控制", intent: "disrupt", intentLabel: "台内侧向变线", footwork: "inTableStep" },
  wipe: { action: "wipe", timing: "rising", timingLabel: "上升期", contactStyle: "brushHeavy", contactLabel: "侧前方轻带", effort: "control", effortLabel: "控制", intent: "disrupt", intentLabel: "台内轻带变节奏", footwork: "inTableStep" },
  knock: { action: "knock", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "absorb", contactLabel: "近台向下磕球", effort: "borrow", effortLabel: "借力", intent: "defense", intentLabel: "近台反旋转控球", footwork: "standard" },
  scrape: { action: "scrape", timing: "apex", timingLabel: "高点期", contactStyle: "brushDrive", contactLabel: "侧面刮出", effort: "control", effortLabel: "控制", intent: "disrupt", intentLabel: "处理下旋变线", footwork: "inTableStep" },
  pipPush: { action: "pipPush", timing: "apex", timingLabel: "高点期", contactStyle: "hitDominant", contactLabel: "迎前拱送", effort: "active", effortLabel: "发力", intent: "pressureAttack", intentLabel: "把下旋拱深", footwork: "inTableStep" },
  pipHit: { action: "pipHit", timing: "apex", timingLabel: "高点期", contactStyle: "hitDominant", contactLabel: "长胶高点弹击", effort: "active", effortLabel: "发力", intent: "finish", intentLabel: "高点突然弹击", footwork: "standard" },
  squeeze: { action: "squeeze", timing: "rising", timingLabel: "上升期", contactStyle: "absorb", contactLabel: "借力侧挤", effort: "control", effortLabel: "控制", intent: "disrupt", intentLabel: "借力侧向变线", footwork: "standard" },
  swipe: { action: "swipe", timing: "apex", timingLabel: "高点期", contactStyle: "brushDrive", contactLabel: "侧面撇出", effort: "control", effortLabel: "控制", intent: "disrupt", intentLabel: "侧向撇变线路", footwork: "standard" },
  chop: { action: "chop", timing: "lateFalling", timingLabel: "下降中后期", contactStyle: "brushHeavy", contactLabel: "退台向下削摩", effort: "control", effortLabel: "控制", intent: "defense", intentLabel: "退台削防转下旋", footwork: "retreat" },
  antiLift: { action: "antiLift", timing: "rising", timingLabel: "上升期", contactStyle: "hitDominant", contactLabel: "向前上方托推", effort: "control", effortLabel: "控制", intent: "controlDeep", intentLabel: "托推处理下旋", footwork: "standard" },
  antiBump: { action: "antiBump", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "absorb", contactLabel: "小幅托送", effort: "control", effortLabel: "控制", intent: "controlShort", intentLabel: "防弧控短过渡", footwork: "inTableStep" },
  antiTap: { action: "antiTap", timing: "rising", timingLabel: "上升期", contactStyle: "hitDominant", contactLabel: "身前小幅推拨", effort: "active", effortLabel: "发力", intent: "pressureAttack", intentLabel: "加快节奏推拨", footwork: "standard" },
  antiBrush: { action: "antiBrush", timing: "rising", timingLabel: "上升期", contactStyle: "brushDrive", contactLabel: "向前上方轻提", effort: "active", effortLabel: "发力", intent: "startAttack", intentLabel: "轻提加转起板", footwork: "standard" },
  punchBlock: { action: "punchBlock", timing: "earlyRising", timingLabel: "上升前期", contactStyle: "hitDominant", contactLabel: "迎前加力挡", effort: "active", effortLabel: "发力", intent: "counterAttack", intentLabel: "硬防弧快压反击", footwork: "standard" },
  antiHit: { action: "antiHit", timing: "apex", timingLabel: "高点期", contactStyle: "hitDominant", contactLabel: "高点迎前推打", effort: "active", effortLabel: "发力", intent: "finish", intentLabel: "高点推打进攻", footwork: "standard" },
}

const FOOTWORK_LABELS = { inTableStep: "上步进台", standard: "常规站位", pivot: "侧身让位", retreat: "退台让空间" }

// Return structured layered taxonomy for any stroke ID (preserving legacy ambiguity where absent).
export function strokeMeta(tech) {
  const stroke = STROKES[tech]
  if (!stroke) return null
  const base = KIND_TAXONOMY[stroke.kind] ?? {}
  const side = strokeLane(tech)
  const defaultFace = strokeFace(tech)
  const isPivot = tech.startsWith("pivot")
  const footwork = isPivot ? "pivot" : tech === "bhCounterLoop" ? "retreat" : base.footwork ?? "standard"
  const grip = tech === "bhPenhold" ? "penhold" : "any"
  let action = base.action
  let timing = base.timing, timingLabel = base.timingLabel
  let contactStyle = base.contactStyle, contactLabel = base.contactLabel
  let intent = base.intent, intentLabel = base.intentLabel
  let contactSide = null
  let executionVariants = null

  if (tech === "banana") {
    action = "banana"
    contactStyle = "brushHeavy"; contactLabel = "摩擦起板（左侧上旋）"
    contactSide = "leftBack" // Right-hander contacts left/back-left -> clockwise (-z, 左侧上旋)
  } else if (tech === "bhTurnFlip") {
    action = "turnFlip"
  } else if (tech === "bhSideBrush") {
    contactSide = "rightBack" // Right-hander contacts right/outer-right -> counter-clockwise (+z, 右侧旋, opposite to banana)
  } else if (tech === "bhSideCut") {
    contactSide = "rightOuter"
  } else if (tech === "bhWipe") {
    contactSide = "rightBack"
  } else if (tech === "fhPush" || tech === "bhPush") {
    action = "deepPush"
    timing = "earlyRising"; timingLabel = "上升前期"
    contactStyle = "brushDrive"; contactLabel = "快搓送深"
    intentLabel = "劈长压底线"
  } else if (tech === "bhPenhold") {
    action = "penholdBlockPush"
    executionVariants = [
      { id: "borrowBlock", name: "正面借力挡", timing: "earlyRising", effort: "borrow" },
      { id: "activePush", name: "正面加力推", timing: "rising", effort: "active" },
    ]
  } else if (tech === "bhCounter") {
    action = "counterRip"
    timing = "earlyRising"; timingLabel = "上升前期"
    intentLabel = "近台主动反撕"
  } else if (tech === "bhCounterLoop" || tech === "fhCounter") {
    action = "counterLoop"
    timing = "apexToEarlyFall"; timingLabel = "高点至下降前期"
    intentLabel = "中近台弧圈反拉"
  } else if (stroke.arc === "high") {
    action = "loopUnder"
    timing = "falling"; timingLabel = "下降前期"
    contactStyle = "brushHeavy"; contactLabel = "摩擦提拉为主"
    intent = "startAttack"; intentLabel = "高吊加转／轻挂起板"
    executionVariants = [
      { id: "heavySpin", name: "加转高吊", timing: "falling", effort: "active", note: "充分摩擦，重视弧线与旋转" },
      { id: "lightBrush", name: "轻挂过渡", timing: "apexToEarlyFall", effort: "control", note: "中等发力先挂上台，衔接下一板" },
    ]
  } else if (stroke.arc === "forward") {
    action = "loopUnder"
    timing = "apexToEarlyFall"; timingLabel = "高点至下降前期"
    contactStyle = "brushDrive"; contactLabel = "向前加速撞摩"
    intent = "pressureAttack"; intentLabel = "前冲／抢冲施压"
    executionVariants = [
      { id: "fullDrive", name: "到位前冲", timing: "apexToEarlyFall", effort: "active", note: "完整引拍向前加速" },
      { id: "earlyRush", name: "高点抢冲", timing: "apex", effort: "active", note: "抢上升后期/高点压缩对手时间" },
    ]
  } else if (stroke.legacy) {
    action = "loopUnder"
    timing = null; timingLabel = "未指定（旧记录）"
    intentLabel = "拉下旋（旧记录未区分弧线/发力）"
  }

  return {
    id: tech,
    name: stroke.name,
    action,
    side,
    defaultFace,
    grip,
    footwork,
    footworkLabel: FOOTWORK_LABELS[footwork] ?? "常规站位",
    timing,
    timingLabel,
    contactStyle,
    contactLabel,
    effort: base.effort ?? "control",
    effortLabel: base.effortLabel ?? "控制",
    intent,
    intentLabel,
    arc: stroke.arc ?? null,
    legacy: Boolean(stroke.legacy),
    contactSide,
    executionVariants,
    nominalSideSpin: stroke.side ?? 0,
  }
}

export function matchesStroke(tech, query) {
  const stroke = STROKES[tech]
  const term = query.trim()
  if (!stroke) return false
  if (!term) return true
  if (stroke.name.includes(term) || stroke.aliases?.some(alias => alias.includes(term))) return true
  const meta = strokeMeta(tech)
  return Boolean(
    meta?.timingLabel?.includes(term) ||
    meta?.effortLabel?.includes(term) ||
    meta?.footworkLabel?.includes(term) ||
    meta?.intentLabel?.includes(term) ||
    meta?.executionVariants?.some(v => v.name.includes(term)),
  )
}

export function playerEquipment(hands, actor) {
  const hand = handName(playerHand(actor, hands))
  const equipment = hands.plan ? { ...hands, steps: hands.plan } : hands
  const pair = ["fh", "bh"].map(face => rubberFor(equipment, actor, face))
  if (pair.every(id => id === "inverted")) return hand
  return hand + " · " + pair.map(id => RUBBERS[id].shortName ?? RUBBERS[id].name).join("/")
}

export const strokeLane = tech => tech.startsWith("fh") || tech.startsWith("pivot") ? "fh" : "bh"
export const strokeFace = tech => STROKES[tech]?.face ?? strokeLane(tech)
export function strokeEffort(tech) {
  const kind = STROKES[tech]?.kind
  if (["block", "softBlock", "knock", "drive", "cut"].includes(kind)) return "借力"
  if (["counter", "loop", "flick", "rip", "hit", "pipPush", "pipHit", "antiTap", "antiBrush", "antiHit", "punchBlock"].includes(kind)) return "发力"
  return "控制"
}
export const effectiveStrokeFace = (tech, face) => face === "fh" || face === "bh" ? face : strokeFace(tech)
export const strokeSupportsRubber = (tech, rubber) => Boolean(STROKES[tech]) &&
  (STROKES[tech].rubbers?.includes(rubber) ?? rubber === "inverted")
export const strokeFitsRubber = (tech, actor, hands, face) =>
  strokeSupportsRubber(tech, rubberFor(hands, actor, effectiveStrokeFace(tech, face)))

// Unified equipment + optional repertoire assessment distinguishing:
// supported | difficult | uncalibrated | unsupportedFace | playerNotInRepertoire, plus twiddle hint.
export function assessRubberFit(tech, actor, hands, { face, inRepertoire = true } = {}) {
  const stroke = STROKES[tech]
  const resolvedFace = effectiveStrokeFace(tech, face)
  const rubber = rubberFor(hands, actor, resolvedFace)
  const fit = classifyRubberFit(tech, stroke, rubber)
  const otherFace = resolvedFace === "fh" ? "bh" : "fh"
  const otherRubber = rubberFor(hands, actor, otherFace)
  const canTwiddle = otherRubber !== rubber && strokeSupportsRubber(tech, otherRubber)
  if (!fit.supported) {
    const twiddleHint = canTwiddle ? `（${resolvedFace === strokeFace(tech) ? "可倒板改用" : "取消倒板，改用"}${otherFace === "fh" ? "正手" : "反手"}面${RUBBERS[otherRubber].name}）` : ""
    return {
      ...fit,
      face: resolvedFace,
      rubber,
      canTwiddle,
      otherFace: canTwiddle ? otherFace : null,
      reason: fit.reason + twiddleHint,
    }
  }
  if (!inRepertoire) {
    return {
      status: "playerNotInRepertoire",
      supported: false,
      calibrated: true,
      difficult: fit.difficult,
      face: resolvedFace,
      rubber,
      canTwiddle: false,
      otherFace: null,
      reason: "该人不会或未在常用接法中启用此动作。",
    }
  }
  return { ...fit, face: resolvedFace, rubber, canTwiddle, otherFace: canTwiddle ? otherFace : null }
}

export const other = actor => actor === "me" ? "opponent" : "me"
export const direction = actor => actor === "me" ? 1 : -1
export const playerHand = (actor, hands) => actor === "me" ? hands.myHand ?? "right" : hands.hand
export const handName = hand => hand === "left" ? "左手" : "右手"
export const handSign = (actor, hands) => playerHand(actor, hands) === "left" ? -1 : 1
export const forehand = (actor, hands) => direction(actor) * handSign(actor, hands)
export const zoneName = id => ZONES.find(zone => zone.id === id)?.name ?? ""
export const zoneInfo = id => ZONES.find(zone => zone.id === id)

export function shotActor(mode, index) {
  return (index % 2 === 0) === (mode === "serve") ? "me" : "opponent"
}

export const defaultStepCount = mode => mode === "receive" ? 4 : 3
export const MAX_ROUTINE_STEPS = 8

export function spinSide(shot, actor, hands) {
  return SPINS[shot.spin].side ? SERVES[shot.family].side * handSign(actor, hands) : 0
}

export function serveSpinName(shot, actor, hands) {
  const side = spinSide(shot, actor, hands)
  return (side < 0 ? "左" : side > 0 ? "右" : "") + (shot.spin === "side" ? "侧旋" : SPINS[shot.spin].name)
}

export function shotName(shot, actor, hands) {
  if (shot.family) {
    const { family } = normalizeServe(shot)
    const spin = serveSpinName(shot, actor, hands)
    return family === "plain" ? spin : SERVES[family].name + " " + spin
  }
  const base = shot.label || STROKES[shot.tech].name
  if (shot.face && shot.face !== strokeFace(shot.tech)) return `${base}（倒板）`
  return base
}

// Coordinates stored relative to a player. Positive lateral is toward their forehand.
export function pointZone({ lateral, depth }) {
  const lane = lateral > 1 / 3 ? "fh" : lateral < -1 / 3 ? "bh" : "mid"
  return lane + (depth < .5 ? "-short" : "-long")
}

export function snapPoint(lateral, depth) {
  const round = value => Math.round(value * 1000) / 1000
  return { lateral: round(Math.max(-.995, Math.min(.995, lateral))), depth: round(Math.max(.008, Math.min(.995, depth))) }
}

function validPoint(value) {
  return value && Number.isFinite(value.lateral) && Math.abs(value.lateral) <= 1 &&
    Number.isFinite(value.depth) && value.depth >= 0 && value.depth <= 1
}

export const serveShot = (family, spin, zone, strength = "medium", position = DEFAULT_POSITION, point, pace = "normal", distance = SERVE_DISTANCE.default) => ({
  family, spin, zone, strength, position, pace, distance, ...(point ? { point } : {}),
})

function normalizeServe(shot) {
  // Older saves used overlapping categories and inferred their origin from the serving motion.
  let family = shot.family
  if (family === "variation" || (family === "pendulum" && shot.spin === "under")) family = "plain"
  if (family === "plain" && shot.spin === "top") family = "topspin"
  const oldPosition = shot.family === "backhand" ? -.328 :
    ["plain", "topspin"].includes(shot.family) ? -.157 : -.56
  return { ...shot, family, position: shot.position ?? oldPosition, pace: shot.pace ?? "normal",
    distance: shot.distance === undefined ? SERVE_DISTANCE.default : shot.distance }
}

export function normalizeContactTime(value) {
  return Math.round(value * 10000) / 10000
}

export function strokeContactTimeBounds(tech) {
  const stroke = STROKES[tech]
  if (!stroke) return null
  const kind = stroke.kind
  const isFh = strokeLane(tech) === "fh"
  if (kind === "short") return { min: .062, max: .145 }
  if (kind === "push") {
    const isDeep = tech === "fhPush" || tech === "bhPush"
    return { min: isDeep ? .055 : .070, max: isDeep ? .200 : .320 }
  }
  if (kind === "flatPush") return { min: isFh ? .065 : .055, max: .210 }
  if (kind === "flick" || kind === "sideBrush" || kind === "wipe") return { min: .075, max: .220 }
  if (kind === "chop") return { min: .160, max: .480 }
  if (kind === "loop" || kind === "counter") {
    const isHigh = stroke.arc === "high"
    const compact = tech === "bhCounter" || ["fhLiftUnder", "bhShortLiftUnder", "fhRawLiftUnder", "bhLiftUnder"].includes(tech)
    return { min: compact ? .100 : .125, max: isHigh ? .420 : .380 }
  }
  return { min: .060, max: .290 }
}

export function isValidStrokeContactTime(tech, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return false
  const bounds = strokeContactTimeBounds(tech)
  if (!bounds) return false
  return value >= bounds.min - 1e-6 && value <= bounds.max + 1e-6
}

const pointKey = point => point ? [point.lateral, point.depth] : null

export function openingKey(mode, hands, shot) {
  const { family, spin, zone, strength, position, point, pace, distance } = normalizeServe(shot)
  const key = [mode, playerHand("me", hands), playerHand("opponent", hands), family, spin, zone, spin === "dead" ? "" : strength, position, pointKey(point), pace]
  if (distance !== SERVE_DISTANCE.default) key.push(distance)
  if (family === "backhand" && shot.face === "fh") key.push("fh")
  return JSON.stringify(key)
}

export function patternKey(mode, hands, steps) {
  const rubbers = ["me", "opponent"].flatMap(actor => ["fh", "bh"].map(face =>
    rubberFor(hands.rubbers ? hands : { rubbers: steps[0].rubbers }, actor, face)))
  const rubberKey = rubbers.some(id => id !== "inverted") ? "|" + rubbers.join(",") : ""
  return openingKey(mode, hands, steps[0]) + rubberKey + "|" + steps.slice(1).map(step => {
    const twiddled = step.face && step.face !== strokeFace(step.tech) ? step.face : undefined
    const ct = step.contactTime !== undefined ? normalizeContactTime(step.contactTime) : undefined
    if (ct !== undefined) {
      return JSON.stringify([step.tech, step.zone, step.label || "", pointKey(step.point), twiddled ?? null, ct])
    }
    return JSON.stringify(twiddled
      ? [step.tech, step.zone, step.label || "", pointKey(step.point), twiddled]
      : [step.tech, step.zone, step.label || "", pointKey(step.point)])
  }).join("|")
}

export const MAX_SERVE_ROUTES = 24
export const MAX_ROUTINE_TITLE_LENGTH = 60
export const MAX_CATEGORY_LENGTH = 60

export function routineRoutes(steps) {
  if (!steps.length) return []
  const [{ alternatives = [], ...serve }, ...responses] = steps
  return [[serve, ...responses], ...alternatives.map(route => [serve, ...route])]
}

export function responseRouteLabel(responses, hands, mode = hands.mode ?? "serve") {
  return responses.map((step, index) =>
    `${shotName(step, shotActor(mode, index + 1), hands)} · ${zoneName(step.zone)}`).join(" → ")
}

export function commonRoutineBoards(routes) {
  const [first, ...others] = routes
  const difference = first.findIndex((shot, index) => others.some(route => {
    const other = route[index]
    return !other || shot.tech !== other.tech || shot.zone !== other.zone || shot.face !== other.face ||
      shot.contactTime !== other.contactTime ||
      shot.label !== other.label || shot.point?.lateral !== other.point?.lateral || shot.point?.depth !== other.point?.depth
  }))
  return difference < 0 ? first.length : difference
}

export function validateSteps(mode, steps) {
  if (!["serve", "receive"].includes(mode) || !Array.isArray(steps) ||
      steps.length < defaultStepCount(mode) || steps.length > MAX_ROUTINE_STEPS || !steps[0]) return null
  const [raw, ...shots] = steps
  const serve = normalizeServe(raw)
  const rubbers = normalizeRubbers(raw.rubbers)
  if (!rubbers || !Object.hasOwn(SERVES, serve.family) || !SERVES[serve.family].spins.includes(serve.spin) ||
      !zoneInfo(serve.zone) || !Object.hasOwn(STRENGTHS, serve.strength) || !Object.hasOwn(PACES, serve.pace) ||
      !Number.isFinite(serve.position) || serve.position < SERVE_POSITION_LIMITS.min || serve.position > .94 ||
      !Number.isInteger(serve.distance) || serve.distance < SERVE_DISTANCE.min || serve.distance > SERVE_DISTANCE.max ||
      (serve.face !== undefined && (serve.family !== "backhand" || !["fh", "bh"].includes(serve.face))) ||
      (serve.point !== undefined && !validPoint(serve.point))) return null
  const firstPoint = serve.point && snapPoint(serve.point.lateral, serve.point.depth)
  const checked = [serveShot(serve.family, serve.spin, firstPoint ? pointZone(firstPoint) : serve.zone,
    serve.strength, serve.position, firstPoint, serve.pace, serve.distance)]
  if (serve.face === "fh") checked[0].face = "fh"
  if (Object.keys(rubbers).length) checked[0].rubbers = rubbers
  const responses = validateResponses(shots)
  if (!responses) return null
  if (raw.alternatives !== undefined) {
    if (!Array.isArray(raw.alternatives) || raw.alternatives.length >= MAX_SERVE_ROUTES) return null
    const alternatives = raw.alternatives.map(route =>
      Array.isArray(route) && route.length >= defaultStepCount(mode) - 1 &&
        route.length < MAX_ROUTINE_STEPS ? validateResponses(route) : null)
    if (alternatives.some(route => !route)) return null
    if (alternatives.length) checked[0].alternatives = alternatives
  }
  return [...checked, ...responses]
}

function validateResponses(shots) {
  const checked = []
  for (const shot of shots) {
    if (!shot || !Object.hasOwn(STROKES, shot.tech) || !zoneInfo(shot.zone) ||
        (shot.point !== undefined && !validPoint(shot.point)) ||
        (shot.face !== undefined && !["fh", "bh"].includes(shot.face)) ||
        (shot.contactTime !== undefined && !isValidStrokeContactTime(shot.tech, shot.contactTime)) ||
        (shot.label !== undefined && (typeof shot.label !== "string" || shot.label.length > 28))) return null
    const label = shot.label?.trim()
    const point = shot.point && snapPoint(shot.point.lateral, shot.point.depth)
    const twiddledFace = shot.face && shot.face !== strokeFace(shot.tech) ? shot.face : undefined
    const contactTime = shot.contactTime !== undefined ? normalizeContactTime(shot.contactTime) : undefined
    checked.push({
      tech: shot.tech,
      zone: point ? pointZone(point) : shot.zone,
      ...(label ? { label } : {}),
      ...(point ? { point } : {}),
      ...(twiddledFace ? { face: twiddledFace } : {}),
      ...(contactTime !== undefined ? { contactTime } : {}),
    })
  }
  return checked
}
