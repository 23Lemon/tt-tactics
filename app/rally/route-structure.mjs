import {
  SERVES,
  defaultStepCount,
  routineRoutes,
  shotActor,
  shotName,
  zoneName,
} from '../../lib/table-tennis/catalog.mjs'

const SERVE_SPIN_SHORT = {
  sideUnder: '侧下',
  sideTop: '侧上',
  side: '侧旋',
  under: '下旋',
  top: '上旋',
  dead: '不转',
}

function shotKey(shot) {
  if (!shot) return ''
  const ct = shot.contactTime !== undefined ? `:${shot.contactTime}` : ''
  return `${shot.tech ?? ''}:${shot.zone ?? ''}:${shot.face ?? ''}:${shot.label?.trim() ?? ''}${ct}`
}

function serveBrief(serve, mode) {
  if (!serve?.family || !SERVES[serve.family]) return mode === 'receive' ? '接发套路' : '发球套路'
  const spin = SERVE_SPIN_SHORT[serve.spin] ?? ''
  const familyName = serve.family === 'plain' ? spin : `${SERVES[serve.family].name}${spin}`
  const zone = zoneName(serve.zone)
  return mode === 'receive'
    ? `接${familyName}${zone}`
    : `${familyName}发${zone}`
}

function shotPlayText(shot, actor, hands) {
  if (!shot) return '待选'
  const name = shotName(shot, actor, hands)
  const zone = zoneName(shot.zone)
  return zone ? `${name} → ${zone}` : name
}

function shotCompactText(shot, actor, hands) {
  if (!shot) return '待选'
  const name = shotName(shot, actor, hands)
  const zone = zoneName(shot.zone)
  return zone ? `${name}${zone}` : name
}

/**
 * Compute natural, table-tennis-aware counts distinguishing:
 * - incoming receive / setup branches
 * - primary tactical response plans (3rd board for serve mode, 4th board for receive mode)
 * - complete routes (which may exceed response plans when 4th/5th+ follow-up boards branch)
 */
export function routeCountSummary(steps, mode = 'serve') {
  const routes = Array.isArray(steps) && steps.length ? routineRoutes(steps) : []
  const count = routes.length
  if (count <= 1) {
    const hasSecond = Boolean(routes[0]?.[1])
    return {
      mode,
      receives: hasSecond ? 1 : 0,
      myReceives: mode === 'receive' ? (hasSecond ? 1 : 0) : 0,
      oppThirds: mode === 'receive' ? (routes[0]?.[2] ? 1 : 0) : 0,
      responsePlans: routes[0]?.[defaultStepCount(mode) - 1] ? 1 : 0,
      routes: count,
      hasFollowupBranches: false,
      label: `${count} 条线路`,
      shortLabel: `${count} 条线路`,
    }
  }

  if (mode === 'receive') {
    const myReceives = new Set(routes.map(r => shotKey(r[1])).filter(Boolean)).size
    const oppThirds = new Set(
      routes.map(r => (r[1] && r[2] ? `${shotKey(r[1])}|${shotKey(r[2])}` : '')).filter(Boolean),
    ).size
    const responsePlans = new Set(
      routes
        .map(r => (r[1] && r[2] && r[3] ? `${shotKey(r[1])}|${shotKey(r[2])}|${shotKey(r[3])}` : ''))
        .filter(Boolean),
    ).size
    const hasFollowupBranches = responsePlans > 0 && count > responsePlans
    const base = myReceives <= 1 && oppThirds <= 1
      ? `对手 1 种第三板，我方 ${responsePlans} 种第四板方案`
      : myReceives <= 1
        ? `我方 1 种接发，对手 ${oppThirds} 种第三板，共 ${responsePlans} 种第四板方案`
        : `我方 ${myReceives} 种接发，对手 ${oppThirds} 种第三板，共 ${responsePlans} 种第四板方案`
    const label = hasFollowupBranches ? `${base}（含后续变化共 ${count} 条线路）` : base
    const shortLabel = hasFollowupBranches
      ? `${myReceives} 种接发 · ${responsePlans} 种第四板（${count} 条线路）`
      : `${myReceives} 种接发 · ${responsePlans} 种第四板`
    return {
      mode,
      receives: myReceives,
      myReceives,
      oppThirds,
      responsePlans,
      routes: count,
      hasFollowupBranches,
      label,
      shortLabel,
    }
  }

  const receives = new Set(routes.map(r => shotKey(r[1])).filter(Boolean)).size
  const responsePlans = new Set(
    routes.map(r => (r[1] && r[2] ? `${shotKey(r[1])}|${shotKey(r[2])}` : '')).filter(Boolean),
  ).size
  const hasFollowupBranches = responsePlans > 0 && count > responsePlans
  const base = receives <= 1
    ? `对手 1 种接发，我方 ${responsePlans} 种第三板方案`
    : `对手 ${receives} 种接发，共 ${responsePlans} 种第三板方案`
  const label = hasFollowupBranches ? `${base}（含后续变化共 ${count} 条线路）` : base
  const shortLabel = hasFollowupBranches
    ? `${receives} 种接发 · ${responsePlans} 种第三板（${count} 条线路）`
    : `${receives} 种接发 · ${responsePlans} 种第三板`
  return {
    mode,
    receives,
    myReceives: 0,
    oppThirds: 0,
    responsePlans,
    routes: count,
    hasFollowupBranches,
    label,
    shortLabel,
  }
}

