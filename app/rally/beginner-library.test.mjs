import assert from 'node:assert/strict'
import test from 'node:test'
import {
  advanceLibraryTutorial,
  applyMyDefaultsToLibraryState,
  confirmLibraryCard,
  createLibraryState,
  getLibraryStepView,
  resetLibraryRoute,
  rewindLibraryStep,
  selectLibraryFamily,
  selectLibraryMode,
  setLibraryPreview,
  skipLibraryTutorial,
  toEditorHandoffDraft,
  toLibrarySaveDraft,
  updateLibraryHands,
  updateLibraryRubber,
} from './beginner-library.mjs'
import {
  advanceEditorTour,
  autoAdvanceEditorTour,
  computePopoverPlacement,
  createEditorTourState,
  currentTourStep,
} from './spotlight-tour.mjs'
import {
  addFinalShot,
  chooseStroke,
  createDraft,
  fromRoutine,
  getAnalysis,
  getStatus,
  getSuggestions,
  goTo,
  previewFinalShot,
  routeMinimum,
  toRoutinePayload,
  updateServe,
} from './rally-domain.mjs'
import { exportRoutine, importRoutine } from '../../lib/table-tennis/sharing.mjs'

test('套路库完整闭环：发球/接发、预览、选定、回退改选、保存分享重开往返与继续自编', () => {
  // 1. Serve mode (3 steps) with 正手碰 (plainnf) -> save -> share -> reimport -> reopen in editor
  let st = createLibraryState({ mode: 'serve', myHand: 'right', hand: 'right' })
  st = selectLibraryFamily(st, 'plain')
  let v0 = getLibraryStepView(st)
  assert.equal(v0.totalSteps, 3)
  assert.equal(v0.cards.length, 5)

  const nfIdx = v0.cards.findIndex(c => c.key === 'plainnf')
  assert.ok(nfIdx >= 0)
  st = setLibraryPreview(st, nfIdx)
  st = confirmLibraryCard(st, v0.cards[nfIdx])
  assert.equal(st.step, 1)

  let v1 = getLibraryStepView(st)
  assert.equal(v1.cards[0].title, '正手碰 → 中间长')
  st = confirmLibraryCard(st, v1.cards[0])
  assert.equal(st.step, 2)

  // Rewind back to step 1 and pick a different reply (正手搓 → 中间长), verify downstream cleared cleanly
  st = rewindLibraryStep(st, 1)
  assert.equal(st.step, 1)
  assert.equal(st.draft.steps.length, 1)
  v1 = getLibraryStepView(st)
  assert.equal(v1.cards[1].title, '正手搓 → 中间长')
  st = confirmLibraryCard(setLibraryPreview(st, 1), v1.cards[1])
  assert.equal(st.step, 2)
  assert.equal(getLibraryStepView(rewindLibraryStep(st, 1)).activeCard.id, v1.cards[1].id)

  // Rewind again back to 正手碰 and finish to 'done'
  st = rewindLibraryStep(st, 1)
  v1 = getLibraryStepView(st)
  st = confirmLibraryCard(st, v1.cards[0])
  const v2 = getLibraryStepView(st)
  assert.equal(v2.cards[0].title, '正手拉 → 正手长')
  st = confirmLibraryCard(st, v2.cards[0])
  assert.equal(st.step, 'done')

  // Save payload -> validate -> export -> import -> reopen in editor
  const saveDraft = toLibrarySaveDraft(st)
  assert.ok(saveDraft)
  const payload = toRoutinePayload(
    fromRoutine({ ...saveDraft, title: '不转正手短正手碰', status: 'practice', category: '', note: '' }),
    { title: '不转正手短正手碰', status: 'practice', category: '', note: '' },
  )
  const shared = exportRoutine(payload)
  const imported = importRoutine(shared)
  const reopened = fromRoutine(imported)
  assert.equal(getStatus(reopened).complete, true)
  assert.equal(reopened.steps[1].tech, 'fhBlock')
  assert.equal(reopened.steps[1].label, '正手碰')

  // Handoff to 自己编
  const handoff = toEditorHandoffDraft(st)
  assert.equal(handoff.active, -1)
  assert.equal(getStatus(handoff).complete, true)

  // 2. Receive mode (4 steps) with left-handed opponent
  let rcv = createLibraryState({ mode: 'receive', myHand: 'right', hand: 'left' })
  for (let i = 0; i < 4; i++) {
    const view = getLibraryStepView(rcv)
    assert.ok(view.cards.length >= 1, `receive step ${i} should have cards`)
    rcv = confirmLibraryCard(rcv, view.cards[0])
  }
  assert.equal(rcv.step, 'done')
  const rcvSave = toLibrarySaveDraft(rcv)
  assert.ok(rcvSave)
  assert.equal(rcvSave.steps.length, 4)
})

