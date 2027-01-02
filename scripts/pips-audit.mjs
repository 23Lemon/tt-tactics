// Deterministic, offline audit of shared recommendation and library paths.
// Write optional JSONL outside the tracked tree. Nothing here reads player data.
import { createWriteStream, readFileSync } from "node:fs"
import { once } from "node:events"
import {
  SERVES, STROKES, ZONES, effectiveStrokeFace, pointZone, serveShot, shotActor, validateSteps,
} from "../lib/table-tennis/catalog.mjs"
import { RUBBERS, rubberFor, serveFace } from "../lib/table-tennis/rubbers.mjs"
import {
  contactAt, simulateServe, simulateReturn, simulateWithPaddleMotion, spinAt, spinDescription, verticalSpin,
} from "../lib/table-tennis/physics.mjs"
import { assessStroke, boardOptions, evaluateLineQuality, optionsFor, strokePlacementIssue } from "../lib/table-tennis/tactics.mjs"
import { BEGINNER_SERVES, beginnerServesFor } from "../lib/table-tennis/beginner-serves.mjs"
import { exportRoutine, importRoutine } from "../lib/table-tennis/sharing.mjs"
import { confirmLibraryCard, createLibraryState, getLibraryStepView, toLibrarySaveDraft } from "../app/rally/beginner-library.mjs"
import { fromRoutine, getStatus } from "../app/rally/rally-domain.mjs"

