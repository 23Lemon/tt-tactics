import { exportRoutine, importRoutine } from "../lib/table-tennis/sharing.mjs"
import { reviewRevision } from "../lib/table-tennis/round-review.mjs"

const changeEvent = "tt-tactics:routines-changed"
const channelName = "tt-tactics:routines"

async function requestRoutines(method = "GET", body, path = "/api/routines") {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error || "暂时无法同步套路，请稍后重试。")
  return payload
}

function notify() {
  window.dispatchEvent(new Event(changeEvent))
  if (typeof BroadcastChannel !== "function") return
  try {
    const channel = new BroadcastChannel(channelName)
    channel.postMessage("changed")
    channel.close()
  } catch { /* Cross-tab notification is optional. */ }
}

export async function listRoutines() {
  const response = await requestRoutines()
  if (!Array.isArray(response.items)) throw new Error("套路库返回的数据不完整，请重新读取。")
  return response.items
}

export async function saveRoutine(value, { newId } = {}) {
  const update = Boolean(value.id) && !newId
  if (update && (!Number.isSafeInteger(value.revision) || value.revision < 1))
    throw new Error("请从套路库重新打开这条套路，再保存修改。")
  const fields = importRoutine(exportRoutine({ ...value, note: value.note ?? "", status: value.status ?? "practice" }, true))
  const body = { ...fields, id: update ? value.id : newId, ...(update ? { revision: value.revision } : {}) }
  const response = await requestRoutines(update ? "PUT" : "POST", body)
  if (!response.item) throw new Error("未收到保存结果，请重试。")
  notify()
  return response.item
}

export async function updateRoundSummary(id, roundId, previous, summary) {
  const { reviews } = await requestRoutines("PATCH", { id, roundId, previous, summary })
  if (!Array.isArray(reviews)) throw new Error("未收到实战小结保存结果，请重试。")
  notify()
  return reviews
}

export async function saveRoundReview(id, round) {
  const { reviews } = await requestRoutines("PATCH", { id, round })
  if (!Array.isArray(reviews)) throw new Error("未收到复盘保存结果，请重试。")
  notify()
  return reviews
}

export async function updateRoundLastReply(id, roundId, index, previous, rate) {
  const { reviews } = await requestRoutines("PATCH", { id, roundId, index, previous: previous ?? null, rate })
  if (!Array.isArray(reviews)) throw new Error("未收到末板回球率保存结果，请重试。")
  notify()
  return reviews
}

export async function setRoutineCategories(items, category) {
  const records = items.map(({ id, revision }) => ({ id, revision }))
  await requestRoutines("PATCH", { action: "categories", records, category })
  notify()
}

export async function deleteRoutine(item) {
  await requestRoutines("DELETE", { id: item.id, revision: item.revision, reviewRevision: await reviewRevision(item.reviews ?? []) })
  notify()
}

export async function restoreRoutineLibrary(backup, importId) {
  const response = await requestRoutines("POST", { backup, importId }, "/api/routines/import")
  if (!Number.isSafeInteger(response.count) || response.count < 0) throw new Error("未收到导入结果，请重试。")
  if (response.count) notify()
  return response.count
}

export function subscribeRoutines(listener) {
  let channel = null
  try { if (typeof BroadcastChannel === "function") channel = new BroadcastChannel(channelName) } catch { /* Focus refresh remains available. */ }
  const visible = () => { if (document.visibilityState === "visible") listener() }
  window.addEventListener(changeEvent, listener)
  document.addEventListener("visibilitychange", visible)
  channel?.addEventListener("message", listener)
  return () => {
    window.removeEventListener(changeEvent, listener)
    document.removeEventListener("visibilitychange", visible)
    channel?.close()
  }
}
