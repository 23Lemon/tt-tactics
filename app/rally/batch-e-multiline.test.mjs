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
  resolveReviewRouteMatch,
  reviewMatchesRoute,
  summarizeReviewHistory,
  validateRoundReview,
} from '../../lib/table-tennis/round-review.mjs'
import {
  addIncomingBranch,
  addResponseRoute,
  appendStep,
  boardCount,
  buildRoutineSteps,
  chooseStroke,
  createDraft,
  describeCurrentRoute,
  finalShotRoutes,
  fromRoutine,
  getStatus,
  getSuggestions,
  goTo,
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
import {
  buildPracticeEntries,
  createPracticeSlots,
  markSlotVisited,
  reconcilePracticeSlots,
  resolveLibraryCursor,
  setSlotReplay,
  setSlotReplayById,
  swapPracticeSlots,
  updateLibraryCursor,
} from './practice-slots.mjs'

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

test('E-FIX-02：末板可见列表排序与完整列表保持一致（夹心长线不被错移）', () => {
  let draft = baseServeDraft()
  const rec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, rec)
  const thirds = getSuggestions(draft, 2)
  assert.ok(thirds.length >= 3, `need >= 3 third-board options, got ${thirds.length}`)

  // Route 0 (A): 3 boards
  draft = chooseStroke(draft, 2, thirds[0])
  // Route 1 (B): 4 boards (with continuation)
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, thirds[1])
  draft = appendStep(draft)
  const opp4 = getSuggestions(draft, 3)[0]
  assert.ok(opp4, 'need legal 4th-board opponent reply')
  draft = chooseStroke(draft, 3, opp4)
  // Route 2 (C): 3 boards
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, thirds[2])

  // Switch to board 3 on route C (index 2); visible finalShotRoutes should only be [A (0), C (2)]
  draft = goTo(draft, 2)
  const visible = finalShotRoutes(draft, 2)
  assert.deepEqual(visible.map(r => r.route), [0, 2])

  const beforeOrder = routeTails(draft).map(t => `${t[1].tech}:${t.length}`)
  // Reorder C up within visible finalShotRoutes -> full order must become C, B, A (visible: C, A)
  const moved = reorderRouteInGroup(draft, 2, 'up', { eligibleRoutes: visible.map(r => r.route) })
  const afterOrder = routeTails(moved).map(t => `${t[1].tech}:${t.length}`)
  assert.deepEqual(afterOrder, [beforeOrder[2], beforeOrder[1], beforeOrder[0]])
  assert.equal(moved.routeIndex, 0, 'cursor should follow C to slot 0')
  assert.deepEqual(finalShotRoutes(moved, 2).map(r => r.route), [0, 2])
})

test('E-FIX-03：存在未完成加一板续板时，删除其他线路不取消当前 pendingStep', () => {
  let draft = baseServeDraft()
  const rec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, rec)
  const thirds = getSuggestions(draft, 2)
  assert.ok(thirds.length >= 2)
  // Route 0 (A) and Route 1 (B)
  draft = chooseStroke(draft, 2, thirds[0])
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, thirds[1])
  assert.equal(draft.routeIndex, 1)

  // Click "加一板" on route B
  draft = appendStep(draft)
  assert.equal(draft.active, 3)
  assert.equal(boardCount(draft), 4)
  assert.equal(draft.pendingStep, true)
  assert.equal(getStatus(draft).complete, false)

  // Delete route A (non-current route 0)
  const afterDeleteOther = removeRouteAt(draft, 0)
  assert.equal(afterDeleteOther.routeIndex, 0)
  assert.equal(afterDeleteOther.active, 3)
  assert.equal(boardCount(afterDeleteOther), 4)
  assert.equal(afterDeleteOther.pendingStep, true)
  assert.equal(getStatus(afterDeleteOther).complete, false)
  assert.equal(afterDeleteOther.steps[2].tech, thirds[1].tech)

  // Deleting the current route while pendingStep=true switches cleanly to remaining route
  const afterDeleteCurrent = removeRouteAt(draft, 1)
  assert.equal(afterDeleteCurrent.routeIndex, 0)
  assert.equal(afterDeleteCurrent.pendingStep, false)
  assert.equal(getStatus(afterDeleteCurrent).complete, true)
})

