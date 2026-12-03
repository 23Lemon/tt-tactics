import assert from "node:assert/strict"
import test from "node:test"
import { openingKey, SERVE_DISTANCE, STROKE_GROUPS, STROKES, serveShot, strokeFitsRubber, validateSteps } from "./catalog.mjs"
import { verticalSpin, contactFor, COURT, secondLanding, serveOrigin, simulateReturn, simulateServe, spinDescription } from "./physics.mjs"
import { assessStroke, findIdeas, optionsFor } from "./tactics.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary, inspectRoutineImport } from "./sharing.mjs"
import { receiveGroups } from "./repertoire.mjs"

const hands = { hand: "right", myHand: "left" }
const serve = serveShot("hook", "sideUnder", "bh-short")

test("the same block uses the selected rubber to calculate the outgoing spin and pace", () => {
  const match = { hand: "right", myHand: "right" }
  const ball = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -.8, undefined, "fast"), "me", match)
  const block = bh => simulateReturn(ball, { tech: "bhBlock", zone: "bh-long" }, "opponent", { ...match, rubbers: { opponent: { bh } } })
  const inverted = block("inverted"), single = block("longOx"), sponge = block("longSponge")
  const soft = block("softAnti"), hard = block("hardAnti")
  assert.ok([inverted, single, sponge, soft, hard].every(result => result.valid))
  assert.equal(verticalSpin(hard), "under")
  assert.ok(inverted.top > soft.top && soft.top > hard.top)
  assert.ok(single.top < sponge.top && single.pace < sponge.pace)
})

test("counterattacks are active and the penhold block uses the forehand rubber", () => {
  assert.equal(STROKES.fhLoopTop.name, "正手拉")
  assert.equal(STROKES.bhLoopTop.name, "反手拉")
  assert.ok(STROKE_GROUPS.find(group => group.strokes.includes("bhCounter")).name.includes("发力"))
  assert.ok(STROKE_GROUPS.find(group => group.strokes.includes("fhBlock")).name.includes("借力"))
  const rubbers = { me: { fh: "short", bh: "longOx" } }
  assert.ok(strokeFitsRubber("bhPenhold", "me", { rubbers }))
  assert.ok(!strokeFitsRubber("bhPunchUnder", "me", { rubbers }))
})
test("opponent receive preferences affect only opponent serve returns and suggested branches", () => {
  const ball = simulateServe(serve, "me", hands)
  const limited = optionsFor(ball, hands, ["push"])
  assert.ok(limited.length)
  assert.ok(limited.every(x => x.tech.endsWith("PushControl")))
  assert.ok(optionsFor(ball, hands, []).some(x => !x.tech.endsWith("PushControl")))
  const mine = simulateServe(serve, "opponent", hands)
  assert.deepEqual(optionsFor(mine, hands), optionsFor(mine, hands, ["push"]))
  const branches = findIdeas("serve", hands, serve, [], ["push"]).branches
  assert.ok(branches.length)
  assert.ok(branches.every(r => r.steps[1].tech.endsWith("PushControl")))
  const longUnder = simulateServe(serveShot("plain","under","fh-long"),"me",hands)
  assert.deepEqual(optionsFor(longUnder,hands,["banana"]), [])
})

