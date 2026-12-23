import { shotActor } from '../../lib/table-tennis/catalog.mjs'

/**
 * Dual-player visual encoding selected after side-by-side rendering on #23483e table felt:
 * - Me (我方): Warm Amber Gold + Circle badge (harmonizes with existing LemonLab gold focus)
 * - Opponent (对手): Cool Sky Ice Blue + Rounded-square badge (Okabe-Ito colorblind-safe pair)
 */
export const ACTOR_PALETTE = {
  me: {
    actor: 'me',
    label: '我方',
    shape: 'circle',
    courtLine: '#f6c86e',
    courtActive: '#ffe28a',
    courtInk: '#1c241f',
    uiAccent: '#a86e08',
    uiSoft: '#fdf6e3',
    uiBorder: '#e2c57e',
  },
  opponent: {
    actor: 'opponent',
    label: '对手',
    shape: 'square',
    courtLine: '#7cc8f8',
    courtActive: '#b3e2ff',
    courtInk: '#0e2233',
    uiAccent: '#1a6da6',
    uiSoft: '#eaf5fd',
    uiBorder: '#9ecff2',
  },
}

/**
 * Determine the actual hitting player ("me" | "opponent") for a shot.
 * Uses explicit `shot.actor` or `shotActor(mode, index)` (serve: 0,2,4=me; receive: 1,3,5=me),
 * never assuming odd/even = me or inferring blindly from landing half when mode is known.
 */
export function resolveShotActor(shot, index, mode) {
  if (shot?.actor === 'me' || shot?.actor === 'opponent') return shot.actor
  if (mode === 'serve' || mode === 'receive') return shotActor(mode, index)
  return shot?.receiver === 'opponent' ? 'me' : 'opponent'
}

export function resolveActorPalette(actor) {
  return actor === 'opponent' ? ACTOR_PALETTE.opponent : ACTOR_PALETTE.me
}

export function resolveBadgeActor(index, actor, mode) {
  if (actor === 'me' || actor === 'opponent') return actor
  if (mode === 'serve' || mode === 'receive') return shotActor(mode, index)
  return shotActor('serve', Number.isInteger(index) && index >= 0 ? index : 0)
}

export function numberBadgeStyle(actor = 'me') {
  const palette = resolveActorPalette(actor)
  return {
    background: palette.uiSoft,
    color: palette.uiAccent,
    border: `1px solid ${palette.uiBorder}`,
    borderRadius: palette.shape === 'square' ? '6px' : '50%',
  }
}
