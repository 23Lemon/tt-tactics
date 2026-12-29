export const RUBBERS = {
  inverted: { name: "反胶" },
  short: { name: "正胶" },
  raw: { name: "生胶" },
  longOx: { name: "长胶（单胶皮）", shortName: "长胶单胶皮" },
  longSponge: { name: "长胶（带海绵）", shortName: "长胶带海绵" },
  softAnti: { name: "软防弧", description: "回球的速度和旋转可以通过手法调整。轻挡可降低回球速度，推拨可加快节奏，轻提可增加一定的旋转。" },
  hardAnti: { name: "硬防弧", description: "回球的旋转特征接近长胶。挡强上旋时，回球通常带有较明显的下旋。接近不转的来球时，回球的旋转通常较弱。" },
}

export const LONG_RUBBERS = ["longOx", "longSponge"]
export const ANTI_RUBBERS = ["softAnti", "hardAnti"]
export const SHORT_RUBBERS = ["short", "raw"]

const players = ["me", "opponent"]
const sides = ["fh", "bh"]

export const serveFace = ({ family, face }) => family === "backhand" && face !== "fh" ? "bh" : "fh"

export function normalizeRubbers(value) {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const result = {}
  for (const [actor, faces] of Object.entries(value)) {
    if (!players.includes(actor) || !faces || typeof faces !== "object" || Array.isArray(faces)) return null
    for (const [side, id] of Object.entries(faces)) {
      if (!sides.includes(side) || !Object.hasOwn(RUBBERS, id)) return null
      if (id !== "inverted") (result[actor] ??= {})[side] = id
    }
  }
  return result
}

export function rubberFor(hands, actor, face) {
  return (hands?.rubbers ?? hands?.steps?.[0]?.rubbers)?.[actor]?.[face] ?? "inverted"
}

// Effective contact settings for the representative presets, not measurements of individual rubbers.
// elasticity, friction and tangentFactor enter the impulse. pace sets
// candidate speeds and serveSpin scales post-first-bounce intent. Only
// spin-target strokes read brush/carry into their desired angular velocity.
// For long pips (all currently supported strokes), soft blocks and neutral
// table blocks, the motion-driven solver bypasses both target coefficients.
// Long-pip brush/carry are kept for the preset schema, not applied again.
// Outgoing spin is computed physically from incoming spin, friction, and stroke brush—never hardcoded by rubber name.
export const RUBBER_CONTACT = {
  inverted: { elasticity: .72, friction: 1.65, tangentFactor: 1.18, brush: 1, carry: 0, pace: 1, serveSpin: 1 },
  short: { elasticity: .76, friction: .95, tangentFactor: 1.12, brush: .77, carry: .07, pace: 1.04, serveSpin: .74 },
  raw: { elasticity: .77, friction: .65, tangentFactor: 1.08, brush: .54, carry: .17, pace: 1.03, serveSpin: .49 },
  longOx: { elasticity: .52, friction: .31, tangentFactor: .97, brush: .42, carry: .73, pace: .88, serveSpin: .26 },
  longSponge: { elasticity: .59, friction: .39, tangentFactor: 1.05, brush: .54, carry: .55, pace: 1, serveSpin: .33 },
  softAnti: { elasticity: .45, friction: .42, tangentFactor: 1.05, brush: .63, carry: .28, pace: .95, serveSpin: .27 },
  hardAnti: { elasticity: .40, friction: .15, tangentFactor: .94, brush: .24, carry: .91, pace: .93, serveSpin: .11 },
}

export const RUBBER_FIT_LABELS = Object.freeze({
  supported: "适用",
  difficult: "通常较难",
  uncalibrated: "此预设尚未标定",
  unsupportedFace: "该拍面不存在",
  playerNotInRepertoire: "该人不会",
})

const LONG_ONLY_KINDS = new Set(["knock", "scrape", "pipPush", "pipHit", "squeeze", "swipe"])
const ANTI_ONLY_KINDS = new Set(["antiLift", "antiBump", "antiTap", "antiBrush", "punchBlock", "antiHit"])
const SHORT_PIP_SPECIALTY_IDS = new Set([
  "fhLiftUnder", "fhHitUnder", "bhShortLiftUnder", "fhRawLiftUnder", "fhRawHitUnder", "bhLiftUnder", "bhPunchUnder",
])
const DIFFICULT_COMBOS = new Set([
  "bhLoopTop:raw", "bhLoopNeutral:raw", "bhSideBrush:raw",
  "fhChop:inverted", "bhChop:inverted",
  "fhSoftBlock:inverted", "bhSoftBlock:inverted",
])

// Classify why a rubber does or does not support a stroke preset:
// supported | difficult | uncalibrated | unsupportedFace.
export function classifyRubberFit(tech, stroke, rubber) {
  if (!stroke || !Object.hasOwn(RUBBERS, rubber)) {
    return { status: "unsupportedFace", supported: false, calibrated: false, difficult: false, reason: "当前胶面或技术无效。" }
  }
  const allowed = stroke.rubbers ? stroke.rubbers.includes(rubber) : rubber === "inverted"
  const rubberName = RUBBERS[rubber].name
  if (allowed) {
    const difficult = DIFFICULT_COMBOS.has(`${tech}:${rubber}`)
    return {
      status: difficult ? "difficult" : "supported",
      supported: true,
      calibrated: true,
      difficult,
      reason: difficult ? `当前击球面为${rubberName}，该动作可行但通常较难稳定控制。` : "",
    }
  }
  if (LONG_ONLY_KINDS.has(stroke.kind) || ANTI_ONLY_KINDS.has(stroke.kind) || SHORT_PIP_SPECIALTY_IDS.has(tech)) {
    return {
      status: "unsupportedFace",
      supported: false,
      calibrated: false,
      difficult: false,
      reason: `该拍面不存在此动作（当前为${rubberName}）。`,
    }
  }
  // Low-friction long-pips / hard-anti cannot generate inverted-style heavy-friction topspin loops/flicks/side-cuts.
  const heavyBrushKind = ["loop", "counter", "rip", "flick", "sideCut", "sideBrush", "wipe"].includes(stroke.kind)
  if ((LONG_RUBBERS.includes(rubber) || rubber === "hardAnti") && heavyBrushKind) {
    return {
      status: "unsupportedFace",
      supported: false,
      calibrated: false,
      difficult: false,
      reason: `该拍面不存在反胶式强摩擦起球机制（当前为${rubberName}）。`,
    }
  }
  // Remaining mismatches are real-world possibilities whose contact/spin presets have not been calibrated yet.
  return {
    status: "uncalibrated",
    supported: false,
    calibrated: false,
    difficult: false,
    reason: `${rubberName}这项技术的触球和旋转参数尚未标定，暂时无法模拟。`,
  }
}