const flag = key => process.argv.find(arg => arg.startsWith("--" + key + "="))?.split("=").slice(1).join("=")
const quick = process.argv.includes("--quick")
const suite = flag("suite") ?? "all"
if (!["all", "library", "editor"].includes(suite)) throw new Error("Unknown --suite")
const output = flag("details") ? createWriteStream(flag("details"), { flags: "wx" }) : null
const historical = flag("replay")
const rubbers = Object.keys(RUBBERS)
const handsList = ["RR", "RL", "LR", "LL"]
const makeHands = (pair, gear) => ({
  myHand: pair[0] === "R" ? "right" : "left",
  hand: pair[1] === "R" ? "right" : "left",
  rubbers: gear,
})
const combos = [
  ["dual", {}],
  ...["short", "raw", "longOx"].flatMap(rubber => ["me", "opponent"].flatMap(actor =>
    ["fh", "bh"].map(face => [[actor, face, rubber].join("-"), { [actor]: { [face]: rubber } }]))),
  ["bothOx", { me: { bh: "longOx" }, opponent: { bh: "longOx" } }],
  ["bothMix", { me: { fh: "short", bh: "raw" }, opponent: { fh: "longOx", bh: "short" } }],
  ["swappedMix", { me: { fh: "raw", bh: "longOx" }, opponent: { fh: "short", bh: "raw" } }],
]
const counters = {}, groups = {}, examples = {}, latencies = {}, mirrors = new Map()
const round = n => Number.isFinite(n) ? +n.toFixed(6) : null
const inc = (obj, key) => { obj[key] = (obj[key] ?? 0) + 1 }
function count(k, detail) {
  inc(counters, k)
  if (detail != null && (examples[k]?.length ?? 0) < 4) (examples[k] ??= []).push(detail)
}
function group(keys, metric) {
  const key = keys.join("/")
  inc(groups[key] ??= {}, metric)
}
function record(row) {
  if (output) output.write(JSON.stringify(row) + "\n")
}
function timed(label, fn) {
  const start = performance.now()
  const val = fn()
  ;(latencies[label] ??= []).push(performance.now() - start)
  return val
}
const distance = (a,b) => !a || !b ? Infinity : Math.hypot(...a.map((x,i) => x-b[i]))
const eq = (a,b) => Math.abs(a-b) < 1e-6
function compareMirror(pair, key, ball, ids) {
  if (!ball?.valid) return
  const refKey = (pair[0] === pair[1] ? "same/" : "mixed/") + key
  const data = [ball.landing[0],ball.landing[1],ball.top,ball.side,ball.pace,ball.contactTime ?? 0,
    ball.net.clearance, ball.apex.height, ball.flightTime]
  if (pair[0] === "R") mirrors.set(refKey, { data, ids })
  else {
    const other = mirrors.get(refKey)
    if (!other) { count("unmatchedMirror",key); return }
    mirrors.delete(refKey)
    count(key.startsWith("ball/") ? "outputMirrors" : "mirrors")
    if (!data.every((v,i) => eq(other.data[i], [0,3].includes(i) ? -v : v))) count("mirrorPhysics", [key,other.data,data])
    if (ids !== other.ids) count("mirrorCards",[key,other.ids,ids])
  }
}
function metric(ball) {
  return {
    rubber: ball.rubber, zone: ball.zone, short: ball.short, exit: ball.exit?.edge,
    top: round(ball.top), side: round(ball.side), pace: round(ball.pace),
    height: round(ball.apex?.height), gap: round(ball.net?.clearance), spin: spinDescription(ball),
    t: round(ball.contactTime), vz: round(ball.provenance?.solved?.racketVelocity?.[2]),
    launchMps: round(Math.hypot(...ball.points[0].v)),
    passiveNormal: round(ball.provenance?.solved?.passiveNormal), addedNormal: round(ball.provenance?.solved?.addedNormal),
    launchTop: round(spinAt(ball.points[0]).top), landing: ball.landing.map(round),
  }
}
function checkReturn(incBall, step, hands, ball, key) {
  count("checkedReturns")
  if (!ball?.valid || ball.zone !== step.zone || strokePlacementIssue(step,ball)) {
    count("invalidReturn", [key,ball?.status,ball?.zone]); return
  }
  const actor = incBall.receiver
  const face = effectiveStrokeFace(step.tech,step.face)
  if (ball.actor !== actor || ball.receiver !== incBall.actor) count("wrongActor",key)
  if (face !== ball.face || rubberFor(hands,actor,face) !== ball.rubber) count("wrongFace",key)
  const at = contactAt(incBall,ball.contactTime,{hands})
  if (!at?.available || distance(at.p,ball.origin) > 1e-6) count("badTime",key)
  const s = ball.provenance.solved
  const replay = simulateWithPaddleMotion(incBall,step,{ normal:s.racketNormal,velocity:s.racketVelocity },actor,hands)
  if (!replay?.valid || distance(replay.landing,ball.landing)>1e-6 ||
      !eq(replay.top,ball.top) || !eq(replay.side,ball.side) || !eq(replay.pace,ball.pace)) count("forwardMismatch",key)
  if (at?.available && ["short","push"].includes(STROKES[step.tech].kind) &&
    verticalSpin(spinAt(at)) === "under" && verticalSpin(ball) !== "under") count("lostUnder",key)
  if (step.tech === "bhPunch" && at?.available && Math.abs(spinAt(at).side)>=190) count("strongSidePunch",key)
}
function checkSave(state,key) {
  const payload = toLibrarySaveDraft(state)
  if (!payload) { count("failedSave",key); return }
  const item = { ...payload, title:"模拟练习", status:"practice" }
  const roundtrip = importRoutine(exportRoutine(item))
  const reopened = getStatus(fromRoutine(roundtrip))
  count("saved")
  if (!reopened.complete || reopened.results.some((r,i) => {
    const original = state.selectedCards[i].simBall ?? state.selectedCards[i].outcome
    return r.actor !== original.actor || r.face !== original.face || !eq(r.contactTime ?? 0,original.contactTime ?? 0) ||
      !eq(r.top,original.top) || !eq(r.side,original.side) || !eq(r.pace,original.pace) ||
      distance(r.landing,original.landing)>1e-6 || r.rubber !== original.rubber
  })) count("reopenMismatch",[key,reopened.invalidIndex,reopened.error])
  record({ type:"record",key,item:roundtrip })
}
function walk(state, setup, pair, key) {
  const i = state.step
  const board = i+1
  const view = timed("library"+board,()=>getLibraryStepView(state))
  const g = ["library",setup,pair,state.mode,board]
  const prev = state.selectedCards.at(-1)
  const incoming = prev.simBall ?? prev.outcome
  const ids = view.cards.map(c=>c.id).join()
  compareMirror(pair, key, incoming, ids)
  count("libraryBoards")
  group(g,"boards")
  if (!view.cards.length) {
    count("emptyLibrary",[key,pair,view.emptyReason])
    group(g,"empty")
    record({type:"empty",key,pair,reason:view.emptyReason,incoming:metric(incoming)})
    return
  }
  if (view.cards.every(c=>STROKES[c.tech].kind==="push")) group(g,"onlyPush")
  if (view.cards.every(c=>c.conditional)) group(g,"onlyConditional")
  else if (view.cards[0].conditional) group(g,"conditionalBeforeClear")
  if (new Set(view.cards.map(c=>c.tip)).size < view.cards.length) group(g,"duplicateTip")
  if (view.cards.length>1 && new Set(view.cards.map(c=>c.tech)).size===1) group(g,"singleTech")
  for (const [rank,c] of view.cards.entries()) {
    const id = key+"/"+c.id
    const full = pair+"/"+id
    const rb = c.simBall.rubber
    const ball = c.simBall
    const q = evaluateLineQuality(incoming,c.stepSpec,ball,state.draft)
    const a = assessStroke(incoming,c.tech,state.draft,null,{
      ...c.stepSpec,previousShot:state.selectedCards.at(-2)?.simBall ?? state.selectedCards.at(-2)?.outcome,
    })
    if (!a.allowed || c.rubber !== ball.rubber || c.ballSummary.spin !== spinDescription(ball)) count("libraryMismatch",full)
    checkReturn(incoming,c.stepSpec,state.draft,ball,full)
    const tip = pair[0] === "R" ? c.tip : c.tip.replace(/[左右]/g, s => s === "左" ? "右" : "左")
    compareMirror(pair,"ball/"+id,ball,[c.name,c.rubber,c.conditional,tip].join("|"))
    if (q.isPoorQuality || a.positioning?.reachStatus === "missed") count("unsafeLibrary",full)
    if (STROKES[c.tech].kind === "knock" && ball.provenance.solved.racketVelocity[2] >= 0) count("upwardKnock", full)
    count("libraryCards")
    for (const keys of [g,["actual",rb,pair,state.mode,board]]) {
      group(keys,"cards")
      if (!rank) group(keys,"first")
      if (c.conditional) group(keys,"conditional")
      if (!c.tip) group(keys,"missingTip")
      if (q.isPoorQuality) group(keys,rank ? "poorOther" : "poorFirst")
      if (a.positioning?.reachStatus==="missed") group(keys,"missed")
      if (STROKES[c.tech].kind==="knock" && ball.provenance.solved.racketVelocity[2]>=0) group(keys,"upwardKnock")
      if (!rank && ["drive","loop","counter","hit","pipPush","flick"].includes(STROKES[c.tech].kind)) group(keys,"firstActive")
    }
    if (!c.tip || c.tip.length>12 || c.tip.length<6 || /[0-9]/.test(c.tip)) count("tipFormat",[full,c.tip])
    const cue = ball.actor === "me" ? a.facts?.incoming : ball
    if (cue && /[左右]/.test(c.tip) && !c.tip.includes(cue.side < 0 ? "左" : "右")) {
      count("tipDirection", [full,c.tip,cue.side])
    }
    if (ball.actor === "me" && ((c.tip.includes("抢上升期") && a.contactState?.verticalPhase !== "rising") ||
        (c.tip.includes("变直线") && q.geometry.type !== "downTheLine") ||
        (c.tip.includes("送深斜线") && q.geometry.type === "downTheLine"))) count("tipMismatch", [full, c.tip])
    if (cue && (/沉|大概率|一定会/.test(c.tip) ||
       (c.tip.includes("近似不转") && spinDescription(cue)!=="近似不转") ||
       (c.tip.includes("弱下旋") && !spinDescription(cue).includes("弱下旋")) ||
       (c.tip.includes("弱上旋") && !spinDescription(cue).includes("弱上旋")) ||
       (c.tip.includes("是上旋") && verticalSpin(cue)!=="top") ||
       (c.tip.includes("是下旋") && verticalSpin(cue)!=="under"))) count("tipMismatch",[full,c.tip,spinDescription(cue)])
    record({type:"card",key,pair,board,rank,tech:c.tech,name:c.name,tip:c.tip,zone:c.zone,actor:ball.actor,
      needsForwardHelp:q.kinematics.needsForwardHelp,cond:c.conditional,reason:a.reason,reach:a.positioning?.reachStatus,poor:q.isPoorQuality,
      contactHeight:round(a.facts?.contactHeight),contactTop:round(a.facts?.incoming.top),
      contactSide:round(a.facts?.incoming.side),contactSpeed:round(a.facts?.incoming.pace),
      phase:a.contactState?.verticalPhase,regime:a.contactRegime,elbow:a.facts?.elbowJam,
      strength:a.facts?.incoming.strong,half:a.facts?.halfLongSwing,space:a.positioning?.frontSpaceStatus,
      relative:a.positioning?.bodyRelativeSide?.zone,recovery:a.positioning?.recovery?.level,
      netRisk:q.margins.netRisk,edgeRisk:q.margins.edgeRisk,racket:round(ball.racketSpeed),
      comfort:q.opponentContact.opponentAttackComfort,incoming:metric(incoming),...metric(ball)})
    const next = confirmLibraryCard({...state,previewIndex:rank}, c)
    if (next.step === i) { count("failedSelection",full); continue }
    if (next.step === "done") {
      count("completeRoutes")
      if (!quick || !rank) checkSave(next,full)
    } else if (!quick || !rank) walk(next,setup,pair,id)
  }
}
async function library() {
  for (const [setup, gear] of combos) {
    for (const pair of handsList) for (const mode of ["serve","receive"]) {
      const hands = makeHands(pair,gear)
      const serves = beginnerServesFor(mode,hands)
      const limited = Object.values(gear.opponent ?? {}).includes("longOx")
      const expected = BEGINNER_SERVES.filter(s=>!limited || ["plain","topspin"].includes(s.family))
      const missing = expected.filter(e=>!serves.some(s=>s.key===e.key))
      if (missing.length || serves.length !== (limited ? 8 : 28)) count("omittedServes",[setup,pair,mode,missing])
      for (const serve of serves) {
        if (quick && !["plainnf","topspinab","plaindb","pendulumub","hookuf"].includes(serve.key)) continue
        const key = [setup,mode,serve.key].join("/")
        const initial = createLibraryState({mode,...hands})
        const state = confirmLibraryCard(initial,serve)
        count("libraryServes")
        const server = shotActor(mode,0)
        if (serve.outcome?.actor !== server ||
          serve.outcome?.rubber !== rubberFor(hands, server, serveFace(serve.shot))) count("wrongServer",key)
        group(["library",setup,pair,mode,1],"boards")
        if (state.step !== 1) count("failedStart",key)
        else walk(state,setup,pair,key)
        if (output?.writableNeedDrain) await once(output,"drain")
      }
    }
    if (mirrors.size) count("mirrorBranchDifference",[setup,mirrors.size])
    mirrors.clear()
    console.error("Library",setup,counters.libraryServes,counters.completeRoutes)
  }
}