test('实操教程开局三选一（可换选、跳过），做完任选一组保存或放弃即结束，长胶过滤为二选一且不可绕过', () => {
  let st = createLibraryState({ mode: 'serve', startTutorial: true })
  let v = getLibraryStepView(st)
  assert.equal(v.tutorialInfo.active, true)
  assert.equal(v.tutorialInfo.total, 3)
  assert.equal(Object.hasOwn(v.tutorialInfo, 'current'), false, '不应暴露连续进程序号')
  assert.deepEqual(v.cards.map(c => c.key), ['pendulumub', 'topspinam', 'plainnf'])

  // Directly choose #3 (plainnf 不转正手短), advance to step 1, then rewind to step 0 -> stays on #3 and can switch!
  st = setLibraryPreview(st, 2)
  assert.equal(getLibraryStepView(st).activeCard.key, 'plainnf')
  st = confirmLibraryCard(st, v.cards[2])
  assert.equal(st.step, 1)
  assert.equal(getLibraryStepView(st).cards[0].title, '正手碰 → 中间长')

  st = rewindLibraryStep(st, 0)
  assert.equal(st.step, 0)
  assert.equal(st.previewIndex, 2)
  // Switch to #2 (topspinam) and then back to #3 (plainnf) -> finish all 3 boards
  st = setLibraryPreview(st, 1)
  assert.equal(getLibraryStepView(st).activeCard.key, 'topspinam')
  st = setLibraryPreview(st, 2)
  st = confirmLibraryCard(st, getLibraryStepView(st).activeCard)
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
  assert.equal(st.step, 'done')

  // Saving the chosen serve IMMEDIATELY finishes tutorial and enters normal library!
  const afterSave = advanceLibraryTutorial(st, { saved: true })
  assert.equal(afterSave.completed, true)
  assert.equal(afterSave.savedCount, 1)
  assert.equal(afterSave.state.tutorial, null)
  assert.equal(afterSave.state.step, 0)
  assert.equal(getLibraryStepView(afterSave.state).families.length, 6)

  // Explicit discard after completing any 1 serve ALSO immediately finishes tutorial!
  const afterDiscard = advanceLibraryTutorial(st, { saved: false })
  assert.equal(afterDiscard.completed, true)
  assert.equal(afterDiscard.savedCount, 0)
  assert.equal(afterDiscard.state.tutorial, null)

  // LongOx anti-bypass: filters 3-pick-1 to 2-pick-1 (topspinam, plainnf) while preserving plainnf preview!
  let bypass = createLibraryState({ mode: 'serve', startTutorial: true })
  bypass = setLibraryPreview(bypass, 2) // previewing plainnf
  bypass = updateLibraryRubber(bypass, 'opponent', 'bh', 'longOx')
  let bv = getLibraryStepView(bypass)
  assert.equal(bv.longPipsRestricted, true)
  assert.equal(bv.tutorialInfo.total, 2)
  assert.deepEqual(bv.cards.map(c => c.key), ['topspinam', 'plainnf'])
  assert.equal(bv.activeCard.key, 'plainnf', '切换到长胶时若当前预览球合法应保留该球')
  assert.deepEqual(bv.families, ['plain', 'topspin'])

  // Switching to longOx while already inside pendulumub step 1 resets safely to step 0 topspinam
  let midPend = createLibraryState({ mode: 'serve', startTutorial: true })
  midPend = confirmLibraryCard(midPend, getLibraryStepView(midPend).cards[0]) // pendulumub
  assert.equal(midPend.step, 1)
  midPend = updateLibraryRubber(midPend, 'opponent', 'bh', 'longOx')
  assert.equal(midPend.step, 0)
  assert.deepEqual(getLibraryStepView(midPend).cards.map(c => c.key), ['topspinam', 'plainnf'])
  assert.equal(getLibraryStepView(midPend).activeCard.key, 'topspinam')

  // Exit tutorial -> try switching to hook (disallowed under longOx) -> rejected!
  bypass = skipLibraryTutorial(bypass)
  bypass = selectLibraryFamily(bypass, 'hook')
  assert.ok(bypass.family === 'plain' || bypass.family === 'topspin')
  // Switch to receive mode & FH longOx -> still strictly 8 serves (plain 5 + topspin 3)
  bypass = selectLibraryMode(bypass, 'receive')
  bypass = updateLibraryRubber(bypass, 'opponent', 'fh', 'longOx')
  bv = getLibraryStepView(bypass)
  assert.deepEqual(bv.families, ['plain', 'topspin'])
  assert.equal(bv.cards.length, bypass.family === 'plain' ? 5 : 3)
  bypass = selectLibraryFamily(bypass, 'plain')
  assert.equal(getLibraryStepView(bypass).cards.length, 5)

  // Switch opponent back to inverted -> pick hooktf -> switch opponent back to longOx -> MUST sanitize to plain step 0!
  bypass = updateLibraryRubber(bypass, 'opponent', 'bh', 'inverted')
  bypass = updateLibraryRubber(bypass, 'opponent', 'fh', 'inverted')
  bypass = selectLibraryFamily(bypass, 'hook')
  bypass = confirmLibraryCard(bypass, getLibraryStepView(bypass).cards[1]) // hooktf
  assert.equal(bypass.step, 1)
  bypass = updateLibraryRubber(bypass, 'opponent', 'fh', 'longOx')
  assert.equal(bypass.step, 0)
  assert.equal(bypass.family, 'plain')
  assert.equal(bypass.draft.steps.length, 0)
})

