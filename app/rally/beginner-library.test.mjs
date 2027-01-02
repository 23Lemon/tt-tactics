import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  advanceLibraryTutorial,
  applyMyDefaultsToLibraryState,
  buildLibraryDeckSlots,
  classifyLibraryHandoffConflict,
  clearLibrarySavedRecord,
  confirmLibraryCard,
  createLibraryState,
  decideDeckGestureAxis,
  describeBeginnerRubberSimplification,
  describeLibrarySetup,
  getLibraryStepView,
  libraryRouteSignature,
  libraryServeCardCaption,
  markLibraryRouteSaved,
  prepareLibrarySaveAttempt,
  reconcileLibrarySavedRecord,
  resetLibraryRoute,
  resolveLibraryTrackStep,
  restoreLibraryState,
  rewindLibraryStep,
  selectLibraryFamily,
  selectLibraryMode,
  serializeLibrarySession,
  setLibraryPreview,
  shouldCommitDeckSwipe,
  shouldHandleLibraryArrowKey,
  skipLibraryTutorial,
  stepLibraryCardIndex,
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
  const selected = toEditorHandoffDraft(state).steps[2].tech
  assert.ok(['bhHighUnder', 'bhRushUnder'].includes(selected))
  assert.equal(restored.steps[2].tech, selected)
  // The previous default remains a valid round trip after changing the
  // preference between the two arcs.
  const legacy = { ...record, steps: record.steps.map((s, i) => i === 2 ? { ...s, tech: 'bhHighUnder' } : s) }
  const reopened = fromRoutine(importRoutine(exportRoutine(legacy)))
  assert.equal(reopened.steps[2].tech, 'bhHighUnder')
  assert.equal(getStatus(reopened).complete, true)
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
    assert.match(tip, tech.endsWith('SoftBlock') ? /轻挡减力/ : /拍形/)
    assert.equal(tip, buildCoachTip({ tech, condition: '和判断无关的任意说明' }, { incoming }))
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

  // 原先常速解为过网高出 35 cm 的悬浮短球。修正后常速已带足上旋，
  // 慢速仍能覆盖侧旋带弱上旋的复合描述，检查括号与动作的配对。
  const longSpongeRevTop = describeServeDisplay(
    serveShot('reverse', 'sideTop', 'fh-short', 'medium', -1, undefined, 'slow'),
    'me',
    { myHand: 'right', hand: 'right', rubbers: { me: { fh: 'longSponge' } } },
  )
  assert.equal(longSpongeRevTop.differs, true)
  assert.equal(longSpongeRevTop.displayName, '逆旋 右侧旋（带弱上旋） · 侧上动作')
  assert.doesNotMatch(longSpongeRevTop.displayName, /（[^）]*（/)
})

test('防重复保存：同一次已保存未改线路阻断重复保存，失败原地重试复用幂等 ID，改选或再选一套可正常另建', () => {
  let seq = 0
  const nextId = () => `id-${++seq}`

  let st = createLibraryState({ mode: 'serve', myHand: 'right', hand: 'right' })
  // Incomplete route cannot save
  const incomplete = prepareLibrarySaveAttempt(st, nextId)
  assert.equal(incomplete.draft, null)
  assert.equal(incomplete.alreadySaved, false)

  // Walk complete 3-board route
  for (let i = 0; i < 3; i++) {
    const view = getLibraryStepView(st)
    st = confirmLibraryCard(st, view.cards[0])
  }
  assert.equal(st.step, 'done')

  // First save attempt assigns an idempotent saveId; simulated retry reuses the EXACT same saveId
  const attempt1 = prepareLibrarySaveAttempt(st, nextId)
  assert.ok(attempt1.draft)
  assert.equal(attempt1.alreadySaved, false)
  assert.equal(attempt1.saveId, 'id-1')
  assert.equal(attempt1.state.pendingSaveId, 'id-1')

  const retryAttempt = prepareLibrarySaveAttempt(attempt1.state, nextId)
  assert.equal(retryAttempt.saveId, 'id-1', '失败重试必须复用同一个幂等 ID，避免超时后重复落库')
  assert.equal(seq, 1)

  // Confirm save success -> marks savedRecord and blocks duplicate save on this unedited route
  const savedState = markLibraryRouteSaved(attempt1.state, { id: 'id-1', title: '顺旋发反手长测试' })
  assert.equal(savedState.savedRouteKey, 'id-1')
  assert.deepEqual(savedState.savedRecord, { id: 'id-1', title: '顺旋发反手长测试' })
  assert.equal(savedState.pendingSaveId, null)

  const dupAttempt = prepareLibrarySaveAttempt(savedState, nextId)
  assert.equal(dupAttempt.alreadySaved, true)
  assert.equal(dupAttempt.draft, null)

  // Rewind step 2 -> clears saved state and changes routeSignature -> re-completing can save again with fresh ID
  const rewound = rewindLibraryStep(savedState, 2)
  assert.equal(rewound.savedRouteKey, null)
  assert.equal(rewound.savedRecord, null)
  assert.notEqual(libraryRouteSignature(rewound), attempt1.routeSignature)

  const v2 = getLibraryStepView(rewound)
  const reCompleted = confirmLibraryCard(rewound, v2.cards[Math.min(1, v2.cards.length - 1)])
  const attempt2 = prepareLibrarySaveAttempt(reCompleted, nextId)
  assert.equal(attempt2.alreadySaved, false)
  assert.ok(attempt2.draft)
  assert.equal(attempt2.saveId, 'id-2')

  // Deliberately starting a new route ("再选一套") and picking the EXACT same cards is allowed to save anew
  let sameAgain = resetLibraryRoute(savedState)
  assert.equal(sameAgain.savedRecord, null)
  for (let i = 0; i < 3; i++) {
    sameAgain = confirmLibraryCard(sameAgain, getLibraryStepView(sameAgain).cards[0])
  }
  const attempt3 = prepareLibrarySaveAttempt(sameAgain, nextId)
  assert.equal(attempt3.alreadySaved, false)
  assert.ok(attempt3.draft)
  assert.equal(attempt3.saveId, 'id-3', '不能全局禁止用户有意另建同样套路')

  // Hands/rubber mutation also clears saved state
  const afterHandChange = updateLibraryHands(savedState, { hand: 'left' })
  assert.equal(afterHandChange.savedRecord, null)
  assert.equal(afterHandChange.savedRouteKey, null)
})