test('E-FIX-04：重复线路排序后与旧版无快照复盘的归属判定在所有视图保持一致', () => {
  let draft = baseServeDraft()
  const rec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, rec)
  const thirds = getSuggestions(draft, 2)
  assert.ok(thirds.length >= 2)

  // Build 3 routes: A (slot 0), A' (slot 1, identical to A), B (slot 2)
  const serve = draft.steps[0]
  const tailA = [{ tech: rec.tech, zone: rec.zone }, { tech: thirds[0].tech, zone: thirds[0].zone }]
  const tailB = [{ tech: rec.tech, zone: rec.zone }, { tech: thirds[1].tech, zone: thirds[1].zone }]
  const stepsBefore = [{ ...serve, alternatives: [tailA, tailB] }, ...tailA]
  const planA = [serve, ...tailA]

  const reviewOnAPrime = validateRoundReview({
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    recordedAt: 3000,
    entries: [],
    summary: '重复线路 A 撇的实战',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 1,
      plan: planA,
      shots: [{ estimatedRate: 90 }, { estimatedRate: 80 }, { estimatedRate: 72 }],
    },
  })
  assert.ok(reviewOnAPrime)

  const itemBefore = {
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    steps: stepsBefore,
    reviews: [reviewOnAPrime],
  }
  assert.equal(resolveReviewRouteMatch(itemBefore, reviewOnAPrime.rally).status, 'matched')
  assert.equal(matchReviewRouteIndex(itemBefore, reviewOnAPrime.rally), 1)
  assert.equal(latestRatedRally(itemBefore, 0, planA), null)
  assert.equal(latestRatedRally(itemBefore, 1, planA), reviewOnAPrime.rally)

  // Swap A' (slot 1) down with B (slot 2) -> order becomes A (0), B (1), A' (2)
  const swapped = reorderRoutineSteps(itemBefore, 1, 'down')
  assert.ok(swapped)
  const itemAfter = { ...itemBefore, steps: swapped.steps }

  // Now rally.route=1 points to B, while matching indices are [0, 2] -> MUST be ambiguous, never guess slot 0!
  const matchAfter = resolveReviewRouteMatch(itemAfter, reviewOnAPrime.rally)
  assert.equal(matchAfter.status, 'ambiguous')
  assert.equal(matchAfter.routeIndex, -1)
  assert.equal(matchReviewRouteIndex(itemAfter, reviewOnAPrime.rally), -1)
  assert.equal(reviewMatchesRoute(itemAfter, reviewOnAPrime, 0), false)
  assert.equal(reviewMatchesRoute(itemAfter, reviewOnAPrime, 1), false)
  assert.equal(reviewMatchesRoute(itemAfter, reviewOnAPrime, 2), false)
  assert.equal(latestRatedRally(itemAfter, 0, planA), null)
  assert.equal(latestRatedRally(itemAfter, 1, [serve, ...tailB]), null)
  assert.equal(latestRatedRally(itemAfter, 2, planA), null)

  // Legacy v4 round (no rally.plan) on multi-route routine is marked legacy (not definite match)
  const legacyReview = validateRoundReview({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    recordedAt: 4000,
    entries: [],
    summary: '旧版无计划快照',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 0,
      shots: [null, { label: '搓长' }],
    },
  })
  const legacyMatch = resolveReviewRouteMatch(itemAfter, legacyReview.rally)
  assert.equal(legacyMatch.status, 'legacy')
  assert.equal(legacyMatch.routeIndex, -1)
  assert.equal(matchReviewRouteIndex(itemAfter, legacyReview.rally), -1)
  assert.equal(reviewMatchesRoute(itemAfter, legacyReview, 0), false)

  // F-4: Single-route routine with legacy v4 round (no rally.plan) must NOT be misattributed to route 0
  const singleItem = { mode: 'serve', myHand: 'right', hand: 'right', steps: planA, reviews: [legacyReview] }
  assert.equal(resolveReviewRouteMatch(singleItem, legacyReview.rally).status, 'legacy')
  assert.equal(resolveReviewRouteMatch(singleItem, legacyReview.rally).routeIndex, -1)
  assert.equal(matchReviewRouteIndex(singleItem, legacyReview.rally), -1)
  assert.equal(reviewMatchesRoute(singleItem, legacyReview, 0), false)
})

