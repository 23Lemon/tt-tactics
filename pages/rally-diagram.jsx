import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { shotName, zoneName } from '../lib/table-tennis/catalog.mjs'
import {
  COURT,
  clearanceDescription,
  secondBounceDescription,
  secondLanding,
  serveOrigin,
  spinDescription,
  targetPoint,
} from '../lib/table-tennis/physics.mjs'
import { comparePlacement } from '../lib/table-tennis/tactics.mjs'
import { latestRatedRally } from '../lib/table-tennis/round-review.mjs'
import { actorAt, fromRoutine, getLandingView, pointToHalf } from './rally-domain.mjs'
import { RallyCourt, pointAtWorldLanding, projectWorld } from './rally-court.jsx'

export function draftShots(draft) {
  return Array.from({ length: Math.max(1, draft.steps.length, draft.active + 1) }, (_, i) => {
    const view = getLandingView(draft, i),
      shot = draft.steps[i]
    return {
      receiver: view.receiver,
      point: view.point,
      zone: view.zone,
      approx: Boolean(view.point && !view.precise),
      name: shot ? shotName(shot, actorAt(draft, i), draft) : '',
    }
  })
}

export function draftOrigin(draft) {
  return draft.setup.family ? projectWorld(serveOrigin(draft.setup, actorAt(draft, 0), draft)) : null
}

export function notebookRoute(item, route) {
  const draft = fromRoutine(item, route)
  const rated = latestRatedRally(item, route, draft.steps)
  const shots = draftShots(draft).map((shot, index) => ({
    ...shot,
    estimatedRate: rated?.shots[index]?.estimatedRate,
  }))
  return { draft, shots, origin: draftOrigin(draft), showRates: Boolean(rated) }
}

const pathOf = (states) => states?.map((state) => projectWorld(state.p))

export function RallyThumbnail({ ball }) {
  if (!ball?.points?.length) return null
  const path = ball.points.map(({ p }) => [
    28 + 23 * p[1] / COURT.halfLength,
    14 + 10 * p[0] / COURT.halfWidth,
  ])
  const [x, y] = path.at(-1)
  return <svg className="rally-thumbnail" viewBox="0 0 56 28" aria-hidden="true">
    <rect x="1" y="2" width="54" height="24" rx="2"/>
    <path d="M28 2v24 M1 14h54"/>
    <polyline points={path.join(' ')}/>
    <circle cx={x} cy={y} r="1.7"/>
  </svg>
}

