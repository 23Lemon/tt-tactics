// One-factor-at-a-time sensitivity, not confidence intervals. Each trial
// runs in a separate Node process to avoid cached answers or changing an app.
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { serveShot, strokeFace, STROKES } from "../lib/table-tennis/catalog.mjs"
import { simulateServe, simulateReturn, simulateWithPaddleMotion, spinAt } from "../lib/table-tennis/physics.mjs"
import { assessStroke } from "../lib/table-tennis/tactics.mjs"
import { RUBBER_CONTACT } from "../lib/table-tennis/rubbers.mjs"

const fields = ["elasticity", "friction", "tangentFactor", "brush", "carry", "pace", "serveSpin"]
const inputs = [
  ["plain", "dead"], ["plain", "under"], ["topspin", "top"],
  ["hook", "sideTop"], ["hook", "sideUnder"], ["hook", "side"],
]

function trial(rubber, field, scale) {
  const hands = { hand: "right", myHand: "right", rubbers: { me: { fh: rubber, bh: rubber } } }
  const balls = []
  for (const [family, spin] of inputs) for (const strength of ["light", "medium", "heavy"]) {
    for (const zone of ["bh-short", "bh-long"]) {
      const shot = serveShot(family, spin, zone, strength, -1)
      // Before perturbing the test rubber: the server is always inverted.
      balls.push([shot, simulateServe(shot, "opponent", hands)])
    }
  }
  if (field !== "reference") RUBBER_CONTACT[rubber][field] *= scale
  const rows = { serve: {}, fixed: {}, solved: {} }
  function save(bucket, key, result) {
    const release = result?.points?.[0]
    const w = release ? spinAt(release) : {}
    rows[bucket][key] = {
      status: result?.valid ? "in" : result?.status ?? "none",
      launchTop: w.top, launchSide: w.side, launchSpeed: release && Math.hypot(...release.v),
      top: result?.top, side: result?.side, arrival: result?.pace,
      paddle: result?.racketSpeed, net: result?.net?.clearance,
    }
  }
  for (const [i, [shot, incoming]] of balls.entries()) {
    save("serve", i, simulateServe(shot, "me", hands))
    if (!incoming.valid) continue
    for (const [j, velocity] of [[0, 0, 0], [0, 2, 1], [1, 1, -2], [0, 1, 5]].entries()) {
      const step = { tech: "bhBlock", zone: "bh-long", contactTime: .105 }
      const fixed = simulateWithPaddleMotion(incoming, step, { normal: [0, 1, 0], velocity }, "me", hands)
      if (fixed?.contacted) save("fixed", i + "/" + j, fixed)
    }
    for (const [tech, stroke] of Object.entries(STROKES)) {
      if (stroke.legacy || stroke.menuTech || strokeFace(tech) !== "bh" || !tech.startsWith("bh")) continue
      if (!assessStroke(incoming, tech, hands).allowed) continue
      const zones = ["softBlock", "antiBump", "short"].includes(stroke.kind) ? ["bh-short"] : ["bh-long"]
      for (const zone of zones) save("solved", i + "/" + tech, simulateReturn(incoming, { tech, zone }, "me", hands))
    }
  }
  return rows
}

function compare(reference, variants) {
  const output = {}
  for (const [test, rows] of Object.entries(reference)) {
    const row = output[test] = { cases: Object.keys(rows).length, comparisons: 0, changed: 0, statusChanges: 0, maxAbs: {} }
    for (const [id, base] of Object.entries(rows)) for (const variant of variants) {
      const other = variant[test][id]
      row.comparisons++
      let changed = base.status !== other?.status
      if (changed) row.statusChanges++
      for (const key of Object.keys(base)) {
        if (!Number.isFinite(base[key]) || !Number.isFinite(other?.[key])) continue
        const delta = Math.abs(base[key] - other[key])
        if (delta < 1e-7) continue
        changed = true
        if (delta > (row.maxAbs[key]?.delta ?? 0)) row.maxAbs[key] = { id, delta }
      }
      if (changed) row.changed++
    }
  }
  return output
}

const child = (rubber, field, scale) => JSON.parse(execFileSync(process.execPath, [
  fileURLToPath(import.meta.url), "--child", rubber, field, String(scale),
], { encoding: "utf8", maxBuffer: 2 ** 23 }))

if (process.argv[2] === "--child") {
  const [, , , rubber, field, factor] = process.argv
  if (!Object.hasOwn(RUBBER_CONTACT, rubber) || ![...fields, "reference"].includes(field)) throw Error("Bad preset")
  console.log(JSON.stringify(trial(rubber, field, Number(factor))))
} else {
  const summary = {}
  for (const [rubber, parameters] of Object.entries(RUBBER_CONTACT)) {
    const reference = child(rubber, "reference", 1)
    summary[rubber] = {}
    for (const field of fields) {
      summary[rubber][field] = parameters[field] === 0 ? null :
        compare(reference, [.95, 1.05].map(k => child(rubber, field, k)))
    }
  }
  console.log(JSON.stringify(summary, null, 2))
}