test('24 条线路真实满容量保存/导入、第 25 条拒绝及 64 KB UTF-8 字节上限边界', () => {
  let draft = baseServeDraft()
  const recOpts = getSuggestions(draft, 1)
  const legalTails = []
  for (const rec of recOpts) {
    const probe = chooseStroke(baseServeDraft(), 1, rec)
    const thirds = getSuggestions(probe, 2)
    for (const third of thirds) {
      legalTails.push([
        { tech: rec.tech, zone: rec.zone },
        { tech: third.tech, zone: third.zone },
      ])
    }
  }
  assert.ok(legalTails.length >= MAX_SERVE_ROUTES, `need >= 24 legal tails, got ${legalTails.length}`)

  const serve = draft.steps[0]
  const steps24 = [{ ...serve, alternatives: legalTails.slice(1, 24) }, ...legalTails[0]]
  assert.ok(validateSteps('serve', steps24), '24 legal routes must validate')

  const steps25 = [{ ...serve, alternatives: legalTails.slice(1, 25) }, ...legalTails[0]]
  assert.equal(validateSteps('serve', steps25), null, '25th route must be rejected')

  const payload24 = {
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    title: '满载二十四线路测试套路',
    note: '注'.repeat(500),
    category: '勾手发球',
    status: 'using',
    steps: steps24,
  }
  const exported24 = exportRoutine(payload24, true)
  const utf8Bytes24 = new TextEncoder().encode(exported24).length
  assert.ok(utf8Bytes24 <= 65_536, `24-route export (${utf8Bytes24} bytes) must fit within 64 KB`)
  const imported24 = importRoutine(exported24)
  assert.equal(routineRoutes(imported24.steps).length, 24)

  // Multi-byte UTF-8 > 64 KB bytes must be rejected even if UTF-16 string length < 65,536
  const multibyteOver = JSON.stringify({
    format: 'tt-tactics/routine',
    version: 2,
    routine: { ...payload24, note: '汉'.repeat(22_000) },
  })
  assert.ok(multibyteOver.length < 65_536, 'UTF-16 length is under 65536')
  assert.ok(new TextEncoder().encode(multibyteOver).length > 65_536, 'UTF-8 byte length exceeds 65536')
  assert.throws(() => importRoutine(multibyteOver), /64 KB/)
})

test('E-FIX-01：实战草稿与历史回看使用稳定槽位身份，直达记实战与双草稿互换均不丢失不串线', () => {
  let state = createPracticeSlots(2, 0)
  const slotA = state.slots[0]
  const slotB = state.slots[1]
  assert.deepEqual(state.visited, [slotA], 'direct practice entry marks initial route visited immediately')

  state = setSlotReplay(state, 0, 'round-a')
  const swapped1 = swapPracticeSlots(state, 0, 1, 0)
  assert.equal(swapped1.nextActiveRoute, 1, 'active cursor follows A to index 1')
  assert.deepEqual(swapped1.state.slots, [slotB, slotA], 'slotA moved to index 1, slotB moved to index 0')
  assert.equal(swapped1.state.visited.includes(slotA), true, 'slotA stays mounted so unsaved draft never vanishes')
  assert.equal(swapped1.state.replays[slotA], 'round-a', 'historical replay stays bound to slotA')
  assert.equal(swapped1.state.replays[slotB], undefined, 'slotB does not inherit slotA replay')

  let both = markSlotVisited(swapped1.state, 0)
  both = setSlotReplay(both, 0, 'round-b')
  const swapped2 = swapPracticeSlots(both, 1, 0, 1)
  assert.equal(swapped2.nextActiveRoute, 0)
  assert.deepEqual(swapped2.state.slots, [slotA, slotB])
  assert.equal(swapped2.state.replays[slotA], 'round-a')
  assert.equal(swapped2.state.replays[slotB], 'round-b')

  const grown = reconcilePracticeSlots(swapped2.state, 3)
  assert.equal(grown.slots.length, 3)
  assert.equal(grown.slots[0], slotA)
  assert.equal(grown.slots[1], slotB)
  const shrunk = reconcilePracticeSlots(grown, 1)
  assert.deepEqual(shrunk.slots, [slotA])
  assert.deepEqual(shrunk.visited, [slotA])
  assert.deepEqual(shrunk.replays, { [slotA]: 'round-a' })
})

