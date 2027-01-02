import {
  DEFAULT_POSITION, MAX_CATEGORY_LENGTH, MAX_ROUTINE_TITLE_LENGTH, PACES, SERVES, SERVE_DISTANCE, STRENGTHS, STROKES,
  defaultStepCount, effectiveStrokeFace, forehand, MAX_ROUTINE_STEPS, MAX_SERVE_ROUTES, normalizeContactTime, other, playerHand, pointZone, routineRoutes, shotActor, snapPoint, strokeFace, strokeMeta, validateSteps, zoneInfo,
} from '../../lib/table-tennis/catalog.mjs'
import { normalizeRubbers, rubberFor, serveFace } from '../../lib/table-tennis/rubbers.mjs'
import { COURT, analyze, simulateReturn, spinDescription, spinStages, targetPoint } from '../../lib/table-tennis/physics.mjs'
import { classifyRouteFailure, evaluateLineQuality } from '../../lib/table-tennis/line-quality.mjs'
import { assessReviewTransferability, openingObservations } from '../../lib/table-tennis/round-review.mjs'
import { analyzeBoardRole, assessStroke, boardOptions, buildTwoByTwoRollout, explainShotChoice, findIdeas, optionsFor, predictOpponentResponses, strokePlacementIssue, techniqueDescription } from '../../lib/table-tennis/tactics.mjs'
import { describeCurrentRoute, findReorderSwap, groupRoutineRoutes, reorderRoutineSteps, routeCountSummary, suggestRoutineTitle } from './route-structure.mjs'

export const TRACKS = {
  serve: ['我的发球', '对手接发', '我的第三板'],
  receive: ['对手发球', '我的接发', '对手第三板', '我的第四板'],
}

const analyses = new WeakMap()
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const clamp = value => Math.max(0, Math.min(1, value))
const handsAreValid = hand => hand === 'right' || hand === 'left'
const setupFields = new Set(['family', 'spin', 'zone', 'strength', 'pace', 'position', 'distance', 'face', 'point'])
const clonePoint = point => point ? { lateral: point.lateral, depth: point.depth } : undefined

export { defaultStepCount as stepCount }

export function routeMinimum(draft, route = draft.routeIndex) {
  return draft.branchPlan?.route === route ? draft.branchPlan.count : defaultStepCount(draft.mode)
}

export function boardCount(draft) {
  return Math.max(routeMinimum(draft), draft.steps.length + (draft.pendingStep ? 1 : 0))
}

export function createDraft(mode = 'serve', myHand = 'right', hand = 'right', rubbers) {
  if (!TRACKS[mode]) throw new TypeError('无法识别分析模式。')
  if (!handsAreValid(myHand) || !handsAreValid(hand)) throw new TypeError('持拍手设置无效。')
  return {
    mode, myHand, hand, rubbers: normalizeRubbers(rubbers) ?? {}, active: 0, saved: null,
    routeIndex: 0, otherRoutes: [], pendingStep: false,
    setup: {
      family: '', spin: '', zone: '', strength: 'medium', pace: 'normal',
      position: DEFAULT_POSITION, distance: SERVE_DISTANCE.default,
    },
    steps: [],
  }
}

export function actorAt(draft, index) {
  return shotActor(draft.mode, index)
}

export function receiverAt(draft, index) {
  return other(actorAt(draft, index))
}

export function titleAt(draft, index) {
  const actor = actorAt(draft, index) === 'me' ? '我的' : '对手'
  return TRACKS[draft.mode]?.[index] ?? `${actor}第${'一二三四五六七八'[index]}板`
}

function serveIsReady(serve) {
  return Boolean(SERVES[serve.family]?.spins.includes(serve.spin) && zoneInfo(serve.zone))
}

function samePoint(a, b) {
  return a?.lateral === b?.lateral && a?.depth === b?.depth
}

function sameShot(a, b) {
  if (!a || !b) return a === b
  return ['family', 'spin', 'zone', 'strength', 'pace', 'position', 'distance', 'face', 'tech', 'label', 'contactTime']
    .every(field => a[field] === b[field]) && samePoint(a.point, b.point)
}

export function updateServe(draft, changes) {
  const patch = Object.fromEntries(Object.entries(changes).filter(([key]) => setupFields.has(key)))
  const setup = { ...draft.setup, ...patch }
  if (own(patch, 'family') && !SERVES[setup.family]?.spins.includes(setup.spin)) setup.spin = ''
  if (setup.family !== 'backhand' || setup.face !== 'fh') delete setup.face
  if (own(patch, 'family') && !own(patch, 'pace') && setup.family === 'topspin' && draft.setup.family !== 'topspin') setup.pace = 'fast'
  if (own(patch, 'zone') && !own(patch, 'point')) delete setup.point
  if (setup.point === undefined) delete setup.point
  if (setup.point) {
    setup.point = snapPoint(setup.point.lateral, setup.point.depth)
    setup.zone = pointZone(setup.point)
  }
  if (sameShot(draft.setup, setup)) return draft
  // All branches share the opening. Keep the selected response when a
  // temporary change (such as selecting a new serve family) clears the spin.
  const pendingRoutes = draft.otherRoutes.length ? routeTails(draft) : null
  if (pendingRoutes && !serveIsReady(setup)) return { ...draft, setup, active: 0, steps: [], pendingRoutes, pendingStep: false }
  if (pendingRoutes) return { ...draft, setup, active: 0, pendingRoutes: null, pendingStep: false,
    steps: [setup, ...pendingRoutes[draft.routeIndex]] }
  const nextServe = { ...setup, ...(setup.point ? { point: clonePoint(setup.point) } : {}) }
  const landingOnly = Object.keys(patch).length > 0 && Object.keys(patch).every(key => key === 'zone' || key === 'point')
  if (landingOnly && serveIsReady(setup) && draft.steps.length > 1) {
    const candidate = { ...draft, setup, active: 0, pendingStep: false, steps: [nextServe, ...draft.steps.slice(1)] }
    const checked = getStatus(candidate)
    if (checked.invalidIndex === -1) return { ...candidate, pendingStep: draft.pendingStep }
    return { ...candidate, steps: candidate.steps.slice(0, checked.invalidIndex + 1) }
  }
  return { ...draft, setup, active: 0, pendingStep: false, steps: serveIsReady(setup) ? [nextServe] : [] }
}