test('刷新恢复：支持发/接发中途进度、手别胶面、教程恢复；保存/放弃/重选/交接后不复活旧状态，异常与长胶篡改安全回退', () => {
  // 1. Receive mode mid-step (step 2 of 4) with custom hands, rubbers, and previewIndex
  let rcv = createLibraryState({
    mode: 'receive',
    myHand: 'left',
    hand: 'left',
    rubbers: { me: { fh: 'raw', bh: 'short' }, opponent: { fh: 'inverted', bh: 'inverted' } },
  })
  rcv = selectLibraryFamily(rcv, 'hook')
  rcv = confirmLibraryCard(rcv, getLibraryStepView(rcv).cards[1]) // step 1
  rcv = confirmLibraryCard(rcv, getLibraryStepView(rcv).cards[0]) // step 2
  const rcvView2 = getLibraryStepView(rcv)
  const targetPreview = rcvView2.cards.length > 1 ? 1 : 0
  rcv = setLibraryPreview(rcv, targetPreview)

  const snap = serializeLibrarySession(rcv, { viewMode: 'library', manualMe: true })
  // Minimal pure UI payload: no notes, titles, saved IDs, or physics trajectories
  assert.equal(snap.v, 1)
  assert.equal(snap.viewMode, 'library')
  assert.equal(snap.manualMe, true)
  assert.equal(Object.hasOwn(snap, 'title'), false)
  assert.equal(Object.hasOwn(snap, 'note'), false)
  assert.equal(Object.hasOwn(snap, 'draft'), false)

  const restored = restoreLibraryState(snap)
  assert.ok(restored)
  assert.equal(restored.manualMe, true)
  assert.equal(restored.partial, false)
  assert.equal(restored.state.mode, 'receive')
  assert.equal(restored.state.myHand, 'left')
  assert.equal(restored.state.hand, 'left')
  assert.equal(restored.state.rubbers.me.fh, 'raw')
  assert.equal(restored.state.rubbers.me.bh, 'short')
  assert.equal(restored.state.step, 2)
  assert.equal(restored.state.previewIndex, targetPreview)
  assert.equal(restored.state.selectedCards.length, 2)
  assert.equal(restored.state.selectedCards[0].key, rcv.selectedCards[0].key)

  // 2. Unsaved completion ('done') restores intact; AFTER save, serialized session drops route so refresh does NOT resurrect it!
  let done = confirmLibraryCard(rcv, getLibraryStepView(rcv).cards[0])
  done = confirmLibraryCard(done, getLibraryStepView(done).cards[0])
  assert.equal(done.step, 'done')
  const unsavedDoneRestored = restoreLibraryState(serializeLibrarySession(done, { viewMode: 'library' }))
  assert.equal(unsavedDoneRestored.state.step, 'done')
  assert.equal(unsavedDoneRestored.state.savedRecord, null)

  const savedDone = markLibraryRouteSaved(done, { id: 'saved-1', title: '测试已保存' })
  const afterSaveSnap = serializeLibrarySession(savedDone, { viewMode: 'library' })
  assert.equal(afterSaveSnap.serveKey, null)
  assert.deepEqual(afterSaveSnap.replies, [])
  const afterSaveRestored = restoreLibraryState(afterSaveSnap)
  assert.equal(afterSaveRestored.state.step, 0, '保存后刷新不得复活旧完成页')

  // 3. Rewind, discard, skip tutorial, and editor handoff (clearProgress) never resurrect old progress
  const rewoundTo1 = rewindLibraryStep(rcv, 1)
  const restoredRewound = restoreLibraryState(serializeLibrarySession(rewoundTo1, { viewMode: 'library' }))
  assert.equal(restoredRewound.state.step, 1)
  assert.equal(restoredRewound.state.selectedCards.length, 1)

  const discarded = resetLibraryRoute(rcv)
  assert.equal(restoreLibraryState(serializeLibrarySession(discarded, { viewMode: 'library' })).state.step, 0)

  const handoffSnap = serializeLibrarySession(rcv, { viewMode: 'editor', clearProgress: true })
  assert.equal(handoffSnap.viewMode, 'editor')
  assert.equal(handoffSnap.serveKey, null)
  assert.deepEqual(handoffSnap.replies, [])

  // 4. Tutorial mid-progress restores cleanly; after skip or completion, does not resurrect tutorial
  let tut = createLibraryState({ mode: 'serve', startTutorial: true })
  tut = setLibraryPreview(tut, 2)
  tut = confirmLibraryCard(tut, getLibraryStepView(tut).cards[2]) // plainnf -> step 1
  const tutRestored = restoreLibraryState(serializeLibrarySession(tut, { viewMode: 'library' }))
  assert.equal(tutRestored.state.tutorial?.active, true)
  assert.equal(tutRestored.state.step, 1)
  assert.equal(tutRestored.state.selectedCards[0].key, 'plainnf')

  const tutDone = advanceLibraryTutorial(tut, { saved: false }).state
  const tutDoneRestored = restoreLibraryState(serializeLibrarySession(tutDone, { viewMode: 'library' }))
  assert.equal(tutDoneRestored.state.tutorial, null)
  assert.equal(tutDoneRestored.state.step, 0)

  // 5. Corrupted/tampered snapshots and opponent long-pips bypass attempts safely fall back!
  assert.equal(restoreLibraryState(null), null)
  assert.equal(restoreLibraryState({ v: 99, mode: 'serve' }), null)
  assert.equal(restoreLibraryState({ v: 1, mode: 'invalid' }), null)

  const tamperedLongPips = restoreLibraryState({
    v: 1,
    viewMode: 'library',
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    rubbers: { me: { fh: 'inverted', bh: 'inverted' }, opponent: { fh: 'inverted', bh: 'longOx' } },
    family: 'pendulum',
    tutorial: false,
    previewIndex: 999,
    serveKey: 'pendulumuf',
    replies: [{ tech: 'bhPushControl', zone: 'bh-long' }],
  })
  assert.ok(tamperedLongPips)
  assert.equal(tamperedLongPips.state.step, 0, '对手长胶下篡改侧旋开局必须安全回退，不得绕过 8 球限制')
  assert.ok(tamperedLongPips.state.family === 'plain' || tamperedLongPips.state.family === 'topspin')
  assert.equal(tamperedLongPips.partial, true)

  const badReply = restoreLibraryState({
    v: 1,
    viewMode: 'library',
    mode: 'serve',
    family: 'plain',
    serveKey: 'plainnf',
    replies: [{ tech: 'nonExistentTech', zone: 'nowhere' }],
  })
  assert.equal(badReply.state.step, 1, '损坏的后续板安全停留在最后合法板次')
  assert.equal(badReply.partial, true)
})

