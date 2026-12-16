import { exportRoutine } from '../../lib/table-tennis/sharing.mjs'
import { buildSteps } from './rally-domain.mjs'

// The external viewer needs only the active line, never the whole notebook.
export function simulatorLink(draft) {
  const steps = buildSteps(draft).map(step => {
    const shot = { ...step }
    delete shot.alternatives
    delete shot.label
    return shot
  })
  const payload = exportRoutine({
    mode: draft.mode, hand: draft.hand, myHand: draft.myHand, steps,
    title: draft.mode === 'serve' ? '我发球' : '我接发', status: 'practice',
  })
  return 'https://pinggo.willer.tech/tts/lab/#routine=' + encodeURIComponent(payload)
}
