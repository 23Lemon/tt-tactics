import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  NUDGE_DIRECTIONS,
  formatNudgeCoordinates,
  routeDifference,
  stepNudgeTarget,
} from './editor-coordinates.mjs'
import {
  chooseStroke,
  createDraft,
  getLandingView,
  getSuggestions,
  moveLanding,
  updateServe,
} from './rally-domain.mjs'

test('微调坐标显示换算：右半台 u 与左半台 1-u 为距球网，屏幕下边线 1-v，覆盖原图例与边界', () => {
  // User's concrete example: original right-half u=30%, top v=44% => 距球网 30%, 距下边线 56%
  const sample = formatNudgeCoordinates({ receiver: 'opponent', u: 0.30, v: 0.44 })
  assert.deepEqual(sample, {
    fromNet: 30,
    fromBottom: 56,
    netLabel: '距球网 30%',
    bottomLabel: '距下边线 56%',
  })

  // Left half (receiver='me'): u=0.70 is 30% away from net (net is at u=1, endline at u=0)
  const mirrored = formatNudgeCoordinates({ receiver: 'me', u: 0.70, v: 0.44 })
  assert.deepEqual(mirrored, {
    fromNet: 30,
    fromBottom: 56,
    netLabel: '距球网 30%',
    bottomLabel: '距下边线 56%',
  })

  // Boundary values on right half (opponent): u=0 net, u=1 endline; v=1 bottom, v=0 top
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: 0, v: 1 }).netLabel, '距球网 0%')
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: 0, v: 1 }).bottomLabel, '距下边线 0%')
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: 1, v: 0 }).netLabel, '距球网 100%')
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: 1, v: 0 }).bottomLabel, '距下边线 100%')

  // Boundary values on left half (me): u=1 net, u=0 endline; v=1 bottom, v=0 top
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: 1, v: 1 }).netLabel, '距球网 0%')
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: 1, v: 1 }).bottomLabel, '距下边线 0%')
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: 0, v: 0 }).netLabel, '距球网 100%')
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: 0, v: 0 }).bottomLabel, '距下边线 100%')

  // Clamping & invalid inputs
  assert.equal(formatNudgeCoordinates(null), null)
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: null, v: 0.5 }), null)
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: -0.2, v: 1.4 }).fromNet, 0)
  assert.equal(formatNudgeCoordinates({ receiver: 'opponent', u: -0.2, v: 1.4 }).fromBottom, 0)
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: -0.2, v: -0.3 }).fromNet, 100)
  assert.equal(formatNudgeCoordinates({ receiver: 'me', u: -0.2, v: -0.3 }).fromBottom, 100)
})

