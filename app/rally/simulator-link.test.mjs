import fs from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { importRoutine } from '../../lib/table-tennis/sharing.mjs'
import { createDraft, updateServe, chooseStroke, getSuggestions, stepCount, appendStep, buildSteps, addRoute, fromRoutine, goTo, switchRoute } from './rally-domain.mjs'
import { simulatorLink, simulatorPayload, simulatorLineKey, trySimulatorExport, activeReplaySession, replayCanToggleExpand, isViewerReply, viewerMessage, viewerOrigin, viewerUrl } from './simulator-link.mjs'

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

test('切换线路或套路立即回到 2D 且不先发后重置，同线路逐板定位保持 3D', () => {
  let multi = addRoute(line('serve', 'right'))
  for (let i = 1; i < 3; i++) multi = chooseStroke(multi, i, getSuggestions(multi, i).at(-1))
  const route0 = switchRoute(multi, 0)
  const route1 = switchRoute(multi, 1)

  const key0 = simulatorLineKey(route0, 'serve:0')
  const key0Board1 = simulatorLineKey(goTo(route0, 0), 'serve:0')
  const key0Board3 = simulatorLineKey(goTo(route0, 2), 'serve:0')
  const key1 = simulatorLineKey(route1, 'serve:0')
  assert.equal(key0Board1, key0)
  assert.equal(key0Board3, key0)
  assert.notEqual(key1, key0)

  const active = { key: key0, payload: simulatorPayload(route0), link: simulatorLink(route0) }
  assert.equal(activeReplaySession(active, key0Board1), active)
  assert.equal(activeReplaySession(active, key1), null)

  const sameStepsA = { ...route0, saved: { id: 'routine-a' } }
  const sameStepsB = { ...route0, saved: { id: 'routine-b' } }
  const keyA = simulatorLineKey(sameStepsA, 'routine-a:0')
  const keyB = simulatorLineKey(sameStepsB, 'routine-b:0')
  assert.notEqual(keyA, keyB)
  assert.equal(activeReplaySession({ key: keyA, payload: 'a', link: 'a' }, keyB), null)

  const notebookSource = fs.readFileSync(new URL('./notebook-detail.jsx', import.meta.url), 'utf8')
  const workbenchSource = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  const courtSource = fs.readFileSync(new URL('./simulator-court.jsx', import.meta.url), 'utf8')
  assert.ok(notebookSource.includes('<SimulatorCourt key={`${item.id}:${route}`} draft={draft} resetKey={`${item.id}:${route}`} replayRef={replayRef}>'))
  assert.ok(workbenchSource.includes("<SimulatorCourt key={`${mode}:${draft.saved?.id ?? ''}:${draft.routeIndex}:${replayReset}`} draft={draft} resetKey={`${mode}:${replayReset}`} replayRef={replayRef}>{court}</SimulatorCourt>"))
  assert.ok(workbenchSource.includes('setReplayReset(n => n + 1)'))
  assert.ok(courtSource.includes('activeReplaySession(replaySession, sessionKey)'))
})

test('3D 报错、超时或重试期间放大态始终可收起与返回 2D', () => {
  assert.equal(replayCanToggleExpand('loading', false), false)
  assert.equal(replayCanToggleExpand('failed', false), false)
  assert.equal(replayCanToggleExpand('ready', false), true)
  assert.equal(replayCanToggleExpand('ready', true), true)
  assert.equal(replayCanToggleExpand('failed', true), true)
  assert.equal(replayCanToggleExpand('loading', true), true)

  const courtSource = fs.readFileSync(new URL('./simulator-court.jsx', import.meta.url), 'utf8')
  assert.ok(courtSource.includes('disabled={!canToggleExpand}'))
  assert.ok(courtSource.includes('onClick={exitTo2D}>返回 2D</button>'))
  assert.ok(courtSource.includes('onClick={() => setExpanded(false)}>退出放大</button>'))
  assert.ok(courtSource.includes('onExit={closeReplay}'))
})

test('默认 2D 不依赖导出校验，导出抛错时安全兜底且不破坏有效分享', () => {
  const valid = line('serve', 'right')
  const ok = trySimulatorExport(valid)
  assert.equal(ok.ok, true)
  assert.equal(ok.error, null)
  assert.equal(ok.payload, simulatorPayload(valid))
  assert.equal(ok.link, simulatorLink(valid))
  assert.deepEqual(importRoutine(ok.payload).steps, buildSteps(valid))

  const incomplete = updateServe(createDraft('serve'), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  const invalidStroke = { ...valid, steps: [...valid.steps.slice(0, 2), { tech: 'invalidStroke', zone: 'bh-long' }] }
  for (const broken of [incomplete, invalidStroke, null]) {
    assert.equal(typeof simulatorLineKey(broken, 'serve:0'), 'string')
    const res = trySimulatorExport(broken)
    assert.equal(res.ok, false)
    assert.equal(res.payload, null)
    assert.equal(res.link, null)
    assert.ok(typeof res.error === 'string' && res.error.length > 0)
  }

  const courtSource = fs.readFileSync(new URL('./simulator-court.jsx', import.meta.url), 'utf8')
  assert.ok(!courtSource.includes('simulatorPayload('))
  assert.ok(!courtSource.includes('simulatorLink('))
  assert.ok(courtSource.includes('trySimulatorExport(draft)'))
})