const narrowCourtQuery = '(max-width: 560px)'
const isNarrowCourt = () => window.matchMedia(narrowCourtQuery).matches
const desktopCourt = () => false
function watchCourtWidth(notify) {
  const media = window.matchMedia(narrowCourtQuery)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

function HoldCourtButton({ holding, setHolding }) {
  function holdPointer(event) {
    if (event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setHolding(true)
  }
  function holdKey(event, active) {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    setHolding(active)
  }
  return (
    <button type="button" className="half-preview-button" aria-pressed={holding}
      onPointerDown={holdPointer} onPointerUp={() => setHolding(false)}
      onPointerCancel={() => setHolding(false)} onLostPointerCapture={() => setHolding(false)}
      onBlur={() => setHolding(false)} onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => holdKey(event, true)} onKeyUp={(event) => holdKey(event, false)}>
      按住看全台
    </button>
  )
}

export function WorkbenchLanding({ draft, index, onPoint, results, showStance }) {
  const [holding, setHolding] = useState(false)
  const shots = draftShots(draft).slice(0, index + 1),
    shot = shots[index]
  const ready = index === draft.active && (index === 0 ? draft.setup.family && draft.setup.spin : draft.steps[index])
  const bounceStatus = results[index]?.valid && secondBounceDescription(results[index])
  const label = shot.zone
    ? [zoneName(shot.zone), bounceStatus].filter(Boolean).join(' · ')
    : !draft.setup.family
    ? '请选择发球手法'
    : !draft.setup.spin
    ? '请选择旋转'
    : '请点选落点'
  function aim(p) {
    const { u, v } = pointToHalf(p, shot.receiver, draft)
    onPoint(index, u, v)
  }
  const court = {
    hands: draft,
    shots,
    active: index,
    origin: draftOrigin(draft),
    tracks: results.slice(0, index + 1).map((ball) => pathOf(ball?.points)),
    rebound: pathOf(results[index]?.follow?.states),
    bounce: index === 0 && results[0]?.serviceBounce ? projectWorld(results[0].serviceBounce) : null,
  }
  return (
    <div className="rally-destination notebook-destination" data-receiver={shot.receiver} data-holding={holding && !showStance}>
      <RallyCourt
        {...court}
        view={showStance ? 'full' : 'half'}
        labelSides={showStance}
        label={label}
        flightMargin={showStance}
        onAim={ready && !showStance && !holding ? aim : undefined}
      />
      {!showStance && (
        <>
          <HoldCourtButton holding={holding} setHolding={setHolding} />
          <div className="notebook-hold-preview" aria-hidden="true">
            <RallyCourt {...court} labelSides={false} />
          </div>
        </>
      )}
    </div>
  )
}

export function FlightDetails({ draft, focus, results, original, adjustment, setAdjustment }) {
  const vertical = useSyncExternalStore(watchCourtWidth, isNarrowCourt, desktopCourt)
  const [frame, setFrame] = useState(null)
  const animation = useRef(null)
  useEffect(() => () => cancelAnimationFrame(animation.current), [])
  const selected = results[focus]
  const next = useMemo(() => secondLanding(selected), [selected])
  const shots = draftShots(draft)
    .slice(0, focus + 1)
    .map((shot, i) => {
      const ball = results[i]
      return {
        ...shot,
        point: ball?.valid && ball.landing ? pointAtWorldLanding(ball.landing, shot.receiver, draft) : null,
        zone: ball?.valid ? ball.zone : null,
        approx: false,
      }
    })
  const tracks = results.map((r) => pathOf(r?.points))
  const rebound = pathOf(next?.states)
  const serveBounce = results[0]?.serviceBounce
  const chosen = draft.steps[focus]
  const target = chosen?.point && projectWorld(targetPoint(chosen.zone, shots[focus].receiver, draft, chosen.point))
  const deviation = selected && comparePlacement(selected, chosen?.zone)
  const bounceLabel = selected?.valid ? secondBounceDescription(selected) : ''
  const clearance = selected?.net?.clearance == null ? '' : clearanceDescription(selected)
  const label = selected?.valid
    ? '第一落点 · ' + zoneName(selected.zone)
    : selected?.issue || { out: '预计出界', net: '预计下网' }[selected?.status] || '这一板前已失误'
  function replay() {
    const points = [...tracks.flatMap((t) => t || []), ...(rebound || [])]
    if (!points.length || window.matchMedia('(prefers-reduced-motion:reduce)').matches) return
    const start = performance.now(),
      duration = Math.max(1100, points.length * 9)
    function tick(now) {
      const f = Math.min(1, (now - start) / duration)
      setFrame(f < 1 ? points[Math.floor(f * points.length)] : null)
      if (f < 1) animation.current = requestAnimationFrame(tick)
    }
    cancelAnimationFrame(animation.current)
    animation.current = requestAnimationFrame(tick)
  }
  return (
    <section className="notebook-flight" aria-label="球台和球路">
      <RallyCourt
        hands={draft}
        shots={shots}
        active={focus}
        origin={draftOrigin(draft)}
        tracks={tracks}
        rebound={rebound}
        playback={frame}
        flightMargin
        vertical={vertical}
        bounce={serveBounce && projectWorld(serveBounce)}
        target={target}
        spread={selected?.spread?.map(projectWorld)}
        label={label}
      />
      <button type="button" className="rally-button" onClick={replay} disabled={!tracks.some((t) => t?.length)}>
        重播球路
      </button>
      {(bounceLabel || clearance) && <dl className="rally-flight-facts">
        {bounceLabel && <div><dt>第二跳</dt><dd>{bounceLabel.replace(/^二跳/, '')}</dd></div>}
        {clearance && <div><dt>过网高度</dt><dd>{clearance}</dd></div>}
      </dl>}
      {next?.floor && (
        <p>
          空心点为预计落地处 · 距台边{' '}
          {Math.hypot(
            Math.max(0, Math.abs(next.point[0]) - COURT.halfWidth),
            Math.max(0, Math.abs(next.point[1]) - COURT.halfLength)
          ).toFixed(1)}{' '}
          米（台外压缩显示）
        </p>
      )}
      {focus > 0 && original?.valid && (
        <details>
          <summary>查看触球对比</summary>
          <div className="rally-segments" role="group" aria-label="拍形对比">
            <button type="button" aria-pressed={adjustment === 'read'} onClick={() => setAdjustment('read')}>
              正确处理
            </button>
            <button type="button" aria-pressed={adjustment === 'fixed'} onClick={() => setAdjustment('fixed')}>
              {Math.abs(results[focus - 1]?.side || 0) >= 50 ? '未补侧旋' : '当不转接'}
            </button>
          </div>
          <p>
            {selected?.valid ? spinDescription(selected) : '预计失误'}
            {deviation ? ' · ' + deviation : ''}
          </p>
        </details>
      )}
    </section>
  )
}
