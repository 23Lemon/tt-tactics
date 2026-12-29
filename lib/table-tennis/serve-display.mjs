import { SERVES, serveSpinName, shotName } from "./catalog.mjs"
import { simulateServe, spinDescription, spinProfile } from "./physics.mjs"
import { LONG_RUBBERS, RUBBERS, rubberFor, serveFace } from "./rubbers.mjs"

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
 * whenever the simulated receiving-side spin differs from the serving action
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

  const sim = outcome ?? (normalizedShot.zone ? simulateServe(normalizedShot, actor, {
    ...effectiveHands, rubbers: effectiveHands.rubbers ?? effectiveHands.steps?.[0]?.rubbers,
  }) : null)
  const actualSpin = sim?.valid ? spinDescription(sim) : actionSpin
  const differs = Boolean(sim?.valid && actualSpin !== actionSpin)
  const motionTag = family === "plain" ? `${actionSpin}动作` : `${actionShortSpin}动作`
  const rubberLabel = isLongPips ? "长胶" : RUBBERS[rubber].name
  const prefix = family === "plain" ? "" : spec.name
  const profile = sim?.valid && spinProfile(sim)
  // Preserve the established action name for a conventional no-spin serve.
  // The line above it reports what the receiver sees after both bounces.
  const familiarDead = !isLongPips && family === "plain" && shot.spin === "dead" &&
    profile?.spin === "neutral" && !profile.hasSide
  const weakUnder = profile?.weakUnder && (shot.spin === "under" || shot.spin === "sideUnder") &&
    profile.hasSide === (shot.spin === "sideUnder")
  const cardCaption = familiarDead ? "弹后" + actualSpin
    : differs ? `${prefix}${motionTag} · ${rubberLabel}`
      : isLongPips ? (prefix ? `${prefix} · 长胶` : "长胶发球") : (prefix || "发球")

  function title(separator, compact = false) {
    if (familiarDead) return `${actionSpin}（弹后${actualSpin}）`
    if (weakUnder) return compact ? `${actionCompact}（下旋偏弱）` : [prefix, actualSpin].filter(Boolean).join(separator)
    if (differs) return withMotion(prefix, separator, actualSpin, motionTag)
    return compact ? actionCompact : [prefix, actionSpin].filter(Boolean).join(separator)
  }
  const displayName = title(" ")
  const libraryName = title(" · ")
  const compactLabel = title("", true)
  const editorNote = differs
    ? `${rubberLabel}按「${actionSpin}」动作发球，模拟两跳后为「${actualSpin}」。`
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
    cardHeading: familiarDead ? actionSpin : actualSpin,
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
