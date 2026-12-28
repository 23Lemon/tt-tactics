import { MAX_ROUTINE_TITLE_LENGTH, forehand, other, routineRoutes, shotActor, shotName, validateSteps, zoneInfo, zoneName } from "./catalog.mjs"
import { COURT, analyze, serveOrigin, targetPoint } from "./physics.mjs"
import { describeServeDisplay } from "./serve-display.mjs"

const receiveRoles = ["对手发球", "我方接发", "对手应对", "我方应对"]
const serveRoles = ["我方发球", "对手接发", "我方应对"]
const sideNames = { me: "我方", opponent: "对手" }

function serveLabel(shot, mode = "serve", hands = {}, outcome = null) {
  const actor = shotActor(mode, 0)
  return describeServeDisplay(shot, actor, hands, { outcome })?.compactLabel ?? ""
}

// Keep the local player on the left, as in the notebook's full-table view.
function courtPoint([width, length]) {
  return [(length / COURT.halfLength + 1) / 2, (width / COURT.halfWidth + 1) / 2]
}

export function routineCardTitle(mode, serve, title, hands) {
  const trimmed = typeof title === "string" ? title.trim() : ""
  if (trimmed) return trimmed.slice(0, MAX_ROUTINE_TITLE_LENGTH)
  return `${mode === "receive" ? "对手" : ""}${serveLabel(serve, mode, hands)}发${zoneName(serve.zone)}`
}

export function buildRoutineCard(item, routeIndex = 0) {
  const steps = validateSteps(item.mode, item.steps)
  const route = steps && routineRoutes(steps)[routeIndex]
  if (!route) throw new Error("这条套路的线路不完整，暂时无法生成卡片。")

  const roles = item.mode === "receive" ? receiveRoles : serveRoles
  const results = analyze(item.mode, item, route)
  const opening = serveLabel(route[0], item.mode, item, results[0])
  const title = routineCardTitle(item.mode, route[0], item.title, item)
  let previousTarget
  const rows = route.map((shot, index) => {
    const actor = shotActor(item.mode, index)
    const receiver = other(actor)
    const target = targetPoint(shot.zone, receiver, item, shot.point)
    const result = results[index]
    const simulated = result?.valid && result.zone === shot.zone && result.points.length > 1
    const track = simulated ? [...result.points.map(state => state.p), result.landing]
      : [previousTarget ?? serveOrigin(shot, actor, item), target]
    previousTarget = simulated ? result.landing : target

    const { lane, length } = zoneInfo(shot.zone)
    const side = lane === "mid" ? 0 : (lane === "fh" ? 1 : -1) * forehand(receiver, item)
    const zoneColumn = (receiver === "me" ? 0 : 2) + Number(length === (receiver === "me" ? "short" : "long"))
    const label = index === 0 ? opening : shotName(shot, actor, item)
    const [, technique, qualifier] = label.match(/^(.+)（([^（）]+)）$/u) ?? [null, label]
    return {
      actor,
      role: roles[index],
      technique,
      target: [qualifier, sideNames[receiver] + zoneName(shot.zone)].filter(Boolean).join(" · "),
      zoneColumn,
      zoneRow: side + 1,
      track: track.map(courtPoint),
      schematic: !simulated,
    }
  })
  return { title, rows }
}
