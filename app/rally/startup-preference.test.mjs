import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_NOTEBOOK_KEY_PREFIX,
  TOUR_SEEN_KEY_PREFIX,
  VIEW_MODE_KEY_PREFIX,
  createDefaultNotebookPreference,
  createTourSeenPreference,
  createViewModePreference,
  defaultNotebookStorageKey,
  hasStartupPriorityUrl,
  resolveInitialViewMode,
  resolvePagesStartupScope,
  resolveSiteStartupScope,
  resolveWebStartupScope,
  shouldAutoOpenNotebookOnStartup,
  tourSeenStorageKey,
  viewModeStorageKey,
} from './startup-preference.mjs'

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(k, String(v))
    },
    removeItem(k) {
      map.delete(k)
    },
    keys() {
      return [...map.keys()]
    },
  }
}

test('默认进入套路笔记本偏好按入口、子路径、游客与各账号严格隔离持久化', () => {
  const storage = createMemoryStorage()

  const pagesA = createDefaultNotebookPreference(
    () => storage,
    () => resolvePagesStartupScope({ href: 'https://23lemon.github.io/tt-tactics/' }),
  )
  const pagesAIndex = createDefaultNotebookPreference(
    () => storage,
    () => resolvePagesStartupScope({ href: 'https://23lemon.github.io/tt-tactics/index.html' }),
  )
  const pagesOther = createDefaultNotebookPreference(
    () => storage,
    () => resolvePagesStartupScope({ href: 'https://23lemon.github.io/other-path/' }),
  )
  const siteGuest = createDefaultNotebookPreference(
    () => storage,
    () => resolveSiteStartupScope('guest', false),
  )
  const siteUserA = createDefaultNotebookPreference(
    () => storage,
    () => resolveSiteStartupScope('hash-user-a', true),
  )
  const siteUserB = createDefaultNotebookPreference(
    () => storage,
    () => resolveSiteStartupScope('hash-user-b', true),
  )
  const webGuest = createDefaultNotebookPreference(
    () => storage,
    () => resolveWebStartupScope(null),
  )
  const webUserA = createDefaultNotebookPreference(
    () => storage,
    () => resolveWebStartupScope('acct-a'),
  )
  const webUserB = createDefaultNotebookPreference(
    () => storage,
    () => resolveWebStartupScope('acct-b'),
  )

  // All scopes default to OFF with zero keys written.
  for (const pref of [pagesA, pagesAIndex, pagesOther, siteGuest, siteUserA, siteUserB, webGuest, webUserA, webUserB]) {
    assert.equal(pref.read(), false)
  }
  assert.deepEqual(storage.keys(), [])

  // Pages /tt-tactics/ and /tt-tactics/index.html share scope, but stay isolated from other paths and entries.
  assert.equal(pagesA.key(), pagesAIndex.key())
  assert.notEqual(pagesA.key(), pagesOther.key())
  assert.equal(pagesA.write(true).ok, true)
  assert.equal(pagesAIndex.read(), true)
  assert.equal(pagesOther.read(), false)
  assert.equal(siteGuest.read(), false)
  assert.equal(webGuest.read(), false)

  // Standalone Web: guest vs user A vs user B strictly isolated.
  assert.equal(webUserA.write(true).ok, true)
  assert.equal(webUserA.read(), true)
  assert.equal(webGuest.read(), false)
  assert.equal(webUserB.read(), false)

  // Site: guest vs user A vs user B strictly isolated, and signedIn=false never reads a user scope.
  assert.equal(resolveSiteStartupScope('hash-user-a', false), 'site:guest')
  assert.equal(siteUserB.write(true).ok, true)
  assert.equal(siteUserB.read(), true)
  assert.equal(siteGuest.read(), false)
  assert.equal(siteUserA.read(), false)

  // Turning OFF removes the key cleanly.
  assert.deepEqual(webUserA.write(false), { ok: true, value: false })
  assert.equal(webUserA.read(), false)
  assert.equal(storage.getItem(webUserA.key()), null)

  // Non-"1" / corrupted values fall back to false.
  storage.setItem(defaultNotebookStorageKey('web:guest'), 'true')
  assert.equal(webGuest.read(), false)
  assert.ok(webGuest.key().startsWith(`${DEFAULT_NOTEBOOK_KEY_PREFIX}:`))
})

test('浏览器存储不可用或抛错时安全降级，不崩溃且不伪造已保存状态', () => {
  const brokenStorage = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
    removeItem() {
      throw new Error('SecurityError')
    },
  }
  const prefBroken = createDefaultNotebookPreference(() => brokenStorage, () => 'web:guest')
  assert.equal(prefBroken.read(), false)
  assert.deepEqual(prefBroken.write(true), { ok: false, value: false })
  assert.deepEqual(prefBroken.write(false), { ok: false, value: false })

  const missingPref = createDefaultNotebookPreference(() => null, () => 'web:guest')
  assert.equal(missingPref.read(), false)
  assert.deepEqual(missingPref.write(true), { ok: false, value: false })

  const throwingGetter = createDefaultNotebookPreference(() => {
    throw new Error('blocked')
  }, () => 'web:guest')
  assert.equal(throwingGetter.read(), false)
  assert.deepEqual(throwingGetter.write(true), { ok: false, value: false })
})

