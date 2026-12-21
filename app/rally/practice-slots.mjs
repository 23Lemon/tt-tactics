/**
 * Stable in-session slot identity for NotebookDetail PracticeView instances.
 * Keeps unsaved practice drafts, visited tabs, and historical replay pointers
 * attached to their original route across priority reorders and direct "记实战" entry.
 */

export function createPracticeSlots(routeCount, initialVisitedIndex = null) {
  const count = Math.max(0, routeCount)
  const slots = Array.from({ length: count }, (_, idx) => `slot-${idx + 1}`)
  const visited = initialVisitedIndex != null && initialVisitedIndex >= 0 && initialVisitedIndex < count
    ? [slots[initialVisitedIndex]]
    : []
  return {
    nextId: count + 1,
    slots,
    visited,
    replays: {},
  }
}

export function reconcilePracticeSlots(state, routeCount) {
  const count = Math.max(0, routeCount)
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
  return { ...state, slots, visited, replays }
}

export function markSlotVisited(state, routeIndex) {
  const slotId = state.slots[routeIndex]
  if (!slotId || state.visited.includes(slotId)) return state
  return { ...state, visited: [...state.visited, slotId] }
}

export function setSlotReplay(state, routeIndex, roundId) {
  const slotId = state.slots[routeIndex]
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
  let nextActiveRoute = activeRoute
  if (activeRoute === fromIndex) nextActiveRoute = toIndex
  else if (activeRoute === toIndex) nextActiveRoute = fromIndex
  return {
    state: { ...state, slots },
    nextActiveRoute,
  }
}
