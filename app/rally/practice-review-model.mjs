import { shotActor } from '../../lib/table-tennis/catalog.mjs'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'

const EPS = 1e-9
const CEIL_EPS = 1e-9
const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const oneDecimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

export const formatPercent = (value) => percentage.format(Math.round(value * 1000 + 1e-9) / 1000)
export const roundOneDecimalBalls = (value) => Math.round(value * 1000 + 1e-9) / 10
export const formatBallsNumber = (value) => oneDecimal.format(roundOneDecimalBalls(value))

const isTinyPositive = (value) => value != null && value > EPS && roundOneDecimalBalls(value) <= 0
const isNearHundred = (value) => value != null && value < 1 - EPS && roundOneDecimalBalls(value) >= 100
const isNearHalf = (value) => value != null && Math.abs(value - 0.5) > EPS && roundOneDecimalBalls(value) === 50

export function minimumIntPercent(minimum) {
  if (minimum == null) return null
  if (minimum <= EPS) return 0
  return Math.min(100, Math.max(0, Math.ceil(minimum * 100 - CEIL_EPS)))
}

export function formatBalls(value) {
  if (value == null) return '—'
  if (value <= EPS) return '0 球'
  if (isTinyPositive(value)) return '不足 0.1 球'
  if (isNearHundred(value)) return '略低于 100 球'
  return `${formatBallsNumber(value)} 球`
}

export function formatGainBallsText(value) {
  if (value == null || value <= EPS) return '0 球'
  if (isTinyPositive(value)) return '不足 0.1 球'
  return `约 ${formatBallsNumber(value)} 球`
}

export function formatWinPercent(win) {
  if (win <= EPS) return '0%'
  if (win >= 1 - EPS) return '100%'
  if (Math.abs(win - 0.5) <= EPS) return '50%'
  if (win < 0.5 - EPS && roundOneDecimalBalls(win) >= 50) return '略低于 50%'
  if (win > 0.5 + EPS && roundOneDecimalBalls(win) <= 50) return '略高于 50%'
  if (isTinyPositive(win)) return '< 0.1%'
  if (isNearHundred(win)) return '略低于 100%'
  return formatPercent(win)
}

export function formatHeadlineBalls(win) {
  if (win <= EPS) return '约赢 0 球'
  if (win >= 1 - EPS) return '约赢 100 球'
  if (Math.abs(win - 0.5) <= EPS) return '刚好赢 50 球'
  if (win < 0.5 - EPS && roundOneDecimalBalls(win) >= 50) return '略低于 50 球'
  if (win > 0.5 + EPS && roundOneDecimalBalls(win) <= 50) return '略高于 50 球'
  if (isTinyPositive(win)) return '不足 0.1 球'
  if (isNearHundred(win)) return '略低于 100 球'
  const rounded = Math.round(win * 100)
  if (rounded === 50 || rounded === 0 || rounded === 100) {
    return `约赢 ${formatBallsNumber(win)} 球`
  }
  return `约赢 ${rounded} 球`
}

export function formatWinTotalBalls(win) {
  if (win <= EPS) return '0 球'
  if (win >= 1 - EPS) return '100 球'
  if (Math.abs(win - 0.5) <= EPS) return '50 球（刚好一半）'
  if (win < 0.5 - EPS && roundOneDecimalBalls(win) >= 50) return '略低于 50 球'
  if (win > 0.5 + EPS && roundOneDecimalBalls(win) <= 50) return '略高于 50 球'
  if (isTinyPositive(win)) return '不足 0.1 球'
  if (isNearHundred(win)) return '略低于 100 球'
  return `${formatBallsNumber(win)} 球`
}

export function formatWinSubLabel(win) {
  if (Math.abs(win - 0.5) <= EPS) return '胜率 50%（刚好一半）'
  const pct = formatWinPercent(win)
  if (pct.startsWith('<')) return `胜率 ${pct}`
  if (pct.startsWith('略')) return `胜率${pct}`
  return `胜率约 ${pct}`
}

export function formatBoardThreshold(board, win) {
  if (board.unreachable) return '前序未到达（到板 0 球）'
  const minPct = board.minimumIntPercent
  if (Math.abs(win - 0.5) <= EPS) {
    if (minPct === 0) return '当前刚好一半（仅靠前序得分已达 50 球）'
    if (minPct != null) return `当前刚好一半 · 这板至少保持 ${minPct}% 才不低于 50 球`
    return '当前刚好一半'
  }
  if (win > 0.5 + EPS) {
    if (minPct === 0) return '当前已超一半（仅靠前序得分已达 50 球）'
    if (minPct != null) return `当前已超一半 · 这板至少 ${minPct}% 即可达到 50 球`
    return '当前已超一半'
  }
  if (minPct != null) return `这板至少 ${minPct}% 可赢 50 球`
  return '单靠这一板提到 100% 仍不足 50 球'
}

