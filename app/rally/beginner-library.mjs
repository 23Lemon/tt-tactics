import {
  BEGINNER_RUBBER_OPTIONS,
  BEGINNER_SERVE_BY_KEY,
  beginnerFamiliesFor,
  beginnerServesFor,
  beginnerTutorialKeysFor,
  hasOpponentLongPips,
  isServeAllowedForHands,
  normalizeBeginnerRubberId,
  normalizeBeginnerRubbers,
} from '../../lib/table-tennis/beginner-serves.mjs'
import { STROKES } from '../../lib/table-tennis/catalog.mjs'
import { RUBBERS, rubberFor } from '../../lib/table-tennis/rubbers.mjs'
import { evaluateBeginnerBoard } from '../../lib/table-tennis/beginner-policy.mjs'
import { mergeDefaultRubbersForMe } from '../../lib/table-tennis/preferences.mjs'
import {
  buildRoutineSteps,
  chooseStroke,
  createDraft,
  getAnalysis,
  getStatus,
  goTo,
  hasUnsavedWork,
  setHands,
  setRubber,
  updateServe,
} from './rally-domain.mjs'

export function libraryStepCount(mode) {
  return mode === 'receive' ? 4 : 3
}

export function libraryStepHeading(mode, step) {
  if (step === 'done') {
    return { title: '完整套路', prompt: '可回放球路、保存到我的笔记，或继续自编微调' }
  }
  if (mode === 'serve') {
    const map = [
      { title: '我的发球', prompt: '左右切换选发球，确认后看对手常见接法' },
      { title: '对手接发', prompt: '先看对手常见回球，选一条进入我的第三板' },
      { title: '我的第三板', prompt: '选定第三板衔接，拼出完整一三板套路' },
    ]
    return map[step] || map[0]
  }
  const map = [
    { title: '对手发球', prompt: '左右切换选对方发球，确认后看怎么接' },
    { title: '我的接发', prompt: '优先主动上手或控制落点，选定进入对手第三板' },
    { title: '对手第三板', prompt: '预判对手常见衔接，选一条进入我的第四板' },
    { title: '我的第四板', prompt: '选定第四板应对，拼出完整二四板套路' },
  ]
  return map[step] || map[0]
}

function serveKeyFromStep(step0) {
  if (!step0?.family || !step0?.spin || !step0?.zone) return null
  for (const spec of Object.values(BEGINNER_SERVE_BY_KEY)) {
    if (spec.family === step0.family && spec.spin === step0.spin && spec.zone === step0.zone) {
      return spec.key
    }
  }
  return null
}

function createFreshDraft(mode, myHand, hand, rubbers) {
  return createDraft(mode, myHand, hand, normalizeBeginnerRubbers(rubbers))
}