test('换手重算、对手常用解法筛空恢复与重置行为正确', () => {
  let st = createLibraryState({ mode: 'serve', myHand: 'right', hand: 'right' })
  st = selectLibraryFamily(st, 'hook')
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[1]) // hooktf
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[0]) // step 2
  assert.equal(st.step, 2)

  // Changing opponent hand preserves step 0 serve (mirrored) and rewinds to step 1
  st = updateLibraryHands(st, { hand: 'left' })
  assert.equal(st.hand, 'left')
  assert.equal(st.step, 1)
  assert.equal(st.draft.steps.length, 1)

  // Empty preferences (["none"]) produces explicit preferencesFiltered empty state
  const emptyView = getLibraryStepView(st, ['none'])
  assert.equal(emptyView.cards.length, 0)
  assert.equal(emptyView.emptyKind, 'preferencesFiltered')

  // Reset clears steps while keeping current hands & mode
  const reset = resetLibraryRoute(st)
  assert.equal(reset.step, 0)
  assert.equal(reset.hand, 'left')
  assert.equal(reset.mode, 'serve')
})

test('自己编专用明暗聚光引导状态机与窄屏气泡避让逻辑正确', () => {
  let tour = createEditorTourState({ startAtEntry: true, sandboxed: true })
  assert.equal(tour.steps.length, 8)
  assert.equal(currentTourStep(tour).id, 'landing')

  // Auto-advance skips landing once user clicks a side
  tour = autoAdvanceEditorTour(tour, { atEntry: false, setupFamily: '', setupSpin: '', stepCount: 0, serveValid: false, active: 0, minimum: 3, complete: false })
  assert.equal(currentTourStep(tour).id, 'players')

  // Manual advance moves from non-interactive players -> serve
  tour = advanceEditorTour(tour)
  assert.equal(currentTourStep(tour).id, 'serve')

  // Completing serve spin + landing advances through serve & court -> next
  tour = autoAdvanceEditorTour(tour, { atEntry: false, setupFamily: 'hook', setupSpin: 'sideUnder', stepCount: 1, serveValid: true, active: 0, minimum: 3, complete: false })
  assert.equal(currentTourStep(tour).id, 'next')

  // Starting inside editor omits landing step (7 steps total)
  const midTour = createEditorTourState({ startAtEntry: false, sandboxed: false })
  assert.equal(midTour.steps.length, 7)
  assert.equal(currentTourStep(midTour).id, 'players')

  // Popover placement on 390x844 mobile never overflows viewport and avoids target box
  const topTarget = { top: 60, left: 10, right: 380, bottom: 260, width: 370, height: 200 }
  const below = computePopoverPlacement(topTarget, { width: 390, height: 844 }, 170)
  assert.equal(below.placement, 'below')
  assert.ok(below.top >= topTarget.bottom)
  assert.ok(below.left >= 12 && below.left + below.width <= 378)

  const bottomTarget = { top: 720, left: 10, right: 380, bottom: 820, width: 370, height: 100 }
  const above = computePopoverPlacement(bottomTarget, { width: 390, height: 844 }, 170)
  assert.equal(above.placement, 'above')
  assert.ok(above.top + 170 <= bottomTarget.top)
})