/**
 * Group routes by their incoming branch setup while preserving the user's exact
 * priority order within each group.
 * - serve mode: grouped by board 2 (对手接发); items are board 3 (我的第三板) + optional 4+ follow-ups
 * - receive mode: grouped by boards 2-3 (我的接发 + 对手第三板); items are board 4 (我的第四板) + optional 5+ follow-ups
 */
export function groupRoutineRoutes(context, routesInput) {
  const mode = context?.mode ?? 'serve'
  const hands = {
    mode,
    myHand: context?.myHand ?? 'right',
    hand: context?.hand ?? 'right',
    rubbers: context?.rubbers ?? context?.steps?.[0]?.rubbers,
  }
  const routes = routesInput ?? routineRoutes(context?.steps ?? [])
  const responseIndex = defaultStepCount(mode) - 1 // 2 for serve, 3 for receive
  const distinctMyReceives = mode === 'receive'
    ? new Set(routes.map(r => shotKey(r[1])).filter(Boolean)).size
    : 0

  const groups = []
  const byKey = new Map()

  routes.forEach((route, routeIndex) => {
    let key
    let title
    let compactTitle
    let myReceiveText = ''
    let oppThirdText = ''

    if (mode === 'receive') {
      const r1 = route[1]
      const r2 = route[2]
      key = r1 || r2 ? `rcv:${shotKey(r1)}|${shotKey(r2)}` : 'rcv:__pending__'
      myReceiveText = r1 ? shotPlayText(r1, shotActor(mode, 1), hands) : '待选接发'
      oppThirdText = r2 ? shotPlayText(r2, shotActor(mode, 2), hands) : '待选对手第三板'
      if (!r1) {
        title = '待选我方接发'
        compactTitle = '待选接发'
      } else if (!r2) {
        title = `我方${myReceiveText} · 待选对手第三板`
        compactTitle = `${shotCompactText(r1, 'me', hands)} · 待选`
      } else if (distinctMyReceives <= 1) {
        title = `对手${oppThirdText}`
        compactTitle = shotPlayText(r2, 'opponent', hands)
      } else {
        title = `我${shotCompactText(r1, 'me', hands)} → 对手${oppThirdText}`
        compactTitle = `${shotCompactText(r1, 'me', hands)} / ${shotCompactText(r2, 'opponent', hands)}`
      }
    } else {
      const r1 = route[1]
      key = r1 ? `srv:${shotKey(r1)}` : 'srv:__pending__'
      if (!r1) {
        title = '待选对手接发'
        compactTitle = '待选接发'
      } else {
        title = `对手${shotPlayText(r1, 'opponent', hands)}`
        compactTitle = shotPlayText(r1, 'opponent', hands)
      }
    }

    let group = byKey.get(key)
    if (!group) {
      group = {
        key,
        title,
        compactTitle,
        myReceiveText,
        oppThirdText,
        items: [],
        planKeys: new Set(),
      }
      byKey.set(key, group)
      groups.push(group)
    }

    const planShot = route[responseIndex]
    const planKey = planShot ? shotKey(planShot) : ''
    if (planKey) group.planKeys.add(planKey)

    const planActor = shotActor(mode, responseIndex)
    const planName = planShot ? shotName(planShot, planActor, hands) : '待选方案'
    const planZone = planShot ? zoneName(planShot.zone) : ''
    const planLabel = planShot ? shotPlayText(planShot, planActor, hands) : `待选第${responseIndex + 1}板`
    const followups = route.slice(responseIndex + 1)
    const followupLabel = followups.length
      ? followups
        .map((shot, offset) => {
          const idx = responseIndex + 1 + offset
          const actor = shotActor(mode, idx)
          return `${actor === 'me' ? '我' : '对手'}${shotPlayText(shot, actor, hands)}`
        })
        .join(' → ')
      : ''

    group.items.push({
      routeIndex,
      route,
      rank: group.items.length + 1,
      isPrimary: group.items.length === 0,
      planShot,
      planKey,
      planName,
      planZone,
      planLabel,
      followupLabel,
      hasFollowup: followups.length > 0,
      incomplete: route.length <= responseIndex,
    })
  })

  const planNoun = mode === 'receive' ? '第四板' : '第三板'
  return groups.map(group => {
    const planCount = group.planKeys.size
    const routeCount = group.items.length
    const hasFollowupBranches = planCount > 0 && routeCount > planCount
    const countLabel = planCount === 0
      ? `${routeCount} 条待选`
      : hasFollowupBranches
        ? `${planCount} 种${planNoun} · ${routeCount} 条线路`
        : `${planCount} 种方案`
    return {
      key: group.key,
      title: group.title,
      compactTitle: group.compactTitle,
      myReceiveText: group.myReceiveText,
      oppThirdText: group.oppThirdText,
      planCount,
      routeCount,
      hasFollowupBranches,
      countLabel,
      items: group.items,
    }
  })
}