test("explicit opponent preferences can propose an uncommon eligible return", () => {
  const matchup = { myHand: "right", hand: "right" }
  const ball = simulateServe(serveShot("hook", "side", "bh-short"), "me", matchup)
  assert.ok(!optionsFor(ball, matchup).some(option => option.tech === "bhSideBrush"))
  const [sideBrush] = optionsFor(ball, matchup, ["sideBrush"])
  assert.equal(sideBrush.tech, "bhSideBrush")
  assert.ok(sideBrush.conditional && !sideBrush.priority)
  assert.ok(simulateReturn(ball, sideBrush, "opponent", matchup)?.valid)
  const groupsWithoutPush = receiveGroups.filter(([id]) => id !== "push").map(([id]) => id)
  assert.ok(!optionsFor(ball, matchup, groupsWithoutPush).some(option => option.tech.endsWith("PushControl")))
  assert.deepEqual(optionsFor(ball, matchup, ["none"]), [])
})
test("the floor projection continues beyond the edge, preserving a real on-table second bounce", () => {
  const long = simulateServe(serveShot("plain","under","fh-long"),"me",hands)
  const outside = secondLanding(long)
  assert.equal(outside.floor,true)
  assert.ok(Math.abs(outside.point[1]) > 1.37)
  assert.ok(Math.abs(outside.point[2] + .74) < 1e-7)
  const short = simulateServe(serveShot("plain","under","mid-short"),"me",hands)
  assert.equal(secondLanding(short).floor,false)
  assert.deepEqual(secondLanding(short).point,short.follow.hit.p)
})
test("a slow high neutral ball can be punched on the backhand, a low one cannot", () => {
  const ball = { valid:true, short:false, top:42, side:0, pace:3, lane:"bh", apex:{height:.28} }
  assert.equal(spinDescription(ball),"弱上旋")
  assert.ok(assessStroke(ball,"bhPunch").allowed)
  assert.ok(!assessStroke({...ball,apex:{height:.12}},"bhPunch").allowed)
  assert.ok(!assessStroke(ball,"bhSideCut").allowed)
})
test("portable routines round trip placement, hands, category and optional notes, dropping identity", () => {
  const original = { ...hands, title:"反手起板", status:"using", mode:"serve", category:"周五球友", note:"个人笔记",
    owner:"private", id:"server-id", revision:5, steps:[serve,{tech:"bhPushControl",zone:"bh-long",point:{lateral:-.7,depth:.85}},{tech:"bhHighUnder",zone:"fh-long"}] }
  const parsed = importRoutine(exportRoutine(original,true))
  assert.deepEqual(parsed.steps, original.steps)
  assert.equal(parsed.category,original.category)
  assert.equal(parsed.note,original.note)
  assert.equal(parsed.myHand,"left")
  assert.equal(importRoutine(exportRoutine(original)).note,"")
  assert.ok(!("owner" in parsed || "id" in parsed || "revision" in parsed))
  const data = JSON.parse(exportRoutine(original))
  assert.throws(() => importRoutine(JSON.stringify({...data,version:99})))
  data.routine.steps[1].tech="unknown"
  assert.throws(() => importRoutine(JSON.stringify(data)))
  assert.throws(() => importRoutine("{"))
})

test("a library backup preserves both modes, notes and rubber settings and validates the whole file", () => {
  const legacy = { ...hands, title:"发球套路", status:"using", mode:"serve", category:"球友", note:"个人训练记录",
    owner:"private", id:"server-id", revision:5,
    steps:[serve, {tech:"bhPushControl",zone:"bh-long"}, {tech:"bhHighUnder",zone:"fh-long"}] }
  const current = { ...legacy, title:"接发套路", status:"practice", mode:"receive",
    steps:[{...serve, rubbers:{me:{bh:"longOx"}}}, {tech:"bhKnock",zone:"bh-long",point:{lateral:-.7,depth:.85}},
      {tech:"bhHighUnder",zone:"fh-long"}, {tech:"fhBlock",zone:"fh-long"}] }
  const json = exportRoutineLibrary([legacy, current])
  assert.deepEqual(importRoutineLibrary("\uFEFF" + json), [legacy,current].map(item => importRoutine(exportRoutine(item,true))))
  const single = exportRoutine(legacy, true)
  assert.deepEqual(inspectRoutineImport(single), { kind: "single", item: importRoutine(single) })
  const largeBackup = exportRoutineLibrary(Array(50).fill(current))
  assert.ok(largeBackup.length > 32_768)
  assert.equal(importRoutineLibrary(largeBackup).length, 50)
  assert.deepEqual(inspectRoutineImport("\uFEFF" + largeBackup), { kind: "backup", count: 50 })
  assert.deepEqual(inspectRoutineImport(exportRoutineLibrary([])), { kind: "backup", count: 0 })
  assert.throws(() => inspectRoutineImport(single + " ".repeat(32_768)), /32 KB/)
  assert.throws(() => inspectRoutineImport("{}"), /请选择单条套路/)
  const invalid = JSON.parse(json)
  invalid.routines[1].steps.pop()
  assert.throws(() => importRoutineLibrary(JSON.stringify(invalid)), /第 2 条/)
  assert.throws(() => inspectRoutineImport(JSON.stringify(invalid)), /第 2 条/)
  assert.throws(() => importRoutineLibrary(exportRoutine(legacy)), /导出全部/)
})

