import { MAX_ROUTINE_TITLE_LENGTH, SERVES, forehand, other, routineRoutes, shotActor, shotName, validateSteps, zoneInfo, zoneName } from "./catalog.mjs"
import { COURT, analyze, serveOrigin, targetPoint } from "./physics.mjs"

const spinNames = { sideUnder: "侧下", sideTop: "侧上", side: "纯侧旋", under: "下旋", top: "上旋", dead: "不转" }
const receiveRoles = ["对手发球", "我方接发", "对手应对", "我方应对"]
const serveRoles = ["我方发球", "对手接发", "我方应对"]
const sideNames = { me: "我方", opponent: "对手" }

function serveLabel(shot) {
  const spin = spinNames[shot.spin]
  return shot.family === "plain" ? spin : SERVES[shot.family].name + spin
}

// Keep the local player on the left, as in the notebook's full-table view.
function courtPoint([width, length]) {
  return [(length / COURT.halfLength + 1) / 2, (width / COURT.halfWidth + 1) / 2]
}

export function routineCardTitle(mode, serve, title) {
  const trimmed = typeof title === "string" ? title.trim() : ""
  if (trimmed) return trimmed.slice(0, MAX_ROUTINE_TITLE_LENGTH)
  return `${mode === "receive" ? "对手" : ""}${serveLabel(serve)}发${zoneName(serve.zone)}`
}

export function buildRoutineCard(item, routeIndex = 0) {
  const steps = validateSteps(item.mode, item.steps)
  const route = steps && routineRoutes(steps)[routeIndex]
  if (!route) throw new Error("这条套路的线路不完整，暂时无法生成卡片。")

  const opening = serveLabel(route[0])
  const title = routineCardTitle(item.mode, route[0], item.title)
  const roles = item.mode === "receive" ? receiveRoles : serveRoles
  const results = analyze(item.mode, item, route)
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
