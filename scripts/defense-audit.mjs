// Same feeds with two different questions: representative region vs fixed
// deep target and timing. No retargeting or inverse solve after pitch errors.
import assert from "node:assert/strict"
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { COURT, contactAt, simulateServe, simulateReturn, simulateWithPaddleMotion } from "../lib/table-tennis/physics.mjs"
import { assessStroke, evaluateLineQuality, optionsFor } from "../lib/table-tennis/tactics.mjs"

const round = x => Number(x.toFixed(4))
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0)
const pitchDegrees = [-4, -2, 2, 4]

// Optional input is the synthetic JSONL from pips-audit --suite=library.
// Count changes in the set of cards separately from changes in advice.
async function fastBlocks(file) {
  const groups = {}
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    const r = JSON.parse(line)
    if (r.type !== "card" || r.actor !== "me" || !["bhBlock", "fhBlock"].includes(r.tech) ||
        !(r.incoming.pace >= 4.8 && r.incoming.top >= 200)) continue
    const g = groups[r.rubber] ??= { cards: 0, cues: 0, measured: 0, needsForwardHelp: 0, maxLaunch: null }
    g.cards++
    if (r.tip.includes("补力")) g.cues++
    if (typeof r.needsForwardHelp === "boolean") {
      g.measured++
      if (r.needsForwardHelp) g.needsForwardHelp++
    }
    if (Number.isFinite(r.launchMps)) g.maxLaunch = Math.max(g.maxLaunch ?? 0, r.launchMps)
  }
  return groups
}

const trials = [], lifts = []
const hands = { hand: "right", myHand: "right" }
const serve = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"), "opponent", hands)
const under = simulateServe(serveShot("plain", "under", "bh-long", "medium", -1), "me", hands)
const feeds = { serve }
for (const tech of ["bhRushUnder", "bhHighUnder"]) {
  feeds[tech] = simulateReturn(under, {tech, zone:"bh-long"}, "opponent", hands)
}
feeds.slow = simulateServe(serveShot("plain", "dead", "bh-long", "medium", -1, undefined, "slow"), "opponent", hands)
for (const [feed, ball] of Object.entries(feeds)) {
  for (const bh of Object.keys(RUBBERS)) {
    const h = { ...hands, rubbers: {me:{bh}} }
    const early = Math.min(.107, Math.round(ball.apex.time * 1000) / 2000)
    for (const [tech, delay] of [["bhBlock", .125], ["bhKnock", early], ["bhChop", .33]]) {
      for (const fixed of [false,true]) {
        const shot = {tech, zone:"bh-long"}
        if (fixed) {
          shot.contactTime = delay
          shot.point = { lateral: -.48 / COURT.halfWidth, depth: 1.13 / COURT.halfLength }
        }
        // Explicit checks distinguish a probe from an available recommendation.
        const check = assessStroke(ball, tech, h, null, shot)
        if (!check.allowed) continue
        const r = simulateReturn(ball,shot,"me",h)
        const row = {feed, bh, tech, fixed, valid: r.valid, time: r.contactTime}
        trials.push(row)
        if (!r.valid) continue
        const q = evaluateLineQuality(ball,shot,r,h)
        const { racketNormal: n, racketVelocity: v, passiveNormal, addedNormal } = r.provenance.solved
        const { top, horizontalSpeed } = contactAt(ball,r.contactTime,{hands:h})
        assert.ok(Math.abs(dot(n,r.points[0].v)-passiveNormal-addedNormal)<1e-6)
        if (fixed) {
          assert.equal(r.contactTime,delay)
          assert.ok(Math.abs(r.target[1]-1.13)<1e-8)
        }
        const yaw = Math.atan2(n[0],n[1])
        const testPitch = deg => {
          const angle = Math.asin(n[2])+deg*Math.PI/180
          const normal = [Math.sin(yaw)*Math.cos(angle),Math.cos(yaw)*Math.cos(angle),Math.sin(angle)]
          const p = simulateWithPaddleMotion(ball,shot,{normal,velocity:v},"me",h)
          if (!deg) assert.ok(p.valid && Math.hypot(...p.landing.map((x,i)=>x-r.landing[i]))<1e-6)
          return p.valid ? p.zone : null
        }
        testPitch(0)
        const pitch = pitchDegrees.map(testPitch)
        Object.assign(row,{inTop:round(top),inSpeed:round(horizontalSpeed), launch:round(Math.hypot(...r.points[0].v)),
          uN:round(dot(n,v)),passive:round(passiveNormal),added:round(addedNormal),help:q.kinematics.needsForwardHelp,
          top:round(r.top),net:round(r.net.clearance),apex:round(r.apex.height),depth:round(r.landing[1]),
          poor:q.isPoorQuality,pitch,onTable:pitch.filter(Boolean).length,sameZone:pitch.filter(x=>x===shot.zone).length})
      }
    }
  }
}
for (const bh of ["raw","short"]) for (const strength of ["light","medium","heavy"]) for (const pace of ["slow","normal","fast"]) {
  const h = {...hands,rubbers:{me:{bh}}}
  const b = simulateServe(serveShot("plain","under","bh-long",strength,-1,undefined,pace),"opponent",h)
  const candidates = optionsFor(b,h)
  const lift = candidates.find(x=>x.tech===(bh==="short"?"bhShortLiftUnder":"bhLiftUnder"))
  const punch = candidates.find(x=>x.tech==="bhPunchUnder")
  lifts.push({bh,strength,pace,top:round(b.top),height:round(b.apex.height),apex:round(b.apex.time),lift:lift?.contactTime,
    phase:lift?.facts.phase,punch:punch?.contactTime,conditional:punch?.conditional,condition:punch?.condition})
}
const libraryFile = process.argv.find(s => s.startsWith("--library="))?.slice("--library=".length)
const library = libraryFile ? await fastBlocks(libraryFile) : undefined
console.log(JSON.stringify({ trials, lifts, pitchDegrees, library }, null, 2))