test("stance depth moves the contact origin on either end and survives sharing", () => {
  const { distance, ...legacy } = serve
  const old = [legacy, {tech:"bhPushControl",zone:"bh-long"}, {tech:"bhHighUnder",zone:"mid-long"}]
  assert.equal(validateSteps("serve",old)[0].distance, SERVE_DISTANCE.default)
  assert.equal(openingKey("serve",hands,legacy), openingKey("serve",hands,serve))
  for (const actor of ["me","opponent"]) {
    const near = simulateServe({...serve,distance:25}, actor, hands)
    const far = simulateServe({...serve,distance:45}, actor, hands)
    assert.ok(near.valid && far.valid)
    assert.ok(Math.abs(Math.abs(serveOrigin({...serve,distance:45},actor,hands)[1]) - COURT.halfLength - .25) < 1e-10)
    assert.ok(Math.abs(Math.abs(near.points[0].p[1]-far.points[0].p[1])-.20) < 1e-10)
    assert.notDeepEqual(near.contact.v,far.contact.v)
  }
  const item = { ...hands, title:"中近台", status:"practice", mode:"serve", steps:[{...serve,distance:37},...old.slice(1)] }
  assert.equal(importRoutine(exportRoutine(item)).steps[0].distance,37)
  assert.notEqual(openingKey("serve",hands,legacy),openingKey("serve",hands,item.steps[0]))
  for (const bad of [24,46,null,"30",30.5]) assert.equal(validateSteps("serve",[{...serve,distance:bad},...old.slice(1)]),null)
})

test("height at the hitting window separates low float, high light backspin and low heavy backspin", () => {
  const h = {myHand:"right",hand:"right"}
  for (const [family,spin,point] of [["plain","dead",{depth:.4,lateral:.47}],["hook","side",{depth:.2,lateral:.8}]]) {
    const low = simulateServe(serveShot(family,spin,"fh-short","heavy",-1,point), "me",h)
    assert.ok(low.short && contactFor(low,"fhFlip").p[2] < COURT.net)
    assert.equal(optionsFor(low,h)[0].tech,"fhTouch")
    assert.ok(assessStroke(low,"fhFlip").conditional)
  }
  const light = simulateServe(serveShot("plain","under","fh-short","light",-1,{ depth: .15, lateral: .47 }), "me",h)
  const heavy = simulateServe(serveShot("plain","under","fh-short","heavy"), "me",h)
  assert.ok(light.short && contactFor(light,"fhFlip").p[2] > COURT.net)
  assert.equal(optionsFor(light,h)[0].tech,"fhFlip")
  assert.equal(optionsFor(heavy,h)[0].tech,"fhTouch")
  assert.ok(optionsFor(heavy,h).find(o=>o.tech==="fhFlip")?.conditional)
})

test("both deep backhand returns precede the short touch for a typical forehand-short hook serve", () => {
  for (const myHand of ["right","left"]) for (const hand of ["right","left"]) {
    const matchup = { myHand, hand }
    for (const actor of ["me","opponent"]) {
      const ball = simulateServe(serveShot("hook","sideUnder","fh-short"), actor, matchup)
      const choices = optionsFor(ball,matchup)
      assert.deepEqual(choices.slice(0,3).map(o => [o.tech,o.zone]), [
        ["fhPushControl","bh-long"], ["fhPush","bh-long"], ["fhTouch","mid-short"],
      ])
      for (const choice of choices.slice(0,2)) {
        const reply = simulateReturn(ball,choice,ball.receiver,matchup)
        assert.ok(reply.valid && !reply.short && reply.top < -10)
        assert.equal(reply.zone,"bh-long")
        assert.match(optionsFor(reply,matchup)[0].tech,/Under|^pivot/)
      }
      if (actor === "me") assert.equal(optionsFor(ball,matchup,["touch"])[0].tech,"fhTouch")
    }
  }
})

