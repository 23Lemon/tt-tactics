import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Play, Square } from 'lucide-react'
import { COURT, sampleBallAt } from '../../lib/table-tennis/physics.mjs'

// Quarter-speed 2D physics playback. Single shot during editing, full sequence on overview.
export function EditorPlay({ result, number, sequence }) {
  const [host, setHost] = useState(null)
  const [phase, setPhase] = useState(1)
  const ball = useRef(null)

  useLayoutEffect(() => {
    if (!host || !result?.valid) return
    const shots = sequence || [result]
    const durations = shots.map(
      (item, i) => item.flightTime + (shots[i + 1]?.contactTime ?? item.follow?.states?.at(-1)?.t ?? 0),
    )
    let id = null
    let start = null
    let previous = -1
    const bounds = {}

    function fit() {
      const r = host.getBoundingClientRect()
      const box = host.closest('.tt-frame').getBoundingClientRect()
      bounds.x0 = (100 * (box.left - r.left + 5)) / r.width
      bounds.x1 = (100 * (box.right - r.left - 5)) / r.width
      bounds.y0 = (100 * (box.top - r.top + 5)) / r.height
      bounds.y1 = (100 * (box.bottom - r.top - 5)) / r.height
    }

    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(host)

    function draw(now) {
      start ??= now
      let t = (now - start) / 4000
      let i = 0
      while (i < durations.length && t > durations[i]) t -= durations[i++]
      const sample = i < shots.length ? sampleBallAt(shots[i], t, { clock: 'shot' }) : null
      if (!sample || !ball.current) {
        setHost(null)
        return
      }
      if (i !== previous) {
        previous = i
        setPhase(i + 1)
      }
      const x = 50 + (50 * sample.p[1]) / COURT.halfLength
      const y = 50 + (50 * sample.p[0]) / COURT.halfWidth
      const hidden = x < bounds.x0 || x > bounds.x1 || y < bounds.y0 || y > bounds.y1
      Object.assign(ball.current.style, {
        left: `${x}%`,
        top: `${y}%`,
        visibility: hidden ? 'hidden' : 'visible',
        transform: `translate(-50%,-50%) scale(${1 + Math.min(0.3, Math.max(0, sample.bottomHeight))})`,
      })
      ball.current.dataset.shot = String(sequence ? i + 1 : number)
      id = requestAnimationFrame(draw)
    }

    id = requestAnimationFrame(draw)
    const motion = window.matchMedia('(prefers-reduced-motion:reduce)')
    const stop = () => setHost(null)
    motion.addEventListener('change', stop)
    return () => {
      cancelAnimationFrame(id)
      observer.disconnect()
      motion.removeEventListener('change', stop)
    }
  }, [host, result, sequence, number])

  if (!result?.valid || sequence?.some(item => !item?.valid)) return null
  const descr = sequence ? `当前线路，共 ${sequence.length} 板` : `第 ${number} 板`
  const label = `${host ? '停止慢放' : '慢放'}${descr}，四分之一速`

  return (
    <>
      <button
        type="button"
        className="editor-play"
        aria-label={label}
        title={label}
        onClick={event => {
          setPhase(1)
          setHost(host ? null : event.currentTarget.closest('.rally-destination')?.querySelector('.tt-plane'))
        }}
      >
        <span>{host ? <Square size={12} fill="currentColor" aria-hidden="true"/> : <Play size={15} fill="currentColor" aria-hidden="true"/>}</span>
        {host && <small>{sequence ? `${phase}/${sequence.length}` : '¼×'}</small>}
      </button>
      {host && createPortal(<i className="editor-live-ball" aria-hidden="true" ref={ball}/>, host)}
    </>
  )
}
