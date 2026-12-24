import assert from "node:assert/strict"
import fs from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { reviewRevision } from "../lib/table-tennis/round-review.mjs"

const testDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(testDir, "..")
const routeFile = path.join(repoRoot, "app/api/routines/route.ts")

const harnessState = {
  headers: new Headers(),
  db: null,
}

const VIRTUAL_HEADERS_URL = "tt-test:next/headers"
const VIRTUAL_NAVIGATION_URL = "tt-test:next/navigation"
const VIRTUAL_CF_WORKERS_URL = "tt-test:cloudflare:workers"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/headers") {
      return { url: VIRTUAL_HEADERS_URL, shortCircuit: true }
    }
    if (specifier === "next/navigation") {
      return { url: VIRTUAL_NAVIGATION_URL, shortCircuit: true }
    }
    if (specifier === "cloudflare:workers") {
      return { url: VIRTUAL_CF_WORKERS_URL, shortCircuit: true }
    }
    if (
      context.parentURL?.startsWith("file://") &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const base = path.resolve(parentDir, specifier)
      for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_HEADERS_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function headers() {
            return globalThis.__ttRouteDeleteHarness.headers;
          }
        `,
      }
    }
    if (url === VIRTUAL_NAVIGATION_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function redirect(target) {
            throw new Error("unexpected redirect: " + target);
          }
        `,
      }
    }
    if (url === VIRTUAL_CF_WORKERS_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const env = {
            get DB() {
              return globalThis.__ttRouteDeleteHarness.db;
            },
          };
        `,
      }
    }
    return nextLoad(url, context)
  },
})

globalThis.__ttRouteDeleteHarness = harnessState

const { DELETE } = await import(pathToFileURL(routeFile).href)

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec(`
    CREATE TABLE routines (
      id text PRIMARY KEY NOT NULL,
      owner text NOT NULL,
      title text NOT NULL,
      mode text NOT NULL,
      hand text NOT NULL,
      my_hand text DEFAULT 'right' NOT NULL,
      steps text NOT NULL,
      category text DEFAULT '' NOT NULL,
      note text NOT NULL,
      reviews text DEFAULT '[]' NOT NULL,
      status text NOT NULL,
      revision integer NOT NULL,
      updated_at integer NOT NULL
    );
  `)

  let onBeforeQuery = null

  function createStatement(query, boundParams = []) {
    return {
      bind(...params) {
        return createStatement(query, params)
      },
      async raw() {
        onBeforeQuery?.(query, boundParams)
        const stmt = sqlite.prepare(query)
        if (typeof stmt.setReturnArrays === "function") {
          stmt.setReturnArrays(true)
          return stmt.all(...boundParams)
        }
        return stmt.all(...boundParams).map(row => Object.values(row))
      },
      async all() {
        onBeforeQuery?.(query, boundParams)
        const stmt = sqlite.prepare(query)
        return { results: stmt.all(...boundParams), success: true, meta: {} }
      },
      async first(colName) {
        onBeforeQuery?.(query, boundParams)
        const stmt = sqlite.prepare(query)
        const row = stmt.get(...boundParams)
        if (!row) return null
        return colName ? row[colName] : row
      },
      async run() {
        onBeforeQuery?.(query, boundParams)
        const stmt = sqlite.prepare(query)
        const info = stmt.run(...boundParams)
        return { success: true, meta: { changes: info.changes } }
      },
    }
  }

  const d1 = {
    prepare(query) {
      return createStatement(query)
    },
    async batch(statements) {
      const results = []
      for (const stmt of statements) results.push(await stmt.all())
      return results
    },
  }

  return {
    sqlite,
    d1,
    setBeforeQuery(fn) {
      onBeforeQuery = fn
    },
    insertRoutine({
      id,
      owner = "user-a",
      title = "发球套路",
      mode = "serve",
      hand = "right",
      myHand = "right",
      steps = [],
      category = "",
      note = "",
      reviews = [],
      status = "using",
      revision = 1,
      updatedAt = 1_000,
    }) {
      sqlite.prepare(`
        INSERT INTO routines (id, owner, title, mode, hand, my_hand, steps, category, note, reviews, status, revision, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        owner,
        title,
        mode,
        hand,
        myHand,
        JSON.stringify(steps),
        category,
        note,
        JSON.stringify(reviews),
        status,
        revision,
        updatedAt,
      )
    },
    getRow(id) {
      return sqlite.prepare("SELECT * FROM routines WHERE id = ?").get(id) ?? null
    },
  }
}

function setAuthUser(userId, email = `${userId}@example.test`) {
  const headers = new Headers()
  if (userId) {
    headers.set("oai-authenticated-user-id", userId)
    headers.set("oai-authenticated-user-email", email)
  }
  harnessState.headers = headers
}

function makeDeleteRequest(body) {
  return new Request("https://example.test/api/routines", {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://example.test",
    },
    body: JSON.stringify(body),
  })
}

const ROUTINE_ID = "11111111-1111-4111-8111-111111111111"
const SAMPLE_REVIEWS = [
  {
    id: "22222222-2222-4222-8222-222222222222",
    recordedAt: 5_000,
    entries: [],
    summary: "实战小结",
  },
]

test("DELETE /api/routines rejects unauthenticated requests with 401", async () => {
  const envDb = createSqliteD1()
  harnessState.db = envDb.d1
  envDb.insertRoutine({ id: ROUTINE_ID, owner: "user-a", revision: 1, reviews: [] })
  setAuthUser(null)

  const res = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 1,
    reviewRevision: await reviewRevision([]),
  }))
  assert.equal(res.status, 401)
  assert.ok(envDb.getRow(ROUTINE_ID))
})

