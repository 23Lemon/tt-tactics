import { validReceiveGroups } from "./repertoire.mjs"
import { RUBBERS, normalizeRubbers } from "./rubbers.mjs"

const deviceKey = "tt-receive-preferences"
export const PLAYER_DEFAULTS_DEVICE_KEY = "tt-player-defaults"
const temporaryError = "暂时无法同步偏好设置，请重试。"
const HANDS = new Set(["right", "left"])

export const DEFAULT_MY_HAND = "right"

export function normalizeMyRubbers(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== "object" || Array.isArray(value)) return null
  const meSource = Object.hasOwn(value, "me") || Object.hasOwn(value, "opponent") ? value.me : value
  if (meSource === undefined) return {}
  const normalized = normalizeRubbers({ me: meSource })
  if (!normalized) return null
  return normalized.me ? { me: { ...normalized.me } } : {}
}

export function normalizeMyPlayerDefaults(value) {
  if (value === undefined || value === null) {
    return { defaultMyHand: DEFAULT_MY_HAND, defaultRubbers: {} }
  }
  if (typeof value !== "object" || Array.isArray(value)) return null
  const rawHand = value.defaultMyHand ?? value.myHand
  if (rawHand !== undefined && !HANDS.has(rawHand)) return null
  const rawRubbers = value.defaultRubbers !== undefined ? value.defaultRubbers : value.rubbers
  const defaultRubbers = rawRubbers === undefined ? {} : normalizeMyRubbers(rawRubbers)
  if (!defaultRubbers) return null
  return {
    defaultMyHand: rawHand ?? DEFAULT_MY_HAND,
    defaultRubbers,
  }
}

export function extractMyDefaults(snapshot) {
  const normalized = normalizeMyPlayerDefaults(snapshot)
  return {
    myHand: normalized?.defaultMyHand ?? DEFAULT_MY_HAND,
    rubbers: normalized?.defaultRubbers ?? {},
  }
}

export function sameMyDefaults(a, b) {
  const left = extractMyDefaults(a)
  const right = extractMyDefaults(b)
  return left.myHand === right.myHand &&
    (left.rubbers.me?.fh ?? "inverted") === (right.rubbers.me?.fh ?? "inverted") &&
    (left.rubbers.me?.bh ?? "inverted") === (right.rubbers.me?.bh ?? "inverted")
}

export function formatMyDefaultsSummary(value) {
  const { myHand, rubbers } = extractMyDefaults(value)
  const handLabel = myHand === "left" ? "左手" : "右手"
  const fhId = rubbers.me?.fh ?? "inverted"
  const bhId = rubbers.me?.bh ?? "inverted"
  if (fhId === "inverted" && bhId === "inverted") return `${handLabel} · 双反`
  const fhName = RUBBERS[fhId]?.shortName ?? RUBBERS[fhId]?.name ?? "反胶"
  const bhName = RUBBERS[bhId]?.shortName ?? RUBBERS[bhId]?.name ?? "反胶"
  return `${handLabel} · 正手${fhName} / 反手${bhName}`
}

export function mergeDefaultRubbersForMe(baseRubbers, meRubbers) {
  const baseNormalized = normalizeRubbers(baseRubbers) ?? {}
  const nextMe = normalizeMyRubbers(meRubbers)
  if (!nextMe) return null
  const merged = { ...baseNormalized }
  if (nextMe.me) merged.me = nextMe.me
  else delete merged.me
  return normalizeRubbers(merged) ?? {}
}

export function normalizePreferencePatch(base, patchOrGroups) {
  const currentGroups = validReceiveGroups(base?.groups) ? [...base.groups] : []
  const currentHand = HANDS.has(base?.defaultMyHand) ? base.defaultMyHand : DEFAULT_MY_HAND
  const currentRubbers = normalizeRubbers(base?.defaultRubbers) ?? {}

  if (Array.isArray(patchOrGroups)) {
    if (!validReceiveGroups(patchOrGroups)) throw new Error("接法偏好分组无效。")
    return {
      groups: [...patchOrGroups],
      defaultMyHand: currentHand,
      defaultRubbers: currentRubbers,
      hasGroups: true,
      hasPlayerDefaults: false,
      changes: { groups: [...patchOrGroups] },
    }
  }

  if (!patchOrGroups || typeof patchOrGroups !== "object") {
    throw new Error("偏好设置格式无效。")
  }

  const hasGroups = Object.hasOwn(patchOrGroups, "groups") && patchOrGroups.groups !== undefined
  const hasHand = Object.hasOwn(patchOrGroups, "defaultMyHand") && patchOrGroups.defaultMyHand !== undefined
  const hasRubbers = Object.hasOwn(patchOrGroups, "defaultRubbers") && patchOrGroups.defaultRubbers !== undefined

  if (!hasGroups && !hasHand && !hasRubbers) {
    throw new Error("未提供可保存的偏好设置。")
  }

  const groups = hasGroups ? patchOrGroups.groups : currentGroups
  if (!validReceiveGroups(groups)) throw new Error("接法偏好分组无效。")

  const defaultMyHand = hasHand ? patchOrGroups.defaultMyHand : currentHand
  if (!HANDS.has(defaultMyHand)) throw new Error("默认我方持拍手无效。")

  let defaultRubbers = currentRubbers
  if (hasRubbers) {
    const merged = mergeDefaultRubbersForMe(currentRubbers, patchOrGroups.defaultRubbers)
    if (!merged) throw new Error("默认胶皮配置无效。")
    defaultRubbers = merged
  }

  return {
    groups: [...groups],
    defaultMyHand,
    defaultRubbers,
    hasGroups,
    hasPlayerDefaults: hasHand || hasRubbers,
    changes: {
      ...(hasGroups ? { groups: [...groups] } : {}),
      ...(hasHand ? { defaultMyHand } : {}),
      ...(hasRubbers ? { defaultRubbers: normalizeMyRubbers(patchOrGroups.defaultRubbers) } : {}),
    },
  }
}

