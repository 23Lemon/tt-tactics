import { useId, useRef, useState } from 'react'
import './rally-court.css'
import { CourtHiddenLeg, CourtMarkings, CourtUndercarriage, WorkbenchNet } from './rally-court-art.jsx'
import { rateColor } from './shot-rate.mjs'
import { halfToPoint, pointToHalf } from './rally-domain.mjs'
import { forehand, handName, playerHand, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { COURT } from '../../lib/table-tennis/physics.mjs'

// 用厘米绘制一张横向球台。半台只裁切视野。
const half = COURT.halfLength * 100
const width = half * 2
const height = COURT.halfWidth * 200
// 只压缩台外距离。台面仍按实际比例绘制并参与命中检测。
const margin = 24
function fitOutside(value, max) {
  if (value >= 0 && value <= max) return value
  const delta = value < 0 ? -value : value - max
  const room = margin - 3
  const offset = (room * delta) / (room + delta)
  return value < 0 ? -offset : max + offset
}
const sides = ['me', 'opponent']
const sideName = { me: '我方', opponent: '对手' }
const laneName = { fh: '正手', mid: '中路', bh: '反手' }

const halfStart = (side) => (side === 'me' ? 0 : half)
const clamp = (n) => Math.max(0, Math.min(1, n))

function position(shot, hands) {
  if (!shot) return null
  const p = pointToHalf(shot.point, shot.receiver, hands)
  return p && [halfStart(shot.receiver) + p.u * half, p.v * height]
}
export function projectWorld(p) {
  return [fitOutside(half + p[1] * 100, width), fitOutside(height / 2 + p[0] * 100, height)]
}

export function pointAtWorldLanding(p, receiver, hands) {
  const [x, y] = projectWorld(p)
  return halfToPoint((x - halfStart(receiver)) / half, y / height, receiver, hands)
}

function zoneRect(side, zone, hands) {
  if (!zone) return null
  const [lane, length] = zone.split('-')
  const topLane = forehand(side, hands) > 0 ? 'bh' : 'fh'
  const row = lane === 'mid' ? 1 : lane === topLane ? 0 : 2
  const rightColumn = (side === 'me') === (length === 'short')
  return { x: halfStart(side) + (rightColumn ? half / 2 : 0), y: (height * row) / 3, width: half / 2, height: height / 3 }
}
function Net({ mesh }) {
  return (
    <g data-geometry="net" aria-hidden="true">
      <g transform={`matrix(1,-.46,0,1,${half},0)`}>
        <rect x="0" y="-1" width="3.5" height={height + 2} fill={`url(#${mesh})`} stroke="#aec2b4" strokeWidth=".64" />
        <path d={`M0 -1V${height + 1}`} stroke="#899e90" strokeWidth=".9" />
        <path d={`M3.5 -1V${height + 1}`} stroke="#e6eee7" strokeWidth="1" />
      </g>
    </g>
  )
}
function Table({ id, activeZone, goal, showGrid }) {
  return (
    <>
      <defs>
        <pattern id={id + 'mesh'} width="1.8" height="3" patternUnits="userSpaceOnUse">
          <rect width="1.8" height="3" fill="#dae4dc" opacity=".17" />
          <path d="M0 3V0H1.8" fill="none" stroke="#e4f0e7" strokeWidth=".42" opacity=".8" />
        </pattern>
      </defs>
      <rect width={width} height={height} fill="var(--tt-cloth)" />
      {activeZone && <rect {...activeZone} fill="#506e58" opacity=".52" />}
      {showGrid && <path
        className="tt-grid"
        d={`M${half / 2} 0V${height} M${half * 1.5} 0V${height} M0 ${height / 3}H${width} M0 ${(height * 2) / 3}H${width}`}
      />}
      <CourtMarkings width={width} height={height}/>
      {goal && (
        <rect
          x={goal.x + 1.8}
          y={goal.y + 1.8}
          width={goal.width - 3.6}
          height={goal.height - 3.6}
          rx="1"
          fill="none"
          stroke="var(--tt-active)"
          strokeWidth="1.3"
          strokeDasharray="3 3"
        />
      )}
    </>
  )
}
function LandingSpread({ points }) {
  if (!points || points.length < 2) return null
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1])
  const left = Math.min(...xs),
    right = Math.max(...xs),
    top = Math.min(...ys),
    bottom = Math.max(...ys)
  return (
    <ellipse
      cx={(left + right) / 2}
      cy={(top + bottom) / 2}
      rx={Math.max(4, (right - left) / 2 + 2)}
      ry={Math.max(3, (bottom - top) / 2 + 2)}
      fill="var(--tt-active)"
      opacity=".18"
    />
  )
}

