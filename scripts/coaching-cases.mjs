// 24 coaching questions. Run unchanged next to either version of lib/ and app/.
// Record failures and conditional shots as such. A trial is not an endorsement.
import assert from "node:assert/strict"
import { pointZone, serveShot, shotActor } from "../lib/table-tennis/catalog.mjs"
import * as tactics from "../lib/table-tennis/tactics.mjs"
import { contactAt, isHalfLong, simulateReturn, simulateServe, spinAt, spinDescription } from "../lib/table-tennis/physics.mjs"
import { beginnerServesFor } from "../lib/table-tennis/beginner-serves.mjs"
import { evaluateBeginnerBoard } from "../lib/table-tennis/beginner-policy.mjs"
import { getShotExplanation } from "../app/rally/rally-domain.mjs"

const { assessStroke, evaluateLineQuality, strokePlacementIssue } = tactics
// Earlier releases exposed the same ranking for both actors.
const boardOptions = tactics.boardOptions ?? tactics.optionsFor
const round = n => Number.isFinite(n) ? +n.toFixed(4) : null
const v = vec => vec?.map(round)
function state(b) {
  const w = spinAt(b)
  return [round(w.top), round(w.side), ...v(b.v)]
}

function inspect(b) {
  if (!b?.valid) return { error: b?.status || "invalid" }
  return {
    zone: b.zone, face: b.face, rubber: b.rubber, short: b.short, halfLong: isHalfLong(b), exit: b.exit?.edge,
    t: round(b.contactTime), net: round(b.net.clearance), apex: round(b.apex.height),
    spin: spinDescription(b), top: round(b.top), side: round(b.side), pace: round(b.pace),
    launch: state(b.points[0]), afterFirst: b.isServe ? state(b.flightSegments[1][0]) : undefined,
    afterBounce: state(b.follow.states[0]), arrival: state(b.contact),
    swing: v(b.provenance?.solved?.racketVelocity), normal: v(b.provenance?.solved?.racketNormal),
    speed: round(b.racketSpeed), landing: v(b.landing),
  }
}
const handsFor = (pair, rubbers) => ({
  myHand: pair[0] === "L" ? "left" : "right", hand: pair[1] === "L" ? "left" : "right", rubbers,
})
const cards = []
function walk(id, name, {
  mode = "receive", pair = "RR", rubbers = {}, serve, library = false, path = [],
  readiness, probe = [], autoTo = 0,
}) {
  const hands = handsFor(pair, rubbers)
  const preset = typeof serve === "string" && beginnerServesFor(mode, hands).find(s => s.key === serve)
  if (typeof serve === "string" && !preset) throw Error(name + " missing " + serve)
  const first = preset ? preset.shot : serve
  const prev = [simulateServe(first, shotActor(mode, 0), hands)]
  assert.ok(prev[0]?.valid, name)
  const steps = [first]
  const config = { mode, pair, rubbers, first, readiness, library }
  const boards = []
  for (let index = 1; index < Math.max(path.length + 2, autoTo); index++) {
    const incoming = prev.at(-1)
    const previousShot = prev.at(-2)
    const context = { previousShot, ...(readiness && { playerContext: { readiness } }) }
    const candidates = library
      ? evaluateBeginnerBoard({ mode, index, hands, incoming, prevShot: previousShot }).cards
      : boardOptions(incoming, hands, [], context)
    const offered = candidates.map(c => ({
      tech: c.tech, zone: c.zone, label: c.name, tip: c.tip, face: c.face, conditional: c.conditional,
      priority: c.priority, style: c.loopFit?.executionStyle, reach: c.positioning?.reachStatus,
      poor: c.lineQuality?.isPoorQuality, precise: c.lineQuality?.requiresPrecision,
      time: round(c.contactTime ?? c.simBall?.contactTime), net: round(c.lineQuality?.margins?.netClearanceM ?? c.simBall?.net?.clearance),
      why: c.structuredAdvice?.where, next: c.structuredAdvice?.nextBoardWatch,
    }))
    const trial = step => {
      const input = { ...context, ...step }
      const a = assessStroke(incoming, step.tech, hands, undefined, input)
      const out = simulateReturn(incoming, step, incoming.receiver, hands)
      const issue = out?.valid ? strokePlacementIssue(step, out) : out?.status
      const q = out?.valid && evaluateLineQuality(incoming, step, out, hands)
      const touch = out?.valid && contactAt(incoming, out.contactTime, { hands })
      return {
        step, eligible: a.allowed, note: a.reason || undefined, technicalOrBodyCondition: a.conditional,
        condition: Boolean(a.conditional || q?.requiresPrecision || q?.kinematics?.softBlockNeedsDrive),
        precise: q?.requiresPrecision,
        reach: a.positioning?.reachStatus, space: a.positioning?.frontSpaceStatus,
        issue: issue || undefined, poor: q?.isPoorQuality, pop: q?.opponentContact?.popUpSeverity,
        at: touch?.available ? state(touch) : null, h: round(touch?.p?.[2]), result: inspect(out),
      }
    }
    const requested = path[index - 1] ?? (index < autoTo ? 0 : undefined)
    const row = { index: index + 1, actor: incoming.receiver, offered }
    boards.push(row)
    if (requested == null) {
      row.probes = probe.map(p => trial(typeof p === "string" ? { tech: p, zone: "bh-long" } : p))
      break
    }
    const entry = typeof requested === "number" ? candidates[requested]
      : typeof requested === "string" ? candidates.find(c => c.tech === requested) : null
    const selected = typeof requested === "object" ? requested : entry?.stepSpec ??
      (entry && { tech: entry.tech, zone: entry.zone, point: entry.point, face: entry.face, contactTime: entry.contactTime })
    if (!selected) { row.missing = requested; break }
    row.play = trial(selected)
    const b = simulateReturn(incoming, selected, incoming.receiver, hands)
    if (!b?.valid || !row.play.eligible || row.play.issue) break
    steps.push(selected)
    prev.push(b)
  }
  if (!library) for (const b of boards) if (b.play && b.index <= prev.length) {
    const exp = getShotExplanation({ mode, ...hands, steps }, b.index - 1, prev)
    b.advice = { where: exp?.where, next: exp?.nextBoardWatch }
  }
  cards.push({ id, name, config, start: inspect(prev[0]), boards })
}

