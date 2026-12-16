import test from 'node:test'
import assert from 'node:assert/strict'
import { importRoutine } from '../../lib/table-tennis/sharing.mjs'
import { createDraft, updateServe, chooseStroke, getSuggestions, stepCount, appendStep, buildSteps, addRoute, fromRoutine } from './rally-domain.mjs'
import { simulatorLink, isViewerReply, viewerMessage, viewerOrigin, viewerUrl } from './simulator-link.mjs'

function line(mode, hand) {
  let d = updateServe(createDraft(mode, 'right', hand), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  for (let i = 1; i < stepCount(mode); i++) d = chooseStroke(d, i, getSuggestions(d, i)[0])
  return d
}

function read(d) {
  const url = new URL(simulatorLink(d))
  assert.equal(url.origin + url.pathname, 'https://pinggo.willer.tech/tts/lab/')
  assert.equal(url.search, '')
  assert.ok(url.hash.startsWith('#routine='))
  return importRoutine(decodeURIComponent(url.hash.slice(9)))
}

test('一三板与二四板按原协议传递，兼容异手与续板', () => {
  for (const mode of ['serve', 'receive']) {
    let d = line(mode, 'left')
    assert.equal(read(d).hand, 'left')
    assert.equal(read(d).mode, mode)
    assert.deepEqual(read(d).steps, buildSteps(d))
    d = appendStep(d)
    d = chooseStroke(d, d.active, getSuggestions(d)[0])
    assert.deepEqual(read(d).steps, buildSteps(d))
  }
})

test('只分享当前线路，排除个人叫法、笔记和库信息', () => {
  let d = addRoute(line('serve', 'right'))
  for (let i = 1; i < 3; i++) d = chooseStroke(d, i, getSuggestions(d, i).at(-1))
  const expected = buildSteps(d)
  d = { ...d, saved: { title: 'private', note: 'private', id: 'private' },
    steps: d.steps.map((s, i) => i ? { ...s, label: 'private' } : s) }
  assert.deepEqual(read(d).steps, expected)
  assert.ok(!simulatorLink(d).includes('private'))
})

test('嵌入地址不含线路，消息同时限定来源、窗口和协议', () => {
  assert.equal(viewerUrl, 'https://pinggo.willer.tech/tts/lab/?embed=1')
  const source = {}
  const ready = { source, origin: viewerOrigin, data: viewerMessage('READY') }
  assert.ok(isViewerReply(ready, source))
  assert.ok(!isViewerReply(ready, {}))
  assert.ok(!isViewerReply({ ...ready, origin: 'https://example.org' }, source))
  assert.ok(!isViewerReply({ ...ready, data: { type: 'READY' } }, source))
  assert.ok(!isViewerReply({ ...ready, data: viewerMessage('LOAD_ROUTINE') }, source))
})

test('笔记本回放只发送选中线路，保留精确落点且不带实战记录', () => {
  const steps = buildSteps(line('serve', 'right'))
  const other = steps.slice(1).map(s => ({ ...s }))
  other[0].point = { lateral: -.5, depth: .84 }
  other[0].zone = 'bh-long'
  const item = {
    mode: 'serve', myHand: 'right', hand: 'right', status: 'practice',
    steps: [{ ...steps[0], alternatives: [other] }, ...steps.slice(1)],
    title: 'private', note: 'private', reviews: [{ summary: 'private' }],
  }
  const before = structuredClone(item)
  const draft = fromRoutine(item, 1)
  assert.deepEqual(read(fromRoutine(item, 0)).steps, steps)
  assert.deepEqual(read(draft).steps, [steps[0], ...other])
  assert.ok(!simulatorLink(draft).includes('private'))
  assert.deepEqual(item, before)
})
