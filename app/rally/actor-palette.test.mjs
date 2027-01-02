import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { MAX_ROUTINE_STEPS, serveShot } from '../../lib/table-tennis/catalog.mjs'
import { buildRoutineCard } from '../../lib/table-tennis/routine-card.mjs'
import { ACTOR_PALETTE, numberBadgeStyle, resolveActorPalette, resolveBadgeActor, resolveShotActor } from './actor-palette.mjs'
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

test('NumberBadge 按双方配色与形状支持 1–8 板（含 5–8 续板），且已移除废弃的 app/court.jsx', () => {
  assert.equal(fs.existsSync(new URL('../court.jsx', import.meta.url)), false, 'deprecated app/court.jsx must be removed')
  const controlsSource = fs.readFileSync(new URL('../routine-controls.jsx', import.meta.url), 'utf8')
  assert.ok(!controlsSource.includes('./court'), 'routine-controls.jsx must not import ./court')
  assert.ok(controlsSource.includes('export function NumberBadge'), 'NumberBadge should be exported from routine-controls.jsx')

  for (const mode of ['serve', 'receive']) {
    for (let index = 0; index < MAX_ROUTINE_STEPS; index++) {
      const actor = resolveBadgeActor(index, undefined, mode)
      const expectedActor = (index % 2 === 0) === (mode === 'serve') ? 'me' : 'opponent'
      assert.equal(actor, expectedActor, `board ${index + 1} (${mode}) actor mismatch`)
      const style = numberBadgeStyle(actor)
      const palette = ACTOR_PALETTE[expectedActor]
      assert.equal(style.background, palette.uiSoft, `board ${index + 1} (${mode}) background must be defined`)
      assert.equal(style.color, palette.uiAccent, `board ${index + 1} (${mode}) color must be defined`)
      assert.equal(style.borderRadius, expectedActor === 'opponent' ? '6px' : '50%')
      assert.ok(style.border.includes(palette.uiBorder))
    }
  }
})

test('分享 PNG 中路深球高亮时，落区文字留在区内并避开编号和估率', async () => {
  const { laneLabelY } = await import('../routine-card-canvas.mjs')
  for (const x of [58, 662]) {
    const pins = [{ dx: x < 100 ? 80 : 640, dy: 346 }]
    const rates = new Map([[1, { x, y: 310 }]])
    assert.equal(laneLabelY(x, 346, 117, true, [], new Map()), 336)
    const y = laneLabelY(x, 346, 117, true, pins, rates)
    assert.ok(y > 346 + 27 && y < 346 + 50)
    assert.equal(pins[0].dy, 346)
  }
})