test("DELETE /api/routines rejects missing or malformed reviewRevision and invalid revision with 400", async () => {
  const envDb = createSqliteD1()
  harnessState.db = envDb.d1
  envDb.insertRoutine({ id: ROUTINE_ID, owner: "user-a", revision: 2, reviews: SAMPLE_REVIEWS })
  setAuthUser("user-a")

  const validHash = await reviewRevision(SAMPLE_REVIEWS)

  // Missing reviewRevision must NOT bypass review concurrency verification
  const missingRes = await DELETE(makeDeleteRequest({ id: ROUTINE_ID, revision: 2 }))
  assert.equal(missingRes.status, 400)
  assert.ok(envDb.getRow(ROUTINE_ID))

  // Malformed reviewRevision values
  const invalidReviewRevisions = [
    null,
    "",
    "not-hex",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    ` ${validHash}`,
    12345,
    {},
    [],
  ]
  for (const badReviewRevision of invalidReviewRevisions) {
    const res = await DELETE(makeDeleteRequest({
      id: ROUTINE_ID,
      revision: 2,
      reviewRevision: badReviewRevision,
    }))
    assert.equal(res.status, 400, `expected 400 for reviewRevision=${JSON.stringify(badReviewRevision)}`)
  }

  // Invalid revision values
  for (const badRevision of [undefined, null, 0, -1, 1.5, "2"]) {
    const res = await DELETE(makeDeleteRequest({
      id: ROUTINE_ID,
      revision: badRevision,
      reviewRevision: validHash,
    }))
    assert.equal(res.status, 400, `expected 400 for revision=${JSON.stringify(badRevision)}`)
  }

  assert.ok(envDb.getRow(ROUTINE_ID))
})

test("DELETE /api/routines succeeds for empty reviews with valid empty-array reviewRevision", async () => {
  const envDb = createSqliteD1()
  harnessState.db = envDb.d1
  envDb.insertRoutine({ id: ROUTINE_ID, owner: "user-a", revision: 1, reviews: [] })
  setAuthUser("user-a")

  const emptyHash = await reviewRevision([])
  const res = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 1,
    reviewRevision: emptyHash,
  }))
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { id: ROUTINE_ID })
  assert.equal(envDb.getRow(ROUTINE_ID), null)
})

test("DELETE /api/routines rejects stale reviewRevision with 409 and succeeds with current reviewRevision", async () => {
  const envDb = createSqliteD1()
  harnessState.db = envDb.d1
  envDb.insertRoutine({ id: ROUTINE_ID, owner: "user-a", revision: 3, reviews: SAMPLE_REVIEWS })
  setAuthUser("user-a")

  const staleHash = await reviewRevision([])
  const staleRes = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 3,
    reviewRevision: staleHash,
  }))
  assert.equal(staleRes.status, 409)
  const stalePayload = await staleRes.json()
  assert.match(stalePayload.error, /新的实战改动/)
  assert.ok(envDb.getRow(ROUTINE_ID))

  const freshHash = await reviewRevision(SAMPLE_REVIEWS)
  const okRes = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 3,
    reviewRevision: freshHash,
  }))
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { id: ROUTINE_ID })
  assert.equal(envDb.getRow(ROUTINE_ID), null)
})

test("DELETE /api/routines preserves user isolation, revision guard, and atomic snapshot protection", async () => {
  const envDb = createSqliteD1()
  harnessState.db = envDb.d1
  envDb.insertRoutine({ id: ROUTINE_ID, owner: "user-a", revision: 2, reviews: SAMPLE_REVIEWS })
  const currentHash = await reviewRevision(SAMPLE_REVIEWS)

  // 1) User isolation: user-b cannot delete user-a's routine even with exact revision and reviewRevision
  setAuthUser("user-b")
  const crossUserRes = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 2,
    reviewRevision: currentHash,
  }))
  assert.equal(crossUserRes.status, 409)
  assert.ok(envDb.getRow(ROUTINE_ID))

  // 2) Stale revision guard
  setAuthUser("user-a")
  const staleRevRes = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 1,
    reviewRevision: currentHash,
  }))
  assert.equal(staleRevRes.status, 409)
  assert.ok(envDb.getRow(ROUTINE_ID))

  // 3) Atomic delete snapshot guard (concurrent review write between SELECT and DELETE)
  const concurrentReviews = [
    ...SAMPLE_REVIEWS,
    { id: "33333333-3333-4333-8333-333333333333", recordedAt: 9_000, entries: [], summary: "并发新增" },
  ]
  let injected = false
  envDb.setBeforeQuery((query) => {
    if (!injected && /^\s*delete\b/i.test(query)) {
      injected = true
      envDb.sqlite
        .prepare("UPDATE routines SET reviews = ? WHERE id = ?")
        .run(JSON.stringify(concurrentReviews), ROUTINE_ID)
    }
  })

  const raceRes = await DELETE(makeDeleteRequest({
    id: ROUTINE_ID,
    revision: 2,
    reviewRevision: currentHash,
  }))
  envDb.setBeforeQuery(null)
  assert.equal(injected, true)
  assert.equal(raceRes.status, 409)
  const surviving = envDb.getRow(ROUTINE_ID)
  assert.ok(surviving)
  assert.deepEqual(JSON.parse(surviving.reviews), concurrentReviews)
})
