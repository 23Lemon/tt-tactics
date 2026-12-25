import {
  BEGINNER_SERVE_BY_KEY,
  beginnerFamiliesFor,
  beginnerServesFor,
  beginnerTutorialKeysFor,
  hasOpponentLongPips,
  isServeAllowedForHands,
  normalizeBeginnerRubbers,
} from '../../lib/table-tennis/beginner-serves.mjs'
import { evaluateBeginnerBoard } from '../../lib/table-tennis/beginner-policy.mjs'
import {
  buildRoutineSteps,
  chooseStroke,
  createDraft,
  getAnalysis,
  getStatus,
  goTo,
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
    ? { active: true, keys: tutorialKeys, index: 0, savedCount: 0 }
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
    tutorial,
  })
}

export function sanitizeLibraryState(state) {
  const cleanRubbers = normalizeBeginnerRubbers(state.rubbers)
  const hands = { myHand: state.myHand, hand: state.hand, rubbers: cleanRubbers }
  const families = beginnerFamiliesFor(hands)
  let next = cleanRubbers === state.rubbers ? state : { ...state, rubbers: cleanRubbers }
  let mustReset = false

  // 1. Sanitize tutorial queue against current opponent long-pips restriction (no bypass!)
  if (next.tutorial?.active) {
    const allowedKeys = beginnerTutorialKeysFor(hands)
    const currentKey = next.tutorial.keys[next.tutorial.index]
    if (!allowedKeys.length) {
      next = { ...next, tutorial: null }
      mustReset = true
    } else if (!allowedKeys.includes(currentKey)) {
      // Current tutorial serve (e.g. pendulumub) became disallowed after switching opponent to longOx.
      // Jump to the next remaining allowed tutorial serve (or index 0) and reset steps.
      const remaining = next.tutorial.keys.slice(next.tutorial.index + 1).find(k => allowedKeys.includes(k))
      const nextIndex = remaining ? allowedKeys.indexOf(remaining) : 0
      next = {
        ...next,
        tutorial: { ...next.tutorial, keys: allowedKeys, index: nextIndex },
        family: BEGINNER_SERVE_BY_KEY[allowedKeys[nextIndex]].family,
      }
      mustReset = true
    } else {
      const alignedIndex = allowedKeys.indexOf(currentKey)
      if (alignedIndex !== next.tutorial.index || allowedKeys.length !== next.tutorial.keys.length) {
        next = { ...next, tutorial: { ...next.tutorial, keys: allowedKeys, index: alignedIndex } }
      }
      const tutFam = BEGINNER_SERVE_BY_KEY[currentKey]?.family
      if (tutFam && next.family !== tutFam) {
        next = { ...next, family: tutFam }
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
    tutorial: { active: true, keys, index: 0, savedCount: 0 },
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
  })
}

export function advanceLibraryTutorial(state, { saved = false } = {}) {
  if (!state.tutorial?.active) {
    return { state: resetLibraryRoute(state), completed: false }
  }
  const allowedKeys = beginnerTutorialKeysFor(state)
  const currentKey = state.tutorial.keys[state.tutorial.index]
  const currentPos = allowedKeys.indexOf(currentKey)
  const nextPos = currentPos >= 0 ? currentPos + 1 : state.tutorial.index + 1
  const savedCount = state.tutorial.savedCount + (saved ? 1 : 0)

  if (nextPos >= allowedKeys.length) {
    const families = beginnerFamiliesFor(state)
    return {
      completed: true,
      savedCount,
      state: sanitizeLibraryState({
        ...state,
        tutorial: null,
        family: families[0],
        step: 0,
        previewIndex: 0,
        draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
        selectedCards: [],
        savedRouteKey: null,
      }),
    }
  }

  const nextKey = allowedKeys[nextPos]
  return {
    completed: false,
    savedCount,
    state: sanitizeLibraryState({
      ...state,
      tutorial: { active: true, keys: allowedKeys, index: nextPos, savedCount },
      family: BEGINNER_SERVE_BY_KEY[nextKey].family,
      step: 0,
      previewIndex: 0,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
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
    }
  }

  if (typeof state.step !== 'number' || state.step < 1 || state.step >= total) return state
  const focused = goTo(state.draft, state.step)
  const nextDraft = chooseStroke(focused, state.step, card.stepSpec)
  const status = getStatus(nextDraft)
  if (status.invalidIndex !== -1) return state

  const nextSelected = [...state.selectedCards.slice(0, state.step), card]
  const nextStep = state.step + 1
  if (nextStep >= total) {
    return {
      ...state,
      step: 'done',
      previewIndex: 0,
      draft: { ...nextDraft, active: -1 },
      selectedCards: nextSelected,
      savedRouteKey: null,
    }
  }

  return {
    ...state,
    step: nextStep,
    previewIndex: 0,
    draft: goTo(nextDraft, nextStep),
    selectedCards: nextSelected,
    savedRouteKey: null,
  }
}

export function rewindLibraryStep(state, targetStep) {
  const currentNum = state.step === 'done' ? libraryStepCount(state.mode) : state.step
  if (!Number.isInteger(targetStep) || targetStep < 0 || targetStep >= currentNum) return state

  if (targetStep === 0) {
    const prevServe = state.selectedCards[0]
    const families = beginnerFamiliesFor(state)
    const fam = prevServe && families.includes(prevServe.family) ? prevServe.family : state.family
    let previewIndex = 0
    if (prevServe && !state.tutorial?.active) {
      const serves = beginnerServesFor(state.mode, state, fam)
      const idx = serves.findIndex(s => s.key === prevServe.key)
      if (idx >= 0) previewIndex = idx
    }
    return sanitizeLibraryState({
      ...state,
      family: fam,
      step: 0,
      previewIndex,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, state.rubbers),
      selectedCards: [],
      savedRouteKey: null,
    })
  }

  const truncatedSteps = state.draft.steps.slice(0, targetStep)
  const nextDraft = {
    ...state.draft,
    steps: truncatedSteps,
    active: targetStep,
    pendingStep: false,
  }
  return {
    ...state,
    step: targetStep,
    previewIndex: 0,
    draft: nextDraft,
    selectedCards: state.selectedCards.slice(0, targetStep),
    savedRouteKey: null,
  }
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
    })
  }

  if (state.step === 0 || !state.draft.steps[0]) {
    return sanitizeLibraryState({
      ...state,
      rubbers: nextRubbers,
      draft: createFreshDraft(state.mode, state.myHand, state.hand, nextRubbers),
      selectedCards: [],
      savedRouteKey: null,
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
        current: safe.tutorial.index + 1,
        total: safe.tutorial.keys.length,
        key: safe.tutorial.keys[safe.tutorial.index],
        savedCount: safe.tutorial.savedCount,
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
      const targetKey = safe.tutorial.keys[safe.tutorial.index]
      serves = serves.filter(s => s.key === targetKey)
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
    steps: buildRoutineSteps(state.draft),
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
