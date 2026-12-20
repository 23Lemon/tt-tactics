import { fromRoutine, hasUnsavedWork } from "./rally-domain.mjs"

const pendingSaveKey = "tt-tactics:pending-save"

export function rememberDraftForSignIn(storage, { mode, myHand, hand, steps, example }) {
  storage.setItem(pendingSaveKey, JSON.stringify({ mode, myHand, hand, steps, ...(example === true && { example: true }) }))
}

export function readDraftAfterSignIn(storage, drafts) {
  const raw = storage.getItem(pendingSaveKey)
  if (raw === null) return null
  let draft, payload
  try {
    payload = JSON.parse(raw)
    draft = { ...fromRoutine(payload), saved: null }
  }
  catch {
    clearDraftAfterSignIn(storage)
    return null
  }
  if (payload.example === true) return { draft, example: true }
  return { draft, conflict: hasUnsavedWork(drafts[draft.mode]) }
}

export function clearDraftAfterSignIn(storage) {
  storage.removeItem(pendingSaveKey)
}