export function setHands(draft, changes) {
  const patch = {}
  for (const field of ['myHand', 'hand']) {
    if (own(changes, field)) {
      if (!handsAreValid(changes[field])) throw new TypeError('持拍手设置无效。')
      patch[field] = changes[field]
    }
  }
  if (Object.entries(patch).every(([key, value]) => draft[key] === value)) return draft
  return { ...draft, ...patch, active: 0, pendingStep: false, steps: draft.otherRoutes.length ? draft.steps : draft.steps.slice(0, 1) }
}

export function setRubber(draft, actor, face, id) {
  if (rubberFor(draft, actor, face) === id) return draft
  const rubbers = normalizeRubbers({ ...draft.rubbers, [actor]: { ...draft.rubbers[actor], [face]: id } })
  if (!rubbers) throw new TypeError('请选择有效的胶皮。')
  if (draft.otherRoutes.length) return { ...draft, rubbers }
  const firstChanged = draft.steps.findIndex((step, index) =>
    actorAt(draft, index) === actor && (index === 0 ? serveFace(step) : effectiveStrokeFace(step.tech, step.face)) === face)
  if (firstChanged < 0) return { ...draft, rubbers }
  const count = boardCount(draft)
  return { ...draft, rubbers, active: Math.min(focusedStep(draft), firstChanged), pendingStep: false,
    steps: draft.steps.slice(0, Math.max(1, firstChanged)),
    branchPlan: count > defaultStepCount(draft.mode) ? { route: draft.routeIndex, count } : draft.branchPlan }
}

export function focusedStep(draft) {
  const last = draft.steps.length - 1
  return draft.active < 0 ? last : Math.min(draft.active, last)
}

export function getAnalysis(draft, adjustment = 'read') {
  let cache = analyses.get(draft)
  if (!cache) {
    cache = new Map()
    analyses.set(draft, cache)
  }
  if (!cache.has(adjustment)) {
    cache.set(adjustment, analyze(draft.mode, draft, draft.steps, adjustment, focusedStep(draft)))
  }
  return cache.get(adjustment)
}

// Review only the selected prefix. A suggested opening still has active=0 until applied.
export function getFlightReview(draft, focus) {
  const review = { ...draft, active: focus, steps: draft.steps.slice(0, focus + 1) }
  const original = getAnalysis(review)
  const baseline = original[focus]
  const warning = routeWarning(getStatus(review, original))
  if (warning) return { review, original, warning }
  if (!focus || !baseline?.valid) return { review, original }
  const fixed = getAnalysis(review, 'fixed')
  const trial = fixed[focus]
  if (!trial?.points?.length || !['in', 'net', 'out', 'floor', 'table'].includes(trial.status)) {
    return { review, original }
  }
  // Compare the two simulated landings, not the user's target. Round to the displayed cm.
  const shiftCm = trial.valid
    ? Math.round(Math.hypot(trial.landing[0] - baseline.landing[0], trial.landing[1] - baseline.landing[1]) * 100)
    : null
  if (shiftCm === 0 && trial.zone === baseline.zone && trial.short === baseline.short &&
      trial.exit?.edge === baseline.exit?.edge && trial.contactLane === baseline.contactLane &&
      Math.round(trial.net?.clearance * 1000) === Math.round(baseline.net?.clearance * 1000)) {
    return { review, original }
  }
  return { review, original, fixed, shiftCm }
}