function Trails({ shots, active, hands, origin, tracks, ratedShots, layer, observations }) {
  return (
    <g data-layer={layer}>
      {shots.map((shot, i) => {
        const end = position(shot, hands)
        const start = i ? position(shots[i - 1], hands) : origin
        const track = tracks?.[i]
        const path = track?.length > 1 ? track : start && end ? [start, end] : null
        if (!path) return null
        const selected = i === active
        const rate = ratedShots?.[i]?.estimatedRate
        const mine = shot.receiver === 'opponent'
        const ink = ratedShots ? rateColor(rate, mine) : selected ? 'var(--tt-active)' : 'var(--tt-line)'
        const k = Math.floor((path.length - 1) * 0.62)
        const a = path[k],
          b = path[k + 1]
        const dx = b[0] - a[0],
          dy = b[1] - a[1]
        const x = a[0] + dx * 0.62,
          y = a[1] + dy * 0.62
        // Keep the entire planned route visible, even across gaps in actual observations.
        const behindActual = layer === 'plan' && observations[i]?.point && observations[i - 1]?.point
        return (
          <g key={i} data-segment={i} data-rate={rate} style={{ color: ink }} opacity={behindActual ? 0.52 : undefined}>
            <polyline
              className={'tt-path' + (selected ? ' tt-selected' : '')}
              points={path.map((p) => p.join(',')).join(' ')}
              strokeDasharray={layer === 'plan' || shot.approx || shots[i - 1]?.approx ? '4 3' : undefined}
            />
            {(dx !== 0 || dy !== 0) && (
              <path
                d="M-3 -3L3 0L-3 3L-1.5 0Z"
                fill="currentColor"
                transform={`translate(${x} ${y}) rotate(${(Math.atan2(dy, dx) * 180) / Math.PI})`}
              />
            )}
          </g>
        )
      })}
    </g>
  )
}

function OverlappingPins({ pins, onSelect }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const trigger = useRef(null)
  const current = pins.find(pin => pin.selected)
  const anchor = current ?? pins[0]
  const boards = pins.map(pin => pin.index + 1)
  const close = () => { trigger.current.focus(); setOpen(false) }
  return <div onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
  }}>
    <button {...anchor.common} ref={trigger} type="button" className={anchor.common.className + ' tt-pin-group'}
      aria-label={`落点重合：第 ${boards.join('、')} 板`} aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(!open)}>
      <span>{boards.join('·')}</span>{current?.score}
    </button>
    {open && <div id={id} role="group" aria-label="选择重合板次" className="tt-pin-choices"
      style={{ '--pin-x': anchor.common.style.left, '--pin-y': anchor.common.style.top }}
      data-above={parseFloat(anchor.common.style.top) > 50}>
      {pins.map(pin => <button key={pin.index} type="button" aria-pressed={pin.selected}
        onClick={() => { onSelect(pin.index); close() }}>{pin.name}</button>)}
    </div>}
  </div>
}