/**
 * Generate a truthful auto-suggested routine title that summarizes the WHOLE routine.
 * For multi-route routines, NEVER uses a single specific 3rd/4th board branch as the title.
 */
export function suggestRoutineTitle(item) {
  try {
    const mode = item.mode ?? 'serve'
    const routes = routineRoutes(item.steps ?? [])
    if (!routes.length || !routes[0]?.[0]) return '我的发接发套路'
    const hands = {
      mode,
      myHand: item.myHand ?? 'right',
      hand: item.hand ?? 'right',
      rubbers: item.rubbers ?? routes[0][0]?.rubbers,
    }
    const opening = serveBrief(routes[0][0], mode)
    const summary = routeCountSummary(item.steps, mode)

    if (routes.length === 1) {
      const route = routes[0]
      if (mode === 'receive') {
        const myRec = route[1] ? shotName(route[1], 'me', hands) : ''
        const fourth = route[3] ? shotName(route[3], 'me', hands) : ''
        const detail = myRec && fourth ? `${myRec}→${fourth}` : myRec || fourth
        return (detail ? `${opening} · ${detail}` : opening).slice(0, 60)
      }
      const oppRec = route[1] ? shotName(route[1], 'opponent', hands) : ''
      const third = route[2] ? shotName(route[2], 'me', hands) : ''
      const detail = oppRec && third ? `${oppRec}→${third}` : oppRec || third
      return (detail ? `${opening} · ${detail}` : opening).slice(0, 60)
    }

    if (mode === 'receive') {
      if (summary.myReceives <= 1 && routes[0]?.[1]) {
        const myRec = shotName(routes[0][1], 'me', hands)
        return `${opening} · ${myRec}（${summary.responsePlans}种第四板）`.slice(0, 60)
      }
      return `${opening}（${summary.myReceives}种接发·${summary.responsePlans}种第四板）`.slice(0, 60)
    }

    if (summary.receives <= 1 && routes[0]?.[1]) {
      const oppRec = shotCompactText(routes[0][1], 'opponent', hands)
      return `${opening} · 对${oppRec}（${summary.responsePlans}种方案）`.slice(0, 60)
    }
    return `${opening}（${summary.receives}种接发·${summary.responsePlans}种第三板）`.slice(0, 60)
  } catch {
    return '我的发接发套路'
  }
}