test('E-FIX-02（我接发模式第四板）：4板/5板/4板夹心结构可见排序一致', () => {
  let draft = updateServe(createDraft('receive'), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  const myRec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, myRec)
  const oppThird = getSuggestions(draft, 2)[0]
  draft = chooseStroke(draft, 2, oppThird)
  const fourths = getSuggestions(draft, 3)
  assert.ok(fourths.length >= 3, `need >= 3 fourth-board options, got ${fourths.length}`)

  draft = chooseStroke(draft, 3, fourths[0])
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 3, fourths[1])
  draft = appendStep(draft)
  const oppFifth = getSuggestions(draft, 4)[0]
  assert.ok(oppFifth, 'need legal 5th-board opponent reply')
  draft = chooseStroke(draft, 4, oppFifth)
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 3, fourths[2])

  draft = goTo(draft, 3)
  const visible = finalShotRoutes(draft, 3)
  assert.deepEqual(visible.map(r => r.route), [0, 2])
  const before = routeTails(draft).map(t => `${t[2].tech}:${t.length}`)
  const moved = reorderRouteInGroup(draft, 2, 'up', { eligibleRoutes: visible.map(r => r.route) })
  assert.deepEqual(routeTails(moved).map(t => `${t[2].tech}:${t.length}`), [before[2], before[1], before[0]])
  assert.equal(moved.routeIndex, 0)
})

test('跨标签页外部更新：线路总数不变但顺序交换、重复键与删除均按内容指纹协调槽位', () => {
  const keysAB = ['route-A', 'route-B']
  let state = createPracticeSlots(keysAB, 0)
  const slotA = state.slots[0]
  const slotB = state.slots[1]
  state = setSlotReplay(state, 0, 'round-a')
  state = markSlotVisited(state, 1)
  state = setSlotReplay(state, 1, 'round-b')

  // External tab swaps A and B (same total route count = 2)
  const swapped = reconcilePracticeSlots(state, ['route-B', 'route-A'])
  assert.deepEqual(swapped.slots, [slotB, slotA], 'slots must follow content keys on external reorder')
  assert.deepEqual(swapped.keys, ['route-B', 'route-A'])
  assert.equal(swapped.replays[slotA], 'round-a')
  assert.equal(swapped.replays[slotB], 'round-b')
  assert.equal(swapped.slots.indexOf(slotA), 1, 'active slotA must resolve to its new index 1')

  // Duplicate keys: [A, B, A] -> [B, A, A] preserves all distinct slot identities
  let dupState = createPracticeSlots(['route-A', 'route-B', 'route-A'], 0)
  const [dA0, dB1, dA2] = dupState.slots
  const dupReordered = reconcilePracticeSlots(dupState, ['route-B', 'route-A', 'route-A'])
  assert.equal(dupReordered.slots[0], dB1)
  assert.equal(dupReordered.slots[1], dA0)
  assert.equal(dupReordered.slots[2], dA2)
  assert.equal(new Set(dupReordered.slots).size, 3)

  // External deletion removes route-A; route-B keeps active slot 0 while visited slotA stays in orphans
  // inside the unified buildPracticeEntries list so React never unmounts its PracticeView draft.
  const afterExtDelete = reconcilePracticeSlots(swapped, ['route-B'])
  assert.deepEqual(afterExtDelete.slots, [slotB])
  assert.deepEqual(afterExtDelete.keys, ['route-B'])
  assert.deepEqual(afterExtDelete.orphans, [{ slotId: slotA, routeIndex: 1 }])
  assert.equal(afterExtDelete.visited.includes(slotA), true)
  assert.equal(afterExtDelete.visited.includes(slotB), true)
  assert.equal(afterExtDelete.replays[slotA], 'round-a')
  assert.equal(afterExtDelete.replays[slotB], 'round-b')
  const unified = buildPracticeEntries(afterExtDelete, true, slotA)
  assert.deepEqual(unified, [
    { slotId: slotB, routeIndex: 0, orphaned: false },
    { slotId: slotA, routeIndex: 1, orphaned: true },
  ])
  const updatedOrphanReplay = setSlotReplayById(afterExtDelete, slotA, 'round-a-saved')
  assert.equal(updatedOrphanReplay.replays[slotA], 'round-a-saved')
  assert.equal(updatedOrphanReplay.replays[slotB], 'round-b')
})

