import { shotActor } from './catalog.mjs'

const openRallyWin = 0.5
const precision = 1e-10
const chance = (rate) => Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate / 100 : null

/**
 * Each rate is conditional on reaching that stroke. Failed shots end the point.
 * A returned ball follows the selected line until it opens into a 50/50 rally.
 */
export function estimateRoutinePoint(mode, rates, comparisonRate = 50) {
  const start = mode === 'receive' ? 1 : 0
  const shots = rates.slice(start).map((rate, offset) => ({
    index: start + offset,
    mine: shotActor(mode, start + offset) === 'me',
    rate: chance(rate),
  }))
  if (!shots.length) return null
  if (shots.at(-1).mine) {
    shots.push({ index: rates.length, mine: false, rate: null })
  }

  let lower = openRallyWin, upper = openRallyWin
  const missing = []
  for (let i = shots.length - 1; i >= 0; i--) {
    const shot = shots[i]
    shot.winIfReturned = lower
    if (shot.rate === null) {
      missing.unshift(shot.index)
      if (shot.mine) lower = 0
      else upper = 1
    } else {
      const immediateWin = shot.mine ? 0 : 1 - shot.rate
      lower = immediateWin + shot.rate * lower
      upper = immediateWin + shot.rate * upper
    }
  }
  if (missing.length) return { start, lower, upper, missing }

  const target = chance(comparisonRate)
  let reach = 1, directWins = 0, directLosses = 0
  const thresholds = [], winners = []
  for (const { index, mine, rate, winIfReturned } of shots) {
    const missed = reach * (1 - rate)
    if (mine) {
      directLosses += missed
      if (target !== null) {
        const gain = reach * winIfReturned
        const needed = target - directWins
        const minimum = needed <= precision ? 0 : needed > gain + precision ? null : Math.min(1, needed / gain)
        thresholds.push({ index, minimum, gainWithFivePoints: Math.min(0.05, 1 - rate) * gain })
      }
    } else {
      directWins += missed
      winners.push({ index, probability: missed })
    }
    reach *= rate
  }
  return {
    start, lower, upper, missing,
    win: directWins + reach * openRallyWin,
    directWins, directLosses, openRally: reach, openRallyWins: reach * openRallyWin,
    thresholds, winners,
  }
}
