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
  const shots = Array.from(rates.slice(start), (rate, offset) => ({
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
  let reach = 1
  const stages = shots.map(({ index, mine, rate }) => {
    const arriving = reach
    const continued = arriving === 0 ? 0 : arriving === null || rate === null ? null : arriving * rate
    const failed = continued === null ? null : arriving - continued
    reach = continued
    return { index, mine, rate, arriving, failed, continued }
  })
  const openRallyWins = reach === null ? null : reach * openRallyWin
  const flow = { start, lower, upper, missing, stages, openRally: reach, openRallyWins }
  if (missing.length) return flow

  const target = chance(comparisonRate)
  let directWins = 0, directLosses = 0
  const thresholds = [], winners = []
  for (const [i, { index, mine, rate, arriving, failed }] of stages.entries()) {
    if (mine) {
      directLosses += failed
      if (target !== null) {
        const gain = arriving * shots[i].winIfReturned
        const needed = target - directWins
        const minimum = needed <= precision ? 0 : needed > gain + precision ? null : Math.min(1, needed / gain)
        thresholds.push({ index, minimum, gainWithFivePoints: Math.min(0.05, 1 - rate) * gain })
      }
    } else {
      directWins += failed
      winners.push({ index, probability: failed })
    }
  }
  return {
    ...flow,
    win: directWins + openRallyWins,
    directWins, directLosses,
    thresholds, winners,
  }
}
