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

export function simulatorLink(draft) {
  return viewerBase + '#routine=' + encodeURIComponent(simulatorPayload(draft))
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
