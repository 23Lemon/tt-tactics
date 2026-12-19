import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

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

export async function verifyPushCiSuccess({
  githubRepo,
  workflowFile,
  fullSha,
  ciApiBaseUrl = "https://api.github.com",
  githubToken = "",
  fetchImpl = globalThis.fetch,
}) {
  const base = String(ciApiBaseUrl).replace(/\/+$/, "")
  const url = `${base}/repos/${githubRepo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(fullSha)}&event=push&per_page=20`
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "tt-tactics-local-deploy/1.0",
  }
  // Security: NEVER send a real GitHub token to any non-official API endpoint!
  if (githubToken && base === "https://api.github.com") {
    headers.Authorization = `Bearer ${githubToken}`
  }

  let res
  try {
    res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) })
  } catch (error) {
    return {
      ok: false,
      status: "network_error",
      message: `查询 GitHub Actions CI 状态失败：${error?.message || String(error)}`,
      run: null,
    }
  }

  if (!res.ok) {
    return {
      ok: false,
      status: `http_${res.status}`,
      message: `查询 GitHub Actions CI 状态返回 HTTP ${res.status}（如触发匿名限流可临时设置 GITHUB_TOKEN）。`,
      run: null,
    }
  }

  const payload = await res.json().catch(() => null)
  const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : []

  const matchingRuns = runs.filter(
    (r) =>
      String(r?.head_sha || "").toLowerCase() === fullSha.toLowerCase() &&
      r?.event === "push" &&
      r?.head_branch === "main",
  )

  const successfulRun = matchingRuns.find((r) => r?.status === "completed" && r?.conclusion === "success")
  if (successfulRun) {
    return {
      ok: true,
      status: "success",
      message: `push CI 已通过（run #${successfulRun.run_number ?? successfulRun.id}）`,
      run: {
        id: successfulRun.id,
        runNumber: successfulRun.run_number ?? null,
        htmlUrl: successfulRun.html_url ?? null,
        conclusion: successfulRun.conclusion,
        status: successfulRun.status,
        updatedAt: successfulRun.updated_at ?? null,
      },
    }
  }

  const latest = matchingRuns[0] || null
  if (!latest) {
    return {
      ok: false,
      status: "missing",
      message: `未找到提交 ${fullSha.slice(0, 7)} 在 main 分支上的 ${workflowFile} push CI 运行记录。`,
      run: null,
    }
  }

  return {
    ok: false,
    status: latest.status === "completed" ? latest.conclusion || "failed" : latest.status || "pending",
    message: `提交 ${fullSha.slice(0, 7)} 的 push CI 尚未成功（status=${latest.status}, conclusion=${latest.conclusion ?? "null"}）。`,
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