/**
 * Describe the exact currently selected route independently of the routine's title.
 */
export function describeCurrentRoute(context, routeIndex = 0) {
  const routes = routineRoutes(context?.steps ?? [])
  if (!routes.length) return null
  const safeIndex = Math.max(0, Math.min(routeIndex, routes.length - 1))
  const groups = groupRoutineRoutes(context, routes)
  for (const group of groups) {
    const item = group.items.find(entry => entry.routeIndex === safeIndex)
    if (item) {
      const rankLabel = group.items.length > 1
        ? (item.rank === 1 ? '方案 1（首选）' : `方案 ${item.rank}`)
        : '当前线路'
      return {
        routeIndex: safeIndex,
        totalRoutes: routes.length,
        groupKey: group.key,
        groupTitle: group.title,
        groupCompactTitle: group.compactTitle,
        groupSize: group.items.length,
        rank: item.rank,
        rankLabel,
        planName: item.planName,
        planZone: item.planZone,
        planLabel: item.planLabel,
        followupLabel: item.followupLabel,
        hasFollowup: item.hasFollowup,
        summaryText: item.hasFollowup
          ? `${group.title} → 我方${item.planLabel}（续：${item.followupLabel}）`
          : `${group.title} → 我方${item.planLabel}`,
      }
    }
  }
  return null
}

/**
 * Find the exact pair of route slots to swap when moving `routeIndex` `up` or `down`
 * within its incoming-branch group. When `eligibleRoutes` is provided (e.g. final-board
 * visible list), swaps adjacent items strictly within that visible subset so hidden
 * routes (such as longer continuation branches) are never displaced unexpectedly.
 */
export function findReorderSwap(context, routes, routeIndex, direction, { eligibleRoutes } = {}) {
  if (routes.length < 2 || !['up', 'down'].includes(direction)) return null
  const groups = groupRoutineRoutes(context, routes)
  const group = groups.find(g => g.items.some(entry => entry.routeIndex === routeIndex))
  if (!group || group.items.length < 2) return null
  const eligibleSet = Array.isArray(eligibleRoutes) ? new Set(eligibleRoutes) : null
  const candidates = eligibleSet
    ? group.items.filter(entry => eligibleSet.has(entry.routeIndex))
    : group.items
  if (candidates.length < 2) return null
  const pos = candidates.findIndex(entry => entry.routeIndex === routeIndex)
  if (pos < 0) return null
  const targetPos = direction === 'up' ? pos - 1 : pos + 1
  if (targetPos < 0 || targetPos >= candidates.length) return null
  return {
    fromSlot: candidates[pos].routeIndex,
    toSlot: candidates[targetPos].routeIndex,
  }
}

/**
 * Reorder a route within its own incoming-branch group (`direction: 'up' | 'down'`).
 * Swaps ONLY the two adjacent routes in the same group (or visible subset when
 * `eligibleRoutes` is passed), preserving all other routes' exact positions.
 * Works directly on persisted `steps` arrays.
 */
export function reorderRoutineSteps(item, routeIndex, direction, options) {
  const routes = routineRoutes(item?.steps ?? [])
  const swap = findReorderSwap(item, routes, routeIndex, direction, options)
  if (!swap) return null

  const { fromSlot, toSlot } = swap
  const nextRoutes = [...routes]
  ;[nextRoutes[fromSlot], nextRoutes[toSlot]] = [nextRoutes[toSlot], nextRoutes[fromSlot]]

  const [serve, ...primaryTail] = nextRoutes[0]
  const alternatives = nextRoutes.slice(1).map(r => r.slice(1))
  const cleanServe = { ...serve }
  delete cleanServe.alternatives
  const steps = alternatives.length
    ? [{ ...cleanServe, alternatives }, ...primaryTail]
    : [cleanServe, ...primaryTail]
  return { steps, nextRouteIndex: toSlot }
}
