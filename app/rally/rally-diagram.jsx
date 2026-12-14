import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { shotName, zoneName } from '../../lib/table-tennis/catalog.mjs'
import {
  COURT,
  clearanceDescription,
  secondBounceDescription,
  secondLanding,
  serveOrigin,
  spinDescription,
  targetPoint,
} from '../../lib/table-tennis/physics.mjs'
import { comparePlacement } from '../../lib/table-tennis/tactics.mjs'
import { latestRatedRally } from '../../lib/table-tennis/round-review.mjs'
import { actorAt, focusedStep, fromRoutine, getAnalysis, getLandingView, pointToHalf } from './rally-domain.mjs'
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
  return { draft, shots, origin: draftOrigin(draft), showRates: Boolean(rated), rated }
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

function CourtStarterButton({ mode, onClick, initial = false }) {
  const mine = mode === 'serve'
  const starter = mine ? '我发球' : '我接发'
  return <button
    type="button"
    className={`court-starter ${mine ? 'me' : 'opponent'} ${initial ? 'court-starter-initial' : 'court-starter-switch'}`}
    aria-label={initial ? `${starter}，${mine ? '练发球和第三板' : '练接发和第四板'}` : '改为' + starter}
    onClick={() => onClick(mode)}
  >
    <strong>{initial ? starter : '改为' + starter}</strong>
    {initial && <small>{mine ? '练发球和第三板' : '练接发和第四板'}</small>}
  </button>
}

export function StartingCourt({ draft, onPick, header }) {
  return <section className="starting-court" aria-label="选发球方开始分析">
    <p className="starting-court-lead">点半台开始分析</p>
    {header}
    <RallyCourt
      hands={draft}
      shots={[{ receiver: 'opponent' }]}
      active={0}
      labelSides={false}
      presentation="entry"
      sideControls={<>
        <CourtStarterButton mode="serve" initial onClick={onPick}/>
        <CourtStarterButton mode="receive" initial onClick={onPick}/>
      </>}
    />
  </section>
}

export function WorkbenchLanding({ draft, index, onPoint, results, showStance }) {
  const shots = draftShots(draft).slice(0, index + 1)
  const shot = shots[index]
  const ready = index === draft.active && (index === 0 ? draft.setup.family && draft.setup.spin : draft.steps[index])
  const canAim = ready && !showStance
  const bounceStatus = results[index]?.valid && secondBounceDescription(results[index])
  const label = shot.zone
    ? [shot.approx && '建议落点', zoneName(shot.zone), bounceStatus].filter(Boolean).join(' · ')
    : !draft.setup.family
    ? '选择发球手法与旋转后点选落点'
    : !draft.setup.spin
    ? '选择旋转后点选落点'
    : index === 0 ? '点对手半台选发球落点' : `第${index + 1}板 · 待选接法`
  function aim(point) {
    const { u, v } = pointToHalf(point, shot.receiver, draft)
    onPoint(index, u, v)
  }
  return (
    <div className="rally-destination" data-receiver={shot.receiver}>
      <RallyCourt
        hands={draft}
        shots={shots}
        active={index}
        origin={draftOrigin(draft)}
        tracks={results.slice(0, index + 1).map(ball => pathOf(ball?.points))}
        rebound={pathOf(results[index]?.follow?.states)}
        bounce={index === 0 && results[0]?.serviceBounce ? projectWorld(results[0].serviceBounce) : null}
        presentation="editor"
        stance={showStance}
        overview={draft.active < 0}
        labelSides={false}
        label={label}
        flightMargin
        onAim={canAim ? aim : undefined}
      />
    </div>
  )
}

// Reviewing a different shot must never change the editing step or commit a preview.
export function FlightReview({ draft }) {
  const [focus, setFocus] = useState(() => focusedStep(draft))
  const [adjustment, setAdjustment] = useState('read')
  const review = useMemo(() => ({ ...draft, active: focus, steps: draft.steps.slice(0, focus + 1) }), [draft, focus])
  const results = getAnalysis(review, adjustment)
  return <>
    {draft.steps.length > 1 && <nav className="rally-review-steps" aria-label="逐板查看球路">
      {draft.steps.map((shot, i) => <button key={i} type="button"
        aria-label={`查看第${i + 1}板：${shotName(shot, actorAt(draft, i), draft)}`}
        aria-current={focus === i ? 'step' : undefined}
        onClick={() => { setAdjustment('read'); setFocus(i) }}>{i + 1}</button>)}
    </nav>}
    <FlightDetails key={focus} draft={review} focus={focus} results={results}
      original={getAnalysis(review)[focus]} adjustment={adjustment} setAdjustment={setAdjustment}/>
  </>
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
  const deviation = selected && comparePlacement(selected, chosen?.zone, draft)
  const bounceLabel = selected?.valid ? secondBounceDescription(selected) : ''
  const clearance = selected?.net?.clearance == null ? '' : clearanceDescription(selected)
  const label = selected?.valid
    ? `第${focus + 1}板 · ${zoneName(selected.zone)}`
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
      <div className="rally-flight-key">
        <span>前序球路</span><span>当前板</span><span>落台后延伸</span>
      </div>
      <button type="button" className="rally-button" onClick={replay} disabled={!tracks.some((t) => t?.length)}>
        重播球路
      </button>
      {(bounceLabel || clearance) && <dl className="rally-flight-facts">
        {bounceLabel && <div><dt>第二跳</dt><dd>{bounceLabel.replace(/^二跳/, '')}</dd></div>}
        {clearance && <div><dt>过网高度</dt><dd>{clearance}</dd></div>}
      </dl>}
      {next?.floor && (
        <p>
          空心点距台边{' '}
          {Math.round(100 * Math.hypot(
            Math.max(0, Math.abs(next.point[0]) - COURT.halfWidth),
            Math.max(0, Math.abs(next.point[1]) - COURT.halfLength)
          ))} cm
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