test('ChatGPT Site 请求校验：默认 16,000 上限拒绝超长 24 线套路，套路保存接口 64,000 上限放行并通过校验', async () => {
  const { readRequest } = await import('../api/request.ts')
  let draft = baseServeDraft()
  const recOpts = getSuggestions(draft, 1)
  const legalTails = []
  for (const rec of recOpts) {
    const probe = chooseStroke(baseServeDraft(), 1, rec)
    const thirds = getSuggestions(probe, 2)
    for (const third of thirds) {
      const baseTail = [
        { tech: rec.tech, zone: rec.zone, label: '中文自定义叫法一二三四五六七八九十', point: { lateral: 0.123, depth: 0.876 } },
        { tech: third.tech, zone: third.zone, label: '第三板中文叫法一二三四五六七八九十', point: { lateral: -0.234, depth: 0.789 } },
      ]
      // Extend each route with additional legal continuations up to 8 boards
      let ext = chooseStroke(probe, 2, third)
      const tail = [...baseTail]
      for (let stepIdx = 3; stepIdx < 8; stepIdx++) {
        ext = appendStep(ext)
        const nextOpts = getSuggestions(ext, stepIdx)
        if (!nextOpts.length) break
        const chosen = nextOpts[0]
        ext = chooseStroke(ext, stepIdx, chosen)
        tail.push({
          tech: chosen.tech,
          zone: chosen.zone,
          label: `第${stepIdx + 1}板中文叫法一二三四五六七八九十`,
          point: { lateral: 0.05 * (stepIdx % 5), depth: 0.65 + 0.04 * (stepIdx % 4) },
        })
      }
      legalTails.push(tail)
      if (legalTails.length >= 24) break
    }
    if (legalTails.length >= 24) break
  }
  assert.equal(legalTails.length, 24, 'must build 24 legal multi-board routes')

  const serve = draft.steps[0]
  const steps24 = [{ ...serve, alternatives: legalTails.slice(1, 24) }, ...legalTails[0]]
  assert.ok(validateSteps('serve', steps24), '24-route multi-board payload must validate')

  const body = JSON.stringify({
    id: '11111111-1111-4111-8111-111111111111',
    mode: 'serve',
    hand: 'right',
    myHand: 'right',
    status: 'using',
    title: '满载二十四线路 Site 保存测试',
    category: '勾手发球',
    note: '中文备注'.repeat(120),
    steps: steps24,
  })
  assert.ok(body.length > 16_000, `payload (${body.length} chars) should exceed default 16,000 limit`)
  assert.ok(body.length <= 64_000, `payload (${body.length} chars) should fit within 64,000 save limit`)

  const makeReq = () => new Request('https://example.test/api/routines', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.test' },
    body,
  })
  assert.equal(await readRequest(makeReq()), null, 'default 16,000 limit must still reject >16,000 char payloads')
  const accepted = await readRequest(makeReq(), 64_000)
  assert.ok(accepted, 'routine save 64,000 limit must accept legal 24-route payload')
  assert.equal(routineRoutes(validateSteps(accepted.mode, accepted.steps)).length, 24)
})