test('微调方向键始终朝屏幕方向且换手不影响坐标换算（覆盖四组双手别与左右半台）', () => {
  const dirByKey = Object.fromEntries(NUDGE_DIRECTIONS.map(d => [d.key, d]))

  for (const [myHand, oppHand] of [['right', 'right'], ['right', 'left'], ['left', 'right'], ['left', 'left']]) {
    // 1. Right half-table (opponent receives my serve)
    let serveDraft = updateServe(createDraft('serve', myHand, oppHand), {
      family: 'hook',
      spin: 'sideUnder',
      zone: 'fh-short',
    })
    serveDraft = moveLanding(serveDraft, 0, 0.30, 0.44)
    const rightView = getLandingView(serveDraft, 0)
    assert.equal(rightView.receiver, 'opponent')
    const rightCoords = formatNudgeCoordinates(rightView)
    assert.equal(rightCoords.fromNet, 30, `${myHand}/${oppHand} right half net %`)
    assert.equal(rightCoords.fromBottom, 56, `${myHand}/${oppHand} right half bottom %`)

    // Press Right (+dx) on right half: moves away from net -> fromNet increases (+1%), bottom unchanged
    const rightAfterRight = stepNudgeTarget(rightView, dirByKey.right.dx, dirByKey.right.dy)
    const rightMoved = moveLanding(serveDraft, 0, rightAfterRight.u, rightAfterRight.v)
    assert.equal(formatNudgeCoordinates(getLandingView(rightMoved, 0)).fromNet, 31)
    assert.equal(formatNudgeCoordinates(getLandingView(rightMoved, 0)).fromBottom, 56)

    // Press Up (-dy) on right half: moves toward top edge -> fromBottom increases (+1%), net unchanged
    const rightAfterUp = stepNudgeTarget(rightView, dirByKey.up.dx, dirByKey.up.dy)
    const rightMovedUp = moveLanding(serveDraft, 0, rightAfterUp.u, rightAfterUp.v)
    assert.equal(formatNudgeCoordinates(getLandingView(rightMovedUp, 0)).fromNet, 30)
    assert.equal(formatNudgeCoordinates(getLandingView(rightMovedUp, 0)).fromBottom, 57)

    // 2. Left half-table (me receives opponent's 2nd board return)
    const opts = getSuggestions(serveDraft, 1)
    assert.ok(opts.length > 0)
    let recvBoard = chooseStroke(serveDraft, 1, opts[0])
    recvBoard = moveLanding(recvBoard, 1, 0.30, 0.44)
    const leftView = getLandingView(recvBoard, 1)
    assert.equal(leftView.receiver, 'me')
    const leftCoords = formatNudgeCoordinates(leftView)
    assert.equal(leftCoords.fromNet, 70, `${myHand}/${oppHand} left half net % (1 - 0.30)`)
    assert.equal(leftCoords.fromBottom, 56, `${myHand}/${oppHand} left half bottom % (1 - 0.44)`)

    // Press Right (+dx) on left half: moves toward net -> fromNet decreases (-1%)
    const leftAfterRight = stepNudgeTarget(leftView, dirByKey.right.dx, dirByKey.right.dy)
    const leftMovedRight = moveLanding(recvBoard, 1, leftAfterRight.u, leftAfterRight.v)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedRight, 1)).fromNet, 69)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedRight, 1)).fromBottom, 56)

    // Press Left (-dx) on left half: moves toward endline -> fromNet increases (+1%)
    const leftAfterLeft = stepNudgeTarget(leftView, dirByKey.left.dx, dirByKey.left.dy)
    const leftMovedLeft = moveLanding(recvBoard, 1, leftAfterLeft.u, leftAfterLeft.v)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedLeft, 1)).fromNet, 71)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedLeft, 1)).fromBottom, 56)

    // Press Down (+dy) on left half: moves toward bottom edge -> fromBottom decreases (-1%)
    const leftAfterDown = stepNudgeTarget(leftView, dirByKey.down.dx, dirByKey.down.dy)
    const leftMovedDown = moveLanding(recvBoard, 1, leftAfterDown.u, leftAfterDown.v)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedDown, 1)).fromNet, 70)
    assert.equal(formatNudgeCoordinates(getLandingView(leftMovedDown, 1)).fromBottom, 55)
  }
})

test('routeDifference 精确识别板数、技术、拍面、落点与触球时刻差异', () => {
  const base = [
    { tech: 'fhPushControl', zone: 'bh-long', point: { lateral: -0.5, depth: 0.8 } },
    { tech: 'bhRushUnder', zone: 'mid-long' },
  ]
  assert.equal(routeDifference(base, structuredClone(base)), null)
  assert.deepEqual(
    routeDifference(base, [base[0], { tech: 'bhHighUnder', zone: 'bh-long' }]),
    { index: 2, what: '技术' },
  )
  assert.deepEqual(
    routeDifference(base, [...base, { tech: 'bhBlock', zone: 'bh-long' }]),
    { index: 3, what: '板数' },
  )
  assert.deepEqual(
    routeDifference(base, [{ ...base[0], face: 'bh' }, base[1]]),
    { index: 1, what: '拍面' },
  )
  assert.deepEqual(
    routeDifference(base, [{ ...base[0], point: { lateral: -0.4, depth: 0.8 } }, base[1]]),
    { index: 1, what: '落点设置' },
  )
  assert.deepEqual(
    routeDifference(base, [{ ...base[0], contactTime: 0.14 }, base[1]]),
    { index: 1, what: '触球时刻' },
  )
})

