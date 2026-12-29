// Offline, deterministic diagnostics. Counts below describe inputs, never player frequencies.
import assert from "node:assert/strict"
import { PACES, SERVES, STRENGTHS, ZONES, serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS, RUBBER_CONTACT } from "../lib/table-tennis/rubbers.mjs"
import {
  COURT, FLIGHT_COEFFS, bounce, contactAt, freeFlight, simulateReturn, simulateServe,
  simulateWithPaddleMotion, spinAt,
} from "../lib/table-tennis/physics.mjs"
import { buildNeighborScenarios, evaluatePerturbationRobustness } from "../lib/table-tennis/in-play-decision.mjs"

const round = n => Number.isFinite(n) ? +n.toFixed(5) : null
const norm = a => Math.hypot(...a)
const diff = (a, b) => a.map((x, i) => x - b[i])
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0)
const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a]
const zero = [0, 0, 0]
const radius = COURT.radius
const k = 2 / 3
const rbIds = Object.keys(RUBBERS)
const hands = (me, opponent = "inverted") => ({
  myHand: "right", hand: "right", rubbers: { me: { fh: me, bh: me }, opponent: { fh: opponent, bh: opponent } },
})
const distribution = xs => {
  const values = xs.slice().sort((a,b) => a-b)
  return Object.fromEntries([0, .5, .95, 1].map(q => [q, round(values[Math.round((values.length-1)*q)])]))
}
const kinetic = (ball, u) => norm(diff(ball.v, u)) ** 2 + k * radius ** 2 * norm(ball.w) ** 2
function checkImpact(before, after, n, u, e, mu) {
  const dv = diff(after.v, before.v)
  const dw = diff(after.w, before.w)
  const jn = dot(dv, n)
  const jt = diff(dv, n.map(x => jn*x))
  const angular = cross(n, dv).map(x => -x / (k*radius))
  assert.ok(jn > 0)
  assert.ok(norm(jt) <= mu * jn + 1e-8)
  assert.ok(norm(diff(dw, angular)) < 1e-7)
  assert.ok(Math.abs(dot(diff(after.v,u), n) + e * dot(diff(before.v,u), n)) < 1e-8)
  // In the moving plane's frame, a dissipative collision cannot add energy.
  assert.ok(kinetic(after, u) <= kinetic(before, u) + 1e-8)
}

function tableSweep() {
  let count = 0, faster = 0, sliding = 0, rolling = 0
  for (const vx of [-5, 0, 2]) for (const vy of [-18, -4, 0, 4, 18]) {
    for (const vz of [-.25, -1.5, -5, -9]) for (const wx of [-800, -200, 0, 200, 800]) {
      for (const wy of [-200, 0, 300]) for (const wz of [-500, 0, 500]) {
        const before = { p: [0,0,radius], v: [vx,vy,vz], w: [wx,wy,wz] }
        const after = bounce(before)
        checkImpact(before, after, [0,0,1], zero, .895, .24)
        assert.equal(after.w[2], wz)
        const slip = ({v,w}) => [v[0]-radius*w[1], v[1]+radius*w[0]]
        assert.ok(dot(slip(before),slip(after)) > -1e-7)
        if (norm(slip(after)) > 1e-8) sliding++
        else rolling++
        if (Math.hypot(...after.v.slice(0,2)) > Math.hypot(vx,vy) + 1e-7) faster++
        count++
      }
    }
  }
  return {count, faster, sliding, rolling}
}

// Independent RK4 state derivative, not the production midpoint stepper. Interpolate only at the surface.
function referenceLanding(ball) {
  const {drag, magnus, spinDecay, gravity} = FLIGHT_COEFFS
  const derivative = s => {
    const v = s.slice(3,6), w = s.slice(6)
    const lift = cross(w,v), speed = norm(v)
    return [...v, ...v.map((x,i) => -drag*speed*x + magnus*lift[i] - (i===2 ? gravity : 0)), ...w.map(x => -spinDecay*x)]
  }
  const dt = .0005
  let s = [...ball.p,...ball.v,...ball.w]
  const shift = (a, gain) => s.map((x,i) => x + dt*gain*a[i])
  for (let i=0; i<3600; i++) {
    const a = derivative(s), b = derivative(shift(a,.5)), c = derivative(shift(b,.5)), d = derivative(shift(c,1))
    const next = s.map((x,j) => x + dt*(a[j]+2*b[j]+2*c[j]+d[j])/6)
    if (next[2] <= radius) return s.slice(0,3).map((x,j) => x + (next[j]-x)*(s[2]-radius)/(s[2]-next[2]))
    s = next
  }
  throw Error("Missing RK4 landing")
}