export function getSuggestions(draft, index = draft.active, preferences = [], results = getAnalysis(draft), records = [], playerContext) {
  if (index <= 0 || index >= boardCount(draft)) return []
  const incoming = results[index - 1]
  const previousShot = results[index - 2]
  const previousOrigin = previousShot?.origin
  const observations = index === 1 ? openingObservations(records, draft.mode, draft, draft.steps[0]) : null
  const observedTechniques = observations ? [...new Set([...observations.counts.keys()].map(key => key.split(':')[0]))] : []
  const options = boardOptions(incoming, draft, preferences, { previousOrigin, previousShot, playerContext, allPlacements: !!observations, observedTechniques })
  if (!observations) return options
  const techTotals = new Map(observations.byTechnique.map(item => [item.tech, item.count]))
  const zoneTotals = new Map(observations.byZone.map(item => [item.zone, item.count]))
  const observationSummary = {
    total: observations.total,
    smallSample: observations.smallSample,
    byTechnique: observations.byTechnique,
    byCombo: observations.byCombo,
    byZone: observations.byZone,
    topTechnique: observations.topTechnique,
    topCombo: observations.topCombo,
    topZone: observations.topZone,
    scope: observations.scope,
    sampleSizeNote: observations.sampleSizeNote,
    scopeNote: observations.scopeNote,
    attributionNote: observations.attributionNote,
  }
  const best = new Map()
  for (const option of options) {
    const count = observations.counts.get(option.tech + ':' + option.zone) ?? 0
    const techCount = techTotals.get(option.tech) ?? 0
    const zoneCount = zoneTotals.get(option.zone) ?? 0
    if (!best.has(option.tech) || count > best.get(option.tech).observedCount) {
      best.set(option.tech, {
        ...option,
        observedCount: count,
        observedTechCount: techCount,
        observedZoneCount: zoneCount,
        observationTotal: observations.total,
        observationSummary,
        priority: false,
        tied: false,
      })
    }
  }
  const ranked = [...best.values()].sort((a, b) =>
    (b.observedTechCount - a.observedTechCount) || (b.observedCount - a.observedCount))
  // A filter can exclude every observed reply. Never transfer its count
  // or label to a surviving option, a different zone, or a conditional shot.
  if (ranked[0]?.observedCount > 0) {
    const topTied = ranked.length >= 2 && ranked[0].observedTechCount === ranked[1].observedTechCount
    if (topTied) {
      for (const item of ranked) {
        if (item.observedCount && !item.conditional && item.observedTechCount === ranked[0].observedTechCount) item.tied = true
      }
    } else {
      ranked[0].priority = !ranked[0].conditional
    }
  }
  return ranked
}

export function getBoardRoleAnalysis(draft, index = draft.active, preferences = [], results = getAnalysis(draft), records = [], opts = {}) {
  if (!Number.isInteger(index) || index < 0 || index >= boardCount(draft)) return null
  const incoming = index > 0 ? results[index - 1] : null
  const previousShot = index > 1 ? results[index - 2] : null
  const myPreviousShot = actorAt(draft, index) === 'opponent'
    ? results[index - 1] ?? null
    : (index > 1 ? results[index - 2] ?? null : null)
  return analyzeBoardRole(draft.mode, index, incoming, draft, {
    preferences,
    records,
    opening: draft.steps[0],
    previousOrigin: previousShot?.origin ?? null,
    previousShot,
    myPreviousShot,
    ...opts,
  })
}

export { assessReviewTransferability, buildTwoByTwoRollout, predictOpponentResponses }

export function assessChoice(draft, index, tech, results = getAnalysis(draft), face, playerContext, contactTime) {
  const previousShot = results[index - 2]
  return assessStroke(results[index - 1], tech, draft, previousShot?.origin, {
    ...(face ? { face } : {}),
    ...(contactTime !== undefined ? { contactTime } : {}),
    previousShot,
    playerContext,
  })
}

// Labels on a selected route use the next stroke's actual contact. Leave
// the stored trajectory and the engine's unreturned reference untouched.
export function resultForDisplay(results, index) {
  const current = results?.[index]
  const next = results?.[index + 1]
  if (!current?.valid || !next?.valid || next.contactTime == null) return current
  const at = spinStages(current, next.contactTime)?.reception
  return at ? { ...current, top: at.top, side: at.side, pace: at.horizontalSpeed } : current
}

// Synchronized explanation for any selected or manually re-targeted shot on the workbench
// (uses the exact same engine judgment as suggestions and continuation boards).
// An edited landing in the same zone may still have a different margin or
// bounce. Treat a custom coordinate as its own route, even with the same ID.
export function sameStrokeFace(shot, option) {
  return Boolean(shot && option && shot.tech === option.tech &&
    effectiveStrokeFace(shot.tech, shot.face) === effectiveStrokeFace(option.tech, option.face))
}

export function matchesSuggestedRoute(shot, option) {
  if (!sameStrokeFace(shot, option) || shot.zone !== option.zone) return false
  if (!samePoint(shot.point, option.point)) return false
  const t = shot.contactTime ?? option.defaultContactTime
  const expected = option.contactTime ?? option.defaultContactTime
  return t === expected || (t != null && expected != null && Math.abs(t - expected) <= 1e-4)
}

export function getShotExplanation(draft, index, results = getAnalysis(draft), { mode = 'match', playerContext } = {}) {
  if (!Number.isInteger(index) || index < 1 || !draft.steps[index]) return null
  const shot = draft.steps[index]
  const incoming = results[index - 1]
  const result = results[index]
  if (!incoming?.valid) return null
  const assessment = assessChoice(draft, index, shot.tech, results, shot.face, playerContext, shot.contactTime)
  // Keep the simulated flight for diagnosis, but do not build tactical
  // advice on a rejected stroke, contact window or landing.
  if (!result?.valid || !assessment.allowed || placementIssue(draft, index, results)) return null
  const next = draft.steps[index + 1]
  const reply = results[index + 1]
  const checked = next && reply?.valid
    ? assessChoice(draft, index + 1, next.tech, results, next.face, playerContext, next.contactTime) : null
  const plannedReply = checked?.allowed && !placementIssue(draft, index + 1, results)
    ? { step: next, result: reply, assessment: checked,
      followingTime: results[index + 2]?.valid ? results[index + 2].contactTime : undefined } : null
  return explainShotChoice(incoming, shot, result, draft, {
    assessment,
    positioning: assessment?.positioning,
    nextContactTime: plannedReply?.result.contactTime,
    plannedReply,
    mode,
  })
}