test('普通启动与高优先级流程（分享、登录续接、冲突、URL 参数、已消费）判定正确', () => {
  // Normal URLs do not block startup auto-open.
  assert.equal(hasStartupPriorityUrl({ search: '', hash: '' }), false)
  assert.equal(hasStartupPriorityUrl({ search: '?utm_source=test', hash: '#top' }), false)

  // Priority URLs block startup auto-open.
  assert.equal(hasStartupPriorityUrl({ search: '?resetToken=abc', hash: '' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '', hash: '#resetToken=abc' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '?authAction=verify-email&status=success', hash: '' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '?share=1', hash: '' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '', hash: '#routine=abc' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '?import=json', hash: '' }), true)
  assert.equal(hasStartupPriorityUrl({ search: '?conflict=1', hash: '' }), true)

  // Decision matrix
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: false }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true }), true)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, alreadyConsumed: true }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, startupReady: false }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, hasPriorityFlow: true }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, hasPendingSignInDraft: true }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, hasUrlPriority: true }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, currentManager: 'save' }), false)
  assert.equal(shouldAutoOpenNotebookOnStartup({ enabled: true, currentDialog: 'about' }), false)
})

test('视图模式（新手套路库/自己编）与双通道教程记忆按三端与账号隔离，未保存草稿优先回自己编', () => {
  const storage = createMemoryStorage()
  const pagesView = createViewModePreference(() => storage, () => 'pages:/tt-tactics/:guest')
  const webGuestView = createViewModePreference(() => storage, () => 'web:guest')
  const webUserView = createViewModePreference(() => storage, () => 'web:user:acct-1')

  assert.equal(pagesView.read(), null)
  assert.ok(pagesView.key().startsWith(`${VIEW_MODE_KEY_PREFIX}:`))
  assert.equal(pagesView.key(), viewModeStorageKey('pages:/tt-tactics/:guest'))

  // Default view mode when unset & no unsaved draft -> 'library' (新手套路库)
  assert.equal(resolveInitialViewMode({ storedViewMode: pagesView.read() }), 'library')
  // Unsaved editor draft or pending sign-in draft always wins -> 'editor'
  assert.equal(resolveInitialViewMode({ storedViewMode: 'library', hasUnsavedEditorDraft: true }), 'editor')
  assert.equal(resolveInitialViewMode({ storedViewMode: 'library', hasPendingSignInDraft: true }), 'editor')

  // Persisted explicit toggle stays isolated across entries and accounts
  assert.deepEqual(pagesView.write('editor'), { ok: true, value: 'editor' })
  assert.equal(pagesView.read(), 'editor')
  assert.equal(webGuestView.read(), null)
  assert.equal(webUserView.read(), null)
  assert.equal(resolveInitialViewMode({ storedViewMode: pagesView.read() }), 'editor')

  // Invalid values rejected & corrupted storage falls back safely
  assert.equal(pagesView.write('invalid').ok, false)
  storage.setItem(webGuestView.key(), 'bogus')
  assert.equal(webGuestView.read(), null)

  // Tutorial seen flags strictly isolate library-tutorial vs editor-spotlight and accounts
  const libTutGuest = createTourSeenPreference(() => storage, () => 'web:guest', 'library-tutorial')
  const edTourGuest = createTourSeenPreference(() => storage, () => 'web:guest', 'editor-spotlight')
  const libTutUser = createTourSeenPreference(() => storage, () => 'web:user:acct-1', 'library-tutorial')

  assert.ok(libTutGuest.key().startsWith(`${TOUR_SEEN_KEY_PREFIX}:`))
  assert.equal(libTutGuest.key(), tourSeenStorageKey('web:guest', 'library-tutorial'))
  assert.equal(libTutGuest.read(), false)
  assert.equal(edTourGuest.read(), false)

  assert.deepEqual(libTutGuest.write(true), { ok: true, value: true })
  assert.equal(libTutGuest.read(), true)
  assert.equal(edTourGuest.read(), false)
  assert.equal(libTutUser.read(), false)

  // Storage failure safely degrades without throwing
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() { throw new Error('blocked') } }
  const brokenView = createViewModePreference(() => broken, () => 'web:guest')
  const brokenTour = createTourSeenPreference(() => broken, () => 'web:guest', 'library-tutorial')
  assert.equal(brokenView.read(), null)
  assert.equal(brokenView.write('editor').ok, false)
  assert.equal(brokenTour.read(), false)
  assert.equal(brokenTour.write(true).ok, false)
})