test('自己编明暗聚光引导真实 rally-domain 全流程（我发球 3 板 + 我接发 4 板）：第 6–8 步无死锁且目标选择器唯一', () => {
  const buildCtx = (draft, { atEntry = false, aiming = null } = {}) => {
    const activeDraft = aiming ?? draft
    const results = getAnalysis(activeDraft)
    const status = getStatus(activeDraft, results)
    return {
      atEntry,
      setupFamily: draft.setup.family,
      setupSpin: draft.setup.spin,
      stepCount: draft.steps.length,
      serveValid: Boolean(results[0]?.valid),
      active: draft.active,
      minimum: routeMinimum(draft),
      activeStepFilled: draft.active >= 0 && Boolean(draft.steps[draft.active]),
      activeStepValid: draft.active >= 0 && Boolean(results[draft.active]?.valid),
      aiming: Boolean(aiming),
      complete: Boolean(status.complete),
    }
  }

  for (const mode of ['serve', 'receive']) {
    let tour = createEditorTourState({ startAtEntry: true, sandboxed: true })
    let draft = createDraft(mode)

    // 1. landing -> click side
    assert.equal(currentTourStep(tour, buildCtx(draft, { atEntry: true })).target, '[data-tour="editor-landing"]')
    tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'players')

    // 2. players (non-interactive) -> manual next
    tour = advanceEditorTour(tour)
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'serve')

    // 3. serve family + spin -> auto-advances to court
    draft = updateServe(draft, { family: 'pendulum', spin: 'sideUnder' })
    tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'court')

    // 4. serve landing -> auto-advances to next
    draft = updateServe(draft, { zone: 'bh-long' })
    tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'next')
    assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-next"]')

    // 5. click bottom next -> board 2 (active = 1) -> decisions
    draft = goTo(draft, 1)
    tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'decisions')
    assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-decisions"]')

    // 6. Intermediate board(s): picking a recommendation moves spotlight to editor-next,
    //    clicking editor-next advances board; repeats on board 3 for 4-board receive mode!
    const min = routeMinimum(draft)
    for (let board = 1; board < min - 1; board++) {
      assert.equal(draft.active, board)
      assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'decisions')
      assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-decisions"]')
      const opts = getSuggestions(draft, board)
      assert.ok(opts.length > 0, `${mode} board ${board + 1} should have suggestions`)
      draft = chooseStroke(draft, board, opts[0])
      // Still on same board, but now filled -> spotlight MUST switch to editor-next!
      tour = autoAdvanceEditorTour(tour, buildCtx(draft))
      assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'decisions')
      assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-next"]')
      draft = goTo(draft, board + 1)
      tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    }

    // 7. Final board: first highlights editor-final; after clicking preview, switches to
    //    unique editor-final-confirm + secondaryTarget editor-court; confirming advances to save!
    assert.equal(draft.active, min - 1)
    assert.equal(currentTourStep(tour, buildCtx(draft)).id, 'final')
    assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-final"]')

    const finalOpts = getSuggestions(draft, min - 1)
    assert.ok(finalOpts.length > 0, `${mode} final board should have suggestions`)
    const trial = previewFinalShot(draft, finalOpts[0])
    const aimingStep = currentTourStep(tour, buildCtx(draft, { aiming: trial }))
    assert.equal(aimingStep.id, 'final')
    assert.equal(aimingStep.target, '[data-tour="editor-final-confirm"]')
    assert.equal(aimingStep.secondaryTarget, '[data-tour="editor-court"]')
    // Canceling preview cleanly reverts spotlight back to editor-final
    assert.equal(currentTourStep(tour, buildCtx(draft)).target, '[data-tour="editor-final"]')

    // Confirm preview -> advances cleanly to save!
    draft = addFinalShot(draft, trial)
    tour = autoAdvanceEditorTour(tour, buildCtx(draft))
    const saveStep = currentTourStep(tour, buildCtx(draft))
    assert.equal(saveStep.id, 'save')
    assert.equal(saveStep.target, '[data-tour="editor-save"]')
  }
})

