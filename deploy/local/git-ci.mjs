import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { OFFICIAL_CI_API_BASE_URL, OFFICIAL_GITHUB_REPO, OFFICIAL_WORKFLOW_FILE } from "./config.mjs"

function runGit(args, { cwd, env = process.env, maxBuffer = 20 * 1024 * 1024 } = {}) {
  return execFileSync("git", args, {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer,
  })
}

export function ensureOfficialGitCache({ repoUrl, gitCacheDir }) {
  fs.mkdirSync(path.dirname(gitCacheDir), { recursive: true })
  if (!fs.existsSync(path.join(gitCacheDir, "HEAD"))) {
    fs.mkdirSync(gitCacheDir, { recursive: true })
    runGit(["init", "--bare"], { cwd: gitCacheDir })
  }
  // Always fetch exact refs/heads/main from the configured official repo URL
  // into refs/remotes/official/main so local working trees are never touched.
  runGit(["fetch", "--force", "--prune", repoUrl, "+refs/heads/main:refs/remotes/official/main"], {
    cwd: gitCacheDir,
  })
  const fullSha = runGit(["rev-parse", "--verify", "refs/remotes/official/main^{commit}"], {
    cwd: gitCacheDir,
  }).trim()
  if (!/^[a-f0-9]{40}$/i.test(fullSha)) {
    throw new Error(`无法获取官方 main 完整 SHA，当前返回：${fullSha}`)
  }
  return {
    fullSha: fullSha.toLowerCase(),
    shortSha: fullSha.slice(0, 7).toLowerCase(),
  }
}

export function resolveCommitInCache(gitCacheDir, rev) {
  const clean = String(rev || "").trim()
  if (!clean || !/^[a-f0-9]{7,40}$/i.test(clean)) return null
  try {
    const out = runGit(["rev-parse", "--verify", `${clean}^{commit}`], { cwd: gitCacheDir }).trim()
    return /^[a-f0-9]{40}$/i.test(out) ? out.toLowerCase() : null
  } catch {
    return null
  }
}

export function diffFilesInCache(gitCacheDir, fromSha, toSha) {
  if (!fromSha || !toSha || fromSha === toSha) return []
  // --no-renames ensures moved/renamed files appear under both old and new paths so classification cannot miss them.
  const out = runGit(["diff", "--no-renames", "--name-only", fromSha, toSha], { cwd: gitCacheDir })
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export function parseRawDiffZ(rawOutput) {
  const text = String(rawOutput ?? "")
  if (!text) return []
  if (!text.endsWith("\0")) {
    throw new Error("git diff --raw -z 输出缺少终止空字节。")
  }
  const tokens = text.slice(0, -1).split("\0")
  if (tokens.length % 2 !== 0) {
    throw new Error("git diff --raw -z 输出字段不成对。")
  }
  const entries = []
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i]
    const filePath = tokens[i + 1]
    const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z])$/.exec(meta)
    if (!match || !filePath) {
      throw new Error(`无法解析 git diff --raw 条目：${meta}`)
    }
    entries.push({
      path: filePath,
      oldMode: match[1],
      newMode: match[2],
      oldBlob: match[3].toLowerCase(),
      newBlob: match[4].toLowerCase(),
      status: match[5],
    })
  }
  return entries
}

export function diffFileEntriesInCache(gitCacheDir, fromSha, toSha, paths = null) {
  const from = String(fromSha || "").trim()
  const to = String(toSha || "").trim()
  if (!/^[a-f0-9]{40}$/i.test(from) || !/^[a-f0-9]{40}$/i.test(to)) {
    throw new Error("无法核验差异取证所需的完整提交 SHA。")
  }
  if (from.toLowerCase() === to.toLowerCase()) return []
  const args = ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", from, to]
  if (Array.isArray(paths) && paths.length > 0) {
    args.push("--")
    for (const p of paths) {
      if (typeof p !== "string" || !p || p.includes("\0")) {
        throw new Error("差异取证路径无效。")
      }
      args.push(p)
    }
  }
  const out = runGit(args, { cwd: gitCacheDir })
  return parseRawDiffZ(out)
}

