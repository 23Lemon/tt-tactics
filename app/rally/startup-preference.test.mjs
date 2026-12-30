import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_NOTEBOOK_KEY_PREFIX,
  LIBRARY_SESSION_KEY_PREFIX,
  TOUR_COMPLETED_KEY_PREFIX,
  TOUR_SEEN_KEY_PREFIX,
  VIEW_MODE_KEY_PREFIX,
  clearLibrarySession,
  createDefaultNotebookPreference,
  createLibrarySessionStore,
  createTourCompletedPreference,
  createTourSeenPreference,
  createViewModePreference,
  defaultNotebookStorageKey,
  hasStartupPriorityUrl,
  librarySessionStorageKey,
  resolveInitialViewMode,
  resolvePagesStartupScope,
  resolveSiteStartupScope,
  resolveWebStartupScope,
  shouldAutoOpenNotebookOnStartup,
  tourCompletedStorageKey,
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

test('视图模式（套路库/自己编）与双通道教程记忆按三端与账号隔离，未保存草稿优先回自己编', () => {
  const storage = createMemoryStorage()
  const pagesView = createViewModePreference(() => storage, () => 'pages:/tt-tactics/:guest')
  const webGuestView = createViewModePreference(() => storage, () => 'web:guest')
  const webUserView = createViewModePreference(() => storage, () => 'web:user:acct-1')

  assert.equal(pagesView.read(), null)
  assert.ok(pagesView.key().startsWith(`${VIEW_MODE_KEY_PREFIX}:`))
  assert.equal(pagesView.key(), viewModeStorageKey('pages:/tt-tactics/:guest'))

  // Default view mode when unset & no unsaved draft -> 'library' (套路库)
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

test('套路库刷新临时会话按三端/游客/账号严格隔离，异常存储安全回退，刷新优先留在当前套路库但不抢占登录回跳', () => {
  const session = createMemoryStorage()
  const pagesStore = createLibrarySessionStore(() => session, () => 'pages:/tt-tactics/:guest')
  const siteGuestStore = createLibrarySessionStore(() => session, () => resolveSiteStartupScope('guest', false))
  const siteUserAStore = createLibrarySessionStore(() => session, () => resolveSiteStartupScope('hash-a', true))
  const webGuestStore = createLibrarySessionStore(() => session, () => resolveWebStartupScope(null))
  const webUserAStore = createLibrarySessionStore(() => session, () => resolveWebStartupScope('acct-a'))
  const webUserBStore = createLibrarySessionStore(() => session, () => resolveWebStartupScope('acct-b'))

  assert.ok(pagesStore.key().startsWith(`${LIBRARY_SESSION_KEY_PREFIX}:`))
  assert.equal(pagesStore.key(), librarySessionStorageKey('pages:/tt-tactics/:guest'))
  assert.equal(webUserAStore.key(), librarySessionStorageKey('web:user:acct-a'))
  assert.notEqual(webUserAStore.key(), webUserBStore.key())
  assert.notEqual(webUserAStore.key(), webGuestStore.key())
  assert.notEqual(siteUserAStore.key(), siteGuestStore.key())

  // Write User A session -> strictly isolated from Guest, User B, Pages, Site
  const sample = { v: 1, viewMode: 'library', mode: 'receive', family: 'hook', serveKey: 'hookuf', replies: [] }
  assert.deepEqual(webUserAStore.write(sample), { ok: true })
  assert.deepEqual(webUserAStore.read(), sample)
  assert.equal(webUserBStore.read(), null)
  assert.equal(webGuestStore.read(), null)
  assert.equal(pagesStore.read(), null)
  assert.equal(siteUserAStore.read(), null)

  // clearLibrarySession only deletes target scope
  assert.equal(clearLibrarySession(() => session, 'web:user:acct-a'), true)
  assert.equal(webUserAStore.read(), null)

  // Rejects invalid version, invalid viewMode, and corrupted JSON safely
  assert.deepEqual(webGuestStore.write({ v: 2, viewMode: 'library' }), { ok: false })
  assert.deepEqual(webGuestStore.write({ v: 1, viewMode: 'bogus' }), { ok: false })
  session.setItem(webGuestStore.key(), '{broken json')
  assert.equal(webGuestStore.read(), null)
  session.setItem(webGuestStore.key(), JSON.stringify({ v: 99, viewMode: 'library' }))
  assert.equal(webGuestStore.read(), null)

  // Storage failure degrades gracefully without throwing
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('quota') }, removeItem() { throw new Error('blocked') } }
  const brokenSession = createLibrarySessionStore(() => broken, () => 'web:guest')
  assert.equal(brokenSession.read(), null)
  assert.deepEqual(brokenSession.write(sample), { ok: false })
  assert.equal(brokenSession.clear(), false)

  // Initial view mode precedence with refresh session:
  // 1. User has unsaved editor draft, switched to library in this tab, refreshes -> stays in library!
  assert.equal(resolveInitialViewMode({
    storedViewMode: 'library',
    hasUnsavedEditorDraft: true,
    sessionViewMode: 'library',
    hasRestoredLibrarySession: true,
  }), 'library')
  assert.equal(resolveInitialViewMode({
    storedViewMode: 'editor',
    hasUnsavedEditorDraft: true,
    sessionViewMode: 'library',
    hasRestoredLibrarySession: false,
  }), 'library')
  // 2. Contextual handoff to editor (storedViewMode still 'library') refreshes -> stays in editor!
  assert.equal(resolveInitialViewMode({
    storedViewMode: 'library',
    hasUnsavedEditorDraft: true,
    sessionViewMode: 'editor',
    hasRestoredLibrarySession: false,
  }), 'editor')
  // 3. Pending sign-in draft (ChatGPT Site login return) ALWAYS wins!
  assert.equal(resolveInitialViewMode({
    storedViewMode: 'library',
    hasUnsavedEditorDraft: true,
    hasPendingSignInDraft: true,
    sessionViewMode: 'library',
    hasRestoredLibrarySession: true,
  }), 'editor')
  // 4. Fresh tab with no sessionStorage keeps original unsaved-draft protection & stored preference
  assert.equal(resolveInitialViewMode({ storedViewMode: 'library', hasUnsavedEditorDraft: true }), 'editor')
  assert.equal(resolveInitialViewMode({ storedViewMode: 'editor', hasUnsavedEditorDraft: false }), 'editor')
  assert.equal(resolveInitialViewMode({ storedViewMode: null, hasUnsavedEditorDraft: false }), 'library')
})

