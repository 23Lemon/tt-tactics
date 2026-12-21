/**
 * Stable in-session slot identity for NotebookDetail PracticeView instances.
 * Keeps unsaved practice drafts, visited tabs, and historical replay pointers
 * attached to their original route across local priority reorders, direct "记实战"
 * entry, and external cross-tab / cross-device updates (including external deletion).
 */

function toKeys(target) {
  return Array.isArray(target) ? target : null
}

function toCount(target) {
  return Array.isArray(target) ? target.length : Math.max(0, target)
}

export function createPracticeSlots(target, initialVisitedIndex = null) {
  const keys = toKeys(target)
  const count = toCount(target)
  const slots = Array.from({ length: count }, (_, idx) => `slot-${idx + 1}`)
  const visited = initialVisitedIndex != null && initialVisitedIndex >= 0 && initialVisitedIndex < count
    ? [slots[initialVisitedIndex]]
    : []
  return {
    nextId: count + 1,
    slots,
    ...(keys ? { keys: [...keys] } : {}),
    orphans: [],
    visited,
    replays: {},
  }
}

function reconcileByCount(state, count) {
  if (count === state.slots.length) return state
  if (count > state.slots.length) {
    let nextId = state.nextId
    const added = []
    while (state.slots.length + added.length < count) {
      added.push(`slot-${nextId++}`)
    }
    return {
      ...state,
      nextId,
      slots: [...state.slots, ...added],
    }
  }
  const slots = state.slots.slice(0, count)
  const alive = new Set(slots)
  const visited = state.visited.filter(id => alive.has(id))
  const replays = Object.fromEntries(
    Object.entries(state.replays).filter(([id]) => alive.has(id)),
  )
  return { ...state, slots, orphans: [], visited, replays }
}

export function reconcilePracticeSlots(state, target) {
  const nextKeys = toKeys(target)
  if (!nextKeys) return reconcileByCount(state, toCount(target))

  const prevKeys = state.keys
  if (!prevKeys || prevKeys.length !== state.slots.length) {
    const sized = reconcileByCount(state, nextKeys.length)
    return { ...sized, keys: [...nextKeys], orphans: state.orphans ?? [] }
  }

  // Fast path: identical route sequence in exact same order.
  if (
    prevKeys.length === nextKeys.length &&
    prevKeys.every((key, idx) => key === nextKeys[idx])
  ) {
    return state
  }

  const matchedOld = new Set()
  const nextSlots = new Array(nextKeys.length).fill(null)

  // Pass 1: preserve slots that stayed at the exact same index (keeps duplicates stable).
  const shared = Math.min(prevKeys.length, nextKeys.length)
  for (let i = 0; i < shared; i++) {
    if (prevKeys[i] === nextKeys[i]) {
      nextSlots[i] = state.slots[i]
      matchedOld.add(i)
    }
  }

  // Pass 2: match moved routes by content key (FIFO per key for duplicate safety).
  const availableByKey = new Map()
  for (let oldIdx = 0; oldIdx < prevKeys.length; oldIdx++) {
    if (matchedOld.has(oldIdx)) continue
    const key = prevKeys[oldIdx]
    let queue = availableByKey.get(key)
    if (!queue) {
      queue = []
      availableByKey.set(key, queue)
    }
    queue.push(oldIdx)
  }

  let nextId = state.nextId
  for (let newIdx = 0; newIdx < nextKeys.length; newIdx++) {
    if (nextSlots[newIdx] !== null) continue
    const queue = availableByKey.get(nextKeys[newIdx])
    if (queue && queue.length > 0) {
      const oldIdx = queue.shift()
      nextSlots[newIdx] = state.slots[oldIdx]
      matchedOld.add(oldIdx)
    } else {
      nextSlots[newIdx] = `slot-${nextId++}`
    }
  }

  const alive = new Set(nextSlots)
  // Retain visited or replaying slots that disappeared externally so their
  // PracticeView stays mounted in the same React list without losing drafts.
  const orphanMap = new Map()
  for (const entry of state.orphans ?? []) {
    if (!alive.has(entry.slotId) && (state.visited.includes(entry.slotId) || state.replays[entry.slotId])) {
      orphanMap.set(entry.slotId, entry)
    }
  }
  for (let oldIdx = 0; oldIdx < state.slots.length; oldIdx++) {
    const slotId = state.slots[oldIdx]
    if (!alive.has(slotId) && !orphanMap.has(slotId) && (state.visited.includes(slotId) || state.replays[slotId])) {
      orphanMap.set(slotId, { slotId, routeIndex: oldIdx })
    }
  }
  const orphans = [...orphanMap.values()]
  const retained = new Set([...alive, ...orphanMap.keys()])
  const visited = state.visited.filter(id => retained.has(id))
  const replays = Object.fromEntries(
    Object.entries(state.replays).filter(([id]) => retained.has(id)),
  )
  return {
    ...state,
    nextId,
    slots: nextSlots,
    keys: [...nextKeys],
    orphans,
    visited,
    replays,
  }
}

