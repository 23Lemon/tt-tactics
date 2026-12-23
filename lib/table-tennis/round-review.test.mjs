import test from "node:test"
import assert from "node:assert/strict"
import { MAX_ROUTINE_TITLE_LENGTH, serveShot } from "./catalog.mjs"
import { routineCardTitle } from "./routine-card.mjs"
import { changeRoundLastReply, changeRoundSummary, lastOpponentReplyIndex, latestRatedRally, openingObservations, readReviewEntry, reviewCountTarget, reviewOptions, reviewShotLabel, summarizeReviews, validateRoundReview } from "./round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary, inspectRoutineImport } from "./sharing.mjs"

const receive = { kind: "receive", tech: "fhPushControl", zone: "bh-long" }
const response = { kind: "response", tech: "fhHighUnder", zone: "bh-long" }
const round = (entries, index = 1) => ({ id: `00000000-0000-4000-8000-00000000000${index}`, recordedAt: 1_799_000_000_000 + index, entries })

test("actual stroke and landing determine second-ball counts, even after a backup round trip", () => {
  const hands = { hand: "right", myHand: "right" }
  const plan = [serveShot("hook", "sideUnder", "fh-short"),
    { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: response.zone }]
  const item = { ...hands, mode: "serve", title: "Test", status: "practice", steps: plan }
  const actual = { tech: "fhTouch", label: "My short touch", point: { lateral: 0, depth: .2 } }
  const target = reviewCountTarget(item.mode, 1, plan[1], actual)
  assert.deepEqual(target, { kind: "receive", board: 2, tech: "fhTouch", zone: "mid-short" })
  assert.equal(reviewCountTarget(item.mode, 1, plan[1], { label: actual.label }), null)
  const snapshot = { mode: item.mode, ...hands, plan, route: 0 }
  const reviews = [
    { ...round([{ ...target, count: 3 }]), rally: { ...snapshot, shots: [null, actual] } },
    { ...round([{ ...receive, board: 2, count: 7 }], 2), rally: { ...snapshot, shots: [null, { label: "正手摆短" }] } },
  ]
  const records = [{ ...item, reviews }]
  const [restored] = importRoutineLibrary(exportRoutineLibrary(records))
  assert.deepEqual(restored.reviews[0].rally.shots[1], actual)
  const withDuplicate = [...records, restored]
  assert.deepEqual([...openingObservations(withDuplicate, item.mode, hands, plan[0]).counts], [["fhTouch:mid-short", 3]])
  assert.equal(openingObservations(withDuplicate, item.mode, hands, plan[0]).total, 3)
  assert.equal(openingObservations(withDuplicate, item.mode, { ...hands, hand: "left" }, plan[0]), null)
})

test("each item can stand alone and only valid integer counts are accepted", () => {
  assert.deepEqual(validateRoundReview(round([{ ...receive, rating: "偶尔" }])), round([{ ...receive, rating: "偶尔" }]))
  assert.deepEqual(readReviewEntry({ ...response, attempts: 5, successes: 0 }), { ...response, attempts: 5, successes: 0 })
  assert.equal(readReviewEntry({ ...response, attempts: 5, successes: 6 }), null)
  assert.equal(readReviewEntry({ ...response, rating: "常见" }), null)
  assert.equal(readReviewEntry({ ...receive, count: 1.5 }), null)
  assert.equal(readReviewEntry({ ...receive, count: 0 }), null)
  assert.equal(validateRoundReview(round([])), null)
  assert.equal(validateRoundReview(round([{ ...receive, count: 2 }, { ...receive, rating: "偶尔" }])), null)
})

test("totals combine numeric entries by actor, technique and zone, excluding ratings", () => {
  const elsewhere = { ...response, zone: "mid-long" }
  const totals = summarizeReviews([
    round([{ ...receive, count: 3 }, { ...response, attempts: 2, successes: 1 }]),
    round([{ ...receive, count: 4 }, { ...response, attempts: 8, successes: 8 }, { ...elsewhere, attempts: 2, successes: 0 }], 2),
    round([{ ...receive, rating: "常见" }, { ...response, rating: "低" }], 3),
  ])
  assert.deepEqual(totals.map(x => [x.kind, x.zone, x.count, x.successes, x.attempts]), [
    ["receive", "bh-long", 7, 0, 0], ["response", "bh-long", 0, 9, 10], ["response", "mid-long", 0, 0, 2],
  ])
  assert.equal(totals[1].successes / totals[1].attempts, .9)
})

