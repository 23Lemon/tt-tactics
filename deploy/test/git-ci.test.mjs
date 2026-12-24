import assert from "node:assert/strict"
import test from "node:test"
import { OFFICIAL_GITHUB_REPO, OFFICIAL_WORKFLOW_FILE } from "../local/config.mjs"
import { verifyPushCiSuccess } from "../local/git-ci.mjs"

const fullSha = "a".repeat(40)
const green = {
  id: 123, run_number: 48, head_sha: fullSha, event: "push", head_branch: "main",
  status: "completed", conclusion: "success", path: ".github/workflows/" + OFFICIAL_WORKFLOW_FILE,
}
const payload = (...runs) => JSON.stringify({ workflow_runs: runs })
const verify = (overrides) => verifyPushCiSuccess({
  githubRepo: OFFICIAL_GITHUB_REPO,
  workflowFile: OFFICIAL_WORKFLOW_FILE,
  fullSha,
  ghApi: () => { throw new Error("gh not available") },
  fetchImpl: async () => { throw new Error("offline") },
  ...overrides,
})

test("gh queries the official workflow for the exact SHA without anonymous traffic", async () => {
  let requested
  const result = await verify({ ghApi: (endpoint) => {
    requested = endpoint
    return payload(green)
  } })
  assert.equal(requested, `repos/23Lemon/tt-tactics/actions/workflows/independent-site-build.yml/runs?head_sha=${fullSha}&event=push&per_page=20`)
  assert.equal(result.ok, true)
  assert.match(result.message, /#48.*gh/)
})

test("explicit token takes priority and only goes to the official endpoint", async () => {
  let calls = 0
  const options = {
    githubToken: "test-only",
    ghApi: () => { calls++; return payload(green) },
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, "error")
      assert.equal(opts.headers.Authorization, url.startsWith("https://api.github.com/") ? "Bearer test-only" : undefined)
      return new Response(payload(green))
    },
  }
  assert.ok((await verify(options)).ok)
  assert.ok((await verify({ ...options, ciApiBaseUrl: "https://api.github.com.example.org" })).ok)
  assert.ok((await verify({ ...options, githubToken: "", ciApiBaseUrl: "http://localhost" })).ok)
  assert.equal(calls, 0)
})

test("failed gh command falls back to public API without exposing errors or sending credentials", async () => {
  const result = await verify({
    ghApi: () => { throw new Error("private detail") },
    fetchImpl: async (_, opts) => {
      assert.equal(opts.headers.Authorization, undefined)
      return new Response(payload(green))
    },
  })
  assert.equal(result.ok, true)
  assert.match(result.message, /匿名/)
  assert.doesNotMatch(JSON.stringify(result), /private detail/)
})

test("rate limits, access denial and network errors remain unverified", async () => {
  for (const [status, headers, expected] of [
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798116753" }, /额度预计/],
    [429, { "retry-after": "90" }, /90 秒后/],
    [403, {}, /访问被拒绝/],
    [401, {}, /访问被拒绝/],
    [503, {}, /查询失败/],
  ]) {
    const result = await verify({ fetchImpl: async () => new Response("sensitive", { status, headers }) })
    assert.equal(result.ok, false)
    assert.equal(result.unavailable, true)
    assert.match(result.message, expected)
    assert.doesNotMatch(result.message, /sensitive/)
  }
  assert.equal((await verify({})).status, "network_error")
})

test("malformed or unrelated gh results cannot trigger a second lookup or approve release", async () => {
  for (const raw of ["invalid", "{}", payload(), payload(
    { ...green, event: "pull_request" }, { ...green, head_branch: "other" },
    { ...green, head_sha: "b".repeat(40) }, { ...green, path: "other.yml" },
  ), payload({ ...green, run_number: null })]) {
    const result = await verify({ ghApi: () => raw, fetchImpl: async () => new Response(payload(green)) })
    assert.equal(result.ok, false)
    assert.equal(result.unavailable, true)
  }
})

test("latest run and attempt win even if an older success is listed first", async () => {
  for (const newer of [
    { run_number: 49, conclusion: "failure" },
    { run_number: 49, status: "queued", conclusion: null },
    { run_attempt: 2, status: "in_progress", conclusion: null },
  ]) {
    const result = await verify({ ghApi: () => payload(green, { ...green, ...newer }) })
    assert.equal(result.ok, false)
    assert.equal(result.run.runNumber, newer.run_number ?? 48)
  }
})