test('继续自编冲突检测保护未保存草稿及编辑已有笔记的上下文（含尚未改字）', () => {
  // 1. Blank editor draft -> no conflict
  const blank = createDraft('serve')
  assert.deepEqual(classifyLibraryHandoffConflict(blank), { conflict: false, kind: 'none', title: '' })

  // 2. Unsaved new draft (only family picked or steps filled or pendingFinal) -> unsaved-draft conflict
  const dirtyNew = updateServe(blank, { family: 'hook', spin: 'sideUnder' })
  assert.deepEqual(classifyLibraryHandoffConflict(dirtyNew), { conflict: true, kind: 'unsaved-draft', title: '' })
  assert.deepEqual(classifyLibraryHandoffConflict(blank, { hasPendingFinal: true }), {
    conflict: true,
    kind: 'unsaved-draft',
    title: '',
  })

  // 3. Opened saved routine WITHOUT any edits -> MUST still be protected as editing-clean!
  let lib = createLibraryState({ mode: 'serve' })
  for (let i = 0; i < 3; i++) lib = confirmLibraryCard(lib, getLibraryStepView(lib).cards[0])
  const savedRecord = {
    ...toLibrarySaveDraft(lib),
    id: 'routine-existing-1',
    revision: 2,
    title: '我常用的发球抢攻',
    status: 'using',
    category: '比赛',
    note: '',
  }
  const untouchedEditing = fromRoutine(savedRecord)
  assert.deepEqual(classifyLibraryHandoffConflict(untouchedEditing), {
    conflict: true,
    kind: 'editing-clean',
    title: '我常用的发球抢攻',
  })

  // 4. Opened saved routine WITH unsaved modification -> editing-dirty!
  const dirtyEditing = updateServe(untouchedEditing, { pace: 'fast' })
  assert.deepEqual(classifyLibraryHandoffConflict(dirtyEditing), {
    conflict: true,
    kind: 'editing-dirty',
    title: '我常用的发球抢攻',
  })
  assert.deepEqual(classifyLibraryHandoffConflict(untouchedEditing, { hasPendingFinal: true }), {
    conflict: true,
    kind: 'editing-dirty',
    title: '我常用的发球抢攻',
  })
})

test('源码回归：套路库保存成功不出现再次保存诱导，SaveRoutineDialog 具备同步并发与卸载旧响应保护', () => {
  const libJsx = fs.readFileSync(new URL('./beginner-library.jsx', import.meta.url), 'utf8')
  const managerJsx = fs.readFileSync(new URL('./routine-manager.jsx', import.meta.url), 'utf8')
  const wbJsx = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(libJsx, /再次保存到我的笔记/)
  assert.match(libJsx, /blib-saved-status/)
  assert.match(libJsx, /blib-next-route-btn/)
  assert.match(managerJsx, /inFlightRef/)
  assert.match(managerJsx, /completedRef/)
  assert.match(managerJsx, /requestSeqRef/)
  assert.match(wbJsx, /blib-toast/)
  assert.match(wbJsx, /librarySaveTokenRef/)
})

