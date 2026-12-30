import { memo } from 'react'
import { buildRoutineThumbGeometry, THUMB_TABLE_HEIGHT, THUMB_TABLE_WIDTH } from './notebook-thumb.mjs'

const W = THUMB_TABLE_WIDTH
const H = THUMB_TABLE_HEIGHT
const HALF = W / 2

export const RoutineCourtThumb = memo(function RoutineCourtThumb({ item, active = false }) {
  const { routeCount, origin, primarySegments, secondarySegments, landings } = buildRoutineThumbGeometry(item)
  const lastIndex = landings.length - 1

  return (
    <span className="nb-thumb" data-active={active || undefined} aria-hidden="true">
      <svg
        className="nb-thumb-svg"
        viewBox={`0 0 ${W} ${H}`}
        width="92"
        height="52"
        focusable="false"
      >
        <rect x="0" y="0" width={W} height={H} rx="12" fill="var(--nb-felt, #11594f)" />
        <rect
          x="4.5"
          y="4.5"
          width={W - 9}
          height={H - 9}
          rx="8"
          fill="none"
          stroke="rgba(255,255,255,0.72)"
          strokeWidth="2.8"
        />
        <line x1="6" y1={H / 2} x2={W - 6} y2={H / 2} stroke="rgba(255,255,255,0.28)" strokeWidth="1.6" />
        <line x1={HALF} y1="2" x2={HALF} y2={H - 2} stroke="rgba(232,247,239,0.78)" strokeWidth="3.2" />

        {secondarySegments.map((seg, idx) => (
          <line
            key={`alt-${idx}`}
            x1={seg.from[0]}
            y1={seg.from[1]}
            x2={seg.to[0]}
            y2={seg.to[1]}
            stroke={seg.actor === 'me' ? '#f6c86e' : '#7cc8f8'}
            strokeWidth="3.6"
            strokeLinecap="round"
            strokeDasharray="6 6"
            opacity="0.34"
          />
        ))}

        {primarySegments.map((seg) => {
          const isFinal = seg.boardIndex === lastIndex
          const stroke = seg.actor === 'me' ? (isFinal ? '#ffe28a' : '#f6c86e') : (isFinal ? '#b3e2ff' : '#7cc8f8')
          return (
            <g key={`p-${seg.boardIndex}`}>
              <line
                x1={seg.from[0]}
                y1={seg.from[1]}
                x2={seg.to[0]}
                y2={seg.to[1]}
                stroke="#0c3630"
                strokeWidth={isFinal ? '9.5' : '7.5'}
                strokeLinecap="round"
                opacity="0.65"
              />
              <line
                x1={seg.from[0]}
                y1={seg.from[1]}
                x2={seg.to[0]}
                y2={seg.to[1]}
                stroke={stroke}
                strokeWidth={isFinal ? '5.4' : '4.2'}
                strokeLinecap="round"
              />
              {seg.arrow && (
                <path
                  d="M-7 -5.5L7 0L-7 5.5L-3 0Z"
                  fill={stroke}
                  transform={`translate(${seg.arrow.x} ${seg.arrow.y}) rotate(${seg.arrow.angle})`}
                />
              )}
            </g>
          )
        })}

        {origin && (
          <circle cx={origin[0]} cy={origin[1]} r="5" fill="#ffffff" stroke="#0c3630" strokeWidth="2.5" />
        )}

        {landings.map((pt) => {
          const isFinal = pt.boardIndex === lastIndex
          const fill = pt.actor === 'me' ? '#f6c86e' : '#7cc8f8'
          return pt.actor === 'opponent' ? (
            <rect
              key={`pt-${pt.boardIndex}`}
              x={pt.x - (isFinal ? 7.5 : 5.8)}
              y={pt.y - (isFinal ? 7.5 : 5.8)}
              width={isFinal ? 15 : 11.6}
              height={isFinal ? 15 : 11.6}
              rx="3.2"
              fill={fill}
              stroke="#0c3630"
              strokeWidth="2.6"
            />
          ) : (
            <circle
              key={`pt-${pt.boardIndex}`}
              cx={pt.x}
              cy={pt.y}
              r={isFinal ? 8 : 6.2}
              fill={isFinal ? '#ffe28a' : fill}
              stroke={isFinal ? '#ffffff' : '#0c3630'}
              strokeWidth={isFinal ? '3' : '2.6'}
            />
          )
        })}
      </svg>
      {routeCount > 1 && <span className="nb-thumb-count">{routeCount}线</span>}
    </span>
  )
})