const strike = (tech, zone = "bh-long", extra = {}) => ({ tech, zone, ...extra })
const at = (family, spin, lateral, depth, power = "medium", pace = "normal", position = -1) => {
  const point = { lateral, depth }
  return serveShot(family, spin, pointZone(point), power, position, point, pace)
}
const long = ["longOx", "longSponge"]
const regular = ["short", "raw"]
const me = bh => ({ me: { bh } })
const theirs = bh => ({ opponent: { bh } })
const topspin = serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast")
const low = serveShot("plain", "under", "bh-long")
const dead = serveShot("plain", "dead", "bh-long")
const longDefence = ["bhKnock", "bhBlock", strike("bhSoftBlock", "bh-short"), "bhChop", "bhSqueeze"]
const longAttack = ["bhPipPush", "bhScrape", "bhPipHit", "bhSwipe", "bhBlock"]
const bhAttack = ["bhPunch", "bhPunchUnder", "bhDrive", "bhBlock", "bhPushControl", "bhLiftUnder", "bhShortLiftUnder"]
for (const rb of long) {
  for (const readiness of ["prePositioned", "normalReady", "rushing"]) {
    walk(1, rb + "/" + readiness, { serve: topspin, rubbers: me(rb), readiness, probe: longDefence })
  }
  for (const tech of ["bhHighUnder", "bhRushUnder"]) {
    walk(2, rb + "/" + tech, { mode: "serve", serve: low, rubbers: me(rb), path: [strike(tech)], probe: longDefence })
  }
  walk(3, rb, { serve: serveShot("plain", "under", "bh-long", "heavy"), rubbers: me(rb), probe: longAttack })
  walk(4, rb, { serve: dead, rubbers: me(rb), probe: longAttack })
  walk(4, rb + "/nearZero", { serve: at("plain", "under", -.64, .99, "light", "slow"),
    rubbers: { ...me(rb), opponent: { fh: "raw" } }, probe: longAttack })
  for (const [family, spin] of [["plain", "under"], ["plain", "dead"], ["hook", "side"], ["topspin", "top"]]) {
    walk(5, rb + "/" + spin, { mode: "serve", serve: serveShot(family, spin, "bh-long"), rubbers: { me: { fh: rb } } })
  }
  for (const tech of ["bhKnock", "bhBlock", "bhPipPush", "bhScrape"]) {
    walk(6, rb + "/" + tech, { mode: "serve", serve: ["bhKnock", "bhBlock"].includes(tech) ? topspin : low,
      rubbers: theirs(rb), path: [strike(tech)], probe: ["bhHighUnder", "bhLoopTop", "bhDrive"] })
  }
}
for (const rb of regular) {
  walk(7, rb, { serve: low, rubbers: me(rb), probe: bhAttack })
  for (const [line, position] of [["side", -1], ["short", 1]]) {
    walk(8, rb + "/" + line, { serve: at("plain", "under", -.61, .24, "medium", "normal", position),
      rubbers: me(rb), probe: [...bhAttack, strike("bhTouch", "bh-short")] })
    const { start } = cards.at(-1)
    assert.ok(line === "short" ? start.short : start.exit === "side")
  }
}
for (const [i, serve] of [serveShot("plain", "under", "bh-long", "light"), dead, topspin,
  at("hook", "side", -.66, .9, "heavy"), at("plain", "dead", -.64, .68, "light", "slow")].entries()) {
  walk(9, "raw/" + i, { rubbers: me("raw"), serve, probe: bhAttack })
}
for (const [fh, spin] of [["inverted", "under"], ["raw", "under"], ["inverted", "dead"]]) {
  walk(9, "higher/" + fh + "/" + spin, { rubbers: { ...me("raw"), opponent: { fh } },
    serve: at("plain", spin, -.64, .99, "light", "slow"), probe: bhAttack })
}
for (const tech of ["bhPushControl", "bhLiftUnder"]) {
  walk(10, tech, { mode: "serve", serve: low, rubbers: theirs("raw"), path: [strike(tech)] })
}
for (const rb of ["longOx", ...regular]) for (const serve of ["plaindb", "plainnb", "topspinab"]) {
  walk(rb === "longOx" ? 11 : 12, rb + "/" + serve, { mode: "serve", library: true,
    serve, rubbers: theirs(rb), path: [0] })
}
for (const lateral of [-.22, 0, .22]) {
  walk(13, "middle/" + lateral, { serve: at("topspin", "top", lateral, .81),
    rubbers: me("longOx"), probe: ["fhDrive", "fhLoopTop", "bhKnock", "bhBlock", strike("bhBlock", "bh-long", { face: "fh" })] })
}
for (const readiness of ["prePositioned", "rushing"]) {
  walk(14, readiness, { serve: at("plain", "under", -.52, .82, "medium", "slow"),
    readiness, rubbers: me("longOx"), probe: ["pivotHigh", "pivotRush", "bhPipPush", "bhScrape"] })
}
for (const pair of ["RL", "LR"]) for (const fh of [...regular, "longOx"]) {
  walk(15, pair + "/" + fh, { pair, mode: "serve", rubbers: { opponent: { fh } },
    serve: "topspinal", library: true, path: [0] })
}
for (const rb of [...regular, ...long]) for (const spin of ["side", "sideUnder", "sideTop"]) {
  walk(16, rb + "/" + spin, { serve: at("hook", spin, -.62, .88, "heavy"), rubbers: me(rb), autoTo: 3 })
}
for (const [bh, other] of [["raw", "longOx"], ["longOx", "longSponge"], ["short", "raw"]]) {
  walk(17, bh + "/" + other, { serve: topspin, rubbers: { me: { fh: bh, bh }, opponent: { fh: other, bh: other } }, autoTo: 8 })
}
walk(18, "hookuf", { serve: "hookuf", probe: ["fhPushControl", "fhPush", strike("fhTouch", "fh-short")] })
walk(19, "hooktf", { serve: "hooktf", probe: ["fhFlatPush", "fhFlip", strike("fhTouch", "fh-short")] })
for (const [serve, tech, zone] of [
  ["hookuf", "fhPushControl"], ["hookuf", "fhPush"], ["hookuf", "fhTouch", "fh-short"],
  ["hooktf", "fhFlatPush"], ["hooktf", "fhFlip"],
]) {
  walk(serve === "hookuf" ? 18 : 19, tech, { mode: "serve", serve, path: [strike(tech, zone)] })
}
walk(20, "exit", { mode: "serve", serve: at("hook", "sideUnder", .797, .125, "heavy", "normal", -.75),
  path: [strike("fhPushControl", "fh-short", { point: { lateral: .94, depth: .4 } })],
  probe: ["fhHighUnder", "fhPush", "fhRushUnder"] })
