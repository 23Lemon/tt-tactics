import { exportRoutine } from '../../lib/table-tennis/sharing.mjs'
import { buildSteps } from './rally-domain.mjs'

// The external viewer needs only the active line, never the whole notebook.
export function simulatorPayload(draft) {
  const steps = buildSteps(draft).map(step => {
    const shot = { ...step }
    delete shot.alternatives
    delete shot.label
    return shot
  })
  return exportRoutine({
    mode: draft.mode, hand: draft.hand, myHand: draft.myHand, steps,
    title: draft.mode === 'serve' ? '我发球' : '我接发', status: 'practice',
  })
}

export function simulatorLinkForPayload(payload) {
  return viewerBase + '#routine=' + encodeURIComponent(payload)
}

export function simulatorLink(draft) {
  return simulatorLinkForPayload(simulatorPayload(draft))
}

export function trySimulatorExport(draft) {
  try {
    const payload = simulatorPayload(draft)
    return { ok: true, payload, link: simulatorLinkForPayload(payload), error: null }
  } catch (error) {
    return {
      ok: false,
      payload: null,
      link: null,
      error: error instanceof Error && error.message ? error.message : '当前线路暂不支持 3D 演示。',
    }
  }
}

const fallbackKeys = new WeakMap()
let nextFallbackKey = 1

export function simulatorLineKey(draft, scopeKey = '') {
  if (!draft || typeof draft !== 'object') return `empty:${scopeKey}`
  try {
    const steps = Array.isArray(draft.steps) ? draft.steps.map(step => {
      if (!step || typeof step !== 'object') return step
      const { alternatives: _alternatives, label: _label, ...shot } = step
      return shot
    }) : null
    return JSON.stringify([
      String(scopeKey),
      draft.saved?.id ?? null,
      draft.mode ?? null,
      draft.routeIndex ?? 0,
      draft.myHand ?? null,
      draft.hand ?? null,
      draft.rubbers ?? null,
      steps,
    ])
  } catch {
    let id = fallbackKeys.get(draft)
    if (!id) {
      id = nextFallbackKey++
      fallbackKeys.set(draft, id)
    }
    return `fallback:${scopeKey}:${id}`
  }
}

export function activeReplaySession(session, sessionKey) {
  return session && session.key === sessionKey ? session : null
}

export function replayCanToggleExpand(status, expanded) {
  return Boolean(expanded || status === 'ready')
}

export const viewerOrigin = 'https://pinggo.willer.tech'
const viewerBase = viewerOrigin + '/tts/lab/'
export const viewerUrl = viewerBase + '?embed=1'
const channel = 'tt-tactics/pinggo-v1'

export function viewerMessage(type, fields = {}) {
  return { ...fields, channel, type }
}

export function isViewerReply(event, source) {
  return Boolean(source) && event.source === source && event.origin === viewerOrigin &&
    event.data?.channel === channel && ['READY', 'LOADED', 'ERROR', 'EXPAND', 'COLLAPSE'].includes(event.data.type)
}