// Ask the same placement and window search as recommendations, even when
// using the opposite surface. A user can still try a continuous point when
// none of the six representative targets worked.
function manualOptions(draft, index, results, twiddle) {
  const previousShot = results[index - 2]
  return optionsFor(results[index - 1], draft, [], {
    mode: 'feasibleOnly', expanded: true, twiddle, previousOrigin: previousShot?.origin, previousShot,
  })
}

function manualHint(tech, choice) {
  if (!choice.allowed || choice.reason) return { hint: choice.reason, summary: choice.reason }
  const meta = strokeMeta(tech)
  const location = { inTable: '台内', edge: '台边', offTable: '台外' }[choice.contactRegime]
  const timing = { rising: '上升期', apex: '高点期', falling: '下降期' }[choice.contactState?.verticalPhase]
  const steps = ['pivot', 'retreat'].includes(meta.footwork) && meta.footworkLabel
  const cues = [steps, location, timing || meta.timingLabel, meta.contactLabel].filter(Boolean).join(' · ')
  return { hint: (cues ? cues + '。' : '') + techniqueDescription(tech), summary: cues || techniqueDescription(tech) }
}

export function manualChoices(draft, index, results = getAnalysis(draft), twiddle = false) {
  const plans = new Map(manualOptions(draft, index, results, twiddle).map(o => [o.tech, o]))
  return Object.fromEntries(Object.keys(STROKES).map(tech => {
    const face = twiddle ? (strokeFace(tech) === 'fh' ? 'bh' : 'fh') : undefined
    const plan = plans.get(tech)
    const choice = plan ? { ...plan, reason: plan.condition } : assessChoice(draft, index, tech, results, face)
    // A legal window alone is not a solved line. Keep manual coordinates
    // available, but warn before a player accepts the unsolved default.
    if (!plan && choice.allowed && !STROKES[tech].legacy && !STROKES[tech].menuTech) {
      const summary = STROKES[tech].kind === 'short'
        ? '暂未算出合适的摆短落点，可手调或改搓。'
        : '常用落点暂未算出合适球路，可手调落点或换接法。'
      const hint = [summary, choice.reason].filter(Boolean).join(' ')
      return [tech, { ...choice, conditional: true, needsPlacement: true, reason: hint, summary, hint }]
    }
    return [tech, { ...choice, ...manualHint(tech, choice) }]
  }))
}

export function chooseStroke(draft, index, techOrOption, zone) {
  if (!Number.isInteger(index) || index < 1 || index >= boardCount(draft)) return draft
  if (!canVisit(draft, index)) return draft
  const value = typeof techOrOption === 'string' ? { tech: techOrOption } : techOrOption
  if (!value || !STROKES[value.tech]) throw new TypeError('请选择有效的接法。')
  const previous = draft.steps[index]
  const sameTechnique = previous?.tech === value.tech
  const face = own(value, 'face') ? value.face : sameTechnique ? previous.face : undefined
  const twiddledFace = face && face !== strokeFace(value.tech) ? face : undefined
  const results = getAnalysis(draft)
  const keepPlacement = sameTechnique && previous.face === twiddledFace && zone == null && value.zone == null && value.point == null
  const plan = !keepPlacement && zone == null && value.zone == null && !value.point && value.contactTime == null
    ? manualOptions(draft, index, results, Boolean(twiddledFace)).find(option => option.tech === value.tech)
    : null
  // Re-selecting the same technique is an explicit action. Merely opening
  // a saved line, editing its name or supplying an explicit time isn't.
  const status = keepPlacement && previous.contactTime != null && typeof techOrOption === 'string'
    ? getStatus(draft, results) : null
  const retained = status?.invalidIndex === index && status.retimedStep ? status.retimedStep : previous
  const rawContactT = own(value, 'contactTime') ? value.contactTime : (keepPlacement ? retained.contactTime : plan?.contactTime)
  if (rawContactT != null && (typeof rawContactT !== 'number' || !Number.isFinite(rawContactT))) {
    throw new TypeError('指定的触球时刻无效。')
  }
  const assessment = assessChoice(draft, index, value.tech, results, twiddledFace, undefined, rawContactT)
  if (!assessment.allowed) throw new TypeError(assessment.reason)
  const shortControl = ['short', 'softBlock', 'wipe', 'antiBump'].includes(STROKES[value.tech].kind)
  const target = zone ?? value.zone ?? (keepPlacement ? previous.zone : plan?.zone ?? (shortControl ? 'mid-short' : 'mid-long'))
  if (!zoneInfo(target)) throw new TypeError('请选择有效落点。')
  const defaultContactT = assessment.defaultContactTime
  const explicitContactT = rawContactT != null && (defaultContactT == null || Math.abs(rawContactT - defaultContactT) > 1e-4)
    ? normalizeContactTime(rawContactT) : undefined
  const shot = {
    tech: value.tech, zone: target,
    ...(twiddledFace ? { face: twiddledFace } : {}),
    ...(explicitContactT !== undefined ? { contactTime: explicitContactT } : {}),
  }
  const label = own(value, 'label') ? value.label : sameTechnique ? previous.label : undefined
  if (label?.trim()) shot.label = label.trim().slice(0, 28)
  const point = value.point ?? (keepPlacement ? previous.point : undefined)
  if (point) {
    shot.point = snapPoint(point.lateral, point.depth)
    shot.zone = pointZone(shot.point)
  }
  if (sameShot(previous, shot)) return draft.active === index ? draft : { ...draft, active: index }
  const unchangedFlight = sameTechnique && previous.face === shot.face && previous.zone === shot.zone &&
    samePoint(previous.point, shot.point) && previous.contactTime === shot.contactTime
  const steps = [...draft.steps.slice(0, index), shot, ...(unchangedFlight ? draft.steps.slice(index + 1) : [])]
  return { ...draft, active: index, steps, pendingStep: unchangedFlight && draft.pendingStep,
    branchPlan: draft.branchPlan?.route === draft.routeIndex && steps.length >= draft.branchPlan.count ? null : draft.branchPlan }
}