function deviceGroups(storage) {
  try {
    const groups = JSON.parse(storage?.getItem(deviceKey) ?? "null")
    return validReceiveGroups(groups) ? groups : null
  } catch { return null }
}

function devicePlayerDefaults(storage) {
  try {
    const raw = storage?.getItem(PLAYER_DEFAULTS_DEVICE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return normalizeMyPlayerDefaults(parsed)
  } catch { return null }
}

export function normalizePreferenceSnapshot(data) {
  if (!data || typeof data !== "object") return null
  if (!validReceiveGroups(data.groups)) return null
  if (!Number.isSafeInteger(data.revision) || data.revision < 0) return null
  const account = data.account === null ? null : (typeof data.account === "string" && data.account ? data.account : undefined)
  if (account === undefined) return null
  const defaultMyHand = data.defaultMyHand === undefined ? DEFAULT_MY_HAND : data.defaultMyHand
  if (!HANDS.has(defaultMyHand)) return null
  const defaultRubbers = data.defaultRubbers === undefined ? {} : normalizeRubbers(data.defaultRubbers)
  if (!defaultRubbers) return null
  return {
    account,
    groups: [...data.groups],
    revision: data.revision,
    defaultMyHand,
    defaultRubbers,
    ...(data.defaultHand && HANDS.has(data.defaultHand) ? { defaultHand: data.defaultHand } : {}),
    ...(data.pendingSync ? { pendingSync: true } : {}),
    ...(data.conflict ? { conflict: data.conflict } : {}),
  }
}

export function isAccountPreference(data) {
  const normalized = normalizePreferenceSnapshot(data)
  return Boolean(normalized && typeof normalized.account === "string" && normalized.account)
}

async function request(send, body) {
  let response
  try {
    response = await send("/api/preferences", { cache: "no-store", ...(body ? {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : {}) })
  } catch { throw new Error(temporaryError) }
  const data = await response.json().catch(() => null)
  if (response.ok && isAccountPreference(data)) return normalizePreferenceSnapshot(data)
  const error = new Error(data?.error || temporaryError)
  error.status = response.status
  if (response.status === 409 && isAccountPreference(data?.current)) error.current = normalizePreferenceSnapshot(data.current)
  throw error
}

export async function loadPreferences(send, storage) {
  let remote
  try { remote = await request(send) }
  catch (error) {
    if (error.status !== 401) throw error
    const localDefaults = devicePlayerDefaults(storage)
    return {
      account: null,
      groups: deviceGroups(storage) ?? [],
      revision: 0,
      defaultMyHand: localDefaults?.defaultMyHand ?? DEFAULT_MY_HAND,
      defaultRubbers: localDefaults?.defaultRubbers ?? {},
    }
  }
  const local = deviceGroups(storage)
  if (local === null) return remote
  if (!remote.revision) {
    try { remote = await request(send, { ...remote, groups: local }) }
    catch (error) {
      if (!error.current) throw error
      remote = error.current
    }
  }
  // Only retire the old browser copy after the server has acknowledged an account value.
  if (remote.revision) {
    try { storage.removeItem(deviceKey) } catch {}
  }
  return remote
}

export async function writePreferences(send, storage, base, patchOrGroups) {
  const normalized = normalizePreferencePatch(base, patchOrGroups)
  const body = {
    account: base.account,
    revision: base.revision,
    ...normalized.changes,
    ...(Object.hasOwn(normalized.changes, "defaultRubbers") ? { defaultRubbers: normalized.defaultRubbers } : {}),
  }
  try { return await request(send, body) }
  catch (error) {
    if (error.status !== 401 || base.account !== null) throw error
    try {
      if (normalized.hasGroups) {
        storage.setItem(deviceKey, JSON.stringify(normalized.groups))
      }
      if (normalized.hasPlayerDefaults) {
        storage.setItem(
          PLAYER_DEFAULTS_DEVICE_KEY,
          JSON.stringify({
            defaultMyHand: normalized.defaultMyHand,
            defaultRubbers: normalized.defaultRubbers,
          }),
        )
      }
    } catch { throw new Error("当前浏览器无法保存设置。请登录 ChatGPT 后再试。") }
    return {
      account: null,
      groups: normalized.groups,
      revision: 0,
      defaultMyHand: normalized.defaultMyHand,
      defaultRubbers: normalized.defaultRubbers,
    }
  }
}
