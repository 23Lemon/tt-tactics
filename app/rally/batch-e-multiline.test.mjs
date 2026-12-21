import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_SERVE_ROUTES,
  routineRoutes,
  validateSteps,
} from '../../lib/table-tennis/catalog.mjs'
import {
  exportRoutine,
  exportRoutineLibrary,
  importRoutine,
  importRoutineLibrary,
} from '../../lib/table-tennis/sharing.mjs'
import {
  latestRatedRally,
  matchReviewRouteIndex,
  reviewMatchesRoute,
  validateRoundReview,
} from '../../lib/table-tennis/round-review.mjs'
import {
  addIncomingBranch,
  addResponseRoute,
  appendStep,
  buildRoutineSteps,
  chooseStroke,
  createDraft,
  describeCurrentRoute,
  fromRoutine,
  getStatus,
  getSuggestions,
  groupRoutineRoutes,
  removeRouteAt,
  reorderRouteInGroup,
  reorderRoutineSteps,
  routeCountSummary,
  routeTails,
  suggestRoutineTitle,
  switchRoute,
  toRoutinePayload,
  updateServe,
} from './rally-domain.mjs'

function baseServeDraft(serve = { family: 'hook', spin: 'sideUnder', zone: 'mid-short' }) {
  return updateServe(createDraft('serve'), serve)
}

function buildServeComplexRoutine() {
  // Build 3 distinct opponent receives with 4, 2, 1 response plans respectively = 7 total plans.
  let draft = baseServeDraft()
  const recOpts = getSuggestions(draft, 1)
  assert.ok(recOpts.length >= 3, `need >= 3 receive options, got ${recOpts.length}`)

  // Pick 3 receives that each have enough 3rd-board response options (at least 4, 2, 1)
  const receivePlans = []
  for (const rec of recOpts) {
    const probe = chooseStroke(draft, 1, rec)
    const thirds = getSuggestions(probe, 2)
    if (thirds.length >= 1) receivePlans.push({ rec, thirds })
  }
  receivePlans.sort((a, b) => b.thirds.length - a.thirds.length)
  assert.ok(receivePlans.length >= 3, 'need 3 distinct opponent receives')
  assert.ok(receivePlans[0].thirds.length >= 4, `first receive needs >= 4 plans, got ${receivePlans[0].thirds.length}`)
  assert.ok(receivePlans[1].thirds.length >= 2, `second receive needs >= 2 plans, got ${receivePlans[1].thirds.length}`)
  assert.ok(receivePlans[2].thirds.length >= 1, `third receive needs >= 1 plan, got ${receivePlans[2].thirds.length}`)

  const targets = [
    { rec: receivePlans[0].rec, plans: receivePlans[0].thirds.slice(0, 4) },
    { rec: receivePlans[1].rec, plans: receivePlans[1].thirds.slice(0, 2) },
    { rec: receivePlans[2].rec, plans: receivePlans[2].thirds.slice(0, 1) },
  ]

  // Group 0, Plan 0
  draft = chooseStroke(draft, 1, targets[0].rec)
  draft = chooseStroke(draft, 2, targets[0].plans[0])
  // Group 0, Plans 1..3
  for (let i = 1; i < targets[0].plans.length; i++) {
    draft = addResponseRoute(draft)
    draft = chooseStroke(draft, 2, targets[0].plans[i])
  }
  // Group 1, Plan 0 & 1
  draft = addIncomingBranch(draft)
  draft = chooseStroke(draft, 1, targets[1].rec)
  draft = chooseStroke(draft, 2, targets[1].plans[0])
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, targets[1].plans[1])
  // Group 2, Plan 0
  draft = addIncomingBranch(draft)
  draft = chooseStroke(draft, 1, targets[2].rec)
  draft = chooseStroke(draft, 2, targets[2].plans[0])

  return { draft, targets }
}