export function formatBoardGainAction(board) {
  if (board.unreachable) return '前序未到达，暂无提升空间'
  if (board.cappedAtHundred) return '已满 100%，无提升空间'
  if (board.partialCap) {
    return `提至 100%（仅能提高 ${board.deltaPoints} 个百分点），每 100 球多赢${formatGainBallsText(board.gainWithFivePoints)}`
  }
  return `提高 5 个百分点，每 100 球多赢${formatGainBallsText(board.gainWithFivePoints)}`
}

export function formatBoardGainCompact(board) {
  if (board.partialCap) {
    return `提至 100%（仅能提 ${board.deltaPoints} 个百分点）多赢${formatGainBallsText(board.gainWithFivePoints)}`
  }
  return `提高 5 个百分点多赢${formatGainBallsText(board.gainWithFivePoints)}`
}

export function formatTiedGainSummary(boards, gain) {
  const deltas = [...new Set(boards.map(b => b.deltaPoints))]
  const gainText = formatGainBallsText(gain)
  if (deltas.length === 1 && deltas[0] === 5) {
    return `各提高 5 个百分点，每 100 球各多赢${gainText}`
  }
  if (deltas.length === 1) {
    return `各提至 100%（仅能提高 ${deltas[0]} 个百分点），每 100 球各多赢${gainText}`
  }
  const detail = boards.map(b => `第 ${b.boardNumber} 板提 ${b.deltaPoints} 个百分点`).join('、')
  return `按各自上限提高（${detail}，最高 100%），每 100 球各多赢${gainText}`
}

export function analyzeTrainingFocus(estimate, shots) {
  if (!estimate || estimate.win === undefined) return null

  const nameOf = (index) => shots?.[index]?.name || '我方击球'
  const thresholdByIndex = new Map((estimate.thresholds ?? []).map(item => [item.index, item]))
  const myBoards = estimate.stages
    .filter(stage => stage.mine && stage.failed != null)
    .map(stage => {
      const th = thresholdByIndex.get(stage.index)
      const ratePercent = stage.rate == null ? null : Math.round(stage.rate * 100)
      const deltaPoints = ratePercent == null ? 0 : Math.min(5, Math.max(0, 100 - ratePercent))
      const unreachable = stage.arriving <= EPS
      const cappedAtHundred = ratePercent !== null && ratePercent >= 100
      const partialCap = !cappedAtHundred && deltaPoints > 0 && deltaPoints < 5
      const minimum = th?.minimum ?? null
      const board = {
        index: stage.index,
        boardNumber: stage.index + 1,
        name: nameOf(stage.index),
        rate: stage.rate,
        ratePercent,
        arriving: stage.arriving,
        failed: stage.failed,
        unreachable,
        deltaPoints,
        cappedAtHundred,
        partialCap,
        gainWithFivePoints: th?.gainWithFivePoints ?? 0,
        minimum,
        minimumIntPercent: minimumIntPercent(minimum),
      }
      return {
        ...board,
        thresholdText: formatBoardThreshold(board, estimate.win),
        gainActionText: formatBoardGainAction(board),
        gainCompactText: formatBoardGainCompact(board),
      }
    })

  // 1) Worst direct loss (honestly preserves ties & all-zero case)
  const losingBoards = myBoards.filter(board => board.failed > EPS)
  let worstLossGroup = { status: 'none', boards: [], failed: 0 }
  if (losingBoards.length > 0) {
    const maxFailed = Math.max(...losingBoards.map(board => board.failed))
    const tied = losingBoards.filter(board => Math.abs(board.failed - maxFailed) <= EPS)
    worstLossGroup = {
      status: tied.length > 1 ? 'tied' : 'single',
      boards: tied,
      failed: maxFailed,
    }
  }

  // 2) Best marginal gain from raising up to 5 percentage points (capped at 100%)
  const gainableBoards = myBoards.filter(board => !board.unreachable && board.gainWithFivePoints > EPS)
  let bestGainGroup = { status: 'none', boards: [], gainWithFivePoints: 0, reason: 'none', summaryText: '' }
  if (gainableBoards.length > 0) {
    const maxGain = Math.max(...gainableBoards.map(board => board.gainWithFivePoints))
    const tied = gainableBoards.filter(board => Math.abs(board.gainWithFivePoints - maxGain) <= EPS)
    bestGainGroup = {
      status: tied.length > 1 ? 'tied' : 'single',
      boards: tied,
      gainWithFivePoints: maxGain,
      reason: 'ok',
      summaryText: tied.length > 1
        ? formatTiedGainSummary(tied, maxGain)
        : tied[0].gainActionText,
    }
  } else {
    const reachable = myBoards.filter(board => !board.unreachable)
    const allHundred = reachable.length > 0 && reachable.every(board => board.cappedAtHundred)
    bestGainGroup = {
      status: 'none',
      boards: [],
      gainWithFivePoints: 0,
      reason: allHundred ? 'allHundred' : 'noGain',
      summaryText: '',
    }
  }

  const diverges = (
    worstLossGroup.status === 'single' &&
    bestGainGroup.status === 'single' &&
    worstLossGroup.boards[0].index !== bestGainGroup.boards[0].index
  )

  return {
    win: estimate.win,
    myBoards,
    worstLossGroup,
    bestGainGroup,
    diverges,
    worstLoss: worstLossGroup.boards[0] ?? null,
    bestGain: bestGainGroup.boards[0] ?? null,
  }
}