for (const depth of [.41, .53, .66, .84, .96]) for (const strength of ["light", "heavy"]) {
  walk(21, depth + "/" + strength, { serve: at("plain", "under", -.69, depth, strength),
    probe: ["bhHighUnder", "bhRushUnder", "bhPushControl"] })
}
// Same lateral target, move the server across. The first set includes
// side exits. This one must cross from two bounces through a real half-long.
for (const depth of [.41, .46, .49, .53, .7]) for (const strength of ["light", "heavy"]) {
  walk(21, "straight/" + depth + "/" + strength, {
    serve: at("plain", "under", -.69, depth, strength, "normal", 1),
    probe: ["bhHighUnder", "bhRushUnder", "bhPushControl"],
  })
}
for (const depth of [.42, .85]) walk(22, String(depth), {
  rubbers: me("raw"), serve: at("hook", "side", -.68, depth, "heavy", "slow"), probe: ["bhPunch", "bhDrive"] })
walk(23, "touch", { mode: "serve", serve: "plainnf", library: true, path: ["fhBlock"] })
for (const zone of ["bh-long", "mid-long", "fh-long"]) {
  walk(24, zone, { mode: "serve", serve: low, path: [strike("bhPushControl"), strike("bhHighUnder", zone)] })
}
assert.equal(new Set(cards.map(b => b.id)).size, 24)
const angle = cards.find(d => d.id === 20).boards[0].play.result
assert.ok(angle.zone === "fh-short" && angle.exit === "side")
const edges = cards.filter(d => d.id === 21).map(d => d.start)
assert.ok(edges.some(s => s.short) && edges.some(s => s.halfLong) &&
  edges.some(s => s.exit === "side") && edges.some(s => s.exit === "end" && !s.halfLong))
console.log(JSON.stringify(cards, null, 2))