test("a precise short forehand landing does not promote a strongly sidespinning hook serve to a flick opportunity", () => {
  const hands = { myHand: "right", hand: "right" }
  const ball = simulateServe(serveShot("hook", "sideUnder", "fh-short", "medium", -1, { lateral: .64, depth: .18 }), "me", hands)
  const choices = optionsFor(ball, hands)
  assert.deepEqual(choices.slice(0, 2).map(o => [o.tech, o.zone]), [["fhPushControl", "bh-long"], ["fhPush", "bh-long"]])
  assert.ok(choices.some(o => o.tech === "fhFlip"))
})

test("strong lateral spin rules out the weak-spin punch and slow soft topspin needs active power", () => {
  const high = { valid:true, short:false, lane:"bh", pace:3.2, top:40, apex:{height:.26} }
  for (const side of [-240, 240]) {
    const ball = { ...high, side }
    assert.equal(assessStroke(ball, "bhPunch").allowed, false)
    assert.equal(optionsFor(ball, hands)[0].tech, "bhLoopTop")
  }
  assert.ok(assessStroke({ ...high, top:92, side:5 }, "bhBlock").conditional)
})

test("an opponent preference cannot turn a conditional reach into a priority", () => {
  const ball = simulateServe(serveShot("hook", "sideUnder", "fh-short"), "me", hands)
  const choices = optionsFor(ball, hands, ["banana"])
  assert.ok(choices.length && choices.every(o => o.conditional && !o.priority))
  assert.ok(optionsFor(ball, hands)[0].priority)
})

test("pushing a short hook sidespin-topspin serve can reach the backhand endline on all matchups", () => {
  for (const myHand of ["left", "right"]) for (const hand of ["left", "right"]) {
    const h = {myHand, hand}
    for (const actor of ["me", "opponent"]) {
      const serve = simulateServe(serveShot("hook","sideTop","fh-short"), actor, h)
      const [first] = optionsFor(serve,h)
      assert.equal(first.tech,"fhFlatPush")
      assert.equal(first.zone,"bh-long")
      const result = simulateReturn(serve,first,serve.receiver,h)
      assert.ok(result.valid && !result.short && Math.abs(result.landing[1]) > 1.15)
      assert.notEqual(verticalSpin(result),"under")
      assert.ok(optionsFor(result,h).length)
    }
  }
})

test("flat pushes, active backhand rip, counter-rip and side brush have separate incoming conditions", () => {
  const soft = {valid:true, short:false, lane:"bh", pace:4, top:68, side:30}
  for (const tech of ["bhFlatPush","bhRip"]) {
    assert.ok(assessStroke(soft,tech).allowed)
    assert.ok(!assessStroke({...soft,top:-100},tech).allowed)
    assert.ok(!assessStroke({...soft,top:240,pace:7},tech).allowed)
  }
  assert.ok(!assessStroke({...soft,lane:"fh"},"fhFlatPush").allowed)
  assert.ok(!assessStroke({...soft,short:true},"bhRip").allowed)
  assert.ok(!assessStroke(soft,"bhCounter").allowed)
  assert.ok(assessStroke({...soft,top:240,pace:7},"bhCounter").allowed)
  const incoming=simulateServe(serveShot("plain","under","bh-short"),"me",hands)
  const sideBrush = assessStroke(incoming, "bhSideBrush", hands)
  assert.ok(sideBrush.allowed && sideBrush.conditional)
  assert.deepEqual(optionsFor(incoming, hands, ["sideBrush"]).map(o => o.tech), ["bhSideBrush"])
  assert.ok(!optionsFor(incoming,hands).some(o=>o.tech==="bhSideBrush"))
})