test("options reuse all saved routes, and only the full backup carries the review history", () => {
  const steps = [
    { ...serveShot("hook", "sideUnder", "fh-short"), alternatives: [[
      { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: "mid-long" },
    ]] },
    { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: response.zone },
  ]
  const routine = { title: "勾手", mode: "serve", hand: "right", myHand: "right", status: "practice", note: "", category: "", steps }
  assert.deepEqual(reviewOptions(routine), [receive, response, { ...response, zone: "mid-long" }])
  assert.match(reviewShotLabel(receive), /我方反手长/)
  assert.match(reviewShotLabel(response), /对手反手长/)
  const reviewed = { ...routine, reviews: [round([{ ...receive, count: 3 }])] }
  assert.equal(JSON.parse(exportRoutine(reviewed, true)).routine.reviews, undefined)
  const backup = exportRoutineLibrary([routine, reviewed])
  assert.equal(JSON.parse(backup).version, 3)
  assert.deepEqual(importRoutineLibrary(backup), [routine, reviewed])
  assert.deepEqual(importRoutineLibrary(exportRoutineLibrary([routine])), [routine])
  assert.deepEqual(reviewOptions({ mode: "receive", steps: [steps[0], { tech: response.tech, zone: response.zone },
    { tech: receive.tech, zone: receive.zone }, { tech: response.tech, zone: "mid-long" }].map(({ alternatives, ...shot }) => shot) }),
  [response, receive, { ...response, zone: "mid-long" }])
})

test("实战小结可独立保存，真实计数、留空板次和手别经整库备份往返", () => {
  const written = { ...round([]), summary: "第三板没劈长。\n下次留意第二跳。" }
  const played = { ...round([{ ...response, attempts: 1, successes: 0 }], 2), games: 3, opportunityGames: 1,
    rally: { mode:"serve", myHand:"left", hand:"right", route:0, shots:[null,
      {label:"搓回",point:{lateral:-.2,depth:.7}}, {point:{lateral:-.5,depth:.35}}, null, {label:"侧身反拉"}] } }
  const routine = { title:"练习", mode:"serve", hand:"right", myHand:"left", status:"practice", category:"", note:"套路提示",
    steps:[serveShot("hook","sideUnder","fh-short"), {tech:receive.tech,zone:receive.zone}, {tech:response.tech,zone:response.zone}],
    reviews:[written, played] }
  assert.deepEqual(validateRoundReview({ ...written, summary:" "+written.summary+" " }), written)
  assert.equal(validateRoundReview({ ...written, summary:" " }), null)
  assert.equal(validateRoundReview({ ...written, summary:"字".repeat(1001) }), null)
  assert.equal(validateRoundReview({ ...played, opportunityGames:4 }), null)
  assert.equal(validateRoundReview({ ...played, opportunityGames:0 }), null)
  assert.equal(validateRoundReview({ ...played, rally:{ ...played.rally, shots:[{ point:{lateral:4, depth:.2} }] } }),null)
  assert.deepEqual(summarizeReviews([written,played]), summarizeReviews([played]))
  const raw=exportRoutineLibrary([routine])
  assert.equal(JSON.parse(raw).version,4)
  assert.deepEqual(importRoutineLibrary(raw),[routine])
  assert.deepEqual(inspectRoutineImport(raw),{kind:"backup",count:1})
  assert.ok(!exportRoutine(routine,true).includes(written.summary.split("\n")[0]))
})