export function createLibraryState({
  mode = 'serve',
  myHand = 'right',
  hand = 'right',
  rubbers = {},
  startTutorial = false,
} = {}) {
  const cleanMode = mode === 'receive' ? 'receive' : 'serve'
  const cleanRubbers = normalizeBeginnerRubbers(rubbers)
  const hands = { myHand, hand, rubbers: cleanRubbers }
  const families = beginnerFamiliesFor(hands)
  const tutorialKeys = beginnerTutorialKeysFor(hands)
  const tutorial = startTutorial && tutorialKeys.length
    ? { active: true, keys: tutorialKeys }
    : null
  const initialFamily = tutorial
    ? (BEGINNER_SERVE_BY_KEY[tutorial.keys[0]]?.family ?? families[0])
    : families[0]

  return sanitizeLibraryState({
    mode: cleanMode,
    myHand,
    hand,
    rubbers: cleanRubbers,
    family: initialFamily,
    step: 0,
    previewIndex: 0,
    draft: createFreshDraft(cleanMode, myHand, hand, cleanRubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
    tutorial,
  })
}

export function sanitizeLibraryState(state) {
  const cleanRubbers = normalizeBeginnerRubbers(state.rubbers)
  const hands = { myHand: state.myHand, hand: state.hand, rubbers: cleanRubbers }
  const families = beginnerFamiliesFor(hands)
  let next = cleanRubbers === state.rubbers ? state : { ...state, rubbers: cleanRubbers }
  let mustReset = false

  // 1. Sanitize tutorial choices against current opponent long-pips restriction (no bypass!)
  if (next.tutorial?.active) {
    const allowedKeys = beginnerTutorialKeysFor(hands)
    if (!allowedKeys.length) {
      next = { ...next, tutorial: null }
      mustReset = true
    } else {
      const prevKeys = Array.isArray(next.tutorial.keys) ? next.tutorial.keys : []
      const keysChanged =
        allowedKeys.length !== prevKeys.length ||
        allowedKeys.some((k, idx) => prevKeys[idx] !== k)
      if (keysChanged) {
        let nextPreview = next.previewIndex
        if (next.step === 0) {
          const prevKey = prevKeys[Math.min(next.previewIndex, Math.max(0, prevKeys.length - 1))]
          const preservedIdx = prevKey ? allowedKeys.indexOf(prevKey) : -1
          nextPreview = preservedIdx >= 0 ? preservedIdx : 0
        }
        next = {
          ...next,
          tutorial: { active: true, keys: allowedKeys },
          previewIndex: nextPreview,
          family: BEGINNER_SERVE_BY_KEY[allowedKeys[next.step === 0 ? nextPreview : 0]]?.family ?? families[0],
        }
      }
    }
  }

  // 2. Sanitize selected serve family
  if (!families.includes(next.family)) {
    next = { ...next, family: families[0] }
    mustReset = true
  }

  // 3. Sanitize active draft serve if already chosen
  const chosenServeKey = serveKeyFromStep(next.draft?.steps?.[0])
  if (chosenServeKey && !isServeAllowedForHands(chosenServeKey, hands)) {
    mustReset = true
  }

  if (mustReset) {
    return {
      ...next,
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(next.mode, next.myHand, next.hand, cleanRubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    }
  }

  return next
}

export function selectLibraryMode(state, nextMode) {
  const cleanMode = nextMode === 'receive' ? 'receive' : 'serve'
  if (cleanMode === state.mode) return state
  return sanitizeLibraryState({
    ...state,
    mode: cleanMode,
    step: 0,
    previewIndex: 0,
    draft: createFreshDraft(cleanMode, state.myHand, state.hand, state.rubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function selectLibraryFamily(state, family) {
  const families = beginnerFamiliesFor(state)
  if (!families.includes(family)) return state
  if (state.family === family && state.step === 0) return state
  return sanitizeLibraryState({
    ...state,
    family,
    step: 0,
    previewIndex: 0,
    draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function setLibraryPreview(state, index) {
  const clamped = Math.max(0, Number.isInteger(index) ? index : 0)
  if (clamped === state.previewIndex) return state
  return { ...state, previewIndex: clamped }
}

export function resetLibraryRoute(state) {
  return sanitizeLibraryState({
    ...state,
    step: 0,
    previewIndex: 0,
    draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function startLibraryTutorial(state) {
  const keys = beginnerTutorialKeysFor(state)
  if (!keys.length) return state
  return sanitizeLibraryState({
    ...state,
    step: 0,
    previewIndex: 0,
    family: BEGINNER_SERVE_BY_KEY[keys[0]].family,
    draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
    tutorial: { active: true, keys },
  })
}

export function skipLibraryTutorial(state) {
  if (!state.tutorial?.active) return state
  const families = beginnerFamiliesFor(state)
  return sanitizeLibraryState({
    ...state,
    tutorial: null,
    family: families.includes(state.family) ? state.family : families[0],
    step: 0,
    previewIndex: 0,
    draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
    selectedCards: [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function advanceLibraryTutorial(state, { saved = false } = {}) {
  if (!state.tutorial?.active) {
    return { state: resetLibraryRoute(state), completed: false }
  }
  const families = beginnerFamiliesFor(state)
  return {
    completed: true,
    savedCount: saved ? 1 : 0,
    state: sanitizeLibraryState({
      ...state,
      tutorial: null,
      family: families[0],
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    }),
  }
}

export function confirmLibraryCard(state, card) {
  if (!card) return state
  const total = libraryStepCount(state.mode)

  if (state.step === 0) {
    const base = createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers)
    const withServe = updateServe(base, card.shot)
    const status = getStatus(withServe)
    if (status.invalidIndex !== -1 || !withServe.steps[0]) return state
    return {
      ...state,
      family: card.family,
      step: 1,
      previewIndex: 0,
      draft: goTo(withServe, 1),
      selectedCards: [card],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    }
  }

  if (typeof state.step !== 'number' || state.step < 1 || state.step >= total) return state
  const focused = goTo(state.draft, state.step)
  const nextDraft = chooseStroke(focused, state.step, card.stepSpec)
  const status = getStatus(nextDraft)
  if (status.invalidIndex !== -1) return state

  const nextSelected = [...state.selectedCards.slice(0, state.step), { ...card, previewIndex: state.previewIndex }]
  const nextStep = state.step + 1
  if (nextStep >= total) {
    return {
      ...state,
      step: 'done',
      previewIndex: 0,
      draft: { ...nextDraft, active: -1 },
      selectedCards: nextSelected,
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    }
  }

  return {
    ...state,
    step: nextStep,
    previewIndex: 0,
    draft: goTo(nextDraft, nextStep),
    selectedCards: nextSelected,
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  }
}

function findMatchingReplyIndex(cards, target) {
  if (!Array.isArray(cards) || !cards.length || !target) return -1
  if (typeof target.id === 'string' && target.id) {
    const byId = cards.findIndex(c => c.id === target.id)
    if (byId >= 0) return byId
  }
  const tech = target.stepSpec?.tech ?? target.tech
  const zone = target.stepSpec?.zone ?? target.zone
  const face = target.stepSpec?.face ?? target.face
  if (tech && zone) {
    const bySpec = cards.findIndex(c =>
      (c.stepSpec?.tech ?? c.tech) === tech &&
      (c.stepSpec?.zone ?? c.zone) === zone &&
      (face ? c.stepSpec?.face === face : !c.stepSpec?.face),
    )
    if (bySpec >= 0) return bySpec
  }
  return -1
}

export function rewindLibraryStep(state, targetStep, preferences = []) {
  const currentNum = state.step === 'done' ? libraryStepCount(state.mode) : state.step
  if (!Number.isInteger(targetStep) || targetStep < 0 || targetStep >= currentNum) return state

  if (targetStep === 0) {
    const prevServe = state.selectedCards[0]
    const families = beginnerFamiliesFor(state)
    const fam = prevServe && families.includes(prevServe.family) ? prevServe.family : state.family
    let previewIndex = 0
    if (prevServe) {
      if (state.tutorial?.active) {
        const idx = state.tutorial.keys.indexOf(prevServe.key)
        if (idx >= 0) previewIndex = idx
      } else {
        const serves = beginnerServesFor(state.mode, state, fam)
        const idx = serves.findIndex(s => s.key === prevServe.key)
        if (idx >= 0) previewIndex = idx
      }
    }
    return sanitizeLibraryState({
      ...state,
      family: fam,
      step: 0,
      previewIndex,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  const truncatedSteps = state.draft.steps.slice(0, targetStep)
  const nextDraft = {
    ...state.draft,
    steps: truncatedSteps,
    active: targetStep,
    pendingStep: false,
  }
  const prevCard = state.selectedCards[targetStep] ?? null
  const rewoundBase = {
    ...state,
    step: targetStep,
    previewIndex: 0,
    draft: nextDraft,
    selectedCards: state.selectedCards.slice(0, targetStep),
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  }
  const boardView = getLibraryStepView(rewoundBase, preferences)
  const matchedIndex = findMatchingReplyIndex(boardView.cards, prevCard)
  const fallbackIndex =
    Number.isInteger(prevCard?.previewIndex) &&
    prevCard.previewIndex >= 0 &&
    prevCard.previewIndex < boardView.cards.length
      ? prevCard.previewIndex
      : 0
  return {
    ...rewoundBase,
    previewIndex: matchedIndex >= 0 ? matchedIndex : fallbackIndex,
  }
}

export function applyMyDefaultsToLibraryState(state, myDefaults) {
  if (!state || !myDefaults) return state
  if (state.step !== 0 || state.selectedCards.length > 0) return state
  const nextMyHand = myDefaults.myHand === 'left' ? 'left' : 'right'
  const merged = mergeDefaultRubbersForMe(state.rubbers, myDefaults.rubbers) ?? state.rubbers
  const nextRubbers = normalizeBeginnerRubbers(merged)
  if (
    state.myHand === nextMyHand &&
    (state.rubbers?.me?.fh ?? 'inverted') === (nextRubbers?.me?.fh ?? 'inverted') &&
    (state.rubbers?.me?.bh ?? 'inverted') === (nextRubbers?.me?.bh ?? 'inverted')
  ) {
    return state
  }
  return sanitizeLibraryState({
    ...state,
    myHand: nextMyHand,
    rubbers: nextRubbers,
    draft: createFreshDraft(state.mode, nextMyHand, state.hand, nextRubbers),
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function updateLibraryHands(state, patch) {
  const myHand = Object.hasOwn(patch, 'myHand') ? patch.myHand : state.myHand
  const hand = Object.hasOwn(patch, 'hand') ? patch.hand : state.hand
  if (myHand === state.myHand && hand === state.hand) return state

  if (state.step === 0 || !state.draft.steps[0]) {
    return sanitizeLibraryState({
      ...state,
      myHand,
      hand,
      draft: createFreshDraft(state.mode, myHand, hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  // Keep step 0 serve (mirrored for the new handedness) and rewind to step 1 to re-evaluate replies.
  const nextHandsDraft = setHands(state.draft, { myHand, hand })
  const status = getStatus(nextHandsDraft)
  const serveKey = serveKeyFromStep(nextHandsDraft.steps[0])
  if (status.invalidIndex !== -1 || !nextHandsDraft.steps[0] || !serveKey) {
    return sanitizeLibraryState({
      ...state,
      myHand,
      hand,
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(state.mode, myHand, hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  const refreshedServe = beginnerServesFor(state.mode, { myHand, hand, rubbers: state.rubbers })
    .find(s => s.key === serveKey)

  return sanitizeLibraryState({
    ...state,
    myHand,
    hand,
    step: 1,
    previewIndex: 0,
    draft: goTo(nextHandsDraft, 1),
    selectedCards: refreshedServe ? [serveCardFromSpec(refreshedServe)] : [],
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

export function updateLibraryRubber(state, actor, face, rubberId) {
  const nextRubbers = normalizeBeginnerRubbers({
    ...state.rubbers,
    [actor]: { ...state.rubbers[actor], [face]: rubberId },
  })
  if (JSON.stringify(nextRubbers) === JSON.stringify(state.rubbers)) return state

  const nextHands = { myHand: state.myHand, hand: state.hand, rubbers: nextRubbers }
  // If opponent switched to longOx and current serve or tutorial is sidespin, sanitize immediately!
  const chosenServeKey = serveKeyFromStep(state.draft.steps[0])
  if (chosenServeKey && !isServeAllowedForHands(chosenServeKey, nextHands)) {
    return sanitizeLibraryState({
      ...state,
      rubbers: nextRubbers,
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, nextRubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  if (state.step === 0 || !state.draft.steps[0]) {
    return sanitizeLibraryState({
      ...state,
      rubbers: nextRubbers,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, nextRubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  const normalizedId = nextRubbers[actor]?.[face] ?? 'inverted'
  const updatedDraft = setRubber(state.draft, actor, face, normalizedId)
  const st = getStatus(updatedDraft)

  // Determine how many completed steps remain valid and unaffected.
  let validLen = updatedDraft.steps.length
  if (st.invalidIndex >= 0) validLen = Math.min(validLen, st.invalidIndex)
  if (validLen < 1) {
    return sanitizeLibraryState({
      ...state,
      rubbers: nextRubbers,
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, nextRubbers),
      selectedCards: [],
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  const total = libraryStepCount(state.mode)
  const refreshedServe = chosenServeKey
    ? beginnerServesFor(state.mode, nextHands).find(s => s.key === chosenServeKey)
    : null
  const updatedSelected = state.selectedCards.slice(0, validLen)
  if (refreshedServe && updatedSelected[0]) {
    updatedSelected[0] = serveCardFromSpec(refreshedServe)
  }

  if (state.step === 'done' && validLen >= total && st.complete) {
    return sanitizeLibraryState({
      ...state,
      rubbers: nextRubbers,
      draft: { ...updatedDraft, active: -1 },
      selectedCards: updatedSelected,
      savedRouteKey: null,
      savedRecord: null,
      pendingSaveId: null,
    })
  }

  const nextStep = Math.min(validLen, total - 1)
  const trimmedDraft = {
    ...updatedDraft,
    steps: updatedDraft.steps.slice(0, nextStep),
    active: nextStep,
    pendingStep: false,
  }
  return sanitizeLibraryState({
    ...state,
    rubbers: nextRubbers,
    step: nextStep,
    previewIndex: 0,
    draft: trimmedDraft,
    selectedCards: updatedSelected.slice(0, nextStep),
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  })
}

function serveCardFromSpec(s) {
  return {
    id: s.key,
    kind: 'serve',
    key: s.key,
    family: s.family,
    familyName: s.familyName,
    spin: s.spin,
    spinLabel: s.spinLabel,
    cardHeading: s.cardHeading,
    spinDiffers: Boolean(s.spinDiffers),
    actionLabel: s.family === 'plain' ? s.actionLabel + '动作' : s.familyName,
    caption: s.actionCaption ?? (s.family === 'plain' ? '发球' : s.familyName),
    zone: s.zone,
    zoneLabel: s.zoneLabel,
    name: s.title,
    shortTitle: s.shortTitle,
    title: s.displayLabel,
    effort: '',
    tip: '',
    shot: s.shot,
    outcome: s.outcome,
  }
}

export function getLibraryStepView(state, preferences = []) {
  const safe = sanitizeLibraryState(state)
  const totalSteps = libraryStepCount(safe.mode)
  const families = beginnerFamiliesFor(safe)
  const heading = libraryStepHeading(safe.mode, safe.step)
  const longPipsRestricted = hasOpponentLongPips(safe)

  const tutorialInfo = safe.tutorial?.active
    ? {
        active: true,
        total: safe.tutorial.keys.length,
        keys: safe.tutorial.keys,
      }
    : null

  if (safe.step === 'done') {
    const completedDraft = { ...safe.draft, active: -1 }
    const results = getAnalysis(completedDraft)
    const status = getStatus(completedDraft, results)
    return {
      state: safe,
      totalSteps,
      isDone: true,
      families,
      longPipsRestricted,
      tutorialInfo,
      heading,
      cards: [],
      previewIndex: 0,
      activeCard: null,
      previewDraft: completedDraft,
      previewResults: results,
      complete: status.complete,
      emptyKind: '',
      emptyReason: '',
    }
  }

  if (safe.step === 0) {
    let serves = beginnerServesFor(safe.mode, safe, safe.tutorial?.active ? null : safe.family)
    if (safe.tutorial?.active) {
      const byKey = new Map(serves.map(s => [s.key, s]))
      serves = safe.tutorial.keys.map(k => byKey.get(k)).filter(Boolean)
    }
    const cards = serves.map(serveCardFromSpec)
    const previewIndex = cards.length ? Math.min(safe.previewIndex, cards.length - 1) : 0
    const activeCard = cards[previewIndex] ?? null
    const baseDraft = createFreshDraft(safe.mode, safe.myHand, safe.hand, safe.rubbers)
    const previewDraft = activeCard ? updateServe(baseDraft, activeCard.shot) : baseDraft
    const previewResults = getAnalysis(previewDraft)
    return {
      state: safe,
      totalSteps,
      isDone: false,
      families,
      longPipsRestricted,
      tutorialInfo,
      heading,
      cards,
      previewIndex,
      activeCard,
      previewDraft,
      previewResults,
      complete: false,
      emptyKind: cards.length ? '' : 'noServe',
      emptyReason: cards.length ? '' : '当前双方设置下暂无可用发球，请调整双方设置或去自己编。',
    }
  }

  // Reply boards (step 1..totalSteps-1)
  const analysis = getAnalysis(safe.draft)
  const incoming = analysis[safe.step - 1]
  const prevShot = safe.step >= 2 ? analysis[safe.step - 2] : null
  const boardPrefs = safe.mode === 'serve' && safe.step === 1 ? preferences : []
  const evaluated = evaluateBeginnerBoard({
    mode: safe.mode,
    index: safe.step,
    hands: safe.draft,
    incoming,
    prevShot,
    preferences: boardPrefs,
  })
  const cards = evaluated.cards.map(c => ({ ...c, kind: 'reply' }))
  const previewIndex = cards.length ? Math.min(safe.previewIndex, cards.length - 1) : 0
  const activeCard = cards[previewIndex] ?? null

  let previewDraft = safe.draft
  if (activeCard) {
    try {
      previewDraft = chooseStroke(goTo(safe.draft, safe.step), safe.step, activeCard.stepSpec)
    } catch {
      previewDraft = safe.draft
    }
  }
  const previewResults = getAnalysis(previewDraft)

  return {
    state: safe,
    totalSteps,
    isDone: false,
    families,
    longPipsRestricted,
    tutorialInfo,
    heading,
    cards,
    previewIndex,
    activeCard,
    previewDraft,
    previewResults,
    complete: false,
    emptyKind: evaluated.emptyKind,
    emptyReason: evaluated.emptyReason,
  }
}

export function previewDraftForLibraryCard(state, card) {
  if (!card) return state.draft
  if (card.kind === 'serve') {
    const base = createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers)
    return updateServe(base, card.shot)
  }
  if (typeof state.step !== 'number' || state.step < 1) return state.draft
  try {
    return chooseStroke(goTo(state.draft, state.step), state.step, card.stepSpec)
  } catch {
    return state.draft
  }
}

export function toLibrarySaveDraft(state) {
  if (state.step !== 'done') return null
  const st = getStatus(state.draft)
  if (!st.complete) return null
  return {
    mode: state.mode,
    myHand: state.myHand,
    hand: state.hand,
    // Only the notebook copy uses teaching names. Editor handoff keeps the exact stroke.
    steps: buildRoutineSteps(state.draft).map((shot, index) => {
      const card = state.selectedCards[index]
      if (!shot.tech || card?.tech !== shot.tech || shot.label || card.name === STROKES[shot.tech].name) return shot
      return { ...shot, label: card.name }
    }),
  }
}

export function toEditorHandoffDraft(state, previewCard = null) {
  if (state.step === 'done') {
    return { ...state.draft, active: -1, saved: null }
  }
  if (state.step === 0) {
    if (previewCard?.shot) {
      const base = createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers)
      return { ...updateServe(base, previewCard.shot), active: 0, saved: null }
    }
    const base = createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers)
    return { ...updateServe(base, { family: state.family }), active: 0, saved: null }
  }
  return { ...goTo(state.draft, state.step), saved: null }
}

export function libraryRouteSignature(state) {
  if (!state) return ''
  return JSON.stringify({
    mode: state.mode,
    step: state.step,
    myHand: state.myHand,
    hand: state.hand,
    rubbers: normalizeBeginnerRubbers(state.rubbers),
    tutorial: Boolean(state.tutorial?.active),
    steps: state.draft?.steps ?? [],
  })
}

export function prepareLibrarySaveAttempt(state, createId) {
  if (!state || state.step !== 'done') {
    return { state, draft: null, saveId: null, alreadySaved: false, routeSignature: '' }
  }
  if (state.savedRouteKey || state.savedRecord?.id) {
    return { state, draft: null, saveId: null, alreadySaved: true, routeSignature: libraryRouteSignature(state) }
  }
  const draft = toLibrarySaveDraft(state)
  if (!draft) {
    return { state, draft: null, saveId: null, alreadySaved: false, routeSignature: '' }
  }
  const saveId = state.pendingSaveId || (typeof createId === 'function' ? createId() : null)
  const nextState = saveId && saveId !== state.pendingSaveId
    ? { ...state, pendingSaveId: saveId }
    : state
  return {
    state: nextState,
    draft,
    saveId,
    alreadySaved: false,
    routeSignature: libraryRouteSignature(nextState),
  }
}

export function markLibraryRouteSaved(state, record) {
  if (!state || state.step !== 'done' || !record?.id) return state
  return {
    ...state,
    savedRouteKey: record.id,
    savedRecord: {
      id: record.id,
      title: typeof record.title === 'string' ? record.title : '',
    },
    pendingSaveId: null,
  }
}

export function clearLibrarySavedRecord(state, deletedId = null) {
  if (!state) return state
  const currentId = state.savedRecord?.id || state.savedRouteKey
  if (!currentId) return state
  if (deletedId && currentId !== deletedId) return state
  return {
    ...state,
    savedRouteKey: null,
    savedRecord: null,
    pendingSaveId: null,
  }
}

export function reconcileLibrarySavedRecord(
  state,
  records,
  { recordsLoaded = false, recordsVersion = 0, savedAtVersion = 0, hasSeenRecord = false } = {},
) {
  const savedId = state?.savedRecord?.id
  if (!savedId || !recordsLoaded || !Array.isArray(records)) return state
  const live = records.find(item => item?.id === savedId)
  if (live) {
    const nextTitle = typeof live.title === 'string' && live.title ? live.title : state.savedRecord.title
    if (nextTitle !== state.savedRecord.title) {
      return {
        ...state,
        savedRecord: { ...state.savedRecord, title: nextTitle },
      }
    }
    return state
  }
  if (recordsVersion > savedAtVersion || hasSeenRecord) {
    return clearLibrarySavedRecord(state, savedId)
  }
  return state
}

export function classifyLibraryHandoffConflict(targetDraft, { hasPendingFinal = false } = {}) {
  if (!targetDraft) return { conflict: false, kind: 'none', title: '' }
  const dirty = hasUnsavedWork(targetDraft) || Boolean(hasPendingFinal)
  if (targetDraft.saved) {
    return {
      conflict: true,
      kind: dirty ? 'editing-dirty' : 'editing-clean',
      title: typeof targetDraft.saved.title === 'string' ? targetDraft.saved.title : '',
    }
  }
  if (dirty) {
    return { conflict: true, kind: 'unsaved-draft', title: '' }
  }
  return { conflict: false, kind: 'none', title: '' }
}

export function serializeLibrarySession(state, { viewMode = 'library', manualMe = false, clearProgress = false } = {}) {
  const cleanView = viewMode === 'editor' ? 'editor' : 'library'
  if (!state) return { v: 1, viewMode: cleanView }
  const safe = sanitizeLibraryState(state)
  const isSaved = Boolean(safe.savedRouteKey || safe.savedRecord?.id)
  const dropRoute = Boolean(clearProgress || isSaved)
  const serveCard = dropRoute ? null : safe.selectedCards[0]
  const serveKey = serveCard?.key || serveKeyFromStep(dropRoute ? null : safe.draft?.steps?.[0])
  const replies = dropRoute || !serveKey
    ? []
    : safe.selectedCards.slice(1).map(card => ({
        ...(card?.id ? { id: card.id } : {}),
        tech: card?.stepSpec?.tech ?? card?.tech ?? '',
        zone: card?.stepSpec?.zone ?? card?.zone ?? '',
        ...(card?.stepSpec?.face ? { face: card.stepSpec.face } : {}),
      })).filter(reply => reply.tech && reply.zone)

  return {
    v: 1,
    viewMode: cleanView,
    mode: safe.mode,
    myHand: safe.myHand,
    hand: safe.hand,
    rubbers: normalizeBeginnerRubbers(safe.rubbers),
    manualMe: Boolean(manualMe),
    family: safe.family,
    tutorial: dropRoute ? false : Boolean(safe.tutorial?.active),
    previewIndex: dropRoute ? 0 : Math.max(0, Number.isInteger(safe.previewIndex) ? safe.previewIndex : 0),
    serveKey: serveKey || null,
    replies,
  }
}

export function restoreLibraryState(snapshot, preferences = []) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.v !== 1) return null
  const mode = snapshot.mode === 'receive' ? 'receive' : snapshot.mode === 'serve' ? 'serve' : null
  if (!mode) return null
  const myHand = snapshot.myHand === 'left' ? 'left' : snapshot.myHand === 'right' ? 'right' : 'right'
  const hand = snapshot.hand === 'left' ? 'left' : snapshot.hand === 'right' ? 'right' : 'right'
  const rubbers = normalizeBeginnerRubbers(snapshot.rubbers)
  const startTutorial = snapshot.tutorial === true

  let st = createLibraryState({ mode, myHand, hand, rubbers, startTutorial })
  if (!startTutorial && typeof snapshot.family === 'string') {
    const families = beginnerFamiliesFor(st)
    if (families.includes(snapshot.family)) {
      st = selectLibraryFamily(st, snapshot.family)
    }
  }

  let partial = false
  const hasServe = typeof snapshot.serveKey === 'string' && snapshot.serveKey.length > 0
  if (hasServe) {
    let step0View = getLibraryStepView(st, preferences)
    let matchedServeIdx = step0View.cards.findIndex(c => c.key === snapshot.serveKey)
    if (matchedServeIdx < 0 && !st.tutorial?.active) {
      const spec = BEGINNER_SERVE_BY_KEY[snapshot.serveKey]
      if (spec && beginnerFamiliesFor(st).includes(spec.family)) {
        st = selectLibraryFamily(st, spec.family)
        step0View = getLibraryStepView(st, preferences)
        matchedServeIdx = step0View.cards.findIndex(c => c.key === snapshot.serveKey)
      }
    }
    const matchedServe = matchedServeIdx >= 0 ? step0View.cards[matchedServeIdx] : null
    if (matchedServe) {
      const confirmed = confirmLibraryCard(setLibraryPreview(st, matchedServeIdx), matchedServe)
      if (confirmed.step === 1) {
        st = confirmed
        const maxReplies = libraryStepCount(mode) - 1
        const rawReplies = Array.isArray(snapshot.replies) ? snapshot.replies.slice(0, maxReplies) : []
        for (const reply of rawReplies) {
          if (!reply || typeof reply !== 'object' || typeof reply.tech !== 'string' || typeof reply.zone !== 'string') {
            partial = true
            break
          }
          const boardView = getLibraryStepView(st, preferences)
          const matchIndex = findMatchingReplyIndex(boardView.cards, reply)
          if (matchIndex < 0) {
            partial = true
            break
          }
          const nextSt = confirmLibraryCard(setLibraryPreview(st, matchIndex), boardView.cards[matchIndex])
          if (nextSt === st) {
            partial = true
            break
          }
          st = nextSt
        }
      } else {
        partial = true
      }
    } else {
      partial = true
    }
  }

  if (st.step !== 'done' && Number.isInteger(snapshot.previewIndex) && snapshot.previewIndex > 0) {
    const currentView = getLibraryStepView(st, preferences)
    if (currentView.cards.length > 0) {
      const clamped = Math.min(snapshot.previewIndex, currentView.cards.length - 1)
      st = setLibraryPreview(st, clamped)
    }
  }

  return {
    state: sanitizeLibraryState(st),
    manualMe: Boolean(snapshot.manualMe),
    hasProgress: st.step !== 0 || Boolean(st.tutorial?.active) || st.mode !== 'serve' || st.previewIndex > 0,
    partial,
  }
}

const BEGINNER_RUBBER_SHORT = {
  inverted: '反胶',
  short: '正胶',
  raw: '生胶',
  longOx: '长胶',
  longSponge: '长胶',
}

const BEGINNER_SUPPORTED_SET = new Set(BEGINNER_RUBBER_OPTIONS)

const ARROW_CONTROL_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'slider',
  'spinbutton',
  'tab',
  'tablist',
  'radiogroup',
  'radio',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'switch',
  'tree',
  'grid',
])

const BLOCKING_ANCESTOR_SELECTOR = [
  'dialog',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '.rally-topbar',
  '.rally-toast',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="slider"]',
  '[role="tablist"]',
  '[role="radiogroup"]',
  '[role="switch"]',
].join(', ')

export const DECK_TOUCH_LOCK_PX = 9
export const DECK_MOUSE_LOCK_PX = 6
export const DECK_TOUCH_HORIZONTAL_RATIO = 1.4
export const DECK_MOUSE_HORIZONTAL_RATIO = 1.25
export const DECK_SWIPE_COMMIT_PX = 38

export function stepLibraryCardIndex(currentIndex, delta, count) {
  if (!Number.isInteger(count) || count <= 1) return 0
  const cur = Math.max(0, Math.min(count - 1, Number.isInteger(currentIndex) ? currentIndex : 0))
  if (!delta) return cur
  const dir = delta > 0 ? 1 : -1
  if (count === 2) return Math.max(0, Math.min(1, cur + dir))
  return (cur + dir + count) % count
}

export function resolveLibraryTrackStep(currentVirtual, targetIndex, count, preferredDelta = null) {
  if (!Number.isInteger(count) || count <= 1) return 0
  const safeCur = Number.isInteger(currentVirtual) ? currentVirtual : 0
  if (count === 2) {
    return Number.isInteger(targetIndex) ? Math.max(0, Math.min(1, targetIndex)) : 0
  }
  const target = (((Number.isInteger(targetIndex) ? targetIndex : 0) % count) + count) % count
  if (Number.isInteger(preferredDelta) && preferredDelta !== 0) {
    const candidate = safeCur + preferredDelta
    if (((candidate % count) + count) % count === target) return candidate
  }
  const currentMod = ((safeCur % count) + count) % count
  let delta = target - currentMod
  if (delta > count / 2) delta -= count
  if (delta < -count / 2) delta += count
  return safeCur + delta
}

export function buildLibraryDeckSlots(virtualIndex, count) {
  if (!Number.isInteger(count) || count <= 0) return []
  if (count === 1) {
    return [{ slot: 0, cardIndex: 0, offset: 0, stage: 'active' }]
  }
  if (count === 2) {
    const cur = virtualIndex === 1 ? 1 : 0
    return [0, 1].map(slot => {
      const offset = slot - cur
      return {
        slot,
        cardIndex: slot,
        offset,
        stage: offset === 0 ? 'active' : 'side',
      }
    })
  }
  const cur = Number.isInteger(virtualIndex) ? virtualIndex : 0
  const slots = []
  for (let offset = -3; offset <= 3; offset++) {
    const slot = cur + offset
    const cardIndex = ((slot % count) + count) % count
    const abs = Math.abs(offset)
    slots.push({
      slot,
      cardIndex,
      offset,
      stage: abs === 0 ? 'active' : abs === 1 ? 'side' : 'outer',
    })
  }
  return slots
}

export function decideDeckGestureAxis(
  dx,
  dy,
  {
    pointerType = 'touch',
    scrolledY = false,
    cancelable = true,
    startedCancelable = true,
  } = {},
) {
  if (pointerType === 'touch') {
    if (scrolledY) return 'y'
    if (!cancelable && startedCancelable) return 'y'
  }
  const adx = Math.abs(dx)
  const ady = Math.abs(dy)
  const lockDist = pointerType === 'mouse' ? DECK_MOUSE_LOCK_PX : DECK_TOUCH_LOCK_PX
  if (Math.hypot(adx, ady) < lockDist) return null
  const ratio = pointerType === 'mouse' ? DECK_MOUSE_HORIZONTAL_RATIO : DECK_TOUCH_HORIZONTAL_RATIO
  if (adx >= ady * ratio) {
    if (pointerType === 'touch' && !cancelable) return null
    return 'x'
  }
  return 'y'
}

export function shouldCommitDeckSwipe(
  dx,
  {
    locked = null,
    atEdge = false,
    threshold = DECK_SWIPE_COMMIT_PX,
  } = {},
) {
  if (locked !== 'x' || atEdge) return false
  return Math.abs(dx) >= threshold
}

export function shouldHandleLibraryArrowKey(
  event,
  { count = 0, blocked = false, target = event?.target, hasOpenOverlay } = {},
) {
  if (blocked || count <= 1) return false
  if (!event || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return false
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false
  }
  const overlayOpen = hasOpenOverlay ?? (
    typeof document !== 'undefined' &&
    Boolean(document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]'))
  )
  if (overlayOpen) return false
  if (!target) return true

  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION') return false
  if (target.isContentEditable) return false

  if (typeof target.getAttribute === 'function') {
    const ce = target.getAttribute('contenteditable')
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return false
    const role = target.getAttribute('role')
    if (role && ARROW_CONTROL_ROLES.has(role)) return false
  }

  if (typeof target.closest === 'function') {
    if (target.closest(BLOCKING_ANCESTOR_SELECTOR)) return false
    if (tag && tag !== 'BODY' && tag !== 'HTML' && !target.closest('.blib-shell')) return false
  }
  return true
}

export function libraryServeCardCaption(card, mode = 'serve') {
  const raw = card?.caption || '发球'
  if (card?.kind !== 'serve' || mode !== 'receive') return raw
  if (raw === '发球') return '对手发球'
  if (raw === '长胶发球') return '对手长胶发球'
  if (raw.endsWith(' · 长胶')) {
    return `对手长胶 · ${raw.slice(0, -' · 长胶'.length)}`
  }
  return `对手发球 · ${raw}`
}

function formatLibrarySetupSide(prefix, hand, fh, bh) {
  const isLeft = hand === 'left'
  const fhChanged = fh !== 'inverted'
  const bhChanged = bh !== 'inverted'
  if (!isLeft && !fhChanged && !bhChanged) return null

  let rubberPart = ''
  if (fhChanged || bhChanged) {
    const fhShort = BEGINNER_RUBBER_SHORT[fh] ?? RUBBERS[fh]?.name ?? '反胶'
    const bhShort = BEGINNER_RUBBER_SHORT[bh] ?? RUBBERS[bh]?.name ?? '反胶'
    if (fh === bh) rubberPart = `双${fhShort}`
    else if (fhChanged && !bhChanged) rubberPart = `正手${fhShort}`
    else if (!fhChanged && bhChanged) rubberPart = `反手${bhShort}`
    else rubberPart = `正${fhShort}/反${bhShort}`
  }
  const detail = [isLeft ? '左手' : '', rubberPart].filter(Boolean).join('·')
  return `${prefix}${detail}`
}

function fullSideEquipmentLabel(prefix, hand, fh, bh) {
  const handText = hand === 'left' ? '左手' : '右手'
  const fhName = RUBBERS[fh]?.name ?? '反胶'
  const bhName = RUBBERS[bh]?.name ?? '反胶'
  const rubberText = fh === 'inverted' && bh === 'inverted'
    ? '双反'
    : `正手${fhName}、反手${bhName}`
  return `${prefix}${handText}（${rubberText}）`
}

export function describeLibrarySetup(state) {
  if (!state) return null
  const myHand = state.myHand === 'left' ? 'left' : 'right'
  const oppHand = state.hand === 'left' ? 'left' : 'right'
  const myFh = rubberFor(state, 'me', 'fh')
  const myBh = rubberFor(state, 'me', 'bh')
  const oppFh = rubberFor(state, 'opponent', 'fh')
  const oppBh = rubberFor(state, 'opponent', 'bh')

  const myPart = formatLibrarySetupSide('我', myHand, myFh, myBh)
  const opponentPart = formatLibrarySetupSide('对手', oppHand, oppFh, oppBh)
  if (!myPart && !opponentPart) return null

  const longPipsRestricted = hasOpponentLongPips(state)
  const parts = [myPart, opponentPart].filter(Boolean)
  const restrictionTag = longPipsRestricted ? '8 球' : ''
  const ariaSegments = [
    fullSideEquipmentLabel('我方', myHand, myFh, myBh),
    fullSideEquipmentLabel('对手', oppHand, oppFh, oppBh),
    longPipsRestricted ? '对手含长胶，已收窄为转不转与奔球 8 球' : '',
  ].filter(Boolean)

  return {
    isNonDefault: true,
    longPipsRestricted,
    myPart,
    opponentPart,
    parts,
    restrictionTag,
    ariaLabel: `当前双方设置：${ariaSegments.join('，')}。点击修改双方设置`,
  }
}

export function describeBeginnerRubberSimplification(myDefaults) {
  const meRubbers = myDefaults?.rubbers?.me
  if (!meRubbers || typeof meRubbers !== 'object') return null

  const items = []
  for (const [face, faceLabel] of [['fh', '正手'], ['bh', '反手']]) {
    const originalId = meRubbers[face]
    if (!originalId || !Object.hasOwn(RUBBERS, originalId) || BEGINNER_SUPPORTED_SET.has(originalId)) continue
    const mappedId = normalizeBeginnerRubberId(originalId)
    items.push({
      face,
      faceLabel,
      originalId,
      originalName: RUBBERS[originalId].name,
      mappedId,
      mappedName: RUBBERS[mappedId].name,
      mappedShort: BEGINNER_RUBBER_SHORT[mappedId] ?? RUBBERS[mappedId].name,
    })
  }
  if (!items.length) return null

  let shortLabel
  let detailNote
  if (items.length === 2 && items[0].originalId === items[1].originalId) {
    const { originalName, mappedName, mappedShort } = items[0]
    shortLabel = `默认${originalName}暂按${mappedShort}展示`
    detailNote = `套路库暂支持反胶、正胶、生胶与长胶（单胶皮）。你的个人默认「${originalName}」当前已按「${mappedName}」简化展示，不会改动原默认设置；如需完整胶面请使用「自己编」。`
  } else if (items.length === 1) {
    const { faceLabel, originalName, mappedName, mappedShort } = items[0]
    shortLabel = `默认${faceLabel}${originalName}暂按${mappedShort}展示`
    detailNote = `套路库暂支持反胶、正胶、生胶与长胶（单胶皮）。你的个人默认（${faceLabel}${originalName}）当前已按「${mappedName}」简化展示，不会改动原默认设置；如需完整胶面请使用「自己编」。`
  } else {
    shortLabel = `默认${items.map(it => `${it.faceLabel}${it.originalName}→${it.mappedShort}`).join('、')}`
    detailNote = `套路库暂支持反胶、正胶、生胶与长胶（单胶皮）。你的个人默认（${items.map(it => `${it.faceLabel}${it.originalName}→${it.mappedName}`).join('，')}）当前已简化展示，不会改动原默认设置；如需完整胶面请使用「自己编」。`
  }

  return { items, shortLabel, detailNote }
}
