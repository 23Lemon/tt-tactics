/**
 * Pure state machine for guarded RoutineNoteCard editing (F-3):
 * - Survives 套路 / 实战 tab switches when lifted above the tab conditional.
 * - Detects external note changes without silently clobbering unsaved user edits.
 * - Prevents stale-revision overwrites unless the user explicitly confirms.
 * - Keeps private unsaved drafts strictly in-memory (never auto-persisted, never exported).
 */

export function createNoteDraftState(item = null) {
  return {
    itemId: item?.id ?? null,
    editing: false,
    draft: "",
    baseNote: item?.note ?? "",
    baseRevision: item?.revision ?? 0,
    confirmDiscard: false,
    externalConflict: false,
    latestExternalNote: item?.note ?? "",
  }
}

export function beginNoteEdit(item) {
  const note = item?.note ?? ""
  return {
    itemId: item?.id ?? null,
    editing: true,
    draft: note,
    baseNote: note,
    baseRevision: item?.revision ?? 0,
    confirmDiscard: false,
    externalConflict: false,
    latestExternalNote: note,
  }
}

export function updateNoteDraft(state, nextDraft) {
  if (!state.editing) return state
  return {
    ...state,
    draft: nextDraft,
    confirmDiscard: false,
  }
}

export function isNoteDraftDirty(state) {
  if (!state?.editing) return false
  return state.draft.trim() !== (state.baseNote ?? "").trim()
}

export function reconcileNoteDraftWithItem(state, item) {
  if (!item) return createNoteDraftState(null)
  if (state.itemId !== item.id) {
    return createNoteDraftState(item)
  }
  const incomingNote = item.note ?? ""
  const incomingRevision = item.revision ?? 0
  if (!state.editing) {
    if (state.baseNote === incomingNote && state.baseRevision === incomingRevision && !state.externalConflict) {
      return state
    }
    return createNoteDraftState(item)
  }
  // Editing is active: NEVER overwrite `state.draft`!
  if (incomingRevision === state.baseRevision && incomingNote === state.latestExternalNote) {
    return state
  }
  if (incomingNote !== state.baseNote) {
    // Another tab or editor changed the note externally -> flag explicit conflict
    return {
      ...state,
      externalConflict: true,
      latestExternalNote: incomingNote,
    }
  }
  // Revision bumped due to a non-note change (e.g., route reorder or status/title change) while note stayed identical
  return {
    ...state,
    baseRevision: incomingRevision,
    latestExternalNote: incomingNote,
  }
}

export function acceptExternalNote(item) {
  return beginNoteEdit(item)
}

export function requestCancelNoteEdit(state) {
  if (!state.editing) return state
  if (isNoteDraftDirty(state) && !state.confirmDiscard) {
    return { ...state, confirmDiscard: true }
  }
  return createNoteDraftState({ id: state.itemId, note: state.latestExternalNote, revision: state.baseRevision })
}

export function continueNoteEdit(state) {
  if (!state.editing || !state.confirmDiscard) return state
  return { ...state, confirmDiscard: false }
}

export function buildNoteSavePayload(item, state, { forceOverwrite = false } = {}) {
  const revision = forceOverwrite ? item.revision : state.baseRevision
  return {
    ...item,
    revision,
    note: state.draft.trim(),
  }
}
