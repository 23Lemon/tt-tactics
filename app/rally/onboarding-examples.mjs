import { shotName, validateSteps, zoneName } from '../../lib/table-tennis/catalog.mjs'
import {
  actorAt,
  buildRoutineSteps,
  chooseStroke,
  createDraft,
  getStatus,
  getSuggestions,
  stepCount,
  titleAt,
  updateServe,
} from './rally-domain.mjs'

export const ONBOARDING_EXAMPLES = [
  {
    id: 'serve-hook-under',
    mode: 'serve',
    featured: true,
    title: '勾手侧下发正手短 · 发抢衔接',
    subtitle: '我发短球限制对手，预判搓长后第三板主动拉起。',
    serve: { family: 'hook', spin: 'sideUnder', zone: 'fh-short' },
  },
  {
    id: 'serve-pendulum-top',
    mode: 'serve',
    featured: false,
    title: '顺旋侧上发反手长 · 速度衔接',
    subtitle: '长球偷袭反手位，预判回球后第三板连续施压。',
    serve: { family: 'pendulum', spin: 'sideTop', zone: 'bh-long' },
  },
  {
    id: 'receive-pendulum-under',
    mode: 'receive',
    featured: true,
    title: '顺旋侧下发反手长 · 接发与第四板',
    subtitle: '应对对手侧下长球，看接发选择与第四板如何衔接。',
    serve: { family: 'pendulum', spin: 'sideUnder', zone: 'bh-long' },
  },
  {
    id: 'receive-hook-short',
    mode: 'receive',
    featured: false,
    title: '勾手侧下发正手短 · 台内控制转衔接',
    subtitle: '正手短球先稳接控制，再看对手第三板与我方第四板。',
    serve: { family: 'hook', spin: 'sideUnder', zone: 'fh-short' },
  },
]

/**
 * Builds a complete, engine-verified example draft using the live physics/tactics engine.
 * Never mutates the caller's draft and opens in overview (`active: -1`) so users see the
 * full board-by-board sequence and can click any board to inspect or tweak it.
 */
export function buildVerifiedExampleDraft(example, baseDraft) {
  let next = createDraft(
    example.mode,
    baseDraft?.myHand ?? 'right',
    baseDraft?.hand ?? 'right',
    baseDraft?.rubbers,
  )
  next = updateServe(next, example.serve)
  const totalBoards = stepCount(example.mode)
  for (let i = 1; i < totalBoards; i++) {
    const opts = getSuggestions(next, i)
    if (!opts.length) break
    let chosen = null
    for (const opt of opts) {
      try {
        const trial = chooseStroke(next, i, opt)
        if (getStatus(trial).invalidIndex === -1) {
          chosen = trial
          break
        }
      } catch {
        // Try next feasible suggestion if a specific equipment setup blocks the top pick.
      }
    }
    if (!chosen) break
    next = chosen
  }
  const status = getStatus(next)
  const validSteps = status.complete ? validateSteps(next.mode, buildRoutineSteps(next)) : null
  return {
    ...next,
    active: validSteps ? -1 : Math.max(0, next.steps.length - 1),
  }
}

export function summarizeExampleBoards(draft) {
  return draft.steps.map((shot, index) => {
    const actor = actorAt(draft, index)
    const name = shotName(shot, actor, draft)
    const zone = zoneName(shot.zone)
    return {
      index,
      title: titleAt(draft, index),
      summary: zone ? `${name} · ${zone}` : name,
    }
  })
}
