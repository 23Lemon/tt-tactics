import test from 'node:test'
import assert from 'node:assert/strict'
import { serveShot } from '../../lib/table-tennis/catalog.mjs'
import { buildRoutineCard } from '../../lib/table-tennis/routine-card.mjs'
import { ACTOR_PALETTE, resolveActorPalette, resolveShotActor } from './actor-palette.mjs'
import { layoutCardPins } from '../routine-card-canvas.mjs'

test('击球方按发球/接发模式准确判定，而非固定奇偶板或仅看落点半台', () => {
  // Serve mode: boards 1, 3, 5 -> me; boards 2, 4, 6 -> opponent
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map(i => resolveShotActor({ receiver: 'me' }, i, 'serve')),
    ['me', 'opponent', 'me', 'opponent', 'me', 'opponent'],
  )
  // Receive mode: boards 1, 3, 5 -> opponent; boards 2, 4, 6 -> me
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map(i => resolveShotActor({ receiver: 'opponent' }, i, 'receive')),
    ['opponent', 'me', 'opponent', 'me', 'opponent', 'me'],
  )
  // Explicit shot.actor takes precedence
  assert.equal(resolveShotActor({ actor: 'opponent', receiver: 'opponent' }, 0, 'serve'), 'opponent')
  assert.equal(resolveShotActor({ actor: 'me', receiver: 'me' }, 0, 'receive'), 'me')
})

test('双方配色与非颜色形状编码保持独立且可区分', () => {
  const me = resolveActorPalette('me')
  const opp = resolveActorPalette('opponent')
  assert.equal(me, ACTOR_PALETTE.me)
  assert.equal(opp, ACTOR_PALETTE.opponent)
  assert.notEqual(me.courtLine, opp.courtLine)
  assert.notEqual(me.courtActive, opp.courtActive)
  assert.notEqual(me.uiAccent, opp.uiAccent)
  assert.equal(me.shape, 'circle')
  assert.equal(opp.shape, 'square')
})

test('buildRoutineCard 在我发球与我接发模式下输出正确的 actor 序列', () => {
  const serveItem = {
    mode: 'serve',
    myHand: 'right',
    hand: 'right',
    title: '发球测试',
    steps: [
      serveShot('hook', 'sideUnder', 'fh-short'),
      { tech: 'fhTouch', zone: 'fh-short' },
      { tech: 'bhPush', zone: 'bh-long' },
    ],
  }
  const serveCard = buildRoutineCard(serveItem, 0)
  assert.deepEqual(serveCard.rows.map(r => r.actor), ['me', 'opponent', 'me'])

  const receiveItem = {
    mode: 'receive',
    myHand: 'right',
    hand: 'right',
    title: '接发测试',
    steps: [
      serveShot('pendulum', 'sideUnder', 'fh-short'),
      { tech: 'fhTouch', zone: 'fh-short' },
      { tech: 'fhFlip', zone: 'bh-long' },
      { tech: 'bhBlock', zone: 'mid-long' },
    ],
  }
  const receiveCard = buildRoutineCard(receiveItem, 0)
  assert.deepEqual(receiveCard.rows.map(r => r.actor), ['opponent', 'me', 'opponent', 'me'])
})

test('静态卡片编号布局避让重合落点并将靠边编号收敛在球台边界内', () => {
  const bounds = { left: 36, right: 684, top: 160, bottom: 520 }
  const pins = [
    { shotIndex: 0, actor: 'me', x: 40, y: 164, selected: false },
    { shotIndex: 2, actor: 'me', x: 300, y: 300, selected: true },
    { shotIndex: 4, actor: 'me', x: 302, y: 301, selected: false },
  ]
  const laid = layoutCardPins(pins, bounds)
  // Edge-hugging pin #1 clamped inward by pad (15px)
  assert.ok(laid[0].dx >= bounds.left + 15)
  assert.ok(laid[0].dy >= bounds.top + 15)
  // Overlapping pins #3 and #5 separated by >= 26px, while selected pin #3 stays closer to original landing
  const dist = Math.hypot(laid[2].dx - laid[1].dx, laid[2].dy - laid[1].dy)
  assert.ok(dist >= 26, `expected pins separated by >=26px, got ${dist}`)
  const shiftSelected = Math.hypot(laid[1].dx - 300, laid[1].dy - 300)
  const shiftOther = Math.hypot(laid[2].dx - 302, laid[2].dy - 301)
  assert.ok(shiftSelected < shiftOther, 'selected pin should stay closer to its exact landing point')
})