export function listCommitsInCache(gitCacheDir, fromSha, toSha) {
  if (!fromSha || !toSha || fromSha === toSha) return []
  // Check ancestry: if toSha is not a descendant of fromSha (e.g., rollback or diverged), list symmetric range carefully.
  let range = `${fromSha}..${toSha}`
  const sep = "\u001f"
  const out = runGit(["log", "--first-parent", `--pretty=format:%H${sep}%h${sep}%ad${sep}%s`, "--date=short", range], {
    cwd: gitCacheDir,
  })
  const commits = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [hash, shortHash, date, subject] = line.split(sep)
    const prMatches = [...String(subject || "").matchAll(/(?:Merge pull request #|#)(\d+)\b/g)]
    const prNumbers = Array.from(new Set(prMatches.map((m) => Number(m[1])))).filter((n) => Number.isSafeInteger(n))
    commits.push({
      hash,
      shortHash,
      date,
      subject: subject || "",
      prNumbers,
    })
  }
  return commits
}

export function extractArchiveFromCache(gitCacheDir, fullSha, destDir, paths = []) {
  fs.mkdirSync(destDir, { recursive: true })
  const archiveArgs = ["archive", "--format=tar", fullSha, ...paths]
  const tarBuf = execFileSync("git", archiveArgs, {
    cwd: gitCacheDir,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 200 * 1024 * 1024,
  })
  execFileSync("tar", ["-xf", "-", "-C", destDir], {
    input: tarBuf,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
  })
}

function queryWithGh(endpoint) {
  // Keep credentials in gh's own keychain. Never print its stderr or include it in history.
  return execFileSync("gh", ["api", "--hostname", "github.com", "--method", "GET", endpoint], {
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

function unavailable(status, message) {
  return { ok: false, status, message, run: null, unavailable: true }
}

function httpFailure(res, source) {
  const remaining = res.headers?.get("x-ratelimit-remaining")
  const reset = Number(res.headers?.get("x-ratelimit-reset"))
  const retry = Number(res.headers?.get("retry-after"))
  const limited = res.status === 429 || (res.status === 403 && (remaining === "0" || retry > 0))
  let reason = "查询失败，请稍后重试"
  if (limited) {
    const when = new Date(reset * 1000)
    const wait = retry > 0 ? `${retry} 秒后重试`
      : remaining === "0" && reset > 0 && Number.isFinite(when.getTime())
        ? `额度预计于 ${when.toLocaleString("zh-CN")}（本机时间）重置`
        : "请稍后重试"
    reason = `请求受限，${wait}`
  } else if (res.status === 401 || res.status === 403) {
    reason = "访问被拒绝，请检查 GitHub 认证和 Actions 读取权限"
  }
  const hint = source === "匿名" ? "。可运行 gh auth status --hostname github.com 检查登录状态" : ""
  return unavailable(`http_${res.status}`, `GitHub Actions ${source}查询 HTTP ${res.status}，${reason}${hint}。`)
}

export async function verifyPushCiSuccess({
  githubRepo,
  workflowFile,
  fullSha,
  ciApiBaseUrl = OFFICIAL_CI_API_BASE_URL,
  githubToken = "",
  fetchImpl = globalThis.fetch,
  ghApi = queryWithGh,
}) {
  const base = String(ciApiBaseUrl).replace(/\/+$/, "")
  const official = base === OFFICIAL_CI_API_BASE_URL && githubRepo === OFFICIAL_GITHUB_REPO &&
    workflowFile === OFFICIAL_WORKFLOW_FILE
  if (!/^[a-f0-9]{40}$/i.test(fullSha)) return unavailable("invalid_sha", "无法核验完整提交 SHA。")
  const endpoint = `repos/${githubRepo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${fullSha}&event=push&per_page=20`
  const token = official && githubToken
  let source = token ? "环境变量认证" : "匿名"
  let res
  if (official && !token) {
    try {
      res = new Response(ghApi(endpoint))
      source = "gh"
    } catch {
      // gh is optional. Only fall back on command failure, never on a negative CI result.
    }
  }
  if (!res) {
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "tt-tactics-local-deploy/1.0" }
    if (token) headers.Authorization = `Bearer ${token}`
    try {
      res = await fetchImpl(`${base}/${endpoint}`, { headers, redirect: "error", signal: AbortSignal.timeout(15000) })
    } catch {
      return unavailable("network_error", `GitHub Actions ${source}查询失败，请检查网络连接。`)
    }
    if (!res.ok) return httpFailure(res, source)
  }
  const payload = await res.json().catch(() => null)
  if (!Array.isArray(payload?.workflow_runs)) {
    return unavailable("invalid_response", `GitHub Actions ${source}查询未返回有效运行列表。`)
  }
  const matching = payload.workflow_runs.filter((r) =>
    String(r?.head_sha || "").toLowerCase() === fullSha.toLowerCase() &&
    r.event === "push" && r.head_branch === "main" &&
    (!r.path || r.path === `.github/workflows/${workflowFile}`),
  )
  if (!matching.length) {
    return unavailable("missing", `未找到提交 ${fullSha.slice(0, 7)} 在 main 分支上的 ${workflowFile} push CI 运行记录。`)
  }
  if (matching.some((r) => !Number.isSafeInteger(r.run_number))) {
    return unavailable("invalid_response", "无法确认最新的 push CI 运行编号。")
  }
  const latest = matching.sort((a, b) => b.run_number - a.run_number || (b.run_attempt ?? 1) - (a.run_attempt ?? 1))[0]
  const ok = latest.status === "completed" && latest.conclusion === "success"
  return {
    ok,
    status: ok ? "success" : latest.status === "completed" ? latest.conclusion || "failed" : latest.status || "pending",
    message: ok
      ? `push CI 已通过（run #${latest.run_number}，查询方式：${source}）`
      : `提交 ${fullSha.slice(0, 7)} 的 push CI #${latest.run_number} 尚未成功（status=${latest.status}, conclusion=${latest.conclusion ?? "null"}）。`,
    run: {
      id: latest.id,
      runNumber: latest.run_number ?? null,
      htmlUrl: latest.html_url ?? null,
      conclusion: latest.conclusion ?? null,
      status: latest.status ?? null,
      updatedAt: latest.updated_at ?? null,
    },
  }
}