test('首页直达记实战：未初始化 cursorState 时更新板次或加记下一板仍保留完整 cursor', () => {
  const initialTarget = { id: 'routine-direct', route: 0, tab: 'round', nonce: 1 }
  let record = { cursor: null, consumedNonce: null }
  assert.deepEqual(
    resolveLibraryCursor(record, 'library', initialTarget),
    { id: 'routine-direct', route: 0, step: 0, tab: 'round' },
  )

  // Functional update (e.g. adding board 4 or focusing step 3) must base off active initialTarget, never null
  record = updateLibraryCursor(record, 'library', initialTarget, previous => ({ ...previous, step: 3 }))
  assert.deepEqual(record.cursor, { id: 'routine-direct', route: 0, step: 3, tab: 'round' })
  assert.equal(record.consumedNonce, 1)
  assert.deepEqual(resolveLibraryCursor(record, 'library', initialTarget), { id: 'routine-direct', route: 0, step: 3, tab: 'round' })

  // Consecutive update in same render (e.g. post-save focus reset to 0) keeps id/route/tab intact
  record = updateLibraryCursor(record, 'library', initialTarget, previous => ({ ...previous, step: 0 }))
  assert.deepEqual(record.cursor, { id: 'routine-direct', route: 0, step: 0, tab: 'round' })

  // New direct entry with a fresh nonce overrides stale cursor from an earlier routine
  const secondTarget = { id: 'routine-other', route: 2, tab: 'round', nonce: 2 }
  record = updateLibraryCursor(record, 'library', secondTarget, previous => ({ ...previous, step: 4 }))
  assert.deepEqual(record.cursor, { id: 'routine-other', route: 2, step: 4, tab: 'round' })
  assert.equal(record.consumedNonce, 2)
})

