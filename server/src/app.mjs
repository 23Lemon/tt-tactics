import { Hono } from "hono"
import {
  hasClientOwnerField,
  isValidUuid,
  validateCategoriesPayload,
  validateDeleteRoutinePayload,
  validateImportRequestPayload,
  validatePreferencesPayload,
  validateRoundLastReplyUpdatePayload,
  validateRoundReviewPayload,
  validateRoundSummaryUpdatePayload,
  validateRoutinePayload,
} from "./contracts.mjs"
import { createSyncStore } from "./sync-store.mjs"

const DEFAULT_MAX_BODY_BYTES = 64_000
const PATCH_MAX_BODY_BYTES = 128_000
const IMPORT_MAX_BODY_BYTES = 16_000_000

function applyPublicHeaders(c) {
  c.header("Cache-Control", "no-store")
  c.header("X-Content-Type-Options", "nosniff")
}

function applyPrivateHeaders(c) {
  c.header("Cache-Control", "private, no-store")
  c.header("X-Content-Type-Options", "nosniff")
}

async function readLimitedUtf8Body(request, maxBytes) {
  const contentLength = request.headers.get("Content-Length")
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      return { ok: false, status: 413, error: "请求体过大。" }
    }
  }

  if (!request.body) {
    return { ok: true, text: "" }
  }

  const reader = request.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const parts = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, status: 413, error: "请求体过大。" }
      }
      const chunkText = decoder.decode(value, { stream: true })
      if (chunkText) parts.push(chunkText)
    }
    const tail = decoder.decode()
    if (tail) parts.push(tail)
    return { ok: true, text: parts.join("") }
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (error instanceof TypeError) {
      return { ok: false, status: 400, error: "请求体必须是有效的 UTF-8 编码。" }
    }
    throw error
  } finally {
    reader.releaseLock()
  }
}

async function readJsonObject(c, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const origin = c.req.header("Origin")
  if (origin) {
    try {
      if (origin !== new URL(c.req.url).origin) {
        return { ok: false, status: 403, error: "拒绝跨站请求。" }
      }
    } catch {
      return { ok: false, status: 403, error: "拒绝跨站请求。" }
    }
  }
  if (c.req.header("Sec-Fetch-Site") === "cross-site") {
    return { ok: false, status: 403, error: "拒绝跨站请求。" }
  }

  const contentType = c.req.header("Content-Type") ?? ""
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return { ok: false, status: 400, error: "请求体必须为 JSON。" }
  }

  const body = await readLimitedUtf8Body(c.req.raw, maxBytes)
  if (!body.ok) {
    return body
  }

  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch {
    return { ok: false, status: 400, error: "JSON 格式有误。" }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "请求体必须是 JSON 对象。" }
  }

  if (hasClientOwnerField(parsed)) {
    return { ok: false, status: 400, error: "不允许由客户端指定账号归属。" }
  }

  return { ok: true, data: parsed }
}

export function createApp({ db = null, getAuthenticatedUser = null, now } = {}) {
  const app = new Hono()
  const store = db ? createSyncStore(db, { now }) : null

  app.get("/api/health", (c) => {
    applyPublicHeaders(c)
    return c.json({ status: "ok" }, 200)
  })

  async function requireAuthenticatedUser(c, next) {
    applyPrivateHeaders(c)
    if (typeof getAuthenticatedUser !== "function") {
      return c.json({ error: "认证服务尚未启用，当前禁止访问业务接口。" }, 401)
    }

    const identity = await getAuthenticatedUser(c)
    if (
      !identity ||
      typeof identity !== "object" ||
      typeof identity.userId !== "string" ||
      !identity.userId.trim()
    ) {
      return c.json({ error: "请先登录后再访问此接口。" }, 401)
    }

    if (!store) {
      return c.json({ error: "Internal Server Error" }, 500)
    }

    c.set("owner", identity.userId.trim())
    await next()
  }

  app.use("/api/routines", requireAuthenticatedUser)
  app.use("/api/routines/import", requireAuthenticatedUser)
  app.use("/api/preferences", requireAuthenticatedUser)

  app.get("/api/routines", (c) => {
    const owner = c.get("owner")
    const items = store.listRoutines(owner)
    return c.json({ items }, 200)
  })

  app.post("/api/routines", async (c) => {
    const body = await readJsonObject(c, DEFAULT_MAX_BODY_BYTES)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateRoutinePayload(body.data, { requireId: true, requireRevision: false })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.createRoutine(owner, validation.value)
    if (result.error) return c.json({ error: result.error }, result.status)
    return c.json({ item: result.item }, result.status)
  })

  app.put("/api/routines", async (c) => {
    const body = await readJsonObject(c, DEFAULT_MAX_BODY_BYTES)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateRoutinePayload(body.data, { requireId: true, requireRevision: true })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.updateRoutine(owner, validation.value, validation.provided)
    if (result.error) return c.json({ error: result.error }, result.status)
    return c.json({ item: result.item }, result.status)
  })

  app.patch("/api/routines", async (c) => {
    const body = await readJsonObject(c, PATCH_MAX_BODY_BYTES)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const owner = c.get("owner")
    const data = body.data

    if (data.action === "categories") {
      const validation = validateCategoriesPayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.setRoutineCategories(owner, validation.value)
      if (result.error) return c.json({ error: result.error }, result.status)
      return c.json({ count: result.count }, result.status)
    }

    if (data.roundId !== undefined && data.index !== undefined) {
      const validation = validateRoundLastReplyUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundLastReply(owner, validation.value)
      if (result.error) return c.json({ error: result.error }, result.status)
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (data.roundId !== undefined) {
      const validation = validateRoundSummaryUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundSummary(owner, validation.value)
      if (result.error) return c.json({ error: result.error }, result.status)
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (!isValidUuid(data.id)) {
      return c.json({ error: "请检查本局复盘内容。" }, 400)
    }
    const validation = validateRoundReviewPayload(data.round)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const result = store.appendRoundReview(owner, data.id, validation.value)
    if (result.error) return c.json({ error: result.error }, result.status)
    return c.json({ reviews: result.reviews }, result.status)
  })

  app.delete("/api/routines", async (c) => {
    const body = await readJsonObject(c, 16_000)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateDeleteRoutinePayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.deleteRoutine(owner, validation.value)
    if (result.error) return c.json({ error: result.error }, result.status)
    return c.json({ id: result.id }, result.status)
  })

  app.post("/api/routines/import", async (c) => {
    const body = await readJsonObject(c, IMPORT_MAX_BODY_BYTES)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateImportRequestPayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.importRoutineLibrary(owner, validation.value)
    if (result.error) return c.json({ error: result.error }, result.status)
    return c.json({ count: result.count }, result.status)
  })

  app.get("/api/preferences", (c) => {
    const owner = c.get("owner")
    return c.json(store.getPreferences(owner), 200)
  })

  app.put("/api/preferences", async (c) => {
    const body = await readJsonObject(c, 16_000)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validatePreferencesPayload(body.data, { requireRevision: true })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.updatePreferences(owner, validation.value)
    if (result.error) {
      return c.json(
        {
          error: result.error,
          ...(result.current ? { current: result.current } : {}),
        },
        result.status,
      )
    }
    return c.json(result.value, result.status)
  })

  app.notFound((c) => {
    applyPublicHeaders(c)
    return c.json({ error: "Not Found" }, 404)
  })

  app.onError((_error, c) => {
    applyPublicHeaders(c)
    return c.json({ error: "Internal Server Error" }, 500)
  })

  return app
}