function replayOld(file) {
  for (const line of readFileSync(file,"utf8").trim().split("\n")) {
    const row=JSON.parse(line)
    if (row.type !== "record") continue
    const before = JSON.stringify(row.item)
    const draft = fromRoutine(row.item)
    const st = getStatus(draft)
    for (let i = 1; i < st.results.length; i++) {
      const issue = strokePlacementIssue(draft.steps[i], st.results[i])
      if (issue && st.complete) count("legacyPlacement", [row.key, i + 1, issue])
    }
    if (before !== JSON.stringify(row.item)) count("legacyMutated",row.key)
    count("replayed")
    if (!st.complete) {
      count("legacyInvalid",[row.key,st.invalidIndex,st.error])
      group(["legacy",row.key.split("/")[1],st.invalidIndex+1],st.error)
      record({...row,invalidIndex:st.invalidIndex,error:st.error})
    }
  }
}
const failures = [
  "wrongFace","badTime","forwardMismatch","lostUnder","strongSidePunch","libraryMismatch","failedSave",
  "reopenMismatch","failedSelection","failedStart","invalidReturn","omittedServes","mirrorPhysics","mirrorCards",
  "mirrorBranchDifference","unmatchedMirror","priorityError","modeDifference","wrongServer","invalidSavedEditor",
  "wrongActor","legacyMutated","unsafeLibrary","emptyLibrary","emptyEditor","manualMismatch",
  "tipFormat","tipDirection","tipMismatch","upwardKnock","missingAdvice","reappliedTime","unresolvedServe","unresolvedBoundary","boundaryDifferentZone",
]
const start = performance.now()
if (historical) replayOld(historical)
else {
  if (["all","library"].includes(suite)) await library()
  if (["all","editor"].includes(suite)) await editor()
}
if (output) { output.end(); await once(output,"finish") }
const timing = {}
for (const [key,times] of Object.entries(latencies)) {
  times.sort((a,b)=>a-b)
  timing[key]={n:times.length,p50:round(times[Math.floor(times.length*.50)]),p95:round(times[Math.floor(times.length*.95)]),max:round(times.at(-1))}
}
console.log(JSON.stringify({quick,suite,counters,examples,timing,totalMs:round(performance.now()-start),groups},null,2))
if (failures.some(f=>counters[f])) process.exitCode=1