export function buildPointEstimateModel({ mode, shots = [], title = '' }) {
  const estimate = estimateRoutinePoint(mode, shots.map(shot => shot?.estimatedRate))
  if (!estimate) return null

  const { start, lower, upper, missing, stages, win, directWins, directLosses, openRally, openRallyWins } = estimate
  const scored = win !== undefined
  const ratedShots = shots
    .slice(start)
    .map((shot, offset) => {
      const index = start + offset
      return {
        ...shot,
        index,
        boardNumber: index + 1,
        mine: shotActor(mode, index) === 'me',
      }
    })
    .filter(shot => shot?.estimatedRate != null)
  const hasRatings = ratedShots.length > 0
  const lastReplyIndex = stages.at(-1).index
  const lastStageIsSyntheticReply = !stages.at(-1).mine && !shots[lastReplyIndex]?.name

  const missingLabel = (index) => (index === lastReplyIndex ? '末板后对手回球率' : `第 ${index + 1} 板`)
  const stageTitle = (index, mine) => {
    if (index === lastReplyIndex && !mine && !shots[index]?.name) {
      return `第 ${index + 1} 板 · 末板后对手回球`
    }
    return `第 ${index + 1} 板 · ${shots[index]?.name || (mine ? '我方击球' : '对手回球')}`
  }

  const scopeText = start ? '假设对手发了 100 次同样的球' : '假设我方发了 100 次球'
  const assumptionText = '主观估计 · 末板后相持按五五开假设 · 非实测胜率'
  const low = Math.round(lower * 100)
  const high = Math.round(upper * 100)
  const undeterminedRange = !scored && low === 0 && high === 100
  const rangeText = low === high ? String(low) : `${low}–${high}`

  const summaryState = scored
    ? 'scored'
    : !hasRatings
      ? 'empty'
      : undeterminedRange
        ? 'undetermined'
        : 'range'

  const summaryValue = scored
    ? formatHeadlineBalls(win)
    : !hasRatings
      ? '待填写'
      : undeterminedRange
        ? '暂不能估计得分'
        : `约赢 ${rangeText} 球`

  const focus = analyzeTrainingFocus(estimate, shots)

  const rows = stages.map(({ index, mine, rate, arriving, failed, continued }, i) => {
    const isFinal = i === stages.length - 1
    const nextVerb = isFinal ? '接回进相持' : mine ? '我方上台继续' : '对手接回继续'
    const unreachable = arriving === 0
    return {
      key: `stage-${index}`,
      index,
      boardNumber: index + 1,
      mine,
      actor: mine ? 'me' : 'opponent',
      isOpenRally: false,
      isPostFinal: index === lastReplyIndex && lastStageIsSyntheticReply,
      title: stageTitle(index, mine),
      arriving,
      unreachable,
      arrivalText: arriving == null
        ? '待补前面板次'
        : unreachable
          ? '0 球 · 前序未到达'
          : `${formatBalls(arriving)} 到这板`,
      branches: [
        {
          label: mine ? '我方未上台 · 丢分' : '对手接不回 · 得分',
          shortSource: `第 ${index + 1} 板`,
          tone: mine ? 'loss' : 'win',
          amount: failed,
          display: formatBalls(failed),
        },
        {
          label: rate == null ? nextVerb : `${nextVerb} · ${formatPercent(rate)}`,
          shortSource: `第 ${index + 1} 板继续`,
          tone: 'continue',
          amount: continued,
          display: formatBalls(continued),
        },
      ],
    }
  })

  const openRallyLosses = openRally == null ? null : openRally - openRallyWins
  rows.push({
    key: 'open-rally',
    index: null,
    boardNumber: null,
    mine: null,
    actor: 'rally',
    isOpenRally: true,
    isPostFinal: false,
    title: '后续相持 · 五五开假设',
    arriving: openRally,
    unreachable: openRally === 0,
    arrivalText: openRally == null
      ? '待补前面板次'
      : openRally === 0
        ? '0 球 · 未进入相持'
        : `${formatBalls(openRally)} 进入相持`,
    branches: [
      {
        label: '相持赢分（50%）',
        shortSource: '相持',
        tone: 'win',
        amount: openRallyWins,
        display: formatBalls(openRallyWins),
      },
      {
        label: '相持丢分（50%）',
        shortSource: '相持丢分',
        tone: 'loss',
        amount: openRallyLosses,
        display: formatBalls(openRallyLosses),
      },
    ],
  })

  let audit = null
  if (scored) {
    const winTerms = rows.flatMap(row => row.branches
      .filter(branch => branch.tone === 'win' && branch.amount > EPS)
      .map(branch => ({
        source: branch.shortSource,
        amount: branch.amount,
        roundedValue: roundOneDecimalBalls(branch.amount),
        display: isTinyPositive(branch.amount) ? '不足 0.1 球' : `${formatBallsNumber(branch.amount)} 球`,
      })))
    const roundedWinTotal = roundOneDecimalBalls(win)
    const sumOfRoundedWinTerms = Math.round(winTerms.reduce((sum, item) => sum + item.roundedValue, 0) * 10) / 10
    const winSumDiff = winTerms.length > 0 && (
      Math.abs(sumOfRoundedWinTerms - roundedWinTotal) >= 0.05 ||
      winTerms.some(t => isTinyPositive(t.amount)) ||
      isNearHalf(win) || isTinyPositive(win) || isNearHundred(win)
    )
    const conservationSum = roundOneDecimalBalls(directWins) + roundOneDecimalBalls(directLosses) + roundOneDecimalBalls(openRally)
    const conservationDiff = Math.abs(conservationSum - 100) >= 0.05 ||
      isTinyPositive(directWins) || isTinyPositive(directLosses) || isTinyPositive(openRally)
    const openRallySplitSum = roundOneDecimalBalls(openRallyWins) + roundOneDecimalBalls(openRallyLosses)
    const openRallyDiff = Math.abs(openRallySplitSum - roundOneDecimalBalls(openRally)) >= 0.05 ||
      isTinyPositive(openRallyWins) || isTinyPositive(openRallyLosses)
    const stageDiff = stages.some(({ arriving, failed, continued }) => {
      if (arriving == null || failed == null || continued == null) return false
      const sum = roundOneDecimalBalls(failed) + roundOneDecimalBalls(continued)
      return Math.abs(sum - roundOneDecimalBalls(arriving)) >= 0.05 ||
        isTinyPositive(arriving) || isTinyPositive(failed) || isTinyPositive(continued)
    })
    const hasRoundingDiff = winSumDiff || conservationDiff || openRallyDiff || stageDiff
    const exactWinPercent = formatWinPercent(win)
    const winSubLabel = formatWinSubLabel(win)
    const winTotalText = formatWinTotalBalls(win)

    audit = {
      win,
      exactWinPercent,
      winSubLabel,
      winTotalText,
      directWins,
      directLosses,
      openRally,
      openRallyWins,
      openRallyLosses,
      totalLosses: directLosses + openRallyLosses,
      winTerms,
      hasRoundingDiff,
      roundingNote: '注：各分项独立按 1 位小数四舍五入展示，合计与判断均基于未舍入结果计算，分项相加可能相差 0.1–0.2 球。',
      segments: [
        { key: 'directWins', label: '对手失误得分', value: directWins, pct: directWins * 100, display: formatBalls(directWins) },
        { key: 'openRallyWins', label: '相持赢分', value: openRallyWins, pct: openRallyWins * 100, display: formatBalls(openRallyWins) },
        { key: 'openRallyLosses', label: '相持丢分', value: openRallyLosses, pct: openRallyLosses * 100, display: formatBalls(openRallyLosses) },
        { key: 'directLosses', label: '我方失误丢分', value: directLosses, pct: directLosses * 100, display: formatBalls(directLosses) },
      ],
    }
  }

  let shareText = ''
  if (scored && audit && focus) {
    const lines = [
      `《${title || '未命名套路'}》 · 主观估计：每 100 球${summaryValue}（${audit.winSubLabel}）`,
      `${scopeText}。每板上台后按选定线路推进；末板后相持按五五开假设（非实测胜率）。`,
      ...rows.map(row => `${row.title}（${row.arrivalText}）：${row.branches.map(b => `${b.label} ${b.display}`).join('，')}`),
      `得分合计：${audit.winTotalText}（对手失误 ${formatBalls(directWins)}，相持赢分 ${formatBalls(openRallyWins)}）`,
      `去向分布（共 100 球）：直接得分 ${formatBalls(directWins)} · 直接丢分 ${formatBalls(directLosses)} · 进入相持 ${formatBalls(openRally)}（相持赢 ${formatBalls(openRallyWins)} / 丢 ${formatBalls(openRallyLosses)}）`,
    ]
    if (audit.hasRoundingDiff) {
      lines.push(audit.roundingNote)
    }
    if (focus.worstLossGroup.status === 'single') {
      const b = focus.worstLossGroup.boards[0]
      lines.push(`直接丢分最多：第 ${b.boardNumber} 板 · ${b.name}（约丢 ${formatBalls(b.failed)}）`)
    } else if (focus.worstLossGroup.status === 'tied') {
      const names = focus.worstLossGroup.boards.map(b => `第 ${b.boardNumber} 板 · ${b.name}`).join('、')
      lines.push(`直接丢分最多（并列）：${names}（各约丢 ${formatBalls(focus.worstLossGroup.failed)}）`)
    } else {
      lines.push('直接丢分最多：按当前估计，我方可达板次均为 100%，暂无直接丢分')
    }
    if (focus.bestGainGroup.status === 'single') {
      const b = focus.bestGainGroup.boards[0]
      lines.push(`提高上台率收益最高（最高 100%）：第 ${b.boardNumber} 板 · ${b.name}（${b.gainActionText}）`)
    } else if (focus.bestGainGroup.status === 'tied') {
      const names = focus.bestGainGroup.boards.map(b => `第 ${b.boardNumber} 板 · ${b.name}`).join('、')
      lines.push(`提高上台率收益最高（并列，最高 100%）：${names}（${focus.bestGainGroup.summaryText}）`)
    } else {
      lines.push('提高上台率收益最高：当前估计下，单板继续提高上台率暂无额外收益')
    }
    lines.push('各板赢一半（50 球）门槛与提分参考（其他板维持当前水平，按可输入整数百分比计）：')
    for (const b of focus.myBoards) {
      lines.push(`- 第 ${b.boardNumber} 板 · ${b.name}（估 ${b.ratePercent}%）：${b.thresholdText}；${b.gainActionText}`)
    }
    shareText = lines.join('\n')
  }

  return {
    estimate,
    scored,
    hasRatings,
    ratedShots,
    missing,
    firstMissing: missing[0],
    missingText: missing.map(missingLabel).join('、'),
    missingLabel,
    lastReplyIndex,
    scopeText,
    assumptionText,
    summaryState,
    summaryValue,
    exactWinPercent: audit?.exactWinPercent ?? null,
    winSubLabel: audit?.winSubLabel ?? null,
    low,
    high,
    undeterminedRange,
    focus,
    rows,
    audit,
    shareText,
  }
}

/**
 * Compact one-line summary for a historical review row in ReviewHistory.
 * Returns null if the round has no subjective rate estimates.
 */
export function summarizeHistoricalEstimate(round) {
  const rally = round?.rally
  if (!rally?.shots?.length) return null
  const hasRate = rally.shots.some(shot => shot?.estimatedRate != null)
  if (!hasRate) return null
  const planLen = rally.plan?.length ?? 0
  const maxLen = Math.max(planLen, rally.shots.length)
  const rates = Array.from({ length: maxLen }, (_, i) => rally.shots[i]?.estimatedRate)
  const estimate = estimateRoutinePoint(rally.mode, rates)
  if (!estimate) return null
  if (estimate.win !== undefined) {
    return {
      scored: true,
      label: `主观估率 · ${formatHeadlineBalls(estimate.win)}`,
    }
  }
  const low = Math.round(estimate.lower * 100)
  const high = Math.round(estimate.upper * 100)
  if (low === 0 && high === 100) {
    return { scored: false, label: '含部分估率（待补全）' }
  }
  return {
    scored: false,
    label: `主观估率 · 约赢 ${low === high ? low : `${low}–${high}`} 球`,
  }
}
