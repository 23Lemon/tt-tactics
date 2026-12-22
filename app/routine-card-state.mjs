/**
 * Pure state helpers for RoutineCardPreview (F-2):
 * - Re-clicking the already-selected overview (-1) or board (0..N-1) is idempotent.
 * - Changing route resets focusStep to -1 and includeRates to false.
 * - Render responses are keyed by (renderKey, seq) so stale async renders never overwrite current state.
 */

export function createRoutineCardState(initialRoute = 0) {
  return {
    routeIndex: initialRoute,
    focusStep: -1,
    includeRates: false,
    retryNonce: 0,
  }
}

export function selectCardFocus(state, nextFocus, shotCount) {
  const currentActive = state.focusStep >= 0 ? Math.min(state.focusStep, Math.max(0, shotCount - 1)) : -1
  const normalizedNext = nextFocus >= 0 ? Math.min(nextFocus, Math.max(0, shotCount - 1)) : -1
  if (currentActive === normalizedNext) return state
  return { ...state, focusStep: normalizedNext }
}

export function selectCardRoute(state, nextRouteIndex) {
  if (state.routeIndex === nextRouteIndex) return state
  return {
    ...state,
    routeIndex: nextRouteIndex,
    focusStep: -1,
    includeRates: false,
  }
}

export function setCardIncludeRates(state, includeRates) {
  const next = Boolean(includeRates)
  if (state.includeRates === next) return state
  return { ...state, includeRates: next }
}

export function retryCardRender(state) {
  return { ...state, retryNonce: state.retryNonce + 1 }
}

export function buildCardRenderKey({ itemId, revision, routeIndex, active, showRates, title, label, retryNonce }) {
  return JSON.stringify([itemId ?? "", revision ?? 0, routeIndex, active, Boolean(showRates), title, label, retryNonce])
}

export function isPreviewReadyForKey(preview, renderKey) {
  return Boolean(preview && preview.key === renderKey && preview.url)
}

export function isPreviewErrorForKey(preview, renderKey) {
  return Boolean(preview && preview.key === renderKey && preview.error)
}