test('PR #63 回归：跨标签删除/脱离线路不把未匹配或旧版复盘混入本线路统计，多线计数与重排删除均准确', () => {
  const { draft } = buildServeComplexRoutine()
  const saved = toRoutinePayload(draft, { title: 'PR63 统计隔离测试', note: '保留笔记', category: '', status: 'using' })
  const origRoutes = routineRoutes(saved.steps)

  const r0 = validateRoundReview({
    id: '10000000-0000-4000-8000-000000000001',
    recordedAt: 1000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[0][2].tech, zone: origRoutes[0][2].zone, attempts: 5, successes: 4 }],
    summary: '线路0实战',
    rally: { mode: 'serve', myHand: 'right', hand: 'right', route: 0, plan: origRoutes[0], shots: [null, null, { estimatedRate: 80 }] },
  })
  const r1 = validateRoundReview({
    id: '10000000-0000-4000-8000-000000000002',
    recordedAt: 2000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[1][2].tech, zone: origRoutes[1][2].zone, attempts: 10, successes: 3 }],
    summary: '线路1实战',
    rally: { mode: 'serve', myHand: 'right', hand: 'right', route: 1, plan: origRoutes[1], shots: [null, null, { estimatedRate: 30 }] },
  })
  const r2 = validateRoundReview({
    id: '10000000-0000-4000-8000-000000000003',
    recordedAt: 3000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[2][2].tech, zone: origRoutes[2][2].zone, attempts: 4, successes: 2 }],
    summary: '线路2实战',
    rally: { mode: 'serve', myHand: 'right', hand: 'right', route: 2, plan: origRoutes[2], shots: [null, null, { estimatedRate: 50 }] },
  })
  const legacy = validateRoundReview({
    id: '10000000-0000-4000-8000-000000000004',
    recordedAt: 4000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[0][2].tech, zone: origRoutes[0][2].zone, attempts: 6, successes: 1 }],
    summary: '旧版无快照复盘',
    rally: { mode: 'serve', myHand: 'right', hand: 'right', route: 0, shots: [null, { label: '搓长' }] },
  })
  assert.ok(r0 && r1 && r2 && legacy)

  const item = { ...saved, reviews: [r0, r1, r2, legacy] }

  // 1) reviewMatchesRoute rejects -1 and all invalid indices, never matching legacy/unmatched/ambiguous rounds
  for (const invalidIndex of [-1, -2, null, undefined, NaN, 1.5, '0']) {
    assert.equal(reviewMatchesRoute(item, legacy, invalidIndex), false)
    assert.equal(reviewMatchesRoute(item, r0, invalidIndex), false)
  }

  // 2) Normal multi-route: each route only sums its own matched reviews; legacy stays in full totals only
  const h0 = summarizeReviewHistory(item, { activeRoute: 0 })
  assert.equal(h0.showBranchStats, true)
  assert.equal(h0.detachedNotice, null)
  assert.equal(h0.branchRounds.length, 1)
  assert.equal(h0.branchTotals[0].attempts, 5)
  assert.equal(h0.branchTotals[0].successes, 4)

  const h1 = summarizeReviewHistory(item, { activeRoute: 1 })
  assert.equal(h1.branchRounds.length, 1)
  assert.equal(h1.branchTotals[0].attempts, 10)
  assert.equal(h1.branchTotals[0].successes, 3)

  // 3) Priority reorder: swap route 1 up to index 0 -> counts/rates follow route content
  const reordered = reorderRoutineSteps(item, 1, 'up')
  const reorderedItem = { ...item, steps: reordered.steps }
  const hr0 = summarizeReviewHistory(reorderedItem, { activeRoute: 0 })
  const hr1 = summarizeReviewHistory(reorderedItem, { activeRoute: 1 })
  assert.equal(hr0.branchTotals[0].attempts, 10)
  assert.equal(hr0.branchTotals[0].successes, 3)
  assert.equal(hr1.branchTotals[0].attempts, 5)
  assert.equal(hr1.branchTotals[0].successes, 4)

  // 4) Delete 1 route (index 0, which was orig route 1) and then delete another route (orig route 2)
  let afterDel1Draft = removeRouteAt(fromRoutine(reorderedItem, 0), 0)
  const afterDel1Item = { ...reorderedItem, steps: buildRoutineSteps(afterDel1Draft) }
  assert.equal(reviewMatchesRoute(afterDel1Item, r1, -1), false, 'deleted route review must not match -1')

  // Detached practice view (orphaned: true or activeRoute: null/-1) hides per-route stats and keeps full totals
  const detachedMulti = summarizeReviewHistory(afterDel1Item, { activeRoute: null, routeDetached: true })
  assert.equal(detachedMulti.hasValidRoute, false)
  assert.equal(detachedMulti.showBranchStats, false)
  assert.deepEqual(detachedMulti.branchRounds, [])
  assert.deepEqual(detachedMulti.branchTotals, [])
  assert.ok(detachedMulti.detachedNotice)
  assert.equal(detachedMulti.rounds.length, 4, 'all historical rounds remain in full history')
  assert.equal(detachedMulti.totals.reduce((s, t) => s + t.attempts, 0), 25, 'full totals preserve all 25 attempts')

  // Even if caller passes -1 directly without routeDetached flag, branch stats are hidden
  const detachedNeg = summarizeReviewHistory(afterDel1Item, { activeRoute: -1 })
  assert.equal(detachedNeg.showBranchStats, false)
  assert.deepEqual(detachedNeg.branchRounds, [])
  assert.deepEqual(detachedNeg.branchTotals, [])

  // Delete multiple routes down to 1 single remaining route while detached slot is still open
  let singleDraft = fromRoutine(afterDel1Item, 0)
  while (routineRoutes(buildRoutineSteps(singleDraft)).length > 1) {
    singleDraft = removeRouteAt(singleDraft, routineRoutes(buildRoutineSteps(singleDraft)).length - 1)
  }
  const singleRemainingItem = { ...afterDel1Item, steps: buildRoutineSteps(singleDraft) }
  assert.equal(routineRoutes(singleRemainingItem.steps).length, 1)
  const detachedSingle = summarizeReviewHistory(singleRemainingItem, { activeRoute: null, routeDetached: true })
  assert.equal(detachedSingle.hasValidRoute, false)
  assert.equal(detachedSingle.showBranchStats, false)
  assert.ok(detachedSingle.detachedNotice, 'detached notice still shows even when routine shrank to 1 route')
  assert.equal(detachedSingle.rounds.length, 4)
})