test("补写旧记录、重试和并发修改均保留原有次数与其他回合", () => {
  const before=round([{...response,attempts:3,successes:1}])
  const other={ ...round([],2),summary:"第二次练习" }
  const changed=changeRoundSummary([before,other],before.id,"","第三板击球太晚")
  assert.deepEqual(changed,[{...before,summary:"第三板击球太晚"},other])
  assert.equal(changeRoundSummary(changed,before.id,"","第三板击球太晚"),changed)
  assert.throws(()=>changeRoundSummary(changed,before.id,"","另一处的修改"), /更新/)
  assert.throws(()=>changeRoundSummary(changed,other.id,other.summary,""), /保留/)
  assert.deepEqual(changeRoundSummary(changed,before.id,"第三板击球太晚",""),[before,other])
})


const receivePlan = [
  serveShot("pendulum", "sideUnder", "fh-short"),
  { tech: "fhTouch", zone: "fh-short" },
  { tech: "fhFlip", zone: "bh-long" },
  { tech: "bhBlock", zone: "mid-long" },
]

test("末板回球率补录只改指定记录，保留原始计划、小结和其他板次", () => {
  assert.equal(lastOpponentReplyIndex("receive", 4), 4)
  assert.equal(lastOpponentReplyIndex("serve", 4), 3)
  assert.equal(lastOpponentReplyIndex("receive", 1), null)
  assert.equal(lastOpponentReplyIndex("receive", 64), null)
  const rally = { mode:"receive", hand:"right", myHand:"left", plan:receivePlan, route:0,
    shots:[null, {estimatedRate:55}, {label:"回球"}, {estimatedRate:60}] }
  const recorded = { ...round([]), summary:"保留小结", games:3, opportunityGames:1, rally }
  const other = { ...round([],2), summary:"另一条" }
  const original = [recorded,other]
  const changed = changeRoundLastReply(original, recorded.id, 4, undefined, 0)
  assert.equal(changed[1], other)
  assert.deepEqual(changed[0], { ...recorded, rally: { ...rally, shots:[...rally.shots,{estimatedRate:0}] } })
  assert.equal(changeRoundLastReply(changed, recorded.id, 4, undefined, 0), changed)
  assert.throws(() => changeRoundLastReply(changed, recorded.id, 4, undefined, 80), /另一处更新/)
  assert.throws(() => changeRoundLastReply(changed, recorded.id, 3, 60, 80), /末板已变化/)
  assert.throws(() => changeRoundLastReply(changed, recorded.id, 4, 0, 101), /0 到 100/)
  const withNewSummary = changeRoundSummary(changed, recorded.id, "保留小结", "改了小结")
  const cleared = changeRoundLastReply(withNewSummary, recorded.id, 4, 0, undefined)
  assert.deepEqual(cleared[0], { ...recorded, summary:"改了小结" })

  const withOnlyReply = { ...recorded, rally:{ ...rally, shots:[null,null,null,null,{estimatedRate:30}] } }
  assert.throws(() => changeRoundLastReply([withOnlyReply], recorded.id, 4, 30, undefined), /保留/)
})

test("估计按板次留空或存入 0–100，两端和追加的第五板均能独立保存", () => {
  const rally = {
    mode: "receive", myHand: "left", hand: "right", route: 0, plan: receivePlan,
    shots: [null, { estimatedRate: 0 }, {}, { estimatedRate: 50 }, { label: "侧身反拉", estimatedRate: 100 }, null],
  }
  const record = validateRoundReview({ ...round([]), rally })
  assert.deepEqual(record.rally.shots, [null, { estimatedRate: 0 }, null, { estimatedRate: 50 }, { label: "侧身反拉", estimatedRate: 100 }])
  assert.deepEqual(record.rally.plan, receivePlan)
  assert.deepEqual(summarizeReviews([record]), [])
  assert.equal(validateRoundReview({ ...round([]), rally: { ...rally, shots: [{}] } }), null)
  for (const estimatedRate of [-1, 101, .5, "0", null, false, Infinity]) {
    assert.equal(validateRoundReview({ ...round([]), rally: { ...rally, shots: [{ estimatedRate }] } }), null)
  }
  for (const plan of [null, [], [{ ...receivePlan[0], alternatives: [] }, ...receivePlan.slice(1)]]) {
    assert.equal(validateRoundReview({ ...round([]), rally: { ...rally, plan } }), null)
  }
})