/** Screen half-table: u increases right, v increases down; net is right for me. */
export function halfToPoint(u, v, receiver, hands) {
  if (!Number.isFinite(u) || !Number.isFinite(v) || !['me', 'opponent'].includes(receiver)) {
    throw new TypeError('落点坐标无效。')
  }
  return snapPoint((clamp(v) * 2 - 1) * forehand(receiver, hands), receiver === 'me' ? 1 - clamp(u) : clamp(u))
}

export function pointToHalf(point, receiver, hands) {
  if (!point || !Number.isFinite(point.lateral) || !Number.isFinite(point.depth)) return null
  return {
    u: clamp(receiver === 'me' ? 1 - point.depth : point.depth),
    v: clamp((point.lateral * forehand(receiver, hands) + 1) / 2),
  }
}

export function moveLanding(draft, index, u, v) {
  if (!Number.isInteger(index) || index < 0 || index >= boardCount(draft)) return draft
  const point = halfToPoint(u, v, receiverAt(draft, index), draft)
  const zone = pointZone(point)
  if (index === 0) return updateServe(draft, { zone, point })
  const previous = draft.steps[index]
  if (!previous) return draft
  if (previous.zone === zone && samePoint(previous.point, point)) return draft.active === index ? draft : { ...draft, active: index }
  const updated = { ...previous, zone, point }
  if (draft.steps.length <= index + 1) {
    return { ...draft, active: index, pendingStep: false, steps: [...draft.steps.slice(0, index), updated] }
  }
  const candidate = { ...draft, active: index, pendingStep: false, steps: [...draft.steps.slice(0, index), updated, ...draft.steps.slice(index + 1)] }
  const checked = getStatus(candidate)
  if (checked.invalidIndex === -1) return { ...candidate, pendingStep: draft.pendingStep }
  return { ...candidate, steps: candidate.steps.slice(0, checked.invalidIndex + 1) }
}

export { describeCurrentRoute, groupRoutineRoutes, reorderRoutineSteps, routeCountSummary, suggestRoutineTitle }

export function getLandingView(draft, index) {
  const receiver = receiverAt(draft, index)
  const record = index === 0 ? draft.setup : draft.steps[index]
  const zone = record?.zone || null
  const hand = playerHand(receiver, draft)
  const lanes = forehand(receiver, draft) > 0 ? ['bh', 'mid', 'fh'] : ['fh', 'mid', 'bh']
  const depths = receiver === 'me' ? ['long', 'short'] : ['short', 'long']
  let point = record?.point ? clonePoint(record.point) : null
  if (!point && zoneInfo(zone)) {
    const world = targetPoint(zone, receiver, draft, null, STROKES[record.tech])
    point = { lateral: world[0] / (forehand(receiver, draft) * COURT.halfWidth), depth: Math.abs(world[1]) / COURT.halfLength }
  }
  const half = pointToHalf(point, receiver, draft)
  return { receiver, hand, zone, point, u: half?.u ?? null, v: half?.v ?? null, lanes, depths, precise: Boolean(record?.point) }
}

function placementIssue(draft, index, results) {
  const issue = strokePlacementIssue(draft.steps[index], results[index])
  if (!issue || !draft.saved?.steps) return issue
  // Previously saved targets remain readable and can be kept as recorded.
  const handsUnchanged = draft.myHand === (draft.saved.myHand ?? 'right') && draft.hand === draft.saved.hand &&
    ['me', 'opponent'].every(actor => ['fh', 'bh'].every(face =>
      rubberFor(draft, actor, face) === rubberFor(draft.saved, actor, face)))
  if (!handsUnchanged) return issue
  const prefix = draft.steps.slice(0, index + 1)
  const wasSaved = routineRoutes(validateSteps(draft.saved.mode, draft.saved.steps) ?? [])
    .some(route => prefix.every((shot, board) => route[board] &&
      sameShot({ ...shot, label: undefined }, { ...route[board], label: undefined })))
  return wasSaved ? '' : issue
}

export function canVisit(draft, index, results = getAnalysis(draft)) {
  if (!Number.isInteger(index) || index < 0 || index >= boardCount(draft)) return false
  for (let i = 0; i < index; i++) {
    if (!draft.steps[i] || !results[i]?.valid || (i > 0 && (!assessChoice(draft, i, draft.steps[i].tech, results, draft.steps[i].face, undefined, draft.steps[i].contactTime).allowed || placementIssue(draft, i, results)))) return false
  }
  return true
}

export function goTo(draft, index) {
  return canVisit(draft, index) && draft.active !== index ? { ...draft, active: index } : draft
}

