import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_NOTEBOOK_KEY_PREFIX,
  createDefaultNotebookPreference,
  defaultNotebookStorageKey,
  hasStartupPriorityUrl,
  resolvePagesStartupScope,
  resolveSiteStartupScope,
  resolveWebStartupScope,
  shouldAutoOpenNotebookOnStartup,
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