test("逐板估计备份按需使用 v5，单条分享保密，补写小结不改变估计或真实次数", () => {
  const counts = [{ ...response, attempts: 3, successes: 1 }]
  const rally = { mode: "receive", myHand: "left", hand: "right", route: 0, plan: receivePlan,
    shots: [null, { estimatedRate: 80 }] }
  const review = { ...round(counts), games: 3, rally }
  const routine = { title: "四板", mode: "receive", myHand: "left", hand: "right", status: "using",
    category: "", note: "套路笔记", steps: receivePlan, reviews: [review] }
  const json = exportRoutineLibrary([routine])
  assert.equal(JSON.parse(json).version, 5)
  assert.deepEqual(inspectRoutineImport(json), { kind: "backup", count: 1 })
  const [restored] = importRoutineLibrary(json)
  assert.deepEqual(restored, routine)
  for (const includeNote of [true, false]) assert.equal(JSON.parse(exportRoutine(restored, includeNote)).routine.reviews, undefined)
  const updated = changeRoundSummary(restored.reviews, review.id, "", "下次再试")
  assert.deepEqual(updated[0].rally, rally)
  assert.deepEqual(summarizeReviews(updated), summarizeReviews([round(counts)]))
  const oldRally = { mode: "receive", myHand: "left", hand: "right", route: 0, shots: [{point:{lateral:.2, depth:.7}}] }
  const oldJson = exportRoutineLibrary([{ ...routine, reviews: [{...round([]), rally:oldRally}] }])
  assert.equal(JSON.parse(oldJson).version, 4)
  assert.deepEqual(importRoutineLibrary(oldJson)[0].reviews[0].rally, oldRally)
})

test("套路回看只取匹配当前线路的最近一次估计，旧计划和其他线路的值不会串过来", () => {
  const plan = [serveShot("hook", "sideUnder", "fh-short"), {tech:"fhPush",zone:"bh-long"}, {tech:"bhPush",zone:"bh-long"}]
  const changed = [plan[0], plan[1], { ...plan[2], point: {lateral:-.61,depth:.8} }]
  const rally = { mode:"serve", myHand:"left", hand:"right", route:1, plan, shots:[{estimatedRate:88}] }
  const current = {...round([],2),rally:{ ...rally,shots:[null,{estimatedRate:0}] }}
  const item = {mode:"serve",myHand:"left",hand:"right",reviews:[
    current, {...round([],5),rally:{ ...rally,plan:changed }}, {...round([],8),rally:{ ...rally,route:0 }},
    {...round([],6),rally:{ ...rally,myHand:"right" }}, {...round([],3),rally:{ ...rally,shots:[{label:"已记手法"}] }},
    {...round([],4),rally:{ ...rally,shots:[null,null,null,{estimatedRate:65}] }}, {...round([]),rally},
  ]}
  assert.equal(latestRatedRally(item,1,plan),current.rally)
  assert.deepEqual(latestRatedRally(item,1,plan).shots,[null,{estimatedRate:0}])
  assert.equal(latestRatedRally(item,1,[plan[0],{...plan[1],tech:"fhTouch"},plan[2]]),null)
  assert.equal(latestRatedRally({...item,reviews:[{...round([]),rally:{ ...rally,plan:undefined }}]},1,plan),null)
})

