import { fromRoutine, hasUnsavedWork } from "./rally-domain.mjs"

const pendingSaveKey = "tt-tactics:pending-save"

export function rememberDraftForSignIn(storage, { mode, myHand, hand, steps, example, source }) {
  const cleanSource = source === "library" || source === "example" ? source : null
  const isolated = example === true || Boolean(cleanSource)
  storage.setItem(pendingSaveKey, JSON.stringify({
    mode,
    myHand,
    hand,
    steps,
    ...(isolated && { example: true }),
    ...(cleanSource && { source: cleanSource }),
  }))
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
  if (payload.example === true || payload.source === "library" || payload.source === "example") {
    return {
      draft,
      example: true,
      source: payload.source === "library" ? "library" : "example",
    }
  }
  return { draft, conflict: hasUnsavedWork(drafts[draft.mode]) }
}

export function clearDraftAfterSignIn(storage) {
  storage.removeItem(pendingSaveKey)
}
