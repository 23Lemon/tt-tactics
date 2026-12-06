import { fromRoutine, hasUnsavedWork } from "./rally-domain.mjs"

const pendingSaveKey = "tt-tactics:pending-save"

export function rememberDraftForSignIn(storage, { mode, myHand, hand, steps }) {
  storage.setItem(pendingSaveKey, JSON.stringify({ mode, myHand, hand, steps }))
}

export function readDraftAfterSignIn(storage, drafts) {
  const raw = storage.getItem(pendingSaveKey)
  if (raw === null) return null
  let draft
  try { draft = { ...fromRoutine(JSON.parse(raw)), saved: null } }
  catch {
    clearDraftAfterSignIn(storage)
    return null
  }
  return { draft, conflict: hasUnsavedWork(drafts[draft.mode]) }
}

export function clearDraftAfterSignIn(storage) {
  storage.removeItem(pendingSaveKey)
}
