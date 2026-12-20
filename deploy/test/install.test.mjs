import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))

test("install migrates the worktree link, survives checkout removal and protects unrelated files", t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tt deploy ")))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const cwd = path.join(home, "test checkout")
  const env = { ...process.env, HOME: home }
  const run = (cmd, args, dir = cwd, input = "") =>
    execFileSync(cmd, args, { cwd: dir, env, input, encoding: "utf8", stdio: "pipe" })
  run("git", ["clone", "--quiet", "--no-checkout", "--shared", root, cwd], home)
  const git = (...args) => run("git", args)
  for (const ref of ["refs/heads/main", "refs/remotes/origin/main"]) git("update-ref", ref, "HEAD")
  const install = () => run(process.execPath, [path.join(root, "deploy/local/install.mjs")])
  const cli = path.join(home, ".local/bin/tt-deploy")
  fs.mkdirSync(path.dirname(cli), { recursive: true })
  fs.symlinkSync(path.join(cwd, "deploy/scripts/tt-deploy"), cli)
  install()
  const first = fs.realpathSync(cli)
  assert.ok(first.startsWith(path.join(home, ".local/share/tt-deploy/release-")))
  install()
  assert.notEqual(fs.realpathSync(cli), first)
  fs.unlinkSync(cli)
  fs.writeFileSync(cli, "preserve")
  assert.throws(install, /保留已有入口/)
  assert.equal(fs.readFileSync(cli, "utf8"), "preserve")
  fs.unlinkSync(cli)
  install()
  fs.renameSync(cwd, cwd + "-moved")
  assert.match(run(cli, ["help"], home), /tt-deploy status/)
  if (process.platform === "darwin") {
    assert.match(run(path.join(home, "Applications/TT-Tactics-Deploy.command"), [], home, "0\n"), /部署助手/)
  }
})