export function buildPracticeEntries(state, match, activeSlotId) {
  const entries = []
  state.slots.forEach((slotId, routeIndex) => {
    if (state.visited.includes(slotId) || (match && activeSlotId === slotId)) {
      entries.push({ slotId, routeIndex, orphaned: false })
    }
  })
  for (const orphan of state.orphans ?? []) {
    if (state.visited.includes(orphan.slotId) || (match && activeSlotId === orphan.slotId)) {
      entries.push({ slotId: orphan.slotId, routeIndex: orphan.routeIndex, orphaned: true })
    }
  }
  return entries
}

export function markSlotVisited(state, routeIndex) {
  const slotId = state.slots[routeIndex]
  if (!slotId || state.visited.includes(slotId)) return state
  return { ...state, visited: [...state.visited, slotId] }
}

export function setSlotReplay(state, routeIndex, roundId) {
  const slotId = state.slots[routeIndex]
  if (!slotId) return state
  return setSlotReplayById(state, slotId, roundId)
}

export function setSlotReplayById(state, slotId, roundId) {
  if (!slotId) return state
  if (state.replays[slotId] === roundId) return state
  return { ...state, replays: { ...state.replays, [slotId]: roundId } }
}

export function swapPracticeSlots(state, fromIndex, toIndex, activeRoute) {
  if (fromIndex === toIndex ||
      fromIndex < 0 || fromIndex >= state.slots.length ||
      toIndex < 0 || toIndex >= state.slots.length) {
    return { state, nextActiveRoute: activeRoute }
  }
  const slots = [...state.slots]
  ;[slots[fromIndex], slots[toIndex]] = [slots[toIndex], slots[fromIndex]]
  const keys = state.keys ? [...state.keys] : undefined
  if (keys && keys.length === slots.length) {
    ;[keys[fromIndex], keys[toIndex]] = [keys[toIndex], keys[fromIndex]]
  }
  let nextActiveRoute = activeRoute
  if (activeRoute === fromIndex) nextActiveRoute = toIndex
  else if (activeRoute === toIndex) nextActiveRoute = fromIndex
  return {
    state: { ...state, slots, ...(keys ? { keys } : {}) },
    nextActiveRoute,
  }
}

export function resolveLibraryCursor(record, view, initialTarget) {
  const targetActive = view === 'library' && Boolean(initialTarget?.id) && initialTarget.nonce !== record.consumedNonce
  if (targetActive) {
    return {
      id: initialTarget.id,
      route: initialTarget.route ?? 0,
      step: 0,
      tab: initialTarget.tab ?? 'route',
    }
  }
  return record.cursor
}

export function updateLibraryCursor(record, view, initialTarget, next) {
  const base = resolveLibraryCursor(record, view, initialTarget)
  const resolved = typeof next === 'function' ? next(base) : next
  return {
    cursor: resolved,
    consumedNonce: initialTarget?.nonce ?? record.consumedNonce,
  }
}