test('个人默认偏好异步加载或切标签页刷新不重置第 1 步发球分类、预览位置与实操教程选球状态', () => {
  // 1. In tutorial 3-pick-1 with #3 (plainnf, previewIndex: 2) selected: identical myDefaults refresh returns exact same state
  let tut = createLibraryState({ mode: 'serve', startTutorial: true })
  tut = setLibraryPreview(tut, 2)
  assert.equal(tut.tutorial.active, true)
  assert.equal(tut.previewIndex, 2)
  assert.equal(tut.step, 0)

  const sameRef = applyMyDefaultsToLibraryState(tut, { myHand: 'right', rubbers: { me: { fh: 'inverted', bh: 'inverted' } } })
  assert.equal(sameRef, tut, '相同值刷新必须返回原引用，不丢失教程选球状态')
  // Unmapped editor rubber (softAnti -> inverted in beginner library) also stays a no-op
  const antiRef = applyMyDefaultsToLibraryState(tut, { myHand: 'right', rubbers: { me: { fh: 'softAnti', bh: 'inverted' } } })
  assert.equal(antiRef, tut)

  // Genuine async change of myHand / my rubber updates defaults while PRESERVING tutorial active & previewIndex 2!
  const updatedTut = applyMyDefaultsToLibraryState(tut, { myHand: 'left', rubbers: { me: { fh: 'inverted', bh: 'short' } } })
  assert.equal(updatedTut.myHand, 'left')
  assert.equal(updatedTut.rubbers.me.bh, 'short')
  assert.equal(updatedTut.tutorial.active, true)
  assert.equal(updatedTut.previewIndex, 2)
  assert.equal(getLibraryStepView(updatedTut).activeCard.key, 'plainnf')

  // 2. Normal browsing on hook card #4 (previewIndex: 3): refresh preserves family & previewIndex!
  let browse = createLibraryState({ mode: 'serve' })
  browse = selectLibraryFamily(browse, 'hook')
  browse = setLibraryPreview(browse, 3)
  assert.equal(applyMyDefaultsToLibraryState(browse, { myHand: 'right', rubbers: {} }), browse)
  const updatedBrowse = applyMyDefaultsToLibraryState(browse, { myHand: 'left', rubbers: { me: { bh: 'raw' } } })
  assert.equal(updatedBrowse.myHand, 'left')
  assert.equal(updatedBrowse.rubbers.me.bh, 'raw')
  assert.equal(updatedBrowse.family, 'hook')
  assert.equal(updatedBrowse.previewIndex, 3)
})