// 页面传入板次、数据和回调。坐标投影、球网、球路和输入行为由这里统一处理。
export function RallyCourt({
  shots,
  active,
  hands,
  view = 'full',
  origin = null,
  tracks,
  reference,
  showRates = false,
  rebound,
  goal,
  label,
  onSelect,
  onAim,
  labelSides = true,
  playback,
  flightMargin = false,
  bounce,
  spread,
  target,
  vertical = false,
  presentation = 'overview',
  sideControls,
}) {
  const id = 'tc' + useId().replace(/[^a-z0-9]/gi, '')
  const shot = shots[active]
  if (!shot) return null
  const receiver = shot.receiver
  const full = view === 'full'
  const portrait = full && vertical
  const illustrated = presentation === 'entry'
  const editing = presentation === 'editor'
  const sidesWithLabels = full && !editing ? sides : [receiver]
  const side = full ? 'full' : receiver,
    from = full ? 0 : halfStart(side),
    span = full ? width : half
  const zone = zoneRect(receiver, shot.zone, hands)
  const accessible = (name) => sideName[name] + handName(playerHand(name, hands))
  const aimLeft = full && receiver === 'opponent' ? '50%' : '0'
  const aimWidth = full ? '50%' : '100%'
  function pick(e) {
    const r = e.currentTarget.getBoundingClientRect()
    const at = pointToHalf(shot.point, receiver, hands) || { u: 0.5, v: 0.5 }
    const u = e.detail ? (e.clientX - r.left) / r.width : at.u
    const v = e.detail ? (e.clientY - r.top) / r.height : at.v
    onAim(halfToPoint(clamp(u), clamp(v), receiver, hands))
  }
  function onKey(e) {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
    if (!d) return
    e.preventDefault()
    const p = pointToHalf(shot.point, receiver, hands) || { u: 0.5, v: 0.5 },
      delta = e.shiftKey ? 0.01 : 0.04
    onAim(halfToPoint(clamp(p.u + d[0] * delta), clamp(p.v + d[1] * delta), receiver, hands))
  }
  const compactMargin = flightMargin === 'compact' && full
  const space = flightMargin && full ? (compactMargin ? 20 : margin) : 0
  const second = rebound?.at(-1)
  const reboundPrev = rebound?.length > 1 ? rebound.at(-2) : null
  const secondOutside = Boolean(second && (second[0] < 0 || second[0] > width || second[1] < 0 || second[1] > height))
  const viewBox = portrait ? `0 0 ${height} ${span}` : `${from} 0 ${span} ${height}`
  const courtAspect = portrait ? [height, span] : [span, height]
  const sideLabel = name => <span key={name}>{sideName[name]} <small>{handName(playerHand(name, hands))}</small></span>
  const pins = []
  const selectablePins = new Map()
  const pinMeta = []
  shots.forEach((s, i) => {
    if (!full && s.receiver !== side) return
    const fallback = !s.point && reference?.shots[i]
    const p = position(fallback || s, hands)
    if (!p) return
    const rate = s.estimatedRate
    const mine = s.receiver === 'opponent'
    const selected = i === active
    const hasBadge = selected && showRates && rate != null
    const badgeBelow = p[1] < height * 0.16
    pinMeta.push({ x: p[0], y: p[1], hasBadge, badgeBelow })
    const rateLabel = showRates ? (rate == null ? '，未评' : `，${mine ? '我方上台率' : '对手回球率'} ${rate}%`) : ''
    const pin = {
      index: i,
      selected,
      name: `第${i + 1}板 ${s.name || ''} ${fallback ? '计划' : ''}${zoneName((fallback || s).zone) || ''}${rateLabel}`,
      score: selected && showRates && rate != null
        ? <small className="tt-pin-percent" data-below={p[1] < height * 0.16}>{rate}%</small>
        : null,
      common: {
        className: 'tt-pin' + (selected ? ' tt-current' : ''),
        style: {
          left: (portrait ? p[1] / height : (p[0] - from) / span) * 100 + '%',
          top: (portrait ? 1 - p[0] / span : p[1] / height) * 100 + '%',
          ...(showRates ? { '--tt-pin-color': rateColor(rate, mine) } : {}),
        },
        'data-shot': i,
        'data-approx': Boolean(fallback || s.approx),
        'data-x': p[0],
        'data-y': p[1],
      },
    }
    // On the editing half, tapping a landing records a point rather than selecting a shot.
    if (onSelect && (showRates || !onAim || s.receiver !== receiver)) {
      const key = p.join(',')
      const group = selectablePins.get(key) ?? []
      group.push(pin)
      selectablePins.set(key, group)
    } else pins.push(pin)
  })
  function laneDodge(sideKey, rowIndex) {
    const labelX = sideKey === 'me' ? 18 : width - 18
    const rowTop = (height * rowIndex) / 3
    const rowMid = rowTop + height / 6
    const near = pinMeta.filter(pin => {
      if (Math.abs(pin.x - labelX) >= 44) return false
      if (Math.abs(pin.y - rowMid) < 26) return true
      if (pin.hasBadge) {
        const badgeY = pin.badgeBelow ? pin.y + 18 : pin.y - 18
        return Math.abs(badgeY - rowMid) < 22
      }
      return false
    })
    if (!near.length) return undefined
    const hasTop = near.some(pin => pin.y < rowMid || (pin.hasBadge && !pin.badgeBelow && pin.y - 18 < rowMid))
    const hasBottom = near.some(pin => pin.y >= rowMid || (pin.hasBadge && pin.badgeBelow && pin.y + 18 >= rowMid))
    if (hasTop && hasBottom) return 'inward'
    return hasBottom ? 'up' : 'down'
  }
  const padPct = compactMargin ? 4.8 : (100 * space) / (courtAspect[0] + 2 * space)
  return (
    <div
      className="tt-board"
      style={{ '--tt-aspect': courtAspect.join(' / '), '--flight-padding': padPct + '%' }}
      data-rally-court=""
      data-side={side}
      data-receiver={receiver}
      data-orientation={portrait ? 'vertical' : undefined}
      data-active={active}
      data-presentation={presentation}
    >
      {labelSides && (
        <div className="tt-top">{(portrait ? ['opponent'] : full ? sides : [side]).map(sideLabel)}</div>
      )}
      {(!full || editing) && (
        <div className="tt-depths" aria-hidden="true">
          <span>{receiver === 'me' ? '长' : '短'}</span>
          <span>{receiver === 'me' ? '短' : '长'}</span>
        </div>
      )}
      <div className={space ? `tt-frame flight-margin${compactMargin ? ' flight-margin-compact' : ''}` : 'tt-frame'}>
        <div className="tt-plane">
          <svg
            className="tt-map"
            viewBox={viewBox}
            role="img"
            aria-label={`${full ? '整张球台' : accessible(side) + '半台'}，第${active + 1}板，${
              label || zoneName(shot.zone) || '落点待选'
            }`}
          >
            <defs>
              <clipPath id={id + 'view'}>
                <rect x={from - space} y={-space} width={span + 2 * space} height={height + 2 * space} />
              </clipPath>
            </defs>
            <g transform={portrait ? `translate(0 ${span}) rotate(-90)` : undefined}>
              {illustrated && <CourtUndercarriage width={width} height={height}/>}
              <g clipPath={`url(#${id}view)`}>
                <Table id={id} activeZone={zone} goal={goal && zoneRect(goal.receiver, goal.zone, hands)}
                  showGrid={presentation === 'overview' || flightMargin || Boolean(onAim)}/>
                {illustrated && <CourtHiddenLeg width={width}/>}

                <LandingSpread points={spread} />
                {reference && (
                  <Trails
                    shots={reference.shots}
                    active={active}
                    hands={hands}
                    origin={reference.origin}
                    ratedShots={showRates ? shots : undefined}
                    layer="plan"
                    observations={shots}
                  />
                )}
                <Trails
                  shots={shots}
                  active={active}
                  hands={hands}
                  origin={origin}
                  tracks={tracks}
                  ratedShots={showRates ? shots : undefined}
                  layer={reference ? 'actual' : 'route'}
                />
                {rebound?.length > 1 && (
                  <polyline
                    points={rebound.map((p) => p.join(',')).join(' ')}
                    fill="none"
                    stroke="var(--tt-active)"
                    strokeWidth="1.2"
                    vectorEffect="non-scaling-stroke"
                    strokeDasharray="3 3"
                  />
                )}
                {space > 0 && origin && (
                  <circle cx={origin[0]} cy={origin[1]} r="2.7" fill="var(--tt-active)" stroke="var(--tt-ink)">
                    <title>发球触球点</title>
                  </circle>
                )}
                {bounce && (
                  <circle cx={bounce[0]} cy={bounce[1]} r="1.8" fill="var(--tt-active)" stroke="var(--tt-ink)">
                    <title>发球本方第一跳</title>
                  </circle>
                )}
                {second && (
                  <circle cx={second[0]} cy={second[1]} r="2.2" fill="var(--tt-ball)" stroke="var(--tt-ink)" strokeWidth="0.9">
                    <title>{secondOutside ? '台外二跳/出边投影' : '二跳留台落点'}</title>
                  </circle>
                )}
                {secondOutside && reboundPrev && (second[0] !== reboundPrev[0] || second[1] !== reboundPrev[1]) && (
                  <path
                    d="M-3.2 -2.4L2.2 0L-3.2 2.4L-1.6 0Z"
                    fill="var(--tt-active)"
                    transform={`translate(${second[0]} ${second[1]}) rotate(${(Math.atan2(second[1] - reboundPrev[1], second[0] - reboundPrev[0]) * 180) / Math.PI})`}
                  />
                )}
                {target && (
                  <circle cx={target[0]} cy={target[1]} r="4" fill="none" stroke="var(--tt-mark)" strokeDasharray="1.5 1.5">
                    <title>计划落点</title>
                  </circle>
                )}
                {playback && <circle cx={playback[0]} cy={playback[1]} r="3" fill="var(--tt-ball)" stroke="var(--tt-ink)" />}
              </g>
              {presentation === 'overview'
                ? <Net mesh={id + 'mesh'}/>
                : <WorkbenchNet half={half} height={height} mesh={id + 'workbench-mesh'} illustrated={illustrated}/>}
            </g>
          </svg>
          {!portrait && !illustrated && !sideControls && sidesWithLabels.map((s) => (
            <div className={'tt-lanes ' + s} key={s} aria-hidden="true">
              {(forehand(s, hands) > 0 ? ['bh', 'mid', 'fh'] : ['fh', 'mid', 'bh']).map((l, rowIndex) => (
                <span key={l} data-dodge={laneDodge(s, rowIndex)}>{laneName[l]}</span>
              ))}
            </div>
          ))}
          {sideControls}
          {onAim && (
            <button
              type="button"
              className="tt-aim"
              style={{ left: aimLeft, width: aimWidth }}
              onClick={pick}
              onKeyDown={onKey}
              aria-label={`在${sideName[receiver]}半台点选第${active + 1}板落点，当前${
                zoneName(shot.zone) || '待选'
              }，方向键微调`}
            />
          )}
          {pins.map(pin => <div {...pin.common} key={pin.index} role="img" aria-label={pin.name}>
            <span>{pin.index + 1}</span>{pin.score}
          </div>)}
          {[...selectablePins].map(([key, group]) => {
            if (group.length > 1) return <OverlappingPins key={key} pins={group} onSelect={onSelect}/>
            const [pin] = group
            return <button {...pin.common} key={key} type="button" aria-pressed={pin.selected}
              aria-label={pin.name} onClick={() => onSelect(pin.index)}><span>{pin.index + 1}</span>{pin.score}</button>
          })}
        </div>
      </div>
      {portrait && labelSides && <div className="tt-top tt-bottom">{sideLabel('me')}</div>}
      {label && (
        <div className="tt-foot">
          <strong aria-live="polite">{label}</strong>
        </div>
      )}
    </div>
  )
}