test('套路库切卡步进与全局方向键守卫：单张/两张边界不越界、多张循环、不劫持输入控件顶栏和弹窗', () => {
  // 1. Single card stays at 0
  assert.equal(stepLibraryCardIndex(0, 1, 1), 0)
  assert.equal(stepLibraryCardIndex(0, -1, 1), 0)

  // 2. Two cards clamp cleanly at boundaries (matches disabled edge arrows & drag resistance)
  assert.equal(stepLibraryCardIndex(0, -1, 2), 0)
  assert.equal(stepLibraryCardIndex(0, 1, 2), 1)
  assert.equal(stepLibraryCardIndex(1, 1, 2), 1)
  assert.equal(stepLibraryCardIndex(1, -1, 2), 0)

  // 3. 3+ cards cycle cleanly
  assert.equal(stepLibraryCardIndex(0, -1, 3), 2)
  assert.equal(stepLibraryCardIndex(2, 1, 3), 0)
  assert.equal(stepLibraryCardIndex(0, -1, 5), 4)
  assert.equal(stepLibraryCardIndex(4, 1, 5), 0)

  const makeTarget = ({ tagName = 'DIV', role = null, ce = null, isContentEditable = false, inShell = false, inBlocked = false } = {}) => ({
    tagName,
    isContentEditable,
    getAttribute: name => (name === 'role' ? role : name === 'contenteditable' ? ce : null),
    closest: selector => {
      if (selector === '.blib-shell') return inShell ? {} : null
      return inBlocked ? {} : null
    },
  })

  // Allowed without prior card click: body, html, deck/button inside .blib-shell
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), true)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowLeft' }, { count: 2, hasOpenOverlay: false, target: makeTarget({ tagName: 'HTML' }) }), true)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BUTTON', inShell: true }) }), true)

  // Blocked when count <= 1, blocked flag, overlay open, non-arrow, modifiers, composing, or prevented
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 1, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 3, blocked: true, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 3, hasOpenOverlay: true, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'Enter' }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowLeft', altKey: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight', metaKey: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight', ctrlKey: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight', shiftKey: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight', isComposing: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)
  assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight', defaultPrevented: true }, { count: 3, hasOpenOverlay: false, target: makeTarget({ tagName: 'BODY' }) }), false)

  // Blocked on inputs, selects, textareas, contenteditable, ARIA arrow controls, topbar/toast/dialog ancestors, or controls outside .blib-shell
  for (const target of [
    makeTarget({ tagName: 'INPUT', inShell: true }),
    makeTarget({ tagName: 'TEXTAREA', inShell: true }),
    makeTarget({ tagName: 'SELECT', inShell: true }),
    makeTarget({ tagName: 'DIV', isContentEditable: true, inShell: true }),
    makeTarget({ tagName: 'DIV', ce: 'true', inShell: true }),
    makeTarget({ tagName: 'BUTTON', role: 'switch', inShell: true }),
    makeTarget({ tagName: 'BUTTON', role: 'menuitem', inShell: true }),
    makeTarget({ tagName: 'DIV', role: 'slider', inShell: true }),
    makeTarget({ tagName: 'BUTTON', role: 'tab', inShell: true }),
    makeTarget({ tagName: 'BUTTON', inBlocked: true }),
    makeTarget({ tagName: 'BUTTON', inShell: false }),
  ]) {
    assert.equal(shouldHandleLibraryArrowKey({ key: 'ArrowRight' }, { count: 3, hasOpenOverlay: false, target }), false)
  }
})

test('非默认手别/胶皮回显：默认双右双反为空，极端组合区分我/对手与正反手，不支持的默认胶面给出简化反馈', () => {
  // 1. Default right/right double-inverted -> null (no permanent clutter!)
  const defState = createLibraryState({ mode: 'serve', myHand: 'right', hand: 'right', rubbers: {} })
  assert.equal(describeLibrarySetup(defState), null)

  // 2. Single-side non-default cases distinguish me/opponent & FH/BH clearly
  const meLeft = describeLibrarySetup(createLibraryState({ myHand: 'left' }))
  assert.equal(meLeft.myPart, '我左手')
  assert.equal(meLeft.opponentPart, null)
  assert.equal(meLeft.longPipsRestricted, false)

  const meBhRaw = describeLibrarySetup(createLibraryState({ rubbers: { me: { bh: 'raw' } } }))
  assert.equal(meBhRaw.myPart, '我反手生胶')
  assert.equal(meBhRaw.opponentPart, null)

  const meFhShort = describeLibrarySetup(createLibraryState({ rubbers: { me: { fh: 'short' } } }))
  assert.equal(meFhShort.myPart, '我正手正胶')

  const meBothRaw = describeLibrarySetup(createLibraryState({ rubbers: { me: { fh: 'raw', bh: 'raw' } } }))
  assert.equal(meBothRaw.myPart, '我双生胶')

  const oppBhLong = describeLibrarySetup(createLibraryState({ rubbers: { opponent: { bh: 'longOx' } } }))
  assert.equal(oppBhLong.myPart, null)
  assert.equal(oppBhLong.opponentPart, '对手反手长胶')
  assert.equal(oppBhLong.longPipsRestricted, true)
  assert.equal(oppBhLong.restrictionTag, '8 球')

  // 3. Extreme combination: both left-handed + different non-inverted rubbers on all 4 faces
  const extreme = describeLibrarySetup(createLibraryState({
    myHand: 'left',
    hand: 'left',
    rubbers: {
      me: { fh: 'longOx', bh: 'raw' },
      opponent: { fh: 'longOx', bh: 'short' },
    },
  }))
  assert.equal(extreme.myPart, '我左手·正长胶/反生胶')
  assert.equal(extreme.opponentPart, '对手左手·正长胶/反正胶')
  assert.equal(extreme.restrictionTag, '8 球')
  assert.match(extreme.ariaLabel, /我方左手.*正手长胶（单胶皮）.*反手生胶/)
  assert.match(extreme.ariaLabel, /对手左手.*正手长胶（单胶皮）.*反手正胶/)

  // 4. Unsupported personal default rubbers produce clear simplification notice without mutating input
  assert.equal(describeBeginnerRubberSimplification({ myHand: 'right', rubbers: { me: { fh: 'inverted', bh: 'raw' } } }), null)
  assert.equal(describeBeginnerRubberSimplification({ myHand: 'left', rubbers: { me: { fh: 'short', bh: 'longOx' } } }), null)

  const rawAnti = { myHand: 'right', rubbers: { me: { fh: 'softAnti', bh: 'softAnti' } } }
  const antiInfo = describeBeginnerRubberSimplification(rawAnti)
  assert.ok(antiInfo)
  assert.equal(antiInfo.shortLabel, '默认软防弧暂按反胶展示')
  assert.match(antiInfo.detailNote, /软防弧.*反胶.*自己编/)
  assert.equal(rawAnti.rubbers.me.fh, 'softAnti', '不得改写原个人默认')

  const mixedUnsupported = describeBeginnerRubberSimplification({
    myHand: 'right',
    rubbers: { me: { fh: 'hardAnti', bh: 'longSponge' } },
  })
  assert.ok(mixedUnsupported)
  assert.equal(mixedUnsupported.items.length, 2)
  assert.match(mixedUnsupported.shortLabel, /正手硬防弧→反胶/)
  assert.match(mixedUnsupported.shortLabel, /反手长胶（带海绵）→长胶/)
  assert.match(mixedUnsupported.detailNote, /长胶（单胶皮）/)
})

