// Audit "推荐开局" through the workbench's public API. No player data is read.
import assert from "node:assert/strict"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { applySteps, createDraft, getIdeas, getStatus } from "../app/rally/rally-domain.mjs"
import { isInRepertoire } from "../lib/table-tennis/repertoire.mjs"
import { spinDescription, spinStages } from "../lib/table-tennis/physics.mjs"
import { STROKES, patternKey } from "../lib/table-tennis/catalog.mjs"

const sets = { dual: {} }
for (const actor of ["me", "opponent"]) for (const face of ["fh", "bh"]) {
  for (const rubber of Object.keys(RUBBERS).filter(r => r !== "inverted")) {
    sets[[actor, face, rubber].join("-")] = { [actor]: { [face]: rubber } }
  }
}
sets.mixed = { me: { fh: "short", bh: "longSponge" }, opponent: { fh: "raw", bh: "longOx" } }
sets.mixedReverse = { me: sets.mixed.opponent, opponent: sets.mixed.me }
const hand = v => v === "R" ? "right" : "left"
const groups = {}
const timings = []
const details = []
const totals = {}
const samples = []
const families = new Set()
const key = steps => steps.slice(1).map(s => s.tech + "/" + s.zone).join(">")
function record(group, name) {
  group[name] = (group[name] || 0) + 1
  totals[name] = (totals[name] || 0) + 1
}
function run(pair, mode, id, prefs = []) {
  const d = createDraft(mode, hand(pair[0]), hand(pair[1]), sets[id])
  const g = (groups[[id, mode, ...prefs].join("/")] ??= {})
  const start = performance.now()
  const { openers } = getIdeas(d, [], prefs)
  if (!prefs.length) timings.push(performance.now() - start)
  record(g, "starts")
  if (!openers.length) record(g, "empty")
  if (openers.length > 1 && new Set(openers.map(r => r.steps[0].zone)).size === 1) record(g, "sameZone")
  if (new Set(openers.map(r => key(r.steps))).size < openers.length) record(g, "duplicateContinuation")
  assert.equal(new Set(openers.map(r => patternKey(mode, d, r.steps))).size, openers.length)
  for (const { steps, reason } of openers) {
    const draft = applySteps(d, steps)
    const { complete, results, error } = getStatus(draft)
    const last = steps.at(-1)
    const actual = spinStages(results.at(-2), results.at(-1).contactTime)?.reception
    record(g, "routes")
    if (!complete) { record(g, "invalid"); samples.push({ id, pair, mode, steps, error }) }
    if (prefs.length && mode === "serve" && !isInRepertoire(steps[1].tech, prefs)) record(g, "escapedFilter")
    if (actual && !reason.includes("来球是" + spinDescription(actual))) record(g, "checkSpinText")
    const side = sets[id][mode === "serve" ? "opponent" : "me"]
    if (side && results[1].rubber !== "inverted") record(g, "specialReception")
    families.add(steps[0].family)
    const actions = steps.slice(1).map(s => STROKES[s.tech].kind)
    if (actions.every(k => k === "short" || k === "push")) record(g, "controlChain")
    const detail = { pair, mode, id, prefs, steps, actions, reason, face: results[1].rubber,
      last: last.tech, inSpin: actual && spinDescription(actual), complete }
    if (pair === "RR" || process.argv.includes("--all")) details.push(detail)
  }
}
for (const pair of ["RR", "RL", "LR", "LL"]) {
  for (const mode of ["serve", "receive"]) {
    for (const id of Object.keys(sets)) run(pair, mode, id)
    for (const prefs of [["none"], ["pipKnock"], ["pipScrape", "pipPush"]]) run(pair, mode, "mixed", prefs)
  }
}
timings.sort((a, b) => a - b)
const q = f => Math.round(timings[Math.floor((timings.length - 1) * f)] * 10) / 10
console.log(JSON.stringify({ totals, groups, families: [...families], timingMs: { n: timings.length, median: q(.5), p95: q(.95), max: q(1) }, samples, details }, null, 2))
assert.ok(!totals.invalid && !totals.escapedFilter && !totals.checkSpinText)
