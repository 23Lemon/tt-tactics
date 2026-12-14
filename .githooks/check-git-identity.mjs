#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'

const LOCAL_EMAIL_SUFFIXES = [
  '.local',
  '.localdomain',
  '.lan',
  '.home',
  '.internal',
  '.localhost',
]
const NOREPLY_EMAIL_RE = /^(\d+\+)?[a-z0-9-]+@users\.noreply\.github\.com$/i
const GITHUB_WEB_COMMITTER_EMAIL = 'noreply@github.com'
const ZERO_SHA = '0000000000000000000000000000000000000000'

function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (err) {
    if (allowFail) return ''
    throw err
  }
}

function getConfig(key) {
  return git(['config', '--get', key], { allowFail: true })
}

function getOsRealName() {
  if (process.platform !== 'darwin') return ''
  try {
    return execFileSync('id', ['-F'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

function getHostVariants() {
  const host = (os.hostname() || '').trim().toLowerCase()
  const shortHost = host.replace(/\.local$/i, '')
  return [...new Set([host, shortHost].filter((v) => v && v.length >= 3))]
}

function parseIdent(ident) {
  const match = /^(.+?)\s+<([^>]+)>/.exec(ident || '')
  if (!match) return null
  return { name: match[1].trim(), email: match[2].trim() }
}

function loadPolicy() {
  const requireNoreplyRaw = getConfig('hooks.requireNoreply').toLowerCase()
  return {
    requireNoreply: requireNoreplyRaw !== 'false',
    expectedName: getConfig('hooks.expectedName'),
    expectedEmail: getConfig('hooks.expectedEmail'),
    osRealName: getOsRealName(),
    hostVariants: getHostVariants(),
  }
}

function checkEmail(email, policy, { allowGitHubWeb = false } = {}) {
  if (!email || !email.includes('@') || /\s/.test(email)) {
    return `invalid or empty email "${email || ''}"`
  }
  const lower = email.toLowerCase()
  if (allowGitHubWeb && lower === GITHUB_WEB_COMMITTER_EMAIL) {
    return ''
  }
  const domain = lower.slice(lower.lastIndexOf('@') + 1)
  if (
    LOCAL_EMAIL_SUFFIXES.some((suffix) => domain.endsWith(suffix)) ||
    domain === 'localhost'
  ) {
    return `local/machine email domain is forbidden (${email})`
  }
  for (const h of policy.hostVariants) {
    if (domain === h || domain.startsWith(`${h}.`)) {
      return `email domain matches local hostname (${email})`
    }
  }
  if (policy.requireNoreply && !NOREPLY_EMAIL_RE.test(email)) {
    return `expected a @users.noreply.github.com email, got ${email}`
  }
  if (
    policy.expectedEmail &&
    lower !== policy.expectedEmail.toLowerCase()
  ) {
    return `email (${email}) does not match configured hooks.expectedEmail (${policy.expectedEmail})`
  }
  return ''
}

function checkName(name, policy, { allowGitHubWeb = false } = {}) {
  if (!name) return 'author/committer name is empty'
  if (allowGitHubWeb && name === 'GitHub') return ''
  if (policy.expectedName && name !== policy.expectedName) {
    return `name (${name}) does not match configured hooks.expectedName (${policy.expectedName})`
  }
  if (policy.osRealName && name === policy.osRealName && name !== policy.expectedName) {
    return 'name matches local OS real name; use your public GitHub handle instead'
  }
  return ''
}

function checkMessage(message, policy, label = 'commit message') {
  const issues = []
  const cleaned = String(message || '')
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')

  if (
    policy.osRealName &&
    policy.osRealName !== policy.expectedName &&
    cleaned.includes(policy.osRealName)
  ) {
    issues.push(`${label}: contains local OS real name`)
  }

  for (const h of policy.hostVariants) {
    const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`@${escaped}(?:\\.local)?\\b`, 'i').test(cleaned)) {
      issues.push(`${label}: contains local hostname email`)
    }
  }

  for (const m of cleaned.matchAll(/\b[^\s<>()]+@[^\s<>()]+\b/g)) {
    const addr = m[0].replace(/[.,;:]+$/, '')
    const domain = addr.toLowerCase().slice(addr.lastIndexOf('@') + 1)
    if (
      LOCAL_EMAIL_SUFFIXES.some((suffix) => domain.endsWith(suffix)) ||
      domain === 'localhost'
    ) {
      issues.push(`${label}: contains local email (${addr})`)
    }
  }

  const trailerRe = /^(co-authored-by|signed-off-by|reviewed-by|acked-by):\s*(.+?)\s*<([^>]+)>/gim
  for (const m of cleaned.matchAll(trailerRe)) {
    const trailerKey = m[1]
    const trailerName = m[2].trim()
    const trailerEmail = m[3].trim()
    const emailErr = checkEmail(trailerEmail, { ...policy, expectedEmail: '' })
    if (emailErr) {
      issues.push(`${label}: invalid ${trailerKey} email: ${emailErr}`)
    }
    if (
      policy.osRealName &&
      trailerName === policy.osRealName &&
      trailerName !== policy.expectedName
    ) {
      issues.push(`${label}: ${trailerKey} contains local OS real name`)
    }
  }

  return issues
}

function checkPreCommit(policy) {
  const issues = []
  for (const [role, varName] of [
    ['Author', 'GIT_AUTHOR_IDENT'],
    ['Committer', 'GIT_COMMITTER_IDENT'],
  ]) {
    let raw = ''
    try {
      raw = git(['var', varName])
    } catch {
      issues.push(`${role}: unable to resolve ${varName} (configure user.name and user.email)`)
      continue
    }
    const ident = parseIdent(raw)
    if (!ident) {
      issues.push(`${role}: unparseable ${varName}`)
      continue
    }
    const nameErr = checkName(ident.name, policy)
    if (nameErr) issues.push(`${role}: ${nameErr}`)
    const emailErr = checkEmail(ident.email, policy)
    if (emailErr) issues.push(`${role}: ${emailErr}`)
  }
  return issues
}

function checkCommitMsg(msgFile, policy) {
  if (!msgFile) return ['commit-msg: missing commit message file argument']
  const content = readFileSync(msgFile, 'utf8')
  return checkMessage(content, policy, 'commit-msg')
}

function checkPrePush(remoteName, policy) {
  const stdin = readFileSync(0, 'utf8')
  const lines = stdin
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  const seen = new Set()
  const issues = []
  const remoteRefScope = remoteName ? `--remotes=${remoteName}` : '--remotes'

  for (const line of lines) {
    const [, localSha, , remoteSha] = line.split(/\s+/)
    if (!localSha || localSha === ZERO_SHA) continue

    let revArgs
    if (remoteSha && remoteSha !== ZERO_SHA) {
      revArgs = ['rev-list', `${remoteSha}..${localSha}`]
    } else {
      const hasRemoteRefs = Boolean(
        git(['for-each-ref', '--count=1', `refs/remotes/${remoteName || ''}`], { allowFail: true }),
      )
      revArgs = hasRemoteRefs
        ? ['rev-list', localSha, '--not', remoteRefScope]
        : ['rev-list', localSha]
    }

    const commits = git(revArgs, { allowFail: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)

    for (const sha of commits) {
      if (seen.has(sha)) continue
      seen.add(sha)

      const raw = git(['log', '-1', '--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%B', sha])
      const [an, ae, cn, ce, ...rest] = raw.split('\x1f')
      const body = rest.join('\x1f')
      const shortSha = sha.slice(0, 8)

      const commitPolicy = {
        ...policy,
        expectedName: '',
        expectedEmail:
          policy.expectedName && an === policy.expectedName ? policy.expectedEmail : '',
      }
      const anErr = checkName(an, commitPolicy)
      if (anErr) issues.push(`commit ${shortSha} Author: ${anErr}`)
      const aeErr = checkEmail(ae, commitPolicy)
      if (aeErr) issues.push(`commit ${shortSha} Author: ${aeErr}`)

      const isGitHubWebCommitter =
        cn === 'GitHub' && ce.toLowerCase() === GITHUB_WEB_COMMITTER_EMAIL
      if (!isGitHubWebCommitter) {
        const committerPolicy = {
          ...policy,
          expectedName: '',
          expectedEmail:
            policy.expectedName && cn === policy.expectedName ? policy.expectedEmail : '',
        }
        const cnErr = checkName(cn, committerPolicy, { allowGitHubWeb: true })
        if (cnErr) issues.push(`commit ${shortSha} Committer: ${cnErr}`)
        const ceErr = checkEmail(ce, committerPolicy, { allowGitHubWeb: true })
        if (ceErr) issues.push(`commit ${shortSha} Committer: ${ceErr}`)
      }

      issues.push(...checkMessage(body, policy, `commit ${shortSha} message`))
    }
  }

  return issues
}

function main() {
  const mode = process.argv[2]
  const policy = loadPolicy()
  let issues = []

  if (mode === 'pre-commit') {
    issues = checkPreCommit(policy)
  } else if (mode === 'commit-msg') {
    issues = checkCommitMsg(process.argv[3], policy)
  } else if (mode === 'pre-push') {
    issues = checkPrePush(process.argv[3], policy)
  } else {
    console.error(`Unknown mode: ${mode || '(empty)'}. Expected pre-commit | commit-msg | pre-push.`)
    process.exit(2)
  }

  if (issues.length > 0) {
    console.error('\n[git-identity-guard] Blocked due to Git identity / privacy policy violation:')
    for (const issue of issues) {
      console.error(`  - ${issue}`)
    }
    console.error('\nFix your repository Git identity before retrying:')
    console.error('  git config --local user.name "23Lemon"')
    console.error('  git config --local user.email "30022861+23Lemon@users.noreply.github.com"')
    console.error('  git config --local user.useConfigOnly true')
    console.error('  git var GIT_AUTHOR_IDENT && git var GIT_COMMITTER_IDENT\n')
    process.exit(1)
  }
}

main()