test('我接发开局明确对手发球与第三批文案/样式/占位回归检查', () => {
  // 1. Receive mode step 0 captions explicitly identify opponent serve (including opponent long pips)
  const serveNormal = getLibraryStepView(createLibraryState({ mode: 'serve' }))
  assert.equal(libraryServeCardCaption(serveNormal.cards[0], 'serve'), '顺旋')

  const recvPendulum = getLibraryStepView(createLibraryState({ mode: 'receive' }))
  assert.equal(libraryServeCardCaption(recvPendulum.cards[0], 'receive'), '对手发球 · 顺旋')

  const recvPlain = getLibraryStepView(selectLibraryFamily(createLibraryState({ mode: 'receive' }), 'plain'))
  assert.equal(libraryServeCardCaption(recvPlain.cards[0], 'receive'), '对手发球')

  const recvOppLongPlain = getLibraryStepView(
    selectLibraryFamily(createLibraryState({ mode: 'receive', rubbers: { opponent: { fh: 'longOx' } } }), 'plain'),
  )
  assert.equal(libraryServeCardCaption(recvOppLongPlain.cards[0], 'receive'), '对手长胶 · 下旋动作')

  const recvOppLongTopspin = getLibraryStepView(
    selectLibraryFamily(createLibraryState({ mode: 'receive', rubbers: { opponent: { fh: 'longOx' } } }), 'topspin'),
  )
  assert.equal(libraryServeCardCaption(recvOppLongTopspin.cards[0], 'receive'), '对手长胶 · 奔球')

  // 2. Source regression checks for Batch 3 polish & disambiguation
  const libJsx = fs.readFileSync(new URL('./beginner-library.jsx', import.meta.url), 'utf8')
  const libCss = fs.readFileSync(new URL('./beginner-library.css', import.meta.url), 'utf8')
  const wbJsx = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  const catJsx = fs.readFileSync(new URL('./category-picker.jsx', import.meta.url), 'utf8')

  assert.match(libJsx, /blib-orientation-guide/)
  assert.match(libJsx, /我方（左）/)
  assert.match(libJsx, /对手（右）/)
  assert.match(libJsx, /不保存，结束教程/)
  assert.doesNotMatch(libJsx, /放弃并结束教程/)
  assert.match(libJsx, /blib-setup-badge/)
  assert.match(libJsx, /blib-single-note/)
  assert.match(libCss, /blib-card-surface[\s\S]*mask:/)
  assert.doesNotMatch(libCss, /\.blib-stub::after/)
  assert.match(libCss, /\.rally-app\[data-library\] \.web-account-button/)
  assert.match(wbJsx, /重选教程发球/)
  assert.match(wbJsx, /用当前发球自编/)
  assert.match(wbJsx, /修改会保留在当前套路库练习中（不覆盖「自己编」草稿）/)
  assert.match(wbJsx, /player-simplification-note/)
  assert.match(wbJsx, /inPractice && !libraryDone/)
  assert.match(catJsx, /placeholder = "选填"/)
})