// Suggest a replacement time only when that alone fixes the original
// target. Never rewrite stored steps during validation, or switch faces.
function retimeStep(draft, index, results, checked) {
  const step = draft.steps[index]
  const incoming = results[index - 1]
  if (step?.contactTime == null || !incoming?.valid) return null
  const times = new Set([undefined, ...(checked?.contactEval?.windows ?? []).map(w => w.t)])
  for (const time of times) {
    const contactTime = time == null ? undefined : normalizeContactTime(time)
    if (contactTime === step.contactTime) continue
    const check = assessChoice(draft, index, step.tech, results, step.face, undefined, contactTime)
    if (!check.allowed || check.positioning.reachStatus !== 'reachable' ||
        check.clearanceStatus === 'unconfirmed' || check.facts.lateKnock || check.facts.marginalHit) continue
    const shot = { ...step, contactTime }
    const result = simulateReturn(incoming, shot, actorAt(draft, index), draft)
    if (classifyRouteFailure(shot, result, step.zone).kind !== 'none' || strokePlacementIssue(shot, result)) continue
    const quality = evaluateLineQuality(incoming, shot, result, draft, { positioning: check.positioning })
    if (quality && !quality.isPoorQuality && !quality.kinematics.softBlockNeedsDrive) return shot
  }
  return null
}

export function getStatus(draft, results = getAnalysis(draft)) {
  const assessment = draft.active > 0 && draft.steps[draft.active]
    ? assessChoice(draft, draft.active, draft.steps[draft.active].tech, results, draft.steps[draft.active].face, undefined, draft.steps[draft.active].contactTime) : null
  let invalidIndex = -1
  let invalidKind = null
  let retimedStep = null
  let error = ''
  for (let i = 0; i < draft.steps.length; i++) {
    const checked = i > 0 ? assessChoice(draft, i, draft.steps[i].tech, results, draft.steps[i].face, undefined, draft.steps[i].contactTime) : null
    const placementError = checked?.allowed ? placementIssue(draft, i, results) : ''
    if (!results[i]?.valid || checked && !checked.allowed || placementError) {
      invalidIndex = i
      retimedStep = retimeStep(draft, i, results, checked)
      if (retimedStep) {
        invalidKind = 'timing'
        error = '原触球时机已不合适。可保留接法和落点，重新选时机。'
        break
      }
      invalidKind = checked && !checked.allowed ? 'technique' : placementError ? 'placement' : 'flight'
      error = checked && !checked.allowed ? checked.reason : placementError || results[i]?.issue || '当前线路预计下网或出界，请调整落点或接法。'
      break
    }
  }
  const ready = Boolean(canVisit(draft, draft.active, results) && draft.steps[draft.active] &&
    results[draft.active]?.valid && (!assessment || assessment.allowed) && invalidIndex !== draft.active)
  const complete = draft.steps.length >= routeMinimum(draft) && !draft.pendingStep && invalidIndex === -1
  return { ready, complete, results, assessment, error, invalidIndex, invalidKind, retimedStep }
}

// A stored plan and a current simulation have different lifetimes. Preserve
// the original steps, and surface the first conflict wherever the plan is read.
export function routeWarning(status) {
  if (!status || status.invalidIndex < 0) return ''
  const { invalidIndex: i, invalidKind, results, error } = status
  const time = results[i]?.contactTime
  const incoming = invalidKind === 'technique' && time != null
    ? spinStages(results[i - 1], time)?.reception : null
  const cue = incoming ? `来球${spinDescription(incoming)}，` : ''
  return `第 ${i + 1} 板需调整。${cue}${error}${/[。！？]$/.test(error) ? '' : '。'}`
}

export function appendStep(draft) {
  if (boardCount(draft) >= MAX_ROUTINE_STEPS || !getStatus(draft).complete) return draft
  return { ...draft, active: draft.steps.length, pendingStep: true }
}

export function removeLastStep(draft) {
  if (boardCount(draft) <= routeMinimum(draft)) return draft
  const steps = draft.pendingStep ? draft.steps : draft.steps.slice(0, -1)
  return { ...draft, steps, active: Math.min(draft.active, steps.length - 1), pendingStep: false }
}

export function buildSteps(draft) {
  return draft.steps.map((step, index) => {
    const { rubbers: _rubbers, ...fields } = step
    return { ...fields, ...(step.point ? { point: clonePoint(step.point) } : {}),
      ...(index === 0 && Object.keys(draft.rubbers).length ? { rubbers: normalizeRubbers(draft.rubbers) } : {}) }
  })
}

export function routeTails(draft) {
  if (draft.pendingRoutes) return draft.pendingRoutes
  const routes = [...draft.otherRoutes]
  routes.splice(draft.routeIndex, 0, draft.steps.slice(1))
  return routes
}

function selectTail(draft, tails, index, active) {
  const otherRoutes = [...tails]
  const [tail] = otherRoutes.splice(index, 1)
  return { ...draft, active, routeIndex: index, otherRoutes, pendingStep: false, steps: [draft.steps[0], ...tail] }
}

export function switchRoute(draft, index) {
  const tails = routeTails(draft)
  if (!draft.steps[0] || !tails[index] || index === draft.routeIndex) return draft
  return selectTail(draft, tails, index, tails[index].length + 1 < routeMinimum(draft, index) ? tails[index].length + 1 : -1)
}

export function addRoute(draft, { keepReceive = false, branchAt } = {}) {
  const tails = routeTails(draft)
  if (tails.length >= MAX_SERVE_ROUTES || checkRoutes(draft).some(route => !route.complete)) return draft
  const defaultLen = defaultStepCount(draft.mode)
  const count = branchAt != null ? Math.max(defaultLen, branchAt + 1) : draft.steps.length
  const branchIndex = branchAt != null
    ? Math.max(1, Math.min(branchAt, draft.steps.length - 1))
    : (keepReceive ? defaultLen - 1 : count - 2)
  const tail = draft.steps.slice(1, branchIndex)
  const branchPlan = { route: tails.length, count }
  return selectTail({ ...draft, branchPlan }, [...tails, tail], branchPlan.route, branchIndex)
}