test('F-4 回归：3条线路重排并删除原线路缩减为1条后，旧版无快照实战记录仍保持 legacy 且不污染剩余线路', () => {
  let draft = baseServeDraft()
  const rec = getSuggestions(draft, 1)[0]
  draft = chooseStroke(draft, 1, rec)
  const thirds = getSuggestions(draft, 2)
  assert.ok(thirds.length >= 3, 'need >= 3 third-board options')

  // Build 3 distinct routes: R0 (orig 0), R1 (orig 1), R2 (orig 2)
  draft = chooseStroke(draft, 2, thirds[0])
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, thirds[1])
  draft = addResponseRoute(draft)
  draft = chooseStroke(draft, 2, thirds[2])

  const saved = toRoutinePayload(draft, { title: 'F-4 三线缩一线测试', note: '', category: '', status: 'using' })
  const origRoutes = routineRoutes(saved.steps)
  assert.equal(origRoutes.length, 3)

  // Legacy snapshot-less review originally recorded at route 0 (no rally.plan)
  const legacyReview = validateRoundReview({
    id: '20000000-0000-4000-8000-000000000001',
    recordedAt: 1000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[0][2].tech, zone: origRoutes[0][2].zone, attempts: 8, successes: 2 }],
    summary: '旧版无快照实战（原线路0）',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 0,
      shots: [null, null, { estimatedRate: 25 }],
    },
  })
  // Snapshot-backed review recorded for original route 2
  const r2Review = validateRoundReview({
    id: '20000000-0000-4000-8000-000000000002',
    recordedAt: 2000,
    entries: [{ kind: 'response', board: 3, tech: origRoutes[2][2].tech, zone: origRoutes[2][2].zone, attempts: 5, successes: 4 }],
    summary: '原线路2新实战',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 2,
      plan: origRoutes[2],
      shots: [null, null, { estimatedRate: 85 }],
    },
  })
  assert.ok(legacyReview && r2Review)
  assert.equal(legacyReview.rally.plan, undefined, 'legacy review must have no rally.plan')

  // Step 1: Reorder (move route 2 up to index 1, then index 0) -> order becomes [R2, R0, R1]
  const moved1 = reorderRoutineSteps(saved, 2, 'up')
  const moved2 = reorderRoutineSteps({ ...saved, steps: moved1.steps }, 1, 'up')

  // Step 2: Delete original R0 (now at index 1) and R1 (now at index 1) -> only R2 remains at index 0
  let shrinkDraft = fromRoutine({ ...saved, steps: moved2.steps }, 0)
  shrinkDraft = removeRouteAt(shrinkDraft, 1)
  shrinkDraft = removeRouteAt(shrinkDraft, 1)
  const remainingSteps = buildRoutineSteps(shrinkDraft)
  const remainingRoutes = routineRoutes(remainingSteps)
  assert.equal(remainingRoutes.length, 1)
  assert.deepEqual(remainingRoutes[0], origRoutes[2])

  const item = { ...saved, steps: remainingSteps, reviews: [legacyReview, r2Review] }

  // Legacy review MUST remain status: legacy, routeIndex: -1 (never misattributed to remaining R2 at index 0)
  const legacyMatch = resolveReviewRouteMatch(item, legacyReview.rally)
  assert.equal(legacyMatch.status, 'legacy')
  assert.equal(legacyMatch.routeIndex, -1)
  assert.equal(matchReviewRouteIndex(item, legacyReview.rally), -1)
  assert.equal(reviewMatchesRoute(item, legacyReview, 0), false)
  assert.equal(legacyReview.rally.plan, undefined, 'must never fabricate rally.plan for legacy review')

  // Snapshot-backed R2 review matches remaining route 0 cleanly
  const r2Match = resolveReviewRouteMatch(item, r2Review.rally)
  assert.equal(r2Match.status, 'matched')
  assert.equal(r2Match.routeIndex, 0)

  // Full history & totals keep both records; showRouteBadge stays true so legacy status is surfaced
  const summary = summarizeReviewHistory(item, { activeRoute: 0 })
  assert.equal(summary.rounds.length, 2)
  assert.equal(summary.totals.reduce((s, t) => s + t.attempts, 0), 13)
  assert.equal(summary.showRouteBadge, true)
  assert.equal(summary.branchRounds.length, 1)
  assert.equal(summary.branchRounds[0].id, r2Review.id)
  assert.equal(summary.branchTotals[0].attempts, 5)
  assert.equal(summary.branchTotals[0].successes, 4)

  // latestRatedRally on remaining route 0 must return R2's 85%, and must return null if only legacy review exists
  assert.equal(latestRatedRally(item, 0, remainingRoutes[0]).shots[2].estimatedRate, 85)
  const legacyOnlyItem = { ...item, reviews: [legacyReview] }
  assert.equal(latestRatedRally(legacyOnlyItem, 0, remainingRoutes[0]), null)
})
