import { SERVES, serveSpinName, shotName } from "./catalog.mjs"
import { simulateServe, spinDescription } from "./physics.mjs"
import { LONG_RUBBERS, rubberFor, serveFace } from "./rubbers.mjs"

const SERVE_SPIN_SHORT = {
  sideUnder: "侧下",
  sideTop: "侧上",
  side: "侧旋",
  under: "下旋",
  top: "上旋",
  dead: "不转",
}

function normalizedFamily(shot) {
  let family = shot?.family
  if (family === "variation" || (family === "pendulum" && shot?.spin === "under")) family = "plain"
  if (family === "plain" && shot?.spin === "top") family = "topspin"
  return family
}

function withMotion(prefix, separator, actualSpin, motionTag) {
  if (actualSpin.includes("（")) {
    return prefix
      ? `${prefix}${separator}${actualSpin} · ${motionTag}`
      : `${actualSpin} · ${motionTag}`
  }
  return prefix
    ? `${prefix}${separator}${actualSpin}（${motionTag}）`
    : `${actualSpin}（${motionTag}）`
}

/**
 * Presentation helper that separates serve motion (action) from simulated physical spin
 * whenever a long-pips serving rubber causes the actual post-bounce spin to diverge
 * (e.g. 下旋动作 -> 近似不转, 不转动作 -> 弱上旋, 侧下动作 -> 左侧旋/右侧旋).
 * Never mutates shot IDs, physics, or user-defined titles.
 */
export function describeServeDisplay(shot, actor = "me", hands = {}, { outcome = null } = {}) {
  const family = normalizedFamily(shot)
  const spec = SERVES[family]
  if (!spec || !shot?.spin) return null

  const normalizedShot = family === shot.family ? shot : { ...shot, family }
  const effectiveHands = hands?.rubbers || hands?.steps?.[0]?.rubbers
    ? hands
    : { ...(hands ?? {}), ...(shot.rubbers ? { rubbers: shot.rubbers } : {}) }

  const face = serveFace(normalizedShot)
  const rubber = outcome?.rubber ?? rubberFor(effectiveHands, actor, face)
  const isLongPips = LONG_RUBBERS.includes(rubber)
  const actionSpin = serveSpinName(normalizedShot, actor, effectiveHands)
  const actionShortSpin = SERVE_SPIN_SHORT[normalizedShot.spin] ?? actionSpin
  const actionName = family === "plain" ? actionSpin : `${spec.name} ${actionSpin}`
  const actionCompact = family === "plain" ? actionShortSpin : `${spec.name}${actionShortSpin}`

  let sim = outcome
  if (!sim && isLongPips && normalizedShot.zone) {
    sim = simulateServe(normalizedShot, actor, effectiveHands)
  }

  const actualSpin = isLongPips && sim?.valid ? spinDescription(sim) : actionSpin
  const differs = Boolean(isLongPips && sim?.valid && actualSpin && actualSpin !== actionSpin)
  const motionTag = family === "plain" ? `${actionSpin}动作` : `${actionShortSpin}动作`

  const cardCaption = !isLongPips
    ? (family === "plain" ? "发球" : spec.name)
    : differs
      ? (family === "plain" ? `${actionSpin}动作 · 长胶` : `${spec.name}${actionShortSpin}动作 · 长胶`)
      : (family === "plain" ? "长胶发球" : `${spec.name} · 长胶`)

  const displayName = !differs
    ? actionName
    : family === "plain"
      ? withMotion("", "", actualSpin, motionTag)
      : withMotion(spec.name, " ", actualSpin, motionTag)

  const libraryName = !differs
    ? (family === "plain" ? actualSpin : `${spec.name} · ${actualSpin}`)
    : family === "plain"
      ? withMotion("", "", actualSpin, motionTag)
      : withMotion(spec.name, " · ", actualSpin, motionTag)

  const compactLabel = !differs
    ? actionCompact
    : family === "plain"
      ? withMotion("", "", actualSpin, motionTag)
      : withMotion(spec.name, "", actualSpin, motionTag)

  const editorNote = differs
    ? `长胶按「${actionSpin}」动作发球，实际来球为「${actualSpin}」。`
    : ""

  return {
    family,
    familyName: spec.name,
    face,
    rubber,
    isLongPips,
    actionSpin,
    actionShortSpin,
    actionName,
    actualSpin,
    differs,
    motionTag,
    cardCaption,
    displayName,
    libraryName,
    compactLabel,
    editorNote,
  }
}

export function serveDisplayName(shot, actor = "me", hands = {}, options) {
  return describeServeDisplay(shot, actor, hands, options)?.displayName ?? shotName(shot, actor, hands)
}

export function shotDisplayName(shot, actor, hands, options) {
  if (!shot) return ""
  if (shot.family) return serveDisplayName(shot, actor, hands, options)
  return shotName(shot, actor, hands)
}