test('生胶搓回弱下旋的反手拉简名贯穿保存、标题、分享和重载，继续自编仍保留原技术', async () => {
  const { suggestRoutineTitle } = await import('./route-structure.mjs')
  const { buildRoutineCard } = await import('../../lib/table-tennis/routine-card.mjs')
  let state = updateLibraryRubber(createLibraryState({ startTutorial: true }), 'opponent', 'bh', 'raw')
  for (const name of ['顺旋 · 左侧下旋', '反手搓', '反手拉']) {
    const { activeCard } = getLibraryStepView(state)
    assert.equal(activeCard.name, name)
    state = confirmLibraryCard(state, activeCard)
  }
  const saved = toLibrarySaveDraft(state)
  const title = suggestRoutineTitle(saved)
  assert.match(title, /反手搓→反手拉$/)
  const record = { ...saved, title, status: 'practice', category: '', note: '' }
  const imported = importRoutine(exportRoutine(record))
  assert.equal(buildRoutineCard(imported).rows[2].technique, '反手拉')
  const restored = fromRoutine(imported)
  assert.equal(restored.steps[2].label, '反手拉')
  assert.equal(restored.steps[2].tech, 'bhHighUnder')
  assert.equal(getStatus(restored).complete, true)
  assert.equal(toEditorHandoffDraft(state).steps[2].label, undefined)
})

test('长胶实际旋转决定发球卡及接发提示，转不转分类不重复拼入球名', async () => {
  const { shotName } = await import('../../lib/table-tennis/catalog.mjs')
  const plain = selectLibraryFamily(createLibraryState({ mode: 'receive' }), 'plain')
  const dead = getLibraryStepView(plain).cards.find(card => card.key === 'plainnf')
  assert.equal(dead.shortTitle, '不转')
  assert.equal(shotName(dead.shot, 'opponent', plain), '不转')
  const long = updateLibraryRubber(plain, 'opponent', 'fh', 'longOx')
  for (const [key, spin] of [['plaindf', '近似不转'], ['plainnf', '弱上旋'], ['topspinab', '上旋']]) {
    const state = selectLibraryFamily(long, key.startsWith('plain') ? 'plain' : 'topspin')
    const serve = getLibraryStepView(state).cards.find(card => card.key === key)
    assert.equal(serve.spinLabel, spin)
    const replies = getLibraryStepView(confirmLibraryCard(state, serve)).cards
    assert.ok(replies.length)
    for (const card of replies) {
      if (spin.includes('上旋')) assert.doesNotMatch(card.tip, /不转/)
      if (spin === '近似不转') assert.match(card.tip, /近似不转/)
    }
  }
})

test('长胶拱刮和借力挡提示匹配当前动作', async () => {
  const { buildCoachTip } = await import('../../lib/table-tennis/beginner-policy.mjs')
  for (const incoming of [
    { tech: 'bhPushControl', short: true, top: -65 },
    { tech: 'bhKnock', rubber: 'longOx', top: -92 },
  ]) {
    assert.match(buildCoachTip({ tech: 'bhPipPush' }, { incoming }), /拱/)
    assert.match(buildCoachTip({ tech: 'fhScrape' }, { incoming }), /刮/)
    assert.match(buildCoachTip({ tech: 'bhPushControl' }, { incoming }), /搓/)
  }
  for (const tech of ['bhBlock', 'fhBlock', 'bhSoftBlock', 'fhSoftBlock']) {
    const incoming = { tech: 'bhBlock', top: 32, rubber: 'raw', pace: 4 }
    const tip = buildCoachTip({ tech, condition: '来球较慢' }, { incoming })
    assert.doesNotMatch(tip, /摩擦/)
    assert.match(tip, /拍形/)
  }
})

