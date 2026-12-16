import { createDraft, hasUnsavedWork } from './rally-domain.mjs'

export const draftModes = ['serve', 'receive']

function draftSnapshot(draft) {
  if (!draft.saved) return draft
  // Keep the fields needed to resume editing and check the saved revision.
  const { id, revision, title, mode, myHand, hand, steps, note, category, status } = draft.saved
  return { ...draft, saved: { id, revision, title, mode, myHand, hand, steps, note, category, status } }
}

export function draftStorageKey(scope, mode) {
  return `tt-tactics:draft:v1:${scope}:${mode}`
}

export function createDraftStorage(getStorage, getScope) {
  function draftKey(mode) {
    return draftStorageKey(getScope(), mode)
  }

  function readDraft(mode) {
    try {
      const stored = JSON.parse(getStorage().getItem(draftKey(mode)))
      const draft = stored?.draft
      if (draft?.mode === mode && draft.setup && Array.isArray(draft.steps) &&
        Array.isArray(draft.otherRoutes) && Number.isInteger(draft.active) &&
        Number.isInteger(draft.routeIndex) && hasUnsavedWork(draft)) return stored
    } catch { /* An unavailable or unreadable draft must not prevent starting a new one. */ }
    return { draft: createDraft(mode), updatedAt: 0 }
  }

  function restore() {
    const serve = readDraft('serve')
    const receive = readDraft('receive')
    return {
      drafts: { serve: serve.draft, receive: receive.draft },
      resume: serve.updatedAt || receive.updatedAt
        ? (receive.updatedAt > serve.updatedAt ? 'receive' : 'serve')
        : null,
    }
  }

  function store(mode, previous, draft) {
    try {
      const storage = getStorage()
      const key = draftKey(mode)
      if (hasUnsavedWork(draft)) {
        storage.setItem(key, JSON.stringify({ draft: draftSnapshot(draft), updatedAt: Date.now() }))
      } else if (hasUnsavedWork(previous)) {
        const current = JSON.parse(storage.getItem(key))
        if (JSON.stringify(current?.draft) === JSON.stringify(draftSnapshot(previous))) storage.removeItem(key)
      }
    } catch { /* Editing can continue in this tab when browser storage is unavailable. */ }
  }

  return { restore, store }
}
