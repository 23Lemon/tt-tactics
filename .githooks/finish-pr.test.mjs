import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Real local Git, including worktree removal, push leases and the post-merge hook.
// Only GitHub metadata, the displayed remote URL and host-specific checks are stubbed.
function fixture(t, { squash = false, branch = 'antigravity/demo' } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'finish pr ')))
  t.after(() => fs.rmSync(tmp, { recursive: true }))
  const root = path.join(tmp, 'main repo')
  const dir = path.join(root, 'work', branch)
  const remote = path.join(tmp, 'remote.git')
  const env = {
    PATH: tmp + path.delimiter + process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: '23Lemon', GIT_COMMITTER_NAME: '23Lemon',
    GIT_AUTHOR_EMAIL: '30022861+23Lemon@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '30022861+23Lemon@users.noreply.github.com',
    REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
  }
  const stub = (name, code) => fs.writeFileSync(path.join(tmp, name), '#!/bin/sh\n' + code, { mode: 0o755 })
  stub('git', `if [ "$1 $2" = "remote get-url" ]; then echo "https://github.com/23Lemon/tt-tactics.git"; exit; fi
exec "$REAL_GIT" "$@"`)
  stub('gh', `case "$4" in
  */pulls/42) cat "$HOME/pr.json";;
  *state=open*) echo "\${SHARED:-[]}";;
  *) exit 1;;
esac`)
  stub('lsof', 'exit "${BUSY:-1}"')
  stub('mdfind', 'exit 0')
  const at = (cwd, ...args) => execFileSync('git', args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const git = (...args) => at(root, ...args)
  at(tmp, 'init', '-q', '--bare', '-b', 'main', remote)
  at(tmp, 'init', '-q', '-b', 'main', root)
  git('config', 'core.hooksPath', '.githooks')
  git('remote', 'add', 'origin', remote)
  fs.mkdirSync(path.join(root, '.githooks'))
  for (const file of ['finish-pr.mjs', 'worktree-safety.mjs', 'post-merge']) {
    fs.copyFileSync(new URL(file, import.meta.url), path.join(root, '.githooks', file))
  }
  // Git prepends its own exec-path before starting hooks. Keep the fixture's shims first.
  const hook = path.join(root, '.githooks/post-merge')
  fs.writeFileSync(hook, fs.readFileSync(hook, 'utf8').replace('set -eu', 'set -eu\nexport PATH="$HOME:$PATH"'))
  fs.writeFileSync(path.join(root, '.githooks/pre-push'),
    '#!/bin/sh\n[ -z "$RACE" ] || git --git-dir="$HOME/remote.git" update-ref refs/heads/' + branch + ' "$RACE"\n',
    { mode: 0o755 })
  fs.writeFileSync(path.join(root, '.gitignore'), '/work/\n/web/dist/\n.env*\n/outputs/\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  git('worktree', 'add', '-qb', branch, dir)
  fs.writeFileSync(path.join(dir, 'file'), 'merged')
  at(dir, 'add', 'file')
  at(dir, 'commit', '-qm', 'change')
  const head = at(dir, 'rev-parse', 'HEAD')
  git('push', '-qu', 'origin', branch)
  const message = 'Merge pull request #42 from 23Lemon/' + branch
  const parents = squash ? ['-p', base] : ['-p', base, '-p', head]
  const merge = git('commit-tree', head + '^{tree}', ...parents, '-m', message)
  git('push', '-q', 'origin', merge + ':refs/heads/main')
  const repo = { full_name: '23Lemon/tt-tactics' }
  const pr = { number: 42, merged: true, merged_at: '2026-01-01', merge_commit_sha: merge,
    base: { repo, ref: 'main' }, head: { repo, ref: branch, sha: head } }
  const save = () => fs.writeFileSync(path.join(tmp, 'pr.json'), JSON.stringify(pr))
  save()
  function finish(expected, ...args) {
    const result = spawnSync(process.execPath, ['.githooks/finish-pr.mjs', '42', ...args],
      { cwd: root, env, encoding: 'utf8' })
    const log = result.stdout + result.stderr
    assert.equal(result.status, expected, log)
    return log
  }
  return { root, dir, git, at, finish, env, branch, base, head, merge, pr, save, tmp, remote }
}

test('dry-run leaves all refs and files untouched, then fast-forward, preserve, clean and rerun', t => {
  const { root, dir, git, finish, base, merge, branch } = fixture(t)
  fs.mkdirSync(path.join(dir, 'work'))
  fs.writeFileSync(path.join(dir, 'work', '球路 1.png'), 'unique')
  assert.match(finish(1), /保留忽略文件/)
  const before = git('show-ref')
  assert.match(finish(0, '--dry-run', '--archive'), /先原样保留/)
  assert.equal(git('show-ref'), before)
  assert.equal(git('rev-parse', 'HEAD'), base)
  assert.ok(fs.existsSync(dir))
  assert.match(finish(0, '--apply', '--archive'), /验收通过/)
  const saved = fs.readdirSync(path.join(root, '.git')).find(f => f.startsWith('preserved-pr-42-'))
  assert.equal(fs.readFileSync(path.join(root, '.git', saved, 'work', '球路 1.png'), 'utf8'), 'unique')
  assert.equal(git('rev-parse', 'HEAD'), merge)
  assert.equal(git('branch', '--list', branch), '')
  assert.equal(git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch), '')
  assert.ok(!fs.existsSync(dir))
  assert.match(finish(0, '--apply'), /已不存在/)
})