test('长胶发球动作与实际旋转在球卡、汇总、保存名称、笔记重开、分享卡与继续自编中全程一致且不改底层ID', async () => {
  const { suggestRoutineTitle } = await import('./route-structure.mjs')
  const { buildRoutineCard, routineCardTitle } = await import('../../lib/table-tennis/routine-card.mjs')
  const { describeServeDisplay, shotDisplayName } = await import('../../lib/table-tennis/serve-display.mjs')
  const { serveShot } = await import('../../lib/table-tennis/catalog.mjs')

  // 1. 我发球 + 我方正手长胶: plaindf (下旋动作 -> 近似不转), plainnf (不转动作 -> 弱上旋), pendulumuf (侧下动作 -> 左/右侧旋)
  for (const [myHand, family, key, expectedCaption, expectedSpin, expectedDisplay, expectedBrief, expectedCardTech, expectedCardQualifier] of [
    ['right', 'plain', 'plaindf', '下旋动作 · 长胶', '近似不转', '近似不转（下旋动作）', '近似不转（下旋动作）发正手短', '近似不转', '下旋动作'],
    ['right', 'plain', 'plainnf', '不转动作 · 长胶', '弱上旋', '弱上旋（不转动作）', '弱上旋（不转动作）发正手短', '弱上旋', '不转动作'],
    ['right', 'pendulum', 'pendulumuf', '顺旋侧下动作 · 长胶', '左侧旋', '顺旋 左侧旋（侧下动作）', '顺旋左侧旋（侧下动作）发正手短', '顺旋左侧旋', '侧下动作'],
    ['left', 'pendulum', 'pendulumuf', '顺旋侧下动作 · 长胶', '右侧旋', '顺旋 右侧旋（侧下动作）', '顺旋右侧旋（侧下动作）发正手短', '顺旋右侧旋', '侧下动作'],
  ]) {
    let st = createLibraryState({ mode: 'serve', myHand, hand: 'right', rubbers: { me: { fh: 'longOx' } } })
    st = selectLibraryFamily(st, family)
    const v0 = getLibraryStepView(st)
    const card = v0.cards.find(c => c.key === key)
    assert.ok(card, `${myHand}|${key} should exist`)
    assert.equal(card.caption, expectedCaption)
    assert.equal(card.spinLabel, expectedSpin)
    assert.equal(card.title, `${family === 'plain' ? expectedDisplay : expectedDisplay.replace(' ', ' · ')} → 正手短`)

    // Walk full 3-board route
    st = confirmLibraryCard(st, card)
    st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
    st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
    assert.equal(st.step, 'done')

    // Save payload -> default title, share card, JSON roundtrip, notebook reopen, custom title protection
    const saved = toLibrarySaveDraft(st)
    assert.equal(saved.steps[0].family, family)
    assert.equal(saved.steps[0].spin, card.spin)
    const autoTitle = suggestRoutineTitle(saved)
    assert.ok(autoTitle.startsWith(`${expectedBrief} · `), `expected "${autoTitle}" to start with "${expectedBrief} · "`)
    assert.equal(routineCardTitle('serve', saved.steps[0], '', saved), expectedBrief)
    assert.equal(routineCardTitle('serve', saved.steps[0], '我的长胶发球', saved), '我的长胶发球')

    const record = { ...saved, title: autoTitle, status: 'practice', category: '', note: '' }
    const shareCard = buildRoutineCard(record)
    assert.equal(shareCard.rows[0].technique, expectedCardTech)
    assert.equal(shareCard.rows[0].target, `${expectedCardQualifier} · 对手正手短`)

    const customCard = buildRoutineCard({ ...record, title: '我的长胶发球' })
    assert.equal(customCard.title, '我的长胶发球')

    const imported = importRoutine(exportRoutine(record))
    const reopened = fromRoutine(imported)
    assert.equal(reopened.steps[0].family, family)
    assert.equal(reopened.steps[0].spin, card.spin)
    assert.equal(shotDisplayName(reopened.steps[0], 'me', reopened), expectedDisplay)
    assert.equal(getStatus(reopened).complete, true)

    // Handoff to 自己编 keeps real action IDs and distinguishes action vs actual result
    const handoff = toEditorHandoffDraft(st)
    assert.equal(handoff.steps[0].family, family)
    assert.equal(handoff.steps[0].spin, card.spin)
    const editorInfo = describeServeDisplay(handoff.steps[0], 'me', handoff)
    assert.equal(editorInfo.differs, true)
    assert.equal(editorInfo.displayName, expectedDisplay)
    assert.match(editorInfo.editorNote, new RegExp(expectedSpin))
  }

  // 2. 我接发 + 对手正手长胶: plaindf (下旋动作 -> 近似不转) & plainnf (不转动作 -> 弱上旋)
  for (const [key, expectedBrief, expectedCardTitle] of [
    ['plaindf', '接近似不转（下旋动作）正手短', '对手近似不转（下旋动作）发正手短'],
    ['plainnf', '接弱上旋（不转动作）正手短', '对手弱上旋（不转动作）发正手短'],
  ]) {
    let st = createLibraryState({ mode: 'receive', myHand: 'right', hand: 'right', rubbers: { opponent: { fh: 'longOx' } } })
    st = selectLibraryFamily(st, 'plain')
    const card = getLibraryStepView(st).cards.find(c => c.key === key)
    st = confirmLibraryCard(st, card)
    for (let i = 0; i < 3; i++) {
      st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
    }
    const saved = toLibrarySaveDraft(st)
    const autoTitle = suggestRoutineTitle(saved)
    assert.ok(autoTitle.startsWith(`${expectedBrief} · `), `receive ${key}: got "${autoTitle}"`)
    assert.equal(routineCardTitle('receive', saved.steps[0], '', saved), expectedCardTitle)
  }

  // 3. 异胶面与反手发球触球面边界 + longSponge 避免嵌套括号 + 奔球实际等于动作不赘述
  const meFhLongOnly = { myHand: 'right', hand: 'right', rubbers: { me: { fh: 'longOx' } } }
  const meBhLongOnly = { myHand: 'right', hand: 'right', rubbers: { me: { bh: 'longOx' } } }
  const bhServe = serveShot('backhand', 'sideUnder', 'bh-long')
  assert.equal(describeServeDisplay(bhServe, 'me', meFhLongOnly).differs, false)
  assert.equal(shotDisplayName(bhServe, 'me', meFhLongOnly), '反手 右侧下旋')
  assert.equal(describeServeDisplay(bhServe, 'me', meBhLongOnly).differs, true)
  assert.equal(shotDisplayName(bhServe, 'me', meBhLongOnly), '反手 右侧旋（侧下动作）')
  assert.equal(describeServeDisplay({ ...bhServe, face: 'fh' }, 'me', meBhLongOnly).differs, false)

  const topspinLong = describeServeDisplay(serveShot('topspin', 'top', 'mid-long', 'medium', -1, undefined, 'fast'), 'me', meFhLongOnly)
  assert.equal(topspinLong.differs, false)
  assert.equal(topspinLong.cardCaption, '奔球 · 长胶')
  assert.equal(topspinLong.displayName, '奔球 上旋')

  const longSpongeRevTop = describeServeDisplay(
    serveShot('reverse', 'sideTop', 'fh-short'),
    'me',
    { myHand: 'right', hand: 'right', rubbers: { me: { fh: 'longSponge' } } },
  )
  assert.equal(longSpongeRevTop.differs, true)
  assert.equal(longSpongeRevTop.displayName, '逆旋 右侧旋（带弱上旋） · 侧上动作')
  assert.doesNotMatch(longSpongeRevTop.displayName, /（[^）]*（/)
})
