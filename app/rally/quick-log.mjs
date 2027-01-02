import { STROKES, shotActor, shotName } from '../../lib/table-tennis/catalog.mjs'
import { readReviewEntry, validateRoundReview } from '../../lib/table-tennis/round-review.mjs'

export const QUICK_RATING_LABELS = {
  高: '稳',
  中: '一般',
  低: '不稳',
  常见: '常见',
  偶尔: '偶尔',
}

export function resolveQuickLogTargets(item, draft) {
  const steps = draft?.steps ?? item?.steps ?? []
  const targets = steps.slice(1).map((step, offset) => {
    const board = offset + 2
    const kind = shotActor(item.mode, offset + 1) === 'opponent' ? 'receive' : 'response'
    // Only the plan knows about twiddling and aliases. A qualitative
    // observation still identifies a technique and zone, not a blade face.
    return { board, kind, tech: step.tech, zone: step.zone, planName: shotName(step) }
  })
  const lastMe = targets.findLastIndex((t) => t.kind === 'response')
  return {
    targets,
    defaultIndex: lastMe >= 0 ? lastMe : 0,
  }
}

export function isQuickLogDirty({ note = '', rating = '' }) {
  return Boolean(String(note).trim() || rating)
}

export function canSubmitQuickLog({ note = '', rating = '', target = null }) {
  return Boolean(String(note).trim() || (rating && target))
}

/**
 * Build a validated quick-log round payload covering all three valid modes:
 * 1) One-line summary only -> entries: [] (NEVER attaches prefilled target!)
 * 2) Qualitative feeling only -> entries: [entry] with rating (NEVER count/attempts/board/rally!)
 * 3) Both summary and feeling -> ONE atomic round with both entries: [entry] and summary!
 */
export function buildQuickLogPayload({ id, recordedAt, note = '', rating = '', target = null, customTech = '' }) {
  const summary = String(note).trim()
  const hasRating = Boolean(rating && target)
  if (!summary && !hasRating) return null

  let entry = null
  if (hasRating) {
    entry = readReviewEntry({
      kind: target.kind,
      tech: customTech || target.tech,
      zone: target.zone,
      rating,
    })
    if (!entry) return null
  }

  const raw = {
    id,
    recordedAt,
    entries: entry ? [entry] : [],
    ...(summary ? { summary } : {}),
  }
  const validated = validateRoundReview(raw)
  if (!validated) return null
  return { round: validated, entry, summary }
}

export function describeQuickLogAction({ note = '', rating = '', busy = false }) {
  if (busy) return '正在保存…'
  const hasNote = Boolean(String(note).trim())
  const ratingText = rating ? (QUICK_RATING_LABELS[rating] ?? rating) : ''
  if (hasNote && ratingText) return `一起保存 · ${ratingText} + 一句话`
  if (ratingText) return `保存快记 · ${ratingText}`
  if (hasNote) return '保存这句话'
  return '保存快记'
}

export function describeQuickLogFeedback({ entry, summary }) {
  if (entry && summary) {
    return `已快记：${STROKES[entry.tech].name} · ${QUICK_RATING_LABELS[entry.rating] ?? entry.rating}，并记下这句话。`
  }
  if (entry) {
    return `已快记：${STROKES[entry.tech].name} · ${QUICK_RATING_LABELS[entry.rating] ?? entry.rating}`
  }
  return '已记下这句话。'
}