test("相同手法和落点在不同板次分别保存，累计统计仍合并次数", () => {
  const second = { ...response, board: 2, attempts: 10, successes: 6 }
  const fourth = { ...response, board: 4, attempts: 3, successes: 2 }
  const review = round([second, fourth])
  assert.deepEqual(validateRoundReview(review), review)
  assert.equal(validateRoundReview(round([second, { ...fourth, board: 2 }])), null)
  assert.equal(readReviewEntry({ ...second, board: 0 }), null)
  assert.deepEqual(summarizeReviews([review]), [
    { kind: response.kind, tech: response.tech, zone: response.zone, count: 0, attempts: 13, successes: 8 },
  ])
  const routine = { title: "四板", mode: "receive", myHand: "right", hand: "right", status: "using",
    category: "", note: "", steps: receivePlan, reviews: [review] }
  const rated = { ...routine, reviews: [{ ...round([], 2), rally: {
    mode: "receive", myHand: "right", hand: "right", route: 0, plan: receivePlan, shots: [{ estimatedRate: 50 }],
  } }] }
  const backup = exportRoutineLibrary([rated, routine])
  assert.equal(JSON.parse(backup).version, 6)
  assert.deepEqual(importRoutineLibrary(backup), [rated, routine])
})

test("删除前一条线路后，保留线路的评分按同一球路恢复", () => {
  const serve = serveShot("hook", "sideUnder", "fh-short")
  const previous = [{ tech: "fhTouch", zone: "fh-short" }, { tech: "bhPush", zone: "bh-long" }]
  const remaining = [{ tech: "fhPush", zone: "bh-long" }, { tech: "bhHighUnder", zone: "fh-long" }]
  const plan = [serve, ...remaining]
  const rally = { mode: "serve", myHand: "right", hand: "right", route: 1, plan, shots: [null, { estimatedRate: 80 }] }
  const item = { mode: "serve", myHand: "right", hand: "right", steps: [{ ...serve, alternatives: [remaining] }, ...previous],
    reviews: [{ ...round([]), rally }] }
  assert.equal(latestRatedRally(item, 1, plan), rally)
  assert.equal(latestRatedRally({ ...item, steps: plan }, 0, plan), rally)
  const repeat = { ...item, steps: [{ ...serve, alternatives: [remaining] }, ...remaining] }
  assert.equal(latestRatedRally(repeat, 0, plan), null)
  assert.equal(latestRatedRally(repeat, 1, plan), rally)
})

