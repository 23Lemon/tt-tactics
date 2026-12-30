import { useId, useMemo, useRef, useState } from 'react'
import { ArrowDown, Check, Copy } from 'lucide-react'
import {
  analyzeTrainingFocus,
  buildPointEstimateModel,
  formatBalls,
} from './practice-review-model.mjs'

export { analyzeTrainingFocus }

const CONTEXT_LABELS = {
  live: '当前编辑 · 实时估算',
  latest: '最近一次实战估计',
  replay: '历史实战回看',
}

function OutcomeSplitBar({ audit, compact = false }) {
  if (!audit) return null
  const { segments } = audit
  return (
    <div className={compact ? 'pr-split-wrap is-compact' : 'pr-split-wrap'}>
      <div
        className="pr-split-bar"
        role="img"
        aria-label={`每 100 球去向：对手失误得分 ${segments[0].display}，相持赢分 ${segments[1].display}，相持丢分 ${segments[2].display}，我方失误丢分 ${segments[3].display}`}
      >
        {segments.map(seg => seg.pct > 0 && (
          <span
            key={seg.key}
            className="pr-split-seg"
            data-seg={seg.key}
            style={{ width: `${seg.pct}%` }}
          />
        ))}
      </div>
      {!compact && (
        <ul className="pr-split-legend">
          {segments.map(seg => (
            <li key={seg.key} data-seg={seg.key}>
              <i aria-hidden="true" />
              <span>{seg.label}</span>
              <strong>{seg.display}</strong>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function formatBoardList(boards) {
  return boards.map(b => `第 ${b.boardNumber} 板 · ${b.name}`).join('、')
}

function TrainingFocusSection({ focus }) {
  if (!focus) return null
  const { worstLossGroup, bestGainGroup, diverges } = focus

  return (
    <div className="notebook-training-focus" aria-label="根据主观估计的训练重点参考">
      <div className="notebook-focus-item" data-focus="loss">
        <span className="notebook-focus-label">直接丢分最多（止损）</span>
        {worstLossGroup.status === 'single' && (
          <>
            <strong>第 {worstLossGroup.boards[0].boardNumber} 板 · {worstLossGroup.boards[0].name}</strong>
            <small>
              每 100 球约在这板直接丢 {formatBalls(worstLossGroup.failed)}（当前估 {worstLossGroup.boards[0].ratePercent}%）
            </small>
          </>
        )}
        {worstLossGroup.status === 'tied' && (
          <>
            <strong>{worstLossGroup.boards.map(b => `第 ${b.boardNumber} 板`).join('、')}并列</strong>
            <small>
              {formatBoardList(worstLossGroup.boards)}，每 100 球各约直接丢 {formatBalls(worstLossGroup.failed)}
            </small>
          </>
        )}
        {worstLossGroup.status === 'none' && (
          <>
            <strong>我方可达板次暂无直接丢分</strong>
            <small>按当前估计，能打到的我方板次上台率均为 100%</small>
          </>
        )}
      </div>

      <div className="notebook-focus-item" data-focus="gain">
        <span className="notebook-focus-label">提高 5 个百分点收益最高（最高 100%）</span>
        {bestGainGroup.status === 'single' && (() => {
          const top = bestGainGroup.boards[0]
          return (
            <>
              <strong>
                第 {top.boardNumber} 板 · {top.name}（{top.gainCompactText}）
              </strong>
              <small>{top.thresholdText}</small>
            </>
          )
        })()}
        {bestGainGroup.status === 'tied' && (
          <>
            <strong>{bestGainGroup.boards.map(b => `第 ${b.boardNumber} 板`).join('、')}并列</strong>
            <small>
              {bestGainGroup.summaryText}。{bestGainGroup.boards.map(b => `第 ${b.boardNumber} 板${b.thresholdText.replace(/^这板/, '')}`).join('；')}
            </small>
          </>
        )}
        {bestGainGroup.status === 'none' && (
          <>
            <strong>单板提高上台率暂无额外收益</strong>
            <small>
              {bestGainGroup.reason === 'allHundred'
                ? '我方可达板次均已满 100%，继续提高上台率不再增加得分'
                : '按当前估计，暂无法通过单板提高上台率增加得分'}
            </small>
          </>
        )}
      </div>

      {diverges && (
        <p className="pr-focus-contrast">
          两项参考不同：<strong>第 {worstLossGroup.boards[0].boardNumber} 板</strong>直接丢分最多，但<strong>第 {bestGainGroup.boards[0].boardNumber} 板</strong>对后续得分链条带动更大（上台率提高收益更高），可按当前训练目标取舍。
        </p>
      )}
    </div>
  )
}

/**
 * Compact live feedback strip placed directly in the rating workspace so players
 * see 100-ball changes immediately while adjusting any board without scrolling.
 */
export function LivePointEstimateStrip({ mode, shots, routeLabel, onRate, canRate, onJumpToDetail }) {
  const model = useMemo(() => buildPointEstimateModel({ mode, shots }), [mode, shots])
  if (!model) return null

  const { scored, summaryValue, exactWinPercent, missing, firstMissing, lastReplyIndex, focus, audit } = model
  const showLivePct = scored && exactWinPercent && !exactWinPercent.startsWith('略')
  const canFillFirst = missing.length > 0 && canRate?.(firstMissing)
  const focusHint = focus
    ? focus.bestGainGroup.status === 'single'
      ? `提分重点：第 ${focus.bestGainGroup.boards[0].boardNumber} 板`
      : focus.bestGainGroup.status === 'tied'
        ? `并列重点：${focus.bestGainGroup.boards.map(b => `第 ${b.boardNumber} 板`).join('、')}`
        : focus.worstLossGroup.status === 'single'
          ? `丢分最多：第 ${focus.worstLossGroup.boards[0].boardNumber} 板`
          : '我方可达板次已满 100%'
    : missing.length > 0
      ? `还差 ${missing.length} 项：${model.missingText}`
      : '填各板估率即时看结果'

  return (
    <div className="pr-live-strip" role="region" aria-label="当前估计实时预览" data-state={model.summaryState}>
      <div className="pr-live-main">
        <div className="pr-live-copy">
          <span className="pr-live-kicker">
            每 100 球（主观估计）{routeLabel ? ` · ${routeLabel}` : ''}
          </span>
          <div className="pr-live-score-row">
            <output>{summaryValue}</output>
            {showLivePct && <span className="pr-live-pct">{exactWinPercent}</span>}
          </div>
          <small className="pr-live-hint">{focusHint}</small>
        </div>

        <div className="pr-live-actions">
          {canFillFirst ? (
            <button
              type="button"
              className="pr-live-btn"
              onClick={() => onRate(firstMissing)}
            >
              {firstMissing === lastReplyIndex ? '补末板回球' : `补第 ${firstMissing + 1} 板`}
            </button>
          ) : onJumpToDetail ? (
            <button
              type="button"
              className="pr-live-btn is-detail"
              onClick={onJumpToDetail}
            >
              <span>看重点</span>
              <ArrowDown size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      {audit && <OutcomeSplitBar audit={audit} compact />}
    </div>
  )
}

export default function RoutinePointEstimate({
  mode,
  shots,
  title,
  context = 'live',
  sourceMeta,
  sourceAction,
  onRate,
  canRate,
  sectionRef,
}) {
  const heading = useId()
  const disclosure = useRef(null)
  const [copyFeedback, setCopyFeedback] = useState(null)

  const model = useMemo(() => buildPointEstimateModel({ mode, shots, title }), [mode, shots, title])
  if (!model) return null

  const {
    scored,
    hasRatings,
    ratedShots,
    missing,
    firstMissing,
    missingText,
    lastReplyIndex,
    scopeText,
    assumptionText,
    summaryState,
    summaryValue,
    undeterminedRange,
    focus,
    rows,
    audit,
    shareText,
  } = model

  const contextLabel = CONTEXT_LABELS[context] ?? CONTEXT_LABELS.live

  async function copy() {
    try {
      await navigator.clipboard.writeText(shareText)
      setCopyFeedback({ share: shareText, copied: true })
    } catch {
      setCopyFeedback({ share: shareText, copied: false })
    }
  }

  function close() {
    disclosure.current.open = false
    const summary = disclosure.current.querySelector('summary')
    summary.focus({ preventScroll: true })
    summary.scrollIntoView({ block: 'nearest' })
  }

  return (
    <section
      ref={sectionRef}
      className="notebook-point-estimate"
      data-context={context}
      data-state={summaryState}
      aria-labelledby={heading}
      tabIndex={sectionRef ? -1 : undefined}
    >
      <div className="pr-est-context">
        <div className="pr-est-source">
          <span className="pr-source-label">{contextLabel}</span>
          {sourceMeta && <span className="pr-source-meta">{sourceMeta}</span>}
        </div>
        {sourceAction}
      </div>

      <div className="notebook-point-heading">
        <div className="pr-est-title-col">
          <h4 id={heading}>每 100 球（主观估计）</h4>
          <p className="pr-est-assumption">{scored ? assumptionText : `${scopeText} · ${assumptionText}`}</p>
        </div>
        <div className="pr-est-output-col">
          <output>{summaryValue}</output>
          {scored && audit?.winSubLabel && <small className="pr-est-exact">{audit.winSubLabel}</small>}
        </div>
      </div>

      {audit && <OutcomeSplitBar audit={audit} />}

      {summaryState === 'empty' && (
        <p className="pr-est-guide">
          在上方逐板填写我方上台率与对手回球率后，这里会即时推算每 100 球得分与最值得练的板次。
        </p>
      )}

      {undeterminedRange && hasRatings && (
        <ul className="notebook-partial-ratings" aria-label="已填写的单板主观估计">
          {ratedShots.map(shot => (
            <li key={shot.index}>
              <span>
                第 {shot.boardNumber} 板（{shot.mine ? '我方' : '对手'}）· {shot.name || (shot.mine ? '我方击球' : '对手回球')}
              </span>
              <strong>主观估计 {shot.estimatedRate}%</strong>
            </li>
          ))}
        </ul>
      )}

      {focus && <TrainingFocusSection focus={focus} />}

      {missing.length > 0 && (
        <div className="notebook-point-missing">
          <p>待补：{missingText}</p>
          {canRate?.(firstMissing) && (
            <button type="button" className="routine-text-button" onClick={() => onRate(firstMissing)}>
              {firstMissing === lastReplyIndex ? '填写末板后对手回球率' : `填写第 ${firstMissing + 1} 板`}
            </button>
          )}
        </div>
      )}

      <details ref={disclosure} className="pr-breakdown">
        <summary>看得分怎么来</summary>
        <p className="pr-breakdown-lead">
          {scopeText}。每一板上台后按当前线路推进，末板对手接回后进入五五开相持；以下均为按主观估率推算的理论球数。
        </p>

        <ol className="notebook-point-tree" aria-label="每板得分、失分及继续打的球数">
          {rows.map(row => (
            <li key={row.key} data-actor={row.actor} data-unreachable={row.unreachable || undefined}>
              <div className="notebook-point-stage">
                <div className="pr-stage-title">
                  {!row.isOpenRally && (
                    <span className="pr-actor-mark" data-actor={row.actor} aria-hidden="true">
                      {row.mine ? '我' : '对'}
                    </span>
                  )}
                  <strong>{row.title}</strong>
                </div>
                <span>{row.arrivalText}</span>
              </div>
              <div className="notebook-point-branches">
                {row.branches.map(({ tone, label, display }) => (
                  <div className="notebook-point-branch" data-outcome={tone} key={tone}>
                    <span>{label}</span>
                    <strong>{display}</strong>
                  </div>
                ))}
              </div>
            </li>
          ))}
        </ol>

        {scored && audit && focus && (
          <>
            <div className="notebook-point-total">
              <div className="pr-total-row">
                <span>得分合计（主观估计）</span>
                <strong>
                  {audit.winTotalText}
                  {!audit.exactWinPercent.startsWith('略') && audit.exactWinPercent !== '50%' && `（${audit.exactWinPercent}）`}
                </strong>
              </div>
              {audit.winTerms.length > 0 && (
                <small className="pr-total-formula">
                  得分构成：{audit.winTerms.map(t => `${t.source} ${t.display}`).join(' · ')}
                </small>
              )}
              <small className="pr-total-conservation">
                去向分布（共 100 球）：直接得分 {formatBalls(audit.directWins)} · 直接丢分 {formatBalls(audit.directLosses)} · 进入相持 {formatBalls(audit.openRally)}（赢 {formatBalls(audit.openRallyWins)} / 丢 {formatBalls(audit.openRallyLosses)}）
              </small>
              {audit.hasRoundingDiff && (
                <small className="pr-total-rounding">{audit.roundingNote}</small>
              )}
            </div>

            <div className="pr-board-thresholds" aria-label="我方各板提分收益与赢一半门槛">
              <h5>我方各板参考（其他板不变 · 门槛按整数百分比计）</h5>
              <dl className="notebook-point-thresholds">
                {focus.myBoards.map(board => (
                  <div key={board.index} data-unreachable={board.unreachable || undefined}>
                    <dt>
                      <strong>第 {board.boardNumber} 板 · {board.name}</strong>
                      <small>当前估 {board.ratePercent}% · 直接丢 {formatBalls(board.failed)}</small>
                    </dt>
                    <dd>
                      <span>{board.thresholdText}</span>
                      <small>{board.gainActionText}</small>
                    </dd>
                  </div>
                ))}
              </dl>
            </div>

            {copyFeedback?.share === shareText && (
              copyFeedback.copied ? (
                <p role="status" className="pr-copy-status">
                  <Check size={14} aria-hidden="true" />
                  <span>已复制主观估计明细。</span>
                </p>
              ) : (
                <label className="routine-field pr-copy-fallback">
                  <span>选择评估文字后复制</span>
                  <textarea readOnly rows={5} value={shareText} onFocus={event => event.currentTarget.select()} />
                </label>
              )
            )}
          </>
        )}

        <div className="notebook-point-actions">
          {scored && (
            <button type="button" className="routine-text-button" onClick={copy}>
              <Copy size={14} aria-hidden="true" />
              <span>复制评估</span>
            </button>
          )}
          <button type="button" className="routine-text-button" onClick={close}>收起得分明细 ↑</button>
        </div>
      </details>
    </section>
  )
}