function airSweep() {
  const errors = []
  for (const vx of [-3, 0, 2]) for (const vy of [3, 8, 20]) for (const vz of [-.5, 1.3, 3]) {
    for (const wx of [-450, 0, 450]) for (const wz of [-340, 0, 340]) {
      const ball = {p:[0,-1.4,.17], v:[vx,vy,vz], w:[wx,65,wz]}
      const p = freeFlight(ball,{checkNet:false}).hit.p
      const ref = referenceLanding(ball)
      errors.push(norm(diff(p,ref))*1000)
    }
  }
  return {count:errors.length, errorMm:distribution(errors)}
}

function serveSweep(rubber) {
  const h = hands(rubber)
  const rows = [], bySpin = {}, invalid = []
  const trials = process.argv.includes("--quick") ? ["medium"] : Object.keys(STRENGTHS)
  for (const [family,{spins}] of Object.entries(SERVES)) for (const spin of spins) {
    for (const {id:zone} of ZONES) for (const strength of trials) for (const pace of Object.keys(PACES)) {
      const shot = serveShot(family,spin,zone,strength,undefined,undefined,pace)
      const ball = simulateServe(shot,"me",h)
      if (!ball?.valid) {
        invalid.push([family,spin,zone,strength,pace,ball?.status])
        continue
      }
      const [own, other] = ball.flightSegments
      const stages = [own[0],own.at(-1),other[0],other.at(-1),ball.reboundStates[0],ball.contact]
      const top = stages.map(s => spinAt(s).top)
      const side = stages.map(s => s.w[2])
      checkImpact(own.at(-1),other[0],[0,0,1],zero,.895,.24)
      checkImpact(other.at(-1),ball.reboundStates[0],[0,0,1],zero,.895,.24)
      assert.ok(ball.serviceBounce[1] < 0 && ball.landing[1] > 0)
      assert.equal(ball.rubber,rubber)
      assert.ok(norm(diff(contactAt(ball,0,{hands:h}).v,stages[4].v)) < 1e-7)
      assert.equal(contactAt(ball,ball.playableWindow.end,{hands:h}).available,false)
      const rec = {
        family,spin,zone,strength,pace,top,side,
        turn: top[0]*top[5]<0, speed:norm(own[0].v), gap:ball.net.clearance,
        gain:top[2]-top[1], error:ball.targetError,
      }
      rows.push(rec)
      ;(bySpin[spin] ??= []).push(rec)
    }
  }
  const describe = a => ({
    n:a.length, launch:distribution(a.map(r=>r.top[0])), afterOwn:distribution(a.map(r=>r.top[2])),
    arrival:distribution(a.map(r=>r.top[5])), launchSpeed:distribution(a.map(r=>r.speed)),
    launchUnder:a.filter(r=>r.top[0]<0).length, launchOppositeArrival:a.filter(r=>r.turn).length,
  })
  return {
    count:rows.length, invalid:invalid.length, examples:invalid.slice(0,4),
    targetErrorMm:distribution(rows.map(r=>1000*r.error)), ownGain:distribution(rows.map(r=>r.gain)),
    bySpin:Object.fromEntries(Object.entries(bySpin).map(([spin,a])=>[spin,describe(a)])),
  }
}