function editorStep(o) {
  return { tech:o.tech, zone:o.zone, ...(o.face && o.face !== effectiveStrokeFace(o.tech) && {face:o.face}),
    ...(o.contactTime != null && !eq(o.contactTime,o.defaultContactTime) && {contactTime:o.contactTime}) }
}
function optionSignature(options) {
  return options.map(o=>[o.tech,o.zone,o.contactTime].join("/")).sort().join("|")
}
// Every pair of server/receiver rubbers, every hand pair and mode, stratified across
// all six zones. Rotate through the 21 serve families/spins and three pace bands.
async function editor() {
  const serves = Object.entries(SERVES).flatMap(([family,s])=>s.spins.map(spin=>[family,spin]))
  const pace = ["slow","normal","fast"], strength = ["light","medium","heavy"]
  for (const [ai,a] of rubbers.entries()) for (const [bi,b] of rubbers.entries()) {
    for (const pair of handsList) for (const mode of ["serve","receive"]) for (const [n,{id:zone}] of ZONES.entries()) {
      if (quick && (pair[0] === "L" || n !== 5)) continue
      const i = ai*7+bi, j = i*6+n
      const shift = (mode==="serve"?0:6) + (pair[0]===pair[1]?0:12)
      const [family,spin] = serves[(j+shift)%serves.length]
      const server = shotActor(mode,0), receiver = shotActor(mode,1)
      const initial = serveShot(family,spin,zone,strength[(ai+n)%3],[-1,-.25,.25][(i+n)%3],
        undefined,pace[(bi+Math.floor(n/2))%3],[25,30,45][(i+Math.floor(n/2))%3])
      const face = serveFace(initial), receivingFace = zone.startsWith("fh")?"fh":"bh"
      const gear = {
        [server]: { [face]:a, [face==="fh"?"bh":"fh"]:rubbers[(i+n+3)%7] },
        [receiver]: { [receivingFace]:b, [receivingFace==="fh"?"bh":"fh"]:rubbers[(ai+n+1)%7] },
      }
      const hands = makeHands(pair,gear)
      const key = [a,b,mode,family,spin,zone].join("/")
      const ball = simulateServe(initial,server,hands)
      const label = pair+"/"+key
      const g = ["editor",a,pair,mode,1]
      count("editorServes")
      group(g,"attempted")
      if (!ball?.valid) {
        group(g,"invalid")
        count("unresolvedServe",label)
        record({type:"serveMiss",label,initial,status:ball?.status,issue:ball?.issue})
        continue
      }
      if (ball.rubber !== a) count("wrongServer",label)
      group(g,"valid")
      const prevs=[ball], steps=[{...initial,rubbers:gear}]
      const end = j%19===0 ? 8 : mode==="serve" ? 3 : 4
      for(let idx=1;idx<end;idx++){
        const prev=prevs.at(-1), previousShot=prevs.at(-2)
        const prefix = steps.slice()
        const actor=prev.receiver
        const rb=rubberFor(hands,actor,(prev.contactLane??prev.lane)==="fh"?"fh":"bh")
        const groupKey = ["editor",rb,pair,mode,idx+1]
        const opt = {previousShot}
        const selected = timed("editor"+(idx+1),()=>boardOptions(prev,hands,[],opt))
        const boardKey=key+"/"+idx
        const path=pair+"/"+boardKey
        if (!quick) compareMirror(pair,boardKey,prev,selected.map(o=>o.tech+":"+o.zone).join())
        group(groupKey,"boards")
        count("editorBoards")
        if (idx===1 && (quick || j%5===0)) {
          for (const filter of ["match","training","feasibleOnly"]) {
            const other=optionsFor(prev,hands,[],{...opt,mode:filter})
            count("modePairs")
            if(optionSignature(other)!==optionSignature(selected)) count("modeDifference",path)
            if(other.some(o=>o.priority&&(o.conditional||filter==="feasibleOnly"))) count("priorityError",path)
          }
        }
        if (!selected.length) {
          count("emptyEditor",path)
          group(groupKey,"empty")
          record({type:"emptyEditor",path,steps,incoming:metric(prev)})
          break
        }
        const which=(j+idx)%3===0 && selected.length>1 ? 1:0
        for(const [rank,o] of selected.entries()){
          const step=editorStep(o)
          const sim=simulateReturn(prev,step,actor,hands)
          const k=path+"/"+o.tech
          if (actor==="opponent" && (o.priority || o.tied)) count("priorityError",k)
          if (!o.structuredAdvice?.where || !o.structuredAdvice?.nextBoardWatch?.includes("我方")) count("missingAdvice",k)
          if (o.priority && (o.conditional || rank || ["missed","insufficientInfo","conditional"].includes(o.positioning?.reachStatus) || o.lineQuality?.isPoorQuality)) count("priorityError",k)
          const assessed=assessStroke(prev,o.tech,hands,undefined,{previousShot,contactTime:step.contactTime,face:step.face})
          if (!assessed.allowed) count("manualMismatch",[k,assessed.reason])
          checkReturn(prev,step,hands,sim,k)
          if(!sim?.valid) continue
          if (!quick) compareMirror(pair,"ball/"+boardKey+"/"+rank,sim,[o.tech,o.zone,o.conditional,o.priority,sim.face,sim.rubber].join("|"))
          if (!eq(sim.contactTime,o.contactTime)) count("reappliedTime", [k,sim.contactTime,o.contactTime])
          const effective=["selected",sim.rubber,pair,mode,idx+1]
          group(effective,"offers")
          if(!rank) group(effective,"first")
          if(o.conditional) group(effective,"conditional")
          if (o.positioning?.reachStatus === "missed") {
            group(effective, rank ? "missedOther" : "missedFirst")
            count("missedWindow", [path, rank, o.tech, o.conditional])
          }
          if (o.lineQuality?.isPoorQuality) {
            group(effective, rank ? "poorOther" : "poorFirst")
            count("poorOption", [path, rank, o.tech, o.conditional])
            record({ type: "poorOption", path, rank, step, actor, steps: prefix, rubber: sim.rubber,
              condition: o.condition, flags: o.lineQuality.qualityFlags, ...metric(sim) })
            if (!o.conditional || o.priority) count("priorityError", k)
          }
          if(rank===which){
            group(effective,"played")
            if(rank) count("nonFirst")
            record({type:"editor",path,rank,offers:selected.map(s=>s.tech),step,actor,condition:o.condition,
              poor:o.lineQuality?.isPoorQuality,priority:o.priority,reach:o.positioning?.reachStatus,...metric(sim)})
            steps.push(step)
            prevs.push(sim)
          }
        }
        if(steps.length<=idx) break
        if(idx===end-1){
          const item={title:"模拟续板",status:"practice",mode,myHand:hands.myHand,hand:hands.hand,steps}
          const st = validateSteps(mode,steps) && getStatus(fromRoutine(importRoutine(exportRoutine(item))))
          if(!st?.complete) count("invalidSavedEditor",[path,st?.invalidIndex,st?.error])
          else {
            count("editorSaved"+end)
            record({type:"record",key:label,item})
          }
        }
      }
      if (output?.writableNeedDrain) await once(output,"drain")
    }
    if (mirrors.size) count("mirrorBranchDifference",[a,b,mirrors.size])
    mirrors.clear()
    console.error("Editor",a,b,counters.editorServes,counters.editorBoards)
  }
  // Scan either side of nominal zone dividers, retaining actual (not requested) zones.
  for(const rubber of rubbers) for(const [family,spin] of serves) {
    if(quick && family!=="plain") continue
    const hands=makeHands("RL",{me:{fh:rubber,bh:rubber}})
    for(const lateral of [-.334,-.333,.333,.334]) for(const depth of [.499,.5,.501]){
      const point={lateral,depth}
      const shot=serveShot(family,spin,pointZone(point),"medium",-1,point)
      const ball=simulateServe(shot,"me",hands)
      count("boundaries")
      if(!ball?.valid) count("unresolvedBoundary",[rubber,shot])
      else if(ball.zone!==shot.zone) count("boundaryDifferentZone",[rubber,shot,ball.zone,ball.targetError])
      record({type:"boundary",rubber,shot,actual:ball?.valid?metric(ball):null})
    }
  }
}
