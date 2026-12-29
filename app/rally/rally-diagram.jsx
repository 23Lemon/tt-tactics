import { useEffect, useMemo, useRef, useState } from 'react'
import { Play, Route } from 'lucide-react'
import { zoneName } from '../../lib/table-tennis/catalog.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import {
  COURT,
  clearanceDescription,
  secondBounceDescription,
  secondLanding,
  serveOrigin,
  spinDescription,
  spinStages,
  targetPoint,
} from '../../lib/table-tennis/physics.mjs'
import { comparePlacement } from '../../lib/table-tennis/tactics.mjs'
import { latestRatedRally } from '../../lib/table-tennis/round-review.mjs'
import { actorAt, focusedStep, fromRoutine, getAnalysis, getFlightReview, getLandingView, getStatus, pointToHalf, routeWarning } from './rally-domain.mjs'
import { projectedTracks, rallyTimeline, replayPosition } from './court-projection.mjs'
import { RallyCourt, pointAtWorldLanding, projectWorld } from './rally-court.jsx'

export function draftShots(draft) {
  return Array.from({ length: Math.max(1, draft.steps.length, draft.active + 1) }, (_, i) => {
    const view = getLandingView(draft, i),
      shot = draft.steps[i],
      actor = actorAt(draft, i)
    return {
      actor,
      receiver: view.receiver,
      point: view.point,
      zone: view.zone,
      approx: Boolean(view.point && !view.precise),
      name: shot ? shotDisplayName(shot, actor, draft) : '',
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
  const status = getStatus(draft)
  return { draft, shots, origin: draftOrigin(draft), showRates: Boolean(rated), rated,
    warning: routeWarning(status), invalidIndex: status.invalidIndex }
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
    <p className="starting-court-lead">谁先发球？</p>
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

export function WorkbenchLanding({ draft, index, onPoint, results, showStance, preview, onReview, hasError = false, invalidKind }) {
  const shots = draftShots(draft).slice(0, index + 1)
  const shot = shots[index]
  const actor = actorAt(draft, index)
  const ready = index === draft.active && (index === 0 ? draft.setup.family && draft.setup.spin : draft.steps[index])
  const canAim = ready && !showStance
  const bounceStatus = results[index]?.valid && secondBounceDescription(results[index])
  const halfName = shot.receiver === 'opponent' ? '右侧对手半台' : '左侧我方半台'
  const needsLanding = Boolean(canAim && !shot.zone)
  const aimHint = needsLanding
    ? { tone: 'aim', text: index === 0 ? '点击此处选择发球落点' : '点击此处选择落点' }
    : canAim && hasError && invalidKind !== 'technique'
      ? { tone: 'adjust' }
      : null
  const label = hasError && canAim
    ? invalidKind === 'technique' ? '当前接法不合适，请在下方改选技术' : `当前落点不可行，点${halfName}重新选点`
    : shot.zone
      ? [preview ? '预览' : shot.approx && '建议落点', zoneName(shot.zone), bounceStatus].filter(Boolean).join(' · ')
      : !draft.setup.family
        ? '先在下方选发球手法，再选旋转和落点'
        : !draft.setup.spin
          ? `选好旋转后，点${halfName}选落点`
          : index === 0
            ? `点击${halfName}，选择发球落点`
            : `在下方选择${actor === 'me' ? '我方' : '对手'}的第${index + 1}板技术`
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
        tracks={projectedTracks(results.slice(0, index + 1))}
        rebound={pathOf(results[index]?.follow?.states)}
        bounce={index === 0 && results[0]?.serviceBounce ? projectWorld(results[0].serviceBounce) : null}
        presentation="editor"
        preview={preview}
        footAction={onReview && <button type="button" className="rally-flight-open" onClick={onReview}>
          <Route size={17} aria-hidden="true"/>球路详情
        </button>}
        stance={showStance}
        overview={draft.active < 0}
        labelSides={false}
        label={label}
        aimHint={aimHint}
        flightMargin
        onAim={canAim ? aim : undefined}
      />
    </div>
  )
}

// Reviewing a different shot must never change the editing step or commit a preview.
export function FlightReview({ draft, initialFocus = focusedStep(draft) }) {
  const [focus, setFocus] = useState(initialFocus)
  const [adjustment, setAdjustment] = useState('read')
  const { review, original, fixed, shiftCm, warning } = useMemo(() => getFlightReview(draft, focus), [draft, focus])
  const results = adjustment === 'fixed' && fixed ? fixed : original
  // A counterfactual trajectory has no subsequent stroke. Only the actual
  // route can supply its selected receiving time.
  const reply = results === original && draft.steps[focus + 1] ? getAnalysis(draft)[focus + 1] : null
  return <>
    {draft.steps.length > 1 && <nav className="rally-review-steps" aria-label="逐板查看球路">
      {draft.steps.map((shot, i) => <button key={i} type="button"
        aria-label={`查看第${i + 1}板：${shotDisplayName(shot, actorAt(draft, i), draft)}`}
        aria-current={focus === i ? 'step' : undefined}
        onClick={() => { setAdjustment('read'); setFocus(i) }}>
          {i + 1}{draft.steps.length <= 4 && <span>{['发球', '接发', '第三板', '第四板'][i]}</span>}
        </button>)}
    </nav>}
    {warning && <p className="rally-error" role="status">{warning}</p>}
    <FlightDetails key={focus} draft={review} focus={focus} results={results}
      nextContactTime={reply?.valid ? reply.contactTime : undefined}
      canCompare={Boolean(fixed)} shiftCm={shiftCm} adjustment={adjustment} setAdjustment={setAdjustment}/>
  </>
}

function FlightDetails({ draft, focus, results, nextContactTime, canCompare, shiftCm, adjustment, setAdjustment }) {
  const [frame, setFrame] = useState(null)
  const animation = useRef(null)
  useEffect(() => () => cancelAnimationFrame(animation.current), [])
  const selected = results[focus]
  const next = useMemo(() => secondLanding(selected), [selected])
  const stages = useMemo(() => spinStages(selected, nextContactTime), [selected, nextContactTime])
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
  const tracks = useMemo(() => projectedTracks(results), [results])
  const rebound = pathOf(next?.states)
  const serveBounce = results[0]?.serviceBounce
  const chosen = draft.steps[focus]
  const target = chosen?.point && projectWorld(targetPoint(chosen.zone, shots[focus].receiver, draft, chosen.point))
  const deviation = selected && comparePlacement(selected, chosen?.zone, draft)
  const bounceLabel = selected?.valid ? secondBounceDescription(selected) : ''
  const clearance = selected?.net?.clearance
  const miss = selected?.issue || {
    out: '预计出界', net: '预计下网', table: '预计撞台', floor: '预计落地，未上台',
  }[selected?.status] || '前一板未上台，无法继续模拟'
  const label = selected?.valid
    ? `第${focus + 1}板 · ${shots[focus].name} → ${zoneName(selected.zone)}`
    : `第${focus + 1}板 · ${shots[focus].name} · ${miss}`
  function compare(value) {
    cancelAnimationFrame(animation.current)
    setFrame(null)
    setAdjustment(value)
  }
  function replay() {
    const frames = rallyTimeline(results, next?.states ?? [])
    if (!frames.length || window.matchMedia('(prefers-reduced-motion:reduce)').matches) return
    const start = performance.now(),
      flightSeconds = frames.at(-1).t,
      duration = Math.max(1100, flightSeconds * 1800)
    function tick(now) {
      const f = Math.min(1, (now - start) / duration)
      setFrame(f < 1 ? replayPosition(frames, f * flightSeconds) : null)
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
        bounce={serveBounce && projectWorld(serveBounce)}
        target={target}
        spread={selected?.spread?.map(projectWorld)}
        label={label}
      />
      <div className="rally-flight-key">
        <span className="is-me">我方</span>
        <span className="is-opponent">对手</span>
        <span className="is-current">当前板（加粗）</span>
        {rebound && <span className="is-extension">弹起后</span>}
      </div>
      <button type="button" className="rally-button rally-flight-replay" onClick={replay} disabled={!tracks.some((t) => t?.length)}>
        <Play size={15} aria-hidden="true"/>回放球路
      </button>
      {(bounceLabel || clearance != null) && <dl className="rally-flight-facts">
        {bounceLabel && <div><dt>第二跳</dt><dd>{bounceLabel.replace(/^二跳/, '')}
          {selected.exit?.edge === 'side' && (selected.contactLane === 'fh' ? '（正手侧）' : '（反手侧）')}
        </dd></div>}
        {clearance != null && <div><dt>过网高度</dt><dd>
          {selected.net.blocked ? '未过网' : `${(clearance * 100).toFixed(1)} cm · ${clearanceDescription(selected)}`}
        </dd></div>}
      </dl>}
      {stages && <>
        <dl className="rally-flight-facts rally-flight-spin" aria-label="模拟旋转变化">
          <div><dt>离拍</dt><dd>{spinDescription(stages.launch)}</dd></div>
          {stages.serviceBounce && <div><dt>发方弹后</dt><dd>{spinDescription(stages.serviceBounce)}</dd></div>}
          <div><dt>接方弹后</dt><dd>{spinDescription(stages.receivingBounce)}</dd></div>
          <div><dt>{stages.referenceOnly ? '接球参考点' : '下板触球时'}</dt>
            <dd>{stages.reception ? spinDescription(stages.reception) : '时刻待核对'}</dd></div>
        </dl>
        {selected.isServe && <p className="rally-flight-distance">离拍旋转由发球预设反推，实际球质还要看触球和胶面。</p>}
      </>}
      {next?.floor && (
        <p className="rally-flight-distance">
          空心点为落地点，距台边约 {Math.round(100 * Math.hypot(
            Math.max(0, Math.abs(next.point[0]) - COURT.halfWidth),
            Math.max(0, Math.abs(next.point[1]) - COURT.halfLength)
          ))} cm
        </p>
      )}
      {canCompare && (
        <section className="rally-comparison">
          <h3>看错来球旋转会怎样？</h3>
          <div className="rally-segments" role="group" aria-label="拍形对比">
            <button type="button" aria-pressed={adjustment === 'read'} onClick={() => compare('read')}>
              按来球调整拍形
            </button>
            <button type="button" aria-pressed={adjustment === 'fixed'} onClick={() => compare('fixed')}>
              {Math.abs(results[focus - 1]?.side || 0) >= 50 ? '不补偿侧旋' : '当不转球接'}
            </button>
          </div>
          <p aria-live="polite">
            {selected?.valid ? [spinDescription(selected), zoneName(selected.zone), deviation,
              adjustment === 'fixed' && shiftCm > 0 && `与调整拍形相比，落点相差约 ${shiftCm} cm`,
            ].filter(Boolean).join(' · ') : miss}
          </p>
          <p className="rally-flight-distance">同一落点意图下，对比两种预判对应的拍形和挥拍。只演示这一次误判，不代表失误率。</p>
        </section>
      )}
    </section>
  )
}