test('正式「自己编」遵循三项定稿要求且清除研究开关与夹具，严格隔离套路库', () => {
  const read = rel => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
  const workbench = read('./rally-workbench.jsx')
  const editorCss = read('./rally-editor.css')
  const chrome = read('./editor-chrome.jsx')
  const board = read('./editor-board.jsx')
  const compare = read('./editor-compare.jsx')
  const manager = read('./routine-manager.jsx')
  const pagesMain = read('../../pages/main.jsx')
  const webCss = read('../../web/src/web-app.css')

  // 1. Landing overrides: frameless starting-court, no featured examples section on landing, tutorial stays, examples in OverflowMenu
  assert.equal(workbench.includes('先看两套完整示例'), false, '首屏下方两套完整示例区域必须移除')
  assert.equal(workbench.includes('FEATURED_EXAMPLES'), false)
  assert.match(workbench, /className="rally-landing-tool"[^>]*onClick=\{onOpenGuide\}[\s\S]*?新手教程/)
  assert.match(workbench, /role="menuitem"[\s\S]*?示例套路/)
  assert.match(workbench, /aria-label="最近套路"/)
  assert.match(editorCss, /\.rally-app\[data-editor\] \.starting-court\s*\{[\s\S]*background:\s*transparent;[\s\S]*box-shadow:\s*none;/)
  assert.match(editorCss, /\.rally-app\[data-editor\] \.starting-court \.tt-map\s*\{[\s\S]*drop-shadow/)

  // 2. Refined palette tokens & semantic feedback
  assert.match(editorCss, /--pine-900:\s*#123e35/i)
  assert.match(editorCss, /--pine-800:\s*#11594f/i)
  assert.match(editorCss, /--sun:\s*#efc65b/i)
  assert.match(editorCss, /--sun-surface:\s*#fcf5df/i)
  assert.match(editorCss, /--coral:\s*#c35443/i)
  assert.match(editorCss, /--coral-surface:\s*#fff0eb/i)

  // 3. Coordinate readout in EditorAdjust uses formatNudgeCoordinates (never old '半台左起' / '上侧起')
  assert.match(chrome, /formatNudgeCoordinates/)
  assert.equal(chrome.includes('半台左起'), false)
  assert.equal(chrome.includes('上侧起'), false)

  // 4. Zero research switches/fixtures/ports anywhere in production sources
  for (const [name, src] of [
    ['pages/main.jsx', pagesMain],
    ['rally-workbench.jsx', workbench],
    ['rally-editor.css', editorCss],
  ]) {
    assert.equal(src.includes('study-scenes'), false, `${name} must not reference study-scenes`)
    assert.equal(src.includes('18872'), false, `${name} must not hardcode research port`)
    assert.equal(src.includes('data-studio'), false, `${name} must not contain research data-studio attribute`)
  }
  assert.equal(fs.existsSync(new URL('../../pages/study-scenes.mjs', import.meta.url)), false)

  // 5. #71 shotDisplayName consistency & SaveRoutineDialog library isolation & standalone web-shell adaptation
  assert.match(chrome, /shotDisplayName/)
  assert.match(board, /shotDisplayName/)
  assert.match(compare, /shotDisplayName/)
  assert.match(manager, /editorSave = false/)
  assert.match(manager, /shotDisplayName\(item\.steps\[0\]/)
  assert.match(workbench, /editorSave=\{dockStatus && !librarySavePending\}/)
  assert.match(webCss, /\.web-shell:has\(> \.rally-app\[data-editor\]:not\(\[data-home\]\)\)/)
})