test('sync is independent from unfinished edits and unique data', t => {
  const { dir, git, finish, merge, env, at, branch } = fixture(t)
  const file = path.join(dir, 'file')
  fs.writeFileSync(file, 'unsaved')
  assert.match(finish(1, '--apply'), /未提交/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'unsaved')
  assert.equal(git('rev-parse', 'HEAD'), merge)
  fs.writeFileSync(file, 'merged')
  fs.writeFileSync(path.join(dir, '.env.local'), 'private')
  assert.match(finish(1, '--apply', '--archive'), /保留忽略文件/)
  fs.unlinkSync(path.join(dir, '.env.local'))
  fs.mkdirSync(path.join(dir, 'work'))
  fs.writeFileSync(path.join(dir, 'work/data.sqlite'), 'user data')
  assert.match(finish(1, '--apply', '--archive'), /数据库/)
  fs.renameSync(path.join(dir, 'work/data.sqlite'), path.join(dir, 'untracked'))
  assert.match(finish(1, '--apply'), /未跟踪/)
  fs.unlinkSync(path.join(dir, 'untracked'))
  git('worktree', 'lock', dir)
  assert.match(finish(1, '--apply'), /锁定/)
  git('worktree', 'unlock', dir)
  env.BUSY = '0'
  assert.match(finish(1, '--apply'), /进程占用/)
  env.BUSY = '1'
  at(dir, 'commit', '--allow-empty', '-qm', 'extra')
  assert.match(finish(1, '--apply'), /其他提交/)
  assert.ok(git('ls-remote', '--heads', 'origin', 'refs/heads/' + branch))
})

test('refuse foreign, open, shared, dirty-main and advanced-remote cases', t => {
  const { root, dir, pr, save, git, base, branch, finish, env } = fixture(t)
  pr.merged = false
  save()
  assert.match(finish(1, '--apply'), /无法确认/)
  pr.merged = true
  pr.head.repo = { full_name: 'other/repo' }
  save()
  assert.match(finish(1, '--apply'), /无法确认/)
  pr.head.repo = pr.base.repo
  save()
  fs.writeFileSync(path.join(root, 'draft'), 'draft')
  assert.match(finish(1, '--apply'), /未提交/)
  assert.equal(git('rev-parse', 'HEAD'), base)
  fs.unlinkSync(path.join(root, 'draft'))
  env.SHARED = '[{}]'
  assert.match(finish(1, '--apply'), /其他 PR/)
  delete env.SHARED
  git('push', '-q', 'origin', 'main:refs/heads/' + branch)
  assert.match(finish(1, '--apply'), /远端 main 或源分支已变化/)
  assert.ok(fs.existsSync(dir))
})