export function addResponseRoute(draft) {
  return addRoute(draft, { branchAt: defaultStepCount(draft.mode) - 1 })
}

export function addIncomingBranch(draft, { myReceive = false } = {}) {
  const branchAt = draft.mode === 'receive' ? (myReceive ? 1 : 2) : 1
  return addRoute(draft, { branchAt })
}

export function removeRouteAt(draft, routeIndex) {
  const tails = routeTails(draft)
  if (!draft.steps[0] || tails.length < 2 || routeIndex < 0 || routeIndex >= tails.length) return draft
  if (routeIndex === draft.routeIndex) return removeRoute(draft)
  const next = draft.routeIndex > routeIndex ? draft.routeIndex - 1 : draft.routeIndex
  return removeTail(draft, tails, routeIndex, next, draft.active, { preservePending: true })
}

export function reorderRouteInGroup(draft, routeIndex, direction, options) {
  const tails = routeTails(draft)
  if (!draft.steps[0] || tails.length < 2 || !['up', 'down'].includes(direction)) return draft
  const routes = tails.map(tail => [draft.steps[0], ...tail])
  const swap = findReorderSwap(draft, routes, routeIndex, direction, options)
  if (!swap) return draft

  const { fromSlot, toSlot } = swap
  const nextTails = [...tails]
  ;[nextTails[fromSlot], nextTails[toSlot]] = [nextTails[toSlot], nextTails[fromSlot]]

  let nextRouteIndex = draft.routeIndex
  if (draft.routeIndex === fromSlot) nextRouteIndex = toSlot
  else if (draft.routeIndex === toSlot) nextRouteIndex = fromSlot

  let nextBranchPlan = draft.branchPlan
  if (nextBranchPlan) {
    if (nextBranchPlan.route === fromSlot) nextBranchPlan = { ...nextBranchPlan, route: toSlot }
    else if (nextBranchPlan.route === toSlot) nextBranchPlan = { ...nextBranchPlan, route: fromSlot }
  }

  const next = selectTail({ ...draft, branchPlan: nextBranchPlan }, nextTails, nextRouteIndex, draft.active)
  return { ...next, pendingStep: draft.pendingStep }
}

function removeTail(draft, tails, removed, next, active, { preservePending = false } = {}) {
  const branchPlan = draft.branchPlan
  tails.splice(removed, 1)
  const plan = !branchPlan || branchPlan.route === removed ? null :
    { ...branchPlan, route: branchPlan.route - Number(branchPlan.route > removed) }
  const result = selectTail({ ...draft, branchPlan: plan }, tails, next, active)
  return preservePending ? { ...result, pendingStep: draft.pendingStep } : result
}

// Identify each route by the first shot that distinguishes it from its closest peer.
export function distinguishingShotIndex(tails, index) {
  const tail = tails[index]
  let offset = 0
  tails.forEach((other, i) => {
    if (i === index) return
    let shared = 0
    while (shared < tail.length && shared < other.length && sameShot(tail[shared], other[shared])) shared++
    offset = Math.max(offset, shared)
  })
  return Math.min(offset, tail.length - 1)
}

// Routes can share all earlier shots while keeping independent final shots.
export function finalShotRoutes(draft, index = draft.active) {
  if (index < defaultStepCount(draft.mode) - 1 || index !== boardCount(draft) - 1) return []
  const prefix = draft.steps.slice(1, index)
  if (prefix.length !== index - 1) return []
  return routeTails(draft).flatMap((tail, route) =>
    tail.length === index && prefix.every((shot, i) => sameShot(shot, tail[i]))
      ? [{ route, shot: tail.at(-1) }] : [])
}

export function previewFinalShot(draft, option, preferredRoute = draft.routeIndex) {
  const index = draft.active
  const routes = finalShotRoutes(draft, index)
  const existing = routes.find(({ route, shot }) => route === preferredRoute && sameStrokeFace(shot, option))
    ?? routes.find(({ shot }) => sameStrokeFace(shot, option))
  if (existing) {
    const next = selectTail(draft, routeTails(draft), existing.route, index)
    return own(option, 'label') ? chooseStroke(next, index, { ...existing.shot, ...option }) : next
  }
  if (draft.steps[index] && routeTails(draft).length >= MAX_SERVE_ROUTES && getStatus(draft).invalidIndex !== index)
    throw new TypeError(`每个套路最多保存 ${MAX_SERVE_ROUTES} 条线路。`)
  return chooseStroke({ ...draft, steps: draft.steps.slice(0, index),
    pendingStep: index >= defaultStepCount(draft.mode) }, index, option)
}

// A bad last shot would keep blocking the whole routine after a valid
// alternative was appended. Offer to replace that one shot on confirmation.
// Nothing is removed by previewing it or by reading a saved routine.
export function planFinalShot(draft, option, status = getStatus(draft)) {
  const trial = previewFinalShot(draft, option)
  const repairing = status.invalidIndex === draft.active && draft.active > 0 && trial.routeIndex === draft.routeIndex
  const replacing = repairing || finalShotRoutes(draft).some(item => sameStrokeFace(item.shot, option))
  return { base: draft, trial, repairing, replacing }
}