test('套路库删除已保存记录后消除虚假已保存并允许新 ID 重存；异步未刷新或加载失败不误清', () => {
  let seq = 0
  const nextId = () => `rec-${++seq}`

  let st = createLibraryState({ mode: 'serve', myHand: 'right', hand: 'right' })
  for (let i = 0; i < 3; i++) {
    st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
  }
  assert.equal(st.step, 'done')

  const attempt1 = prepareLibrarySaveAttempt(st, nextId)
  assert.equal(attempt1.saveId, 'rec-1')
  const saved = markLibraryRouteSaved(attempt1.state, { id: 'rec-1', title: '我的顺旋套路' })
  assert.equal(saved.savedRecord.id, 'rec-1')

  // 1. Before async records load / while post-save refresh is still pending / when refresh fails -> MUST NOT clear!
  const beforeLoaded = reconcileLibrarySavedRecord(saved, [], {
    recordsLoaded: false,
    recordsVersion: 0,
    savedAtVersion: 0,
    hasSeenRecord: false,
  })
  assert.equal(beforeLoaded, saved, '列表尚未加载完成时绝不能误清已保存状态')
  assert.equal(prepareLibrarySaveAttempt(beforeLoaded, nextId).alreadySaved, true)

  const staleBeforePostSaveRefresh = reconcileLibrarySavedRecord(saved, [{ id: 'other-1', title: '其他' }], {
    recordsLoaded: true,
    recordsVersion: 3,
    savedAtVersion: 3,
    hasSeenRecord: false,
  })
  assert.equal(staleBeforePostSaveRefresh, saved, '保存后的异步刷新未返回或加载失败（版本号未推进）时绝不能误清')
  assert.equal(prepareLibrarySaveAttempt(staleBeforePostSaveRefresh, nextId).alreadySaved, true)

  // 2. Post-save list arrives with the saved record -> keeps saved state and syncs renamed title
  const renamed = reconcileLibrarySavedRecord(saved, [{ id: 'rec-1', title: '改名后的顺旋套路' }], {
    recordsLoaded: true,
    recordsVersion: 4,
    savedAtVersion: 3,
    hasSeenRecord: true,
  })
  assert.equal(renamed.savedRecord.title, '改名后的顺旋套路')

  // 3. Direct delete of a DIFFERENT record does not clear our saved record
  assert.equal(clearLibrarySavedRecord(renamed, 'other-1'), renamed)

  // 4. Direct delete of the saved record immediately clears saved state; route stays on 'done' and re-saves with a NEW ID!
  const afterDirectDelete = clearLibrarySavedRecord(renamed, 'rec-1')
  assert.equal(afterDirectDelete.step, 'done')
  assert.equal(afterDirectDelete.savedRecord, null)
  assert.equal(afterDirectDelete.savedRouteKey, null)
  assert.equal(afterDirectDelete.pendingSaveId, null)

  const attempt2 = prepareLibrarySaveAttempt(afterDirectDelete, nextId)
  assert.equal(attempt2.alreadySaved, false)
  assert.ok(attempt2.draft)
  assert.equal(attempt2.saveId, 'rec-2', '删除后原线路重新保存必须分配新 ID')

  // 5. Authoritative post-delete list refresh (e.g., deleted in another tab) also clears saved state cleanly
  const afterExternalDelete = reconcileLibrarySavedRecord(renamed, [{ id: 'other-1', title: '其他' }], {
    recordsLoaded: true,
    recordsVersion: 5,
    savedAtVersion: 3,
    hasSeenRecord: true,
  })
  assert.equal(afterExternalDelete.savedRecord, null)
  assert.equal(afterExternalDelete.savedRouteKey, null)

  // 6. Source wiring check: RoutineManager forwards onDeleted and workbench handles immediate + authoritative sync
  const managerJsx = fs.readFileSync(new URL('./routine-manager.jsx', import.meta.url), 'utf8')
  const wbJsx = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  assert.match(managerJsx, /onDeleted\?\.\(deletedItem\)/)
  assert.match(wbJsx, /clearLibrarySavedRecord\(prev, deletedItem\.id\)/)
  assert.match(wbJsx, /reconcileLibrarySavedRecord\(prev, recordsState\.items/)
})

test('刷新完成页后回退各板按真实匹配恢复非首卡索引（覆盖反手长胶反手刮与接发多板）', () => {
  // 1. User repro: 双右我双反对方反手长胶，我发不转反手长 -> 第二板选非首卡「反手刮 → 反手长」-> 第三板选「反手拉 → 反手长」-> 完成 -> 刷新 -> 点第二板回原卡
  let st = createLibraryState({
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    rubbers: { me: { fh: 'inverted', bh: 'inverted' }, opponent: { fh: 'inverted', bh: 'longOx' } },
  })
  st = selectLibraryFamily(st, 'plain')
  const v0 = getLibraryStepView(st)
  const nbIdx = v0.cards.findIndex(c => c.key === 'plainnb')
  assert.ok(nbIdx > 0, 'plainnb 应为非首卡以同时验证第 1 板索引恢复')
  st = confirmLibraryCard(setLibraryPreview(st, nbIdx), v0.cards[nbIdx])

  const v1 = getLibraryStepView(st)
  const scrapeIdx = v1.cards.findIndex(c => c.tech === 'bhScrape' && c.zone === 'bh-long')
  assert.ok(scrapeIdx > 0, '反手刮 → 反手长 应为非首卡')
  st = confirmLibraryCard(setLibraryPreview(st, scrapeIdx), v1.cards[scrapeIdx])

  const v2 = getLibraryStepView(st)
  const loopIdx = v2.cards.findIndex(c => c.tech === 'bhLoopTop' && c.zone === 'bh-long')
  assert.ok(loopIdx >= 0)
  st = confirmLibraryCard(setLibraryPreview(st, loopIdx), v2.cards[loopIdx])
  assert.equal(st.step, 'done')

  // Simulate full browser refresh via session snapshot restore
  const snap = serializeLibrarySession(st, { viewMode: 'library' })
  const restored = restoreLibraryState(snap)
  assert.ok(restored?.state)
  assert.equal(restored.state.step, 'done')
  assert.equal(restored.state.selectedCards[1].previewIndex, scrapeIdx)

  // Click board 2 after refresh -> MUST restore 反手刮 → 反手长 (scrapeIdx), NOT index 0!
  const rewoundB2 = rewindLibraryStep(restored.state, 1)
  assert.equal(rewoundB2.step, 1)
  assert.equal(rewoundB2.previewIndex, scrapeIdx)
  assert.equal(getLibraryStepView(rewoundB2).activeCard.title, '反手刮 → 反手长')

  // Click board 1 after refresh -> restores plainnb (nbIdx)
  const rewoundB1 = rewindLibraryStep(restored.state, 0)
  assert.equal(rewoundB1.step, 0)
  assert.equal(rewoundB1.previewIndex, nbIdx)
  assert.equal(getLibraryStepView(rewoundB1).activeCard.key, 'plainnb')

  // Even if stored previewIndex on selectedCards[1] is stale (0), rewindLibraryStep matches by real card identity!
  const stalePreviewState = {
    ...restored.state,
    selectedCards: restored.state.selectedCards.map((c, i) => (i === 1 ? { ...c, previewIndex: 0 } : c)),
  }
  const matchedRewind = rewindLibraryStep(stalePreviewState, 1)
  assert.equal(matchedRewind.previewIndex, scrapeIdx)
  assert.equal(getLibraryStepView(matchedRewind).activeCard.title, '反手刮 → 反手长')

  // 2. Receive mode (4 boards): select non-first cards on B1, B2, B3, B4 -> refresh -> every board rewinds to its exact original card!
  let rcv = createLibraryState({ mode: 'receive', myHand: 'right', hand: 'right' })
  rcv = selectLibraryFamily(rcv, 'hook')
  const chosenIndices = []
  const chosenTitles = []
  for (let step = 0; step < 4; step++) {
    const view = getLibraryStepView(rcv)
    const pickIdx = view.cards.length > 1 ? view.cards.length - 1 : 0
    chosenIndices.push(pickIdx)
    chosenTitles.push(view.cards[pickIdx].title)
    rcv = confirmLibraryCard(setLibraryPreview(rcv, pickIdx), view.cards[pickIdx])
  }
  assert.equal(rcv.step, 'done')
  const rcvRestored = restoreLibraryState(serializeLibrarySession(rcv, { viewMode: 'library' }))
  assert.equal(rcvRestored.state.step, 'done')
  for (let step = 0; step < 4; step++) {
    const rw = rewindLibraryStep(rcvRestored.state, step)
    assert.equal(rw.step, step)
    assert.equal(rw.previewIndex, chosenIndices[step], `receive step ${step} should restore exact index`)
    assert.equal(getLibraryStepView(rw).activeCard.title, chosenTitles[step])
  }
})

test('套路库手势轴锁与提交判定：死区放行轻点、斜滑模糊偏纵、已滚动/不可取消必锁纵、仅横锁超阈值提交', () => {
  // 1. Small tap jitter stays unlocked (null) so light taps work
  assert.equal(decideDeckGestureAxis(0, 0, { pointerType: 'touch' }), null)
  assert.equal(decideDeckGestureAxis(4, 4, { pointerType: 'touch' }), null)
  assert.equal(decideDeckGestureAxis(8, 2, { pointerType: 'touch' }), null)
  assert.equal(decideDeckGestureAxis(3, 3, { pointerType: 'mouse' }), null)

  // 2. Touch ambiguous diagonals (45° and ~38°) bias toward vertical ('y')
  assert.equal(decideDeckGestureAxis(8, 8, { pointerType: 'touch' }), 'y')
  assert.equal(decideDeckGestureAxis(-10, -10, { pointerType: 'touch' }), 'y')
  assert.equal(decideDeckGestureAxis(10, 8, { pointerType: 'touch' }), 'y')
  assert.equal(decideDeckGestureAxis(-11, 8, { pointerType: 'touch' }), 'y')
  assert.equal(decideDeckGestureAxis(0, 10, { pointerType: 'touch' }), 'y')

  // 3. Touch decisive horizontal swipes lock to 'x'
  assert.equal(decideDeckGestureAxis(10, 0, { pointerType: 'touch' }), 'x')
  assert.equal(decideDeckGestureAxis(-12, 4, { pointerType: 'touch' }), 'x')
  assert.equal(decideDeckGestureAxis(14, -9, { pointerType: 'touch' }), 'x')

  // 4. Touch already scrolled vertically or latched non-cancelable MUST lock to 'y' even with large dx (mutual exclusion)
  assert.equal(decideDeckGestureAxis(30, 2, { pointerType: 'touch', scrolledY: true }), 'y')
  assert.equal(decideDeckGestureAxis(-40, 0, { pointerType: 'touch', cancelable: false, startedCancelable: true }), 'y')
  // Momentum-halting touchstart (startedCancelable: false, not scrolled) waits for cancelable: true on horizontal swipe, locks 'y' on vertical
  assert.equal(decideDeckGestureAxis(-26, -3, { pointerType: 'touch', cancelable: false, startedCancelable: false, scrolledY: false }), null)
  assert.equal(decideDeckGestureAxis(-4, -18, { pointerType: 'touch', cancelable: false, startedCancelable: false, scrolledY: false }), 'y')

  // 5. Mouse distinguishes horizontal drag vs vertical drag
  assert.equal(decideDeckGestureAxis(7, 2, { pointerType: 'mouse' }), 'x')
  assert.equal(decideDeckGestureAxis(3, 8, { pointerType: 'mouse' }), 'y')

  // 6. Commit rule: requires locked === 'x', not at edge, and |dx| >= threshold
  assert.equal(shouldCommitDeckSwipe(-50, { locked: 'x', atEdge: false }), true)
  assert.equal(shouldCommitDeckSwipe(38, { locked: 'x', atEdge: false }), true)
  assert.equal(shouldCommitDeckSwipe(37, { locked: 'x', atEdge: false }), false)
  assert.equal(shouldCommitDeckSwipe(-80, { locked: 'x', atEdge: true }), false)
  assert.equal(shouldCommitDeckSwipe(-100, { locked: 'y', atEdge: false }), false)
  assert.equal(shouldCommitDeckSwipe(-100, { locked: 'cancelled', atEdge: false }), false)
  assert.equal(shouldCommitDeckSwipe(-100, { locked: null, atEdge: false }), false)
})

test('套路库虚拟轨道与槽位窗口：覆盖 1/2/3/4/5 张、首尾循环不横穿中央、快切反向与页码跳切', () => {
  // 1. Single card: only active slot 0
  assert.deepEqual(buildLibraryDeckSlots(0, 1), [{ slot: 0, cardIndex: 0, offset: 0, stage: 'active' }])
  assert.equal(resolveLibraryTrackStep(0, 0, 1, 1), 0)

  // 2. Two cards: bounded, no wrapping, both cards always mounted
  assert.deepEqual(
    buildLibraryDeckSlots(0, 2).map(s => [s.slot, s.cardIndex, s.offset, s.stage]),
    [[0, 0, 0, 'active'], [1, 1, 1, 'side']],
  )
  assert.deepEqual(
    buildLibraryDeckSlots(1, 2).map(s => [s.slot, s.cardIndex, s.offset, s.stage]),
    [[0, 0, -1, 'side'], [1, 1, 0, 'active']],
  )
  assert.equal(resolveLibraryTrackStep(0, 1, 2, 1), 1)
  assert.equal(resolveLibraryTrackStep(1, 1, 2, 1), 1)
  assert.equal(resolveLibraryTrackStep(1, 0, 2, -1), 0)

  // 3. Three cards (e.g. tutorial 3-pick-1): wrapping forward keeps every slot monotonic, never jumping -1 -> +1!
  let v3 = 0
  const s3Before = new Map(buildLibraryDeckSlots(v3, 3).map(s => [s.slot, s]))
  assert.equal(s3Before.get(0).cardIndex, 0)
  assert.equal(s3Before.get(1).cardIndex, 1)
  assert.equal(s3Before.get(-1).cardIndex, 2)
  assert.equal(s3Before.get(2).cardIndex, 2)
  assert.equal(s3Before.get(2).stage, 'outer')

  // Step right 0 -> 1 -> 2 -> 0 (full wrap) and reverse 0 -> 2
  for (const [target, dir, expectedV] of [[1, 1, 1], [2, 1, 2], [0, 1, 3], [2, -1, 2], [1, -1, 1]]) {
    const prevSlots = new Map(buildLibraryDeckSlots(v3, 3).map(s => [s.slot, s]))
    v3 = resolveLibraryTrackStep(v3, target, 3, dir)
    assert.equal(v3, expectedV)
    const nextSlots = buildLibraryDeckSlots(v3, 3)
    for (const cur of nextSlots) {
      const prev = prevSlots.get(cur.slot)
      if (prev) {
        assert.equal(cur.offset - prev.offset, -dir, '同一槽位每次单步位移必须严格为 ±1，绝不横穿中央')
      }
    }
    // Entering side card MUST already have existed in prevSlots at outer stage (no abrupt pop-in!)
    const enteringOffset = dir > 0 ? 1 : -1
    const entering = nextSlots.find(s => s.offset === enteringOffset)
    assert.equal(prevSlots.get(entering.slot)?.stage, 'outer', '新进入侧卡必须提前在 outer 槽位就绪')
  }

  // 4. Five cards (e.g. pendulum opening deck): forward, backward wrap (0 -> 4), and pill jumps (0 -> 2, 0 -> 3)
  let v5 = 0
  // Backward wrap 0 -> 4 uses -1 (never +4)
  v5 = resolveLibraryTrackStep(v5, 4, 5, null)
  assert.equal(v5, -1)
  const slotsAtNeg1 = buildLibraryDeckSlots(v5, 5)
  assert.equal(slotsAtNeg1.find(s => s.offset === 0).cardIndex, 4)
  assert.equal(slotsAtNeg1.find(s => s.offset === 1).cardIndex, 0)
  assert.equal(slotsAtNeg1.find(s => s.offset === -1).cardIndex, 3)
  assert.equal(slotsAtNeg1.find(s => s.offset === -2).cardIndex, 2)
  assert.equal(slotsAtNeg1.find(s => s.offset === 2).cardIndex, 1)

  // Pill jump from 0 -> 2 (+2) and 0 -> 3 (-2): new side card (+1 or -1) was ALREADY mounted at ±3!
  const prev5 = new Map(buildLibraryDeckSlots(0, 5).map(s => [s.slot, s]))
  const vJumpRight = resolveLibraryTrackStep(0, 2, 5, null)
  assert.equal(vJumpRight, 2)
  const afterJumpRight = buildLibraryDeckSlots(vJumpRight, 5)
  for (const s of afterJumpRight.filter(x => Math.abs(x.offset) <= 1)) {
    assert.ok(prev5.has(s.slot), `2 步跳切后可见槽位 ${s.slot} 必须已提前挂载`)
  }
  const vJumpLeft = resolveLibraryTrackStep(0, 3, 5, null)
  assert.equal(vJumpLeft, -2)
  const afterJumpLeft = buildLibraryDeckSlots(vJumpLeft, 5)
  for (const s of afterJumpLeft.filter(x => Math.abs(x.offset) <= 1)) {
    assert.ok(prev5.has(s.slot), `左向 2 步跳切后可见槽位 ${s.slot} 必须已提前挂载`)
  }

  // 5. Four cards: symmetric wrap in both directions without center crossing
  let v4 = 0
  for (const dir of [1, 1, 1, 1, -1, -1]) {
    const target = ((v4 + dir) % 4 + 4) % 4
    const prev = new Map(buildLibraryDeckSlots(v4, 4).map(s => [s.slot, s]))
    v4 = resolveLibraryTrackStep(v4, target, 4, dir)
    const next = buildLibraryDeckSlots(v4, 4)
    for (const s of next) {
      if (prev.has(s.slot)) assert.equal(s.offset - prev.get(s.slot).offset, -dir)
    }
  }
})