function fixedPaddleSweep() {
  const count = {}, examples = {}
  for (const rubber of rbIds) {
    const h = hands(rubber)
    const c = RUBBER_CONTACT[rubber]
    const g = {n:0, table:0, extraEnergy:0, sliding:0}
    for (const spin of ["under","dead","top","sideUnder","sideTop","side"]) {
      const family = spin.startsWith("side") ? "hook" : spin==="top" ? "topspin" : "plain"
      for (const strength of Object.keys(STRENGTHS)) {
        const prev = simulateServe(serveShot(family,spin,"bh-long",strength),"opponent",h)
        assert.ok(prev?.valid)
        for (const t of [.075,.105,.135]) for (const pitch of [-12,0,12,24]) {
          for (const yaw of [0,15,30]) for (const forward of [-.5,0,1.5,3]) for (const up of [-1.4,0,1.4]) {
            const tilt = pitch*Math.PI/180, side = yaw*Math.PI/180
            const n = [Math.sin(side)*Math.cos(tilt),Math.cos(side)*Math.cos(tilt),Math.sin(tilt)]
            const u = [0,forward,up]
            const ball = contactAt(prev,t,{hands:h})
            const sim = simulateWithPaddleMotion(prev,{tech:"bhBlock",zone:"bh-long",contactTime:t},
              {normal:n,velocity:u},"me",h)
            if (!sim?.contacted) continue
            const struck = sim.points[0]
            checkImpact(ball,struck,n,u,c.elasticity,c.friction)
            const dv = diff(struck.v,ball.v), dn=dot(dv,n)
            if (Math.abs(norm(diff(dv,n.map(x=>x*dn)))-c.friction*dn)<1e-7) g.sliding++
            if (kinetic(struck,zero) > kinetic(ball,zero)+1e-8) g.extraEnergy++
            if (sim.valid) g.table++
            g.n++
            if (t===.105 && pitch===0 && yaw===15 && forward===1.5 && up===0 && strength==="medium") {
              ;(examples[spin]??={})[rubber] = {
                status:sim.status, v:struck.v.map(round), w:struck.w.map(round),
                top:round(spinAt(struck).top), arrival:sim.valid?round(sim.top):null,
              }
            }
          }
        }
      }
    }
    assert.ok(g.n && g.table > 0 && g.table < g.n)
    count[rubber] = g
  }
  return {count,examples}
}

function twoPreparations() {
  const rows = []
  for (const rubber of rbIds) {
    const h = hands(rubber)
    const extra = {
      inverted:["bhHighUnder","bhRushUnder"], short:["bhShortLiftUnder"], raw:["bhLiftUnder"],
      longOx:["bhPipPush","bhScrape","bhKnock","bhSoftBlock"], longSponge:["bhPipPush","bhScrape","bhKnock","bhSoftBlock"],
      softAnti:["bhAntiLift"], hardAnti:["bhAntiLift"],
    }
    for (const tech of ["bhBlock",...extra[rubber]]) {
      const top = ["bhBlock","bhKnock","bhSoftBlock"].includes(tech)
      const serve = serveShot(top?"topspin":"plain",top?"top":"under","bh-long","medium",-1,
        {lateral:-.63,depth:.82},top?"fast":"normal")
      const {baseBall,scenarios} = buildNeighborScenarios({kind:"serve",serve},"opponent",h)
      const planned = {tech,zone:tech==="bhSoftBlock"?"bh-short":"bh-long"}
      const stress = evaluatePerturbationRobustness(baseBall,planned,scenarios,"me",h)
      assert.ok(stress.valid, rubber+"/"+tech+" "+stress.issue)
      const sol = simulateReturn(baseBall,planned,"me",h)
      const at = contactAt(baseBall,sol.contactTime,{hands:h})
      const {racketNormal,racketVelocity} = sol.provenance.solved
      const motion = {normal:racketNormal, velocity:racketVelocity}
      const repeated = simulateWithPaddleMotion(baseBall,planned,motion,"me",h)
      assert.ok(repeated.valid && norm(diff(repeated.landing,sol.landing)) < 1e-6)
      const countWhere = fn => stress.cases.filter(fn).length
      rows.push({
        rubber, tech, t:sol.contactTime, incomingTop:round(at.top),
        normal:racketNormal.map(round), velocity:racketVelocity.map(round), outgoingTop:round(spinAt(sol.points[0]).top),
        top:round(sol.top), gap:round(sol.net.clearance), apex:round(sol.apex.height),
        n:stress.cases.length, idealIn:countWhere(c=>c.idealReSolved.landedIn),
        boundedContact:countWhere(c=>c.committedPrep.contacted), boundedIn:countWhere(c=>c.committedPrep.landedIn),
        boundedLow:countWhere(c=>c.committedPrep.keptLow), boundedTarget:countWhere(c=>c.committedPrep.actualZone===planned.zone),
        fails:stress.cases.filter(c=>!c.committedPrep.landedIn).map(c=>c.id+"/"+c.committedPrep.flightOutcome),
      })
    }
  }
  return rows
}

console.log(JSON.stringify({
  table:tableSweep(), flight:airSweep(), fixed:fixedPaddleSweep(), comparisons:twoPreparations(),
  serves:Object.fromEntries(rbIds.map(id=>[id,serveSweep(id)])),
},null,2))