test("libraryVersion 准确区分旧版 v1–v6 与新版 v7（含 serve 第 4 板计数及计划外续板）", () => {
  const servePlan = [
    serveShot("hook", "sideUnder", "fh-short"),
    { tech: "fhPushControl", zone: "bh-long" },
    { tech: "fhHighUnder", zone: "bh-long" },
  ]
  const baseServe = {
    title: "发球三板",
    mode: "serve",
    myHand: "right",
    hand: "right",
    status: "using",
    category: "",
    note: "",
    steps: servePlan,
  }
  const baseReceive = { ...baseServe, title: "接发四板", mode: "receive", steps: receivePlan }

  // v1: single-route standard length, no reviews
  assert.equal(JSON.parse(exportRoutineLibrary([baseServe])).version, 1)

  // v5: standard plan + post-final-board opponent reply rate only (NOT unplanned continuation)
  const servePostReplyOnly = {
    ...baseServe,
    reviews: [{
      ...round([]),
      rally: { mode: "serve", myHand: "right", hand: "right", route: 0, plan: servePlan, shots: [null, null, { estimatedRate: 70 }, { estimatedRate: 35 }] },
    }],
  }
  const receivePostReplyOnly = {
    ...baseReceive,
    reviews: [{
      ...round([]),
      rally: { mode: "receive", myHand: "right", hand: "right", route: 0, plan: receivePlan, shots: [null, { estimatedRate: 60 }, null, { estimatedRate: 75 }, { estimatedRate: 25 }] },
    }],
  }
  assert.equal(JSON.parse(exportRoutineLibrary([servePostReplyOnly, receivePostReplyOnly])).version, 5)

  // v6: exact board counts strictly within standard boards (serve <= 3, receive <= 4)
  const serveV6 = {
    ...baseServe,
    reviews: [round([{ kind: "response", tech: "fhHighUnder", zone: "bh-long", board: 3, attempts: 4, successes: 3 }])],
  }
  const receiveV6 = {
    ...baseReceive,
    reviews: [round([{ kind: "response", tech: "bhBlock", zone: "mid-long", board: 4, attempts: 4, successes: 2 }])],
  }
  assert.equal(JSON.parse(exportRoutineLibrary([serveV6, receiveV6])).version, 6)

  // v7 case 1: serve mode 4th-board count (board: 4 > defaultStepCount("serve") = 3)
  const serveBoard4Count = {
    ...baseServe,
    reviews: [round([{ kind: "receive", tech: "bhBlock", zone: "mid-long", board: 4, count: 2 }])],
  }
  const rawServeB4 = exportRoutineLibrary([serveBoard4Count])
  assert.equal(JSON.parse(rawServeB4).version, 7)
  assert.deepEqual(importRoutineLibrary(rawServeB4), [serveBoard4Count])

  // v7 case 2: unplanned continuation board in serve mode (4th board structural shot or 5th board rate)
  const serveUnplannedShot = {
    ...baseServe,
    reviews: [{
      ...round([]),
      rally: {
        mode: "serve", myHand: "right", hand: "right", route: 0, plan: servePlan,
        shots: [null, null, null, { tech: "bhBlock", point: { lateral: 0.1, depth: 0.8 } }],
      },
    }],
  }
  assert.equal(JSON.parse(exportRoutineLibrary([serveUnplannedShot])).version, 7)

  const serveUnplannedBoard5Rate = {
    ...baseServe,
    reviews: [{
      ...round([]),
      rally: {
        mode: "serve", myHand: "right", hand: "right", route: 0, plan: servePlan,
        shots: [null, null, { estimatedRate: 70 }, { estimatedRate: 40 }, { estimatedRate: 80 }],
      },
    }],
  }
  assert.equal(JSON.parse(exportRoutineLibrary([serveUnplannedBoard5Rate])).version, 7)

  // v7 case 3: unplanned continuation board in receive mode (5th board structural shot)
  const receiveUnplannedShot = {
    ...baseReceive,
    reviews: [{
      ...round([]),
      rally: {
        mode: "receive", myHand: "right", hand: "right", route: 0, plan: receivePlan,
        shots: [null, null, null, null, { label: "对手反拉", bounce: "end" }],
      },
    }],
  }
  const rawReceiveUnplanned = exportRoutineLibrary([receiveUnplannedShot])
  assert.equal(JSON.parse(rawReceiveUnplanned).version, 7)
  assert.deepEqual(importRoutineLibrary(rawReceiveUnplanned), [receiveUnplannedShot])
})

test("套路标题先 trim 后按 60 字限长校验，单条分享、整库备份与卡片标题行为一致", () => {
  const exact60 = "甲".repeat(MAX_ROUTINE_TITLE_LENGTH)
  const padded60 = `   ${exact60}  \n`
  const steps = [
    serveShot("hook", "sideUnder", "fh-short"),
    { tech: "fhPushControl", zone: "bh-long" },
    { tech: "fhHighUnder", zone: "bh-long" },
  ]
  const item = { title: padded60, mode: "serve", myHand: "right", hand: "right", status: "practice", category: "", note: "", steps }

  const singleJson = exportRoutine(item)
  const importedSingle = importRoutine(singleJson)
  assert.equal(importedSingle.title, exact60)

  const libJson = exportRoutineLibrary([item])
  const [importedLib] = importRoutineLibrary(libJson)
  assert.equal(importedLib.title, exact60)
  assert.equal(routineCardTitle("serve", steps[0], padded60), exact60)

  // Raw JSON with padded 60-char title also imports cleanly
  const rawPaddedSingle = JSON.stringify({ ...JSON.parse(singleJson), routine: { ...JSON.parse(singleJson).routine, title: padded60 } })
  assert.equal(importRoutine(rawPaddedSingle).title, exact60)

  // 61 trimmed chars and whitespace-only titles are rejected consistently
  const tooLong = ` ${"甲".repeat(MAX_ROUTINE_TITLE_LENGTH + 1)} `
  assert.throws(() => exportRoutine({ ...item, title: tooLong }), /套路名称/)
  assert.throws(() => exportRoutine({ ...item, title: "   \t  " }), /套路名称/)
  assert.throws(() => exportRoutineLibrary([{ ...item, title: tooLong }]), /套路名称/)
})