export function addFinalShot(draft, trial) {
  const tails = routeTails(draft)
  const tail = trial.steps.slice(1)
  if (!draft.steps[draft.active]) {
    tails[draft.routeIndex] = tail
    return selectTail({ ...draft, branchPlan: draft.branchPlan?.route === draft.routeIndex ? null : draft.branchPlan },
      tails, draft.routeIndex, draft.active)
  }
  return selectTail(draft, [...tails, tail], tails.length, draft.active)
}

export function cancelFinalShot(draft, route) {
  const tails = routeTails(draft)
  if (!finalShotRoutes(draft).some(item => item.route === route)) return draft
  if (tails.length === 1) return {
    ...draft, steps: draft.steps.slice(0, draft.active), pendingStep: draft.active >= defaultStepCount(draft.mode),
  }
  const peers = finalShotRoutes(draft).filter(item => item.route !== route)
  const keep = draft.routeIndex !== route ? draft.routeIndex :
    peers.find(item => item.route > route)?.route ?? peers.at(-1)?.route ?? (route ? route - 1 : route + 1)
  const next = keep > route ? keep - 1 : keep
  return removeTail(draft, tails, route, next, Math.min(draft.active, tails[keep].length), {
    preservePending: route !== draft.routeIndex,
  })
}

export function removeRoute(draft) {
  const tails = routeTails(draft)
  if (!draft.steps[0] || tails.length < 2) return draft
  const keep = draft.routeIndex === tails.length - 1 ? draft.routeIndex - 1 : draft.routeIndex + 1
  const active = tails[keep].length + 1 < routeMinimum(draft, keep) ? tails[keep].length + 1 : -1
  return removeTail(draft, tails, draft.routeIndex, Math.min(draft.routeIndex, tails.length - 2), active)
}

export function checkRoutes(draft, current = getStatus(draft)) {
  return routeTails(draft).map((tail, index) => index === draft.routeIndex ? current :
    getStatus({ ...draft, active: -1, routeIndex: index, pendingStep: false, steps: draft.steps[0] ? [draft.steps[0], ...tail] : [] }))
}

export function buildRoutineSteps(draft) {
  const steps = buildSteps(draft)
  if (!steps.length || !draft.otherRoutes.length) return steps
  const [primary, ...alternatives] = routeTails(draft)
  return [{ ...steps[0], alternatives }, ...primary]
}

export function hasUnsavedWork(draft) {
  const saved = draft.saved
  if (!saved) return Boolean(draft.setup.family || draft.steps.length)
  if (draft.pendingStep || draft.pendingRoutes || draft.branchPlan ||
    draft.myHand !== (saved.myHand ?? 'right') || draft.hand !== saved.hand) return true
  const current = validateSteps(draft.mode, buildRoutineSteps(draft))
  return !current || JSON.stringify(current) !== JSON.stringify(validateSteps(saved.mode, saved.steps))
}

export function toRoutinePayload(draft, form) {
  if (!getStatus(draft).complete) throw new TypeError(draft.otherRoutes.length ? '请先选完每条线路。' : '请先选完有效的整条线路。')
  if (draft.otherRoutes.length && checkRoutes(draft).some(route => !route.complete)) throw new TypeError('请先选完每条线路。')
  const steps = validateSteps(draft.mode, buildRoutineSteps(draft))
  if (!steps) throw new TypeError('线路包含无效的技术、旋转或落点。')
  const title = String(form.title ?? '').trim()
  const note = String(form.note ?? '').trim()
  const category = String(form.category ?? '').trim()
  if (!title || title.length > MAX_ROUTINE_TITLE_LENGTH || note.length > 1000 || category.length > MAX_CATEGORY_LENGTH || !['practice', 'using'].includes(form.status)) {
    throw new TypeError('请检查套路名称、分类、状态和笔记。')
  }
  return { mode: draft.mode, myHand: draft.myHand, hand: draft.hand, steps, title, note, category, status: form.status }
}

export function fromRoutine(item, routeIndex = 0) {
  if (!TRACKS[item?.mode]) throw new TypeError('无法识别这条套路的模式。')
  const steps = validateSteps(item.mode, item.steps)
  if (!steps) throw new TypeError('这条套路的线路不完整或格式无效。')
  const [[serve, ...primary], ...alternatives] = routineRoutes(steps)
  const draft = {
    ...createDraft(item.mode, item.myHand ?? 'right', item.hand, steps[0].rubbers),
    setup: serve, steps: [serve, ...primary], otherRoutes: alternatives.map(route => route.slice(1)),
    active: -1, saved: item,
  }
  return switchRoute(draft, routeIndex)
}

export function applySteps(draft, rawSteps) {
  const steps = validateSteps(draft.mode, rawSteps)
  if (!steps) throw new TypeError('无法应用这条线路。')
  return { ...draft, rubbers: steps[0].rubbers ?? draft.rubbers, setup: steps[0], steps, active: 0, saved: null, pendingStep: false,
    routeIndex: 0, otherRoutes: [], pendingRoutes: null, branchPlan: null }
}

export function getIdeas(draft, records = [], preferences = [], preferredTech) {
  return findIdeas(draft.mode, draft, buildSteps(draft)[0], records, preferences, preferredTech)
}

// Re-export the stable catalog and descriptions so the UI uses upstream identifiers.
export { PACES, SERVES, STRENGTHS, STROKES }