test('我发球多线路：3种对手接发对应4/2/1共7种第三板方案，分组与计数准确', () => {
  const { draft, targets } = buildServeComplexRoutine()
  const steps = buildRoutineSteps(draft)
  const validated = validateSteps('serve', steps)
  assert.ok(validated, '7-route routine should validate cleanly')

  const summary = routeCountSummary(validated, 'serve')
  assert.equal(summary.receives, 3)
  assert.equal(summary.responsePlans, 7)
  assert.equal(summary.routes, 7)
  assert.equal(summary.hasFollowupBranches, false)
  assert.equal(summary.label, '对手 3 种接发，共 7 种第三板方案')

  const groups = groupRoutineRoutes({ mode: 'serve', myHand: 'right', hand: 'right', steps: validated })
  assert.equal(groups.length, 3)
  assert.deepEqual(groups.map(g => g.planCount), [4, 2, 1])
  assert.deepEqual(groups.map(g => g.routeCount), [4, 2, 1])
  assert.deepEqual(groups.map(g => g.countLabel), ['4 种方案', '2 种方案', '1 种方案'])
  assert.equal(groups[0].items[0].planShot.tech, targets[0].plans[0].tech)
  assert.equal(groups[0].items[3].planShot.tech, targets[0].plans[3].tech)
})

test('第四/五板续板变化不重复计入第三板方案数，但完整线路数如实区分', () => {
  let draft = baseServeDraft()
  const rec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, rec)
  const thirdOpts = getSuggestions(draft, 2)
  assert.ok(thirdOpts.length >= 2)
  draft = chooseStroke(draft, 2, thirdOpts[0])

  // Extend route 0 to board 4 (opponent reply) and board 5 (my continuation)
  draft = appendStep(draft)
  const oppFourthOpts = getSuggestions(draft, 3)
  assert.ok(oppFourthOpts.length >= 2, 'need >= 2 opponent 4th-board replies to branch on board 4')
  draft = chooseStroke(draft, 3, oppFourthOpts[0])

  // Add a second route that shares the exact same receive + 3rd board, but branches at board 4
  const sameThirdDraft = fromRoutine({
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    steps: [
      { ...draft.steps[0], alternatives: [[draft.steps[1], draft.steps[2], { tech: oppFourthOpts[1].tech, zone: oppFourthOpts[1].zone }]] },
      ...draft.steps.slice(1),
    ],
  })
  const steps = buildRoutineSteps(sameThirdDraft)
  const summary = routeCountSummary(steps, 'serve')
  assert.equal(summary.receives, 1)
  assert.equal(summary.responsePlans, 1, 'identical 3rd-board plan with two 4th-board continuations must count as 1 third-board plan')
  assert.equal(summary.routes, 2)
  assert.equal(summary.hasFollowupBranches, true)
  assert.match(summary.label, /我方 1 种第三板方案（含后续变化共 2 条线路）/)

  const groups = groupRoutineRoutes({ mode: 'serve', steps })
  assert.equal(groups.length, 1)
  assert.equal(groups[0].planCount, 1)
  assert.equal(groups[0].routeCount, 2)
  assert.equal(groups[0].hasFollowupBranches, true)
  assert.equal(groups[0].countLabel, '1 种第三板 · 2 条线路')
})