test('教程完成标记与 tour-seen 严格区分，历史仅 seen 不误判为完成，存储异常不抛错', () => {
  const storage = createMemoryStorage()
  const scope = resolveWebStartupScope(null)
  const seenPref = createTourSeenPreference(() => storage, () => scope, 'library-tutorial')
  const completedPref = createTourCompletedPreference(() => storage, () => scope, 'library-tutorial')

  assert.equal(completedPref.key(), tourCompletedStorageKey('web:guest', 'library-tutorial'))
  assert.ok(completedPref.key().startsWith(`${TOUR_COMPLETED_KEY_PREFIX}:`))
  assert.notEqual(completedPref.key(), seenPref.key())

  // Only writing tour-seen (e.g. skipped tutorial or historical record) NEVER marks completed
  assert.deepEqual(seenPref.write(true), { ok: true, value: true })
  assert.equal(seenPref.read(), true)
  assert.equal(completedPref.read(), false)

  // Genuine completion writes tour-completed independently
  assert.deepEqual(completedPref.write(true), { ok: true, value: true })
  assert.equal(completedPref.read(), true)
  assert.deepEqual(completedPref.write(false), { ok: true, value: false })
  assert.equal(completedPref.read(), false)
  assert.equal(seenPref.read(), true)

  // Throwing storage / getter degrades safely without throwing
  const throwingPref = createTourCompletedPreference(
    () => { throw new Error('SecurityError') },
    () => scope,
    'library-tutorial',
  )
  assert.equal(throwingPref.read(), false)
  assert.deepEqual(throwingPref.write(true), { ok: false, value: false })
})