test('identical squash tree, remote already absent, explicit keep', t => {
  const { dir, git, branch, finish } = fixture(t, { squash: true, branch: 'gemini/demo' })
  git('push', '-q', 'origin', ':refs/heads/' + branch)
  assert.match(finish(0, '--apply', '--keep'), /按要求保留/)
  assert.ok(fs.existsSync(dir))
  assert.match(finish(0, '--apply'), /验收通过/)
})

test('post-merge only acts on an opted-in checkout for the matching PR', t => {
  const { dir, git, branch } = fixture(t, { branch: 'codex/demo' })
  git('config', '--local', 'tt.autoFinish', 'true')
  git('merge', '--ff-only', 'origin/main')
  assert.equal(git('branch', '--list', branch), '')
  assert.ok(!fs.existsSync(dir))
})

test('default hook only reminds, links and hidden changes block removal', t => {
  const { root, dir, env, git, at, finish, tmp } = fixture(t)
  const result = spawnSync('git', ['merge', '--ff-only', 'origin/main'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout + result.stderr, /待收尾 #42/)
  assert.ok(fs.existsSync(dir))
  fs.mkdirSync(path.join(tmp, '.local/bin'), { recursive: true })
  const link = path.join(tmp, '.local/bin/tt-deploy')
  fs.symlinkSync(path.join(dir, 'file'), link)
  assert.match(finish(1), /外部软链接/)
  fs.unlinkSync(link)
  git('config', '--local', 'credential.https://github.com.helper', dir + '/gh')
  assert.match(finish(1), /Git 配置依赖/)
  git('config', '--local', '--unset', 'credential.https://github.com.helper')
  at(dir, 'update-index', '--assume-unchanged', 'file')
  fs.writeFileSync(path.join(dir, 'file'), 'hidden changes')
  assert.match(finish(1, '--apply'), /索引含隐藏状态/)
  assert.equal(fs.readFileSync(path.join(dir, 'file'), 'utf8'), 'hidden changes')
})

test('an interrupted push preserves local branch, and the lease rejects concurrent changes', t => {
  const { dir, git, finish, head, merge, branch, env } = fixture(t)
  env.RACE = merge
  assert.match(finish(1, '--apply'), /push 失败/)
  assert.equal(git('rev-parse', branch), head)
  assert.ok(!fs.existsSync(dir))
  assert.ok(git('ls-remote', '--heads', 'origin', branch).startsWith(merge))
})

test('a squash with a different tree is not accepted', t => {
  const { git, finish, pr, save, dir, base } = fixture(t, { squash: true })
  pr.merge_commit_sha = base
  save()
  assert.match(finish(1, '--apply'), /无法证明完整纳入/)
  assert.ok(fs.existsSync(dir))
  assert.ok(git('branch', '--list', pr.head.ref))
})

test('original checkout may switch back only from the exact completed task', t => {
  const { dir, git, branch, finish, merge } = fixture(t)
  git('worktree', 'remove', dir)
  git('switch', '-q', branch)
  assert.match(finish(0), /原目录需切回/)
  assert.equal(git('branch', '--show-current'), branch)
  assert.match(finish(0, '--apply'), /验收通过/)
  assert.equal(git('branch', '--show-current'), 'main')
  assert.equal(git('rev-parse', 'HEAD'), merge)
})

test('other worktrees on the same commit are untouched, even when they have local edits', t => {
  const { root, git, finish, head } = fixture(t)
  const review = path.join(root, 'work/codex/review')
  git('worktree', 'add', '-qb', 'codex/review', review, head)
  fs.writeFileSync(path.join(review, 'file'), 'keep')
  assert.match(finish(0, '--apply'), /验收通过/)
  assert.equal(fs.readFileSync(path.join(review, 'file'), 'utf8'), 'keep')
  assert.equal(git('rev-parse', 'codex/review'), head)
})