test('我接发模式多线路：按我方接发与对手第三板分组，统计第四板方案数', () => {
  let draft = updateServe(createDraft('receive'), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  const myRecOpts = getSuggestions(draft, 1)
  assert.ok(myRecOpts.length >= 2)
  draft = chooseStroke(draft, 1, myRecOpts[0])

  const oppThirdOpts = getSuggestions(draft, 2)
  assert.ok(oppThirdOpts.length >= 2)
  draft = chooseStroke(draft, 2, oppThirdOpts[0])

  const fourthOpts = getSuggestions(draft, 3)
  assert.ok(fourthOpts.length >= 2)
  draft = chooseStroke(draft, 3, fourthOpts[0])

  // Add second 4th-board response under same (myReceive, oppThird)
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 3, fourthOpts[1])

  // Add second opponent 3rd board under same myReceive
  draft = addIncomingBranch(draft, { myReceive: false })
  draft = chooseStroke(draft, 2, oppThirdOpts[1])
  const fourthForOpp2 = getSuggestions(draft, 3)
  assert.ok(fourthForOpp2.length >= 1)
  draft = chooseStroke(draft, 3, fourthForOpp2[0])

  const steps = buildRoutineSteps(draft)
  const validated = validateSteps('receive', steps)
  assert.ok(validated)

  const summary = routeCountSummary(validated, 'receive')
  assert.equal(summary.myReceives, 1)
  assert.equal(summary.oppThirds, 2)
  assert.equal(summary.responsePlans, 3)
  assert.equal(summary.routes, 3)
  assert.equal(summary.label, '我方 1 种接发，对手 2 种第三板，共 3 种第四板方案')

  const groups = groupRoutineRoutes({ mode: 'receive', steps: validated })
  assert.equal(groups.length, 2)
  assert.deepEqual(groups.map(g => g.planCount), [2, 1])

  // Auto-title for multi-route receive mode summarizes the whole routine, not a single 4th-board branch
  const autoTitle = suggestRoutineTitle({ mode: 'receive', myHand: 'right', hand: 'right', steps: validated })
  assert.match(autoTitle, /3种第四板/)
})

test('套路名称与当前线路解耦：自动名称概括全套路，切换线路仅更新当前线路且保护自定义名称', () => {
  const { draft } = buildServeComplexRoutine()
  const steps = buildRoutineSteps(draft)
  const autoTitle = suggestRoutineTitle({ mode: 'serve', myHand: 'right', hand: 'right', steps })
  assert.match(autoTitle, /3种接发·7种第三板/)

  // Custom user title is strictly preserved across payload creation & route switching
  const customTitle = '我的勾手抢攻总方案'
  const payload = toRoutinePayload(draft, { title: customTitle, note: '重点盯反手长', category: '勾手发球', status: 'using' })
  assert.equal(payload.title, customTitle)

  // Switching through all 7 routes updates describeCurrentRoute accurately while title stays unchanged
  let current = fromRoutine(payload, 0)
  const seenSummaries = new Set()
  for (let i = 0; i < 7; i++) {
    current = switchRoute(current, i)
    assert.equal(current.saved.title, customTitle)
    const desc = describeCurrentRoute({ mode: 'serve', myHand: 'right', hand: 'right', steps: payload.steps }, i)
    assert.ok(desc)
    assert.equal(desc.routeIndex, i)
    assert.equal(desc.totalRoutes, 7)
    seenSummaries.add(`${desc.groupTitle}|${desc.planLabel}`)
  }
  assert.equal(seenSummaries.size, 7, 'every route should have its own accurate current-route description')
})

