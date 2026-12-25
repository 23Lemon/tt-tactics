import assert from 'node:assert/strict'
import test from 'node:test'
import {
  advanceLibraryTutorial,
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
import { fromRoutine, getStatus, toRoutinePayload } from './rally-domain.mjs'
import { exportRoutine, importRoutine } from '../../lib/table-tennis/sharing.mjs'

test('新手套路库完整闭环：发球/接发、预览、选定、回退改选、保存分享重开往返与继续自编', () => {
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
  st = confirmLibraryCard(st, v1.cards[1])
  assert.equal(st.step, 2)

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

test('实操教程按 顺旋侧下反手长 → 上旋奔球中间长 → 不转正手短 依次进行，支持保存/放弃/跳过且长胶不可绕过', () => {
  let st = createLibraryState({ mode: 'serve', startTutorial: true })
  let v = getLibraryStepView(st)
  assert.equal(v.tutorialInfo.active, true)
  assert.equal(v.tutorialInfo.current, 1)
  assert.equal(v.tutorialInfo.total, 3)
  assert.equal(v.cards.length, 1)
  assert.equal(v.cards[0].key, 'pendulumub')

  // Complete tutorial 1 and save -> advances to tutorial 2 (topspinam)
  st = confirmLibraryCard(st, v.cards[0])
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
  st = confirmLibraryCard(st, getLibraryStepView(st).cards[0])
  assert.equal(st.step, 'done')
  let adv = advanceLibraryTutorial(st, { saved: true })
  assert.equal(adv.completed, false)
  st = adv.state
  v = getLibraryStepView(st)
  assert.equal(v.tutorialInfo.current, 2)
  assert.equal(v.cards[0].key, 'topspinam')

  // Discard tutorial 2 -> advances to tutorial 3 (plainnf)
  adv = advanceLibraryTutorial(st, { saved: false })
  assert.equal(adv.completed, false)
  st = adv.state
  v = getLibraryStepView(st)
  assert.equal(v.tutorialInfo.current, 3)
  assert.equal(v.cards[0].key, 'plainnf')

  // Complete tutorial 3 -> tutorial finishes cleanly
  adv = advanceLibraryTutorial(st, { saved: true })
  assert.equal(adv.completed, true)
  assert.equal(adv.state.tutorial, null)
  assert.equal(adv.savedCount, 2)

  // LongOx anti-bypass during tutorial 1 (pendulumub) and during sidespin serve (hooktf)
  let bypass = createLibraryState({ mode: 'serve', startTutorial: true })
  assert.equal(getLibraryStepView(bypass).cards[0].key, 'pendulumub')
  // Switch opponent BH to longOx while in tutorial 1 -> MUST immediately drop pendulumub and move to topspinam!
  bypass = updateLibraryRubber(bypass, 'opponent', 'bh', 'longOx')
  let bv = getLibraryStepView(bypass)
  assert.equal(bv.longPipsRestricted, true)
  assert.equal(bv.tutorialInfo.total, 2)
  assert.equal(bv.cards[0].key, 'topspinam')
  assert.deepEqual(bv.families, ['plain', 'topspin'])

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
