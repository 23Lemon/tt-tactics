import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const github = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const hostedBaseline = 'f6162bdee7dca10332ba33091866c4b02d7eaac9'
const projectId = 'appgprj_6af9845eedd481918309c9918898a5e9'
const hosting = '.openai/hosting.json'
const release = '.openai/tt-tactics-release.json'
const sourcePaths = [
  '.gitignore', '.npmrc', 'AGENTS.md', 'PROJECT.md', 'README.md',
  'app', 'cloudflare-env.d.ts', 'components', 'components.json', 'db', 'docs/model-and-design.md',
  'drizzle', 'drizzle.config.ts', 'eslint.config.mjs', 'examples', 'hooks', 'lib', 'next.config.ts',
  'package-lock.json', 'package.json', 'postcss.config.mjs', 'public', 'scripts', 'tsconfig.json',
  'vendor', 'vite.config.ts', 'worker',
]
const commitPattern = /^[a-f0-9]{40}$/
const [sha, target, option, extra] = process.argv.slice(2)
if (!commitPattern.test(sha ?? '') || !target || extra || (option && option !== '--preview')) {
  throw new Error('Usage: node scripts/prepare-site-release.mjs <full GitHub SHA> <Sites checkout> [--preview]')
}
const site = realpathSync(resolve(target))

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function tree(cwd, commit, paths = []) {
  const entries = git(cwd, ['ls-tree', '-r', '-z', commit, '--', ...paths]).split('\0').filter(Boolean)
  return new Map(entries.map(entry => {
    const tab = entry.indexOf('\t')
    const file = entry.slice(tab + 1)
    const object = entry.slice(0, tab)
    if (!/^100(644|755) blob [a-f0-9]{40}$/.test(object)) throw new Error(`Unsupported git entry: ${file}`)
    return [file, object]
  }))
}

if (!relative(github, site).startsWith('..') || realpathSync(git(site, ['rev-parse', '--show-toplevel']).trim()) !== site) {
  throw new Error('Use a separate Sites source checkout.')
}
if (git(site, ['status', '--porcelain', '--untracked-files=all'])) {
  throw new Error('Open a clean Sites source checkout before preparing a release.')
}
const manifest = JSON.parse(readFileSync(join(site, hosting), 'utf8'))
if (manifest.project_id !== projectId || manifest.d1 !== 'DB' || manifest.static) {
  throw new Error('The checkout must retain the existing tt-tactics Worker hosting and DB binding.')
}
if (option !== '--preview') {
  const included = spawnSync('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], { cwd: github })
  if (included.status !== 0) throw new Error('Fetch GitHub main and select a commit already merged into it.')
}
const next = tree(github, sha, sourcePaths)
for (const required of ['app/page.tsx', 'app/rally/rally-workbench.jsx', 'package-lock.json']) {
  if (!next.has(required)) throw new Error(`The selected GitHub commit is missing ${required}.`)
}
const currentHead = git(site, ['rev-parse', 'HEAD']).trim()
const current = tree(site, currentHead)
if (currentHead !== hostedBaseline) {
  const marker = join(site, release)
  if (!existsSync(marker)) throw new Error('Sites has an unrecognized source baseline. Review the hosted changes first.')
  const previous = JSON.parse(readFileSync(marker, 'utf8')).githubCommit
  if (!commitPattern.test(previous ?? '')) throw new Error('The existing Sites source marker is invalid.')
  const expected = tree(github, previous, sourcePaths)
  const files = new Set([...expected.keys(), ...current.keys()])
  files.delete(hosting)
  files.delete(release)
  const diverged = [...files].filter(file => expected.get(file) !== current.get(file))
  if (diverged.length) throw new Error(`Sites source drift requires review:\n${diverged.join('\n')}`)
}

const stage = mkdtempSync(join(tmpdir(), 'tt-site-source-'))
try {
  const archive = join(stage, 'source.tar')
  const fd = openSync(archive, 'wx')
  try {
    const result = spawnSync('git', ['archive', '--format=tar', sha, ...sourcePaths], {
      cwd: github, stdio: ['ignore', fd, 'inherit'],
    })
    if (result.status !== 0) throw result.error ?? new Error('GitHub source archive failed.')
  } finally { closeSync(fd) }
  execFileSync('tar', ['-xf', archive, '-C', stage])
  for (const [file, object] of next) {
    if (current.get(file) === object) continue
    const to = join(site, file)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(join(stage, file), to)
  }
  for (const file of current.keys()) {
    if (file !== hosting && file !== release && !next.has(file)) rmSync(join(site, file))
  }
  if (option !== '--preview') writeFileSync(join(site, release), JSON.stringify({ githubCommit: sha }, null, 2) + '\n')
  console.log(`${option === '--preview' ? 'Prepared local preview' : 'Prepared Site release'} from GitHub ${sha}. Review the Site checkout diff before publishing.`)
} finally { rmSync(stage, { recursive: true, force: true }) }