test('用户自定义战术优先顺序：同来球独立排序、跨组互不影响、持久化恢复且不改变系统推荐顺序', () => {
  const { draft } = buildServeComplexRoutine()
  const beforeRec = getSuggestions(switchRoute(draft, 0), 2).map(o => `${o.tech}:${o.zone}`)

  // Group 0 has 4 plans at indices [0, 1, 2, 3]; Group 1 has 2 plans at [4, 5]; Group 2 has 1 plan at [6]
  const origTails = routeTails(draft).map(t => t.map(s => `${s.tech}:${s.zone}`).join('>'))

  // Move route 2 (3rd plan in group 0) up to rank 1 (index 0)
  let reordered = reorderRouteInGroup(draft, 2, 'up')
  reordered = reorderRouteInGroup(reordered, 1, 'up')
  const afterTails = routeTails(reordered).map(t => t.map(s => `${s.tech}:${s.zone}`).join('>'))

  // Group 0 order changed: [2, 0, 1, 3]
  assert.equal(afterTails[0], origTails[2])
  assert.equal(afterTails[1], origTails[0])
  assert.equal(afterTails[2], origTails[1])
  assert.equal(afterTails[3], origTails[3])
  // Group 1 & Group 2 untouched
  assert.equal(afterTails[4], origTails[4])
  assert.equal(afterTails[5], origTails[5])
  assert.equal(afterTails[6], origTails[6])

  // Reordering persists through save -> reopen
  const saved = toRoutinePayload(reordered, { title: '排序测试套路', note: '', category: '', status: 'practice' })
  const reopened = fromRoutine(saved, 0)
  const reopenedTails = routeTails(reopened).map(t => t.map(s => `${s.tech}:${s.zone}`).join('>'))
  assert.deepEqual(reopenedTails, afterTails)

  // Detail-page pure reorderRoutineSteps also works independently on Group 1 without affecting Group 0
  const group1Moved = reorderRoutineSteps(saved, 5, 'up')
  assert.ok(group1Moved)
  assert.equal(group1Moved.nextRouteIndex, 4)
  const routesAfterGroup1 = routineRoutes(group1Moved.steps).map(r => r.slice(1).map(s => `${s.tech}:${s.zone}`).join('>'))
  assert.deepEqual(routesAfterGroup1.slice(0, 4), afterTails.slice(0, 4), 'Group 0 must not change when Group 1 reorders')
  assert.equal(routesAfterGroup1[4], origTails[5])
  assert.equal(routesAfterGroup1[5], origTails[4])
  assert.equal(routesAfterGroup1[6], origTails[6])

  // System recommendation order (physics/tactics model) is completely unaffected by user priority order
  const afterRec = getSuggestions(switchRoute(reopened, 0), 2).map(o => `${o.tech}:${o.zone}`)
  assert.deepEqual(afterRec, beforeRec, 'user priority order must not alter system recommendation order')
})

test('排序与删除后，实战复盘和逐板估率关联数据仍准确对应原线路', () => {
  const { draft } = buildServeComplexRoutine()
  const saved = toRoutinePayload(draft, { title: '复盘关联测试', note: '保留笔记', category: '', status: 'using' })
  const origRoutes = routineRoutes(saved.steps)

  // Attach two round reviews: one for original route 0, one for original route 2
  const reviewForOrig0 = validateRoundReview({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    recordedAt: 1000,
    entries: [],
    summary: '原方案1实战',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 0,
      plan: origRoutes[0],
      shots: [{ estimatedRate: 92 }, { estimatedRate: 80 }, { estimatedRate: 65 }, { estimatedRate: 50 }],
    },
  })
  const reviewForOrig2 = validateRoundReview({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    recordedAt: 2000,
    entries: [],
    summary: '原方案3实战',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 2,
      plan: origRoutes[2],
      shots: [{ estimatedRate: 90 }, { estimatedRate: 85 }, { estimatedRate: 78 }, { estimatedRate: 45 }],
    },
  })
  assert.ok(reviewForOrig0 && reviewForOrig2)

  // Move original route 2 up to index 0 (so orig 2 -> slot 0, orig 0 -> slot 1, orig 1 -> slot 2)
  const step1 = reorderRoutineSteps(saved, 2, 'up')
  const step2 = reorderRoutineSteps({ ...saved, steps: step1.steps }, 1, 'up')
  const reorderedItem = { ...saved, steps: step2.steps, reviews: [reviewForOrig0, reviewForOrig2] }

  // Now slot 0 is orig2, slot 1 is orig0
  assert.equal(matchReviewRouteIndex(reorderedItem, reviewForOrig2.rally), 0)
  assert.equal(matchReviewRouteIndex(reorderedItem, reviewForOrig0.rally), 1)
  assert.equal(reviewMatchesRoute(reorderedItem, reviewForOrig2, 0), true)
  assert.equal(reviewMatchesRoute(reorderedItem, reviewForOrig0, 0), false)
  assert.equal(reviewMatchesRoute(reorderedItem, reviewForOrig0, 1), true)

  // latestRatedRally matches by route plan even after reordering
  const reorderedRoutes = routineRoutes(reorderedItem.steps)
  const ratedSlot0 = latestRatedRally(reorderedItem, 0, reorderedRoutes[0])
  const ratedSlot1 = latestRatedRally(reorderedItem, 1, reorderedRoutes[1])
  assert.equal(ratedSlot0.shots[2].estimatedRate, 78)
  assert.equal(ratedSlot1.shots[2].estimatedRate, 65)

  // Deleting slot 2 (orig 1) still keeps slot 0 (orig 2) and slot 1 (orig 0) matched accurately
  const afterDelete = removeRouteAt(fromRoutine(reorderedItem, 0), 2)
  const afterDeleteItem = { ...reorderedItem, steps: buildRoutineSteps(afterDelete) }
  assert.equal(matchReviewRouteIndex(afterDeleteItem, reviewForOrig2.rally), 0)
  assert.equal(matchReviewRouteIndex(afterDeleteItem, reviewForOrig0.rally), 1)
})

test('删除首条、中间、末条方案及整组来球方案时，其余来球与方案完整保留', () => {
  const { draft } = buildServeComplexRoutine()
  // Group 0: 4 routes [0..3], Group 1: 2 routes [4..5], Group 2: 1 route [6]
  // Delete first (0), middle (new 1), last of group 0 (new 1)
  let d = removeRouteAt(draft, 0)
  assert.equal(routeTails(d).length, 6)
  d = removeRouteAt(d, 1)
  assert.equal(routeTails(d).length, 5)
  // Delete the entire Group 2 (now at index 4)
  d = removeRouteAt(d, 4)
  assert.equal(routeTails(d).length, 4)

  const summary = routeCountSummary(buildRoutineSteps(d), 'serve')
  assert.equal(summary.receives, 2)
  assert.equal(summary.responsePlans, 4)
  const groups = groupRoutineRoutes({ mode: 'serve', steps: buildRoutineSteps(d) })
  assert.deepEqual(groups.map(g => g.planCount), [2, 2])
})

test('上限扩展至 24 条线路，超过原 8 条限制仍可校验、单条分享与整库备份往返', () => {
  assert.equal(MAX_SERVE_ROUTES, 24)
  let draft = baseServeDraft()
  const recOpts = getSuggestions(draft, 1)
  let added = 0
  for (const rec of recOpts) {
    const probe = chooseStroke(baseServeDraft(), 1, rec)
    const thirds = getSuggestions(probe, 2)
    for (const third of thirds.slice(0, 4)) {
      if (added === 0) {
        draft = chooseStroke(draft, 1, rec)
        draft = chooseStroke(draft, 2, third)
      } else if (added < 10) {
        draft = addIncomingBranch(draft)
        draft = chooseStroke(draft, 1, rec)
        draft = chooseStroke(draft, 2, third)
      } else {
        break
      }
      added++
    }
    if (added >= 10) break
  }
  assert.equal(added, 10, 'should be able to create 10 routes (> old limit of 8)')
  assert.equal(getStatus(draft).complete, true)

  const payload = toRoutinePayload(draft, { title: '十线路多方案套路', note: '测试分享与备份', category: '勾手发球', status: 'using' })
  assert.equal(routineRoutes(payload.steps).length, 10)

  // Single-routine share round-trip
  const shared = exportRoutine(payload)
  const importedSingle = importRoutine(shared)
  assert.equal(importedSingle.title, '十线路多方案套路')
  assert.equal(routineRoutes(importedSingle.steps).length, 10)
  assert.deepEqual(importedSingle.steps, payload.steps)

  // Library backup round-trip
  const backup = exportRoutineLibrary([payload])
  const importedLib = importRoutineLibrary(backup)
  assert.equal(importedLib.length, 1)
  assert.equal(importedLib[0].title, '十线路多方案套路')
  assert.deepEqual(importedLib[0].steps, payload.steps)
})
