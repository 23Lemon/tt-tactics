# 独立自托管站上线前人工核验、发布与回滚清单

本文档贯彻「**构建自动化，生产发布与回退人工批准**」治理原则。CI 流水线仅负责自动执行构建、单测、恢复演练与配置审计，**严禁自动发布到生产服务器**。在完成以下全部人工核验并获得维护者明确授权前，不得执行线上发布或对外开放真实账号服务。

---

## 一、上线前前置授权与门禁清单（全部勾选后方可进入发布）

### 1. 正式域名与 HTTPS 门禁
- [ ] 已购置并完成正式域名 DNS 解析，指向目标轻量云服务器。
- [ ] 已基于 [deploy/caddy/Caddyfile.production.template](caddy/Caddyfile.production.template) 在宿主机 `/srv/tt-tactics/caddy/` 生成正式配置并同步至 `/etc/caddy/Caddyfile`。
- [ ] 已以 `caddy` 服务用户（而非 `root`）通过 `caddy validate`，并平滑 `reload` 完成自动 HTTPS 证书签发。
- [ ] 已确认 HTTPS 生效、HTTP 自动跳转 HTTPS、HSTS 与 `/admin*` 防缓存/防索引响应头生效。
- [ ] 已确认未启用 HTTPS 前不放开 `/api/*` 与用户登录。

### 2. 生产环境变量与密钥安全
- [ ] 已在宿主机受限目录 `/srv/tt-tactics/env/server.env` 独立维护生产变量（文件权限 `0600`，严禁入库或打入容器镜像）。
- [ ] `AUTH_SECRET` 为独立生成的 ≥ 32 位高熵随机密钥，无占位值。
- [ ] `HOST=127.0.0.1`（严禁 `0.0.0.0`），确认宿主机公网监听检查中无 `0.0.0.0:3001`。
- [ ] `APP_ORIGIN` 已设为正式 `https://<正式域名>`，与浏览器访问源严格同源。
- [ ] `ADMIN_USER_IDS` 仅包含已核对的服务端稳定管理员用户 ID，并已完成 TOTP 双因素绑定与恢复码离线保管。
- [ ] `DB_PATH` 与 `REVOCATION_LEDGER_PATH` 指向宿主机 `/srv/tt-tactics/data/` 下**不同文件**，宿主机目录属主与容器非 root UID/GID 对齐且非全局可写。
- [ ] `BACKUP_DIR=/srv/tt-tactics/backups` 与独立于备份卷的状态目录 `/srv/tt-tactics/logs/backup-status`（容器内单独只读挂载为 `/srv/tt-tactics/backup-status:ro`，`BACKUP_STATUS_PATH=/srv/tt-tactics/backup-status/backup-status.json`）已分别挂载，确保备份卷只读/满盘时热备脚本仍可写入 `status: "failed"` 并供 `/admin` 立即读取。
- [ ] 已明确并接受**双卷同时故障限制**：若备份卷（`/srv/tt-tactics/backups`）与独立状态目录（`/srv/tt-tactics/logs/backup-status`）同时不可写或损坏，`/admin` 无法从磁盘读取到更新后的失败状态（将暂留旧状态直至状态卷恢复）；此时须依赖热备脚本非零退出（`exit 1`）与 `sqlite-hot-backup` / `sqlite-backup-status-write` 双告警及时介入。

### 3. 外部服务接入与单独授权（未授权前不可启用真实生产认证）
- [ ] 已另行评估、授权并接入真实发信服务（替换本地内存模拟邮件适配器，且日志/库中继续严禁落明文链接、验证码或令牌）。
- [ ] 已另行评审并解除 `server/src/config.mjs` 中为防误上线设置的本地模拟 `NODE_ENV=production` / 非回环拦截门禁（单独提交 PR 审查）。
- [ ] 已评估并决定是否接入真实加密异地 30 天备份存储适配器（`server/src/backup-offsite.mjs` 契约）及独立离线保管加密密钥。
- [ ] 已评估并决定是否接入真实告警通知适配器（`server/src/alerts.mjs` 契约：覆盖宕机、TLS 证书、资源与流量、服务异常、部署失败、备份失败六类去重告警）。

### 4. 发布前自动化检查与本地演练核对
- [ ] 目标合并提交的 GitHub Actions 构建工作流（`.github/workflows/independent-site-build.yml`）全绿。
- [ ] 根目录 `npm test`、`npm run test:web`、`cd server && npm test` 全量通过。
- [ ] 本地热备与恢复防复活演练（`cd server && npm run verify:restore`）通过（覆盖注销、停用、普通撤销会话、旧密码/恢复码零复活及缺失/篡改账本阻断启动）。
- [ ] 本地同源 Caddy + 真实浏览器联测（`node web/test/browser-batch8-caddy-walkthrough.mjs`）通过（覆盖登录 `Origin`/`Cookie`、套路同步、回收站/注销及 `/admin` 在旧成功备份仍在时明确显示最近一次备份失败）。

---

## 二、人工批准发布步骤（单机轻量部署）

1. **记录发布基线**：记录当前线上镜像 Tag、静态资源版本及目标 Git `main` 提交 SHA。
2. **先执行在线热备（强制）**：在任何容器升级或 Drizzle 迁移前，先在宿主机执行在线一致性热备：
   ```sh
   sh /srv/tt-tactics/app/deploy/scripts/backup-cron.sh
   ```
   核对输出 `"ok": true`、`"verified": true`、`"statusWriteOk": true` 以及 `/srv/tt-tactics/logs/backup-status/backup-status.json` 状态为 `"ok"`。
3. **备份独立撤销账本只读副本（仅作审计留档，严禁在回滚时用旧账本覆盖新账本）**。
4. **同步前端静态产物**：将已审核构建的 `web/dist/` 原子切换同步至 `/srv/tt-tactics/web/`（先写临时目录再切换，避免半更新状态）。
5. **启动/切换回环容器**：
   ```sh
   docker compose -f /srv/tt-tactics/app/deploy/docker-compose.yml up -d
   ```
6. **上线后冒烟核验**：
   - `curl -fsS http://127.0.0.1:3001/api/health` 返回 `{"status":"ok"}` 且含 `Cache-Control: no-store`。
   - 公网 HTTPS 访问 `https://<正式域名>/api/health` 返回 `{"status":"ok"}`；`/api/routines` 未登录返回 `401`。
   - 检查 `ss -tlnp` 确认 `3001` 仅监听 `127.0.0.1`，无 `0.0.0.0:3001`。
   - 核验浏览器经正式域名登录 Cookie 含 `HttpOnly; Secure; SameSite=Lax`，管理员 TOTP 登录 `/admin` 响应含 `no-store`、`noindex`、`X-Frame-Options: DENY`，且「最近备份状态」如实显示最近热备结果。
   - 确认现有 GitHub Pages 与 ChatGPT Site 入口完全不受影响。

---

## 三、人工批准回滚与灾备恢复清单

### 场景 A：仅应用代码/镜像回退（数据库结构向后兼容）
1. 停止当前容器：`docker compose -f /srv/tt-tactics/app/deploy/docker-compose.yml stop tt-tactics-api`。
2. 切回上一个已验证镜像 Tag 与上一个已验证 `/srv/tt-tactics/web/` 静态产物目录。
3. 重新启动容器并复验 `/api/health`、仅回环监听与核心读写。

### 场景 B：需从 SQLite 历史在线热备回滚主库（强防复活约束）
> **红线警告**：回滚主业务库 `tt-tactics.sqlite` 时，**严禁回滚、删除或替换独立持久撤销账本 `revocation-ledger.sqlite`**！必须保留最新完整独立撤销账本，由服务端启动前强制校验 HMAC 链并幂等重放，确保已注销账号、已停用账号及已撤销普通/管理会话均不复活。

1. **停写停服**：停止 `tt-tactics-api` 容器，确认无残留进程持有 `tt-tactics.sqlite` 句柄。
2. **留存故障现场**：将当前主库及其 `-wal` / `-shm` 移至隔离目录（勿直接覆盖丢失现场）。
3. **核验目标热备完整性**：确认所选 `/srv/tt-tactics/backups/tt-tactics-backup-*.sqlite` 对应的 `.manifest.json` SHA-256 与 `PRAGMA integrity_check` 为 `ok`。
4. **还原主库文件（不含旧 `-wal`/`-shm`，不触碰独立撤销账本）**：
   - 将目标热备文件复制到 `/srv/tt-tactics/data/tt-tactics.sqlite` 并对齐非 root 属主与 `0640` 权限。
   - 确保目标位置无遗留旧 `-wal` / `-shm` 文件。
5. **启用强制账本校验启动**：
   - 设置 `REVOCATION_LEDGER_REQUIRE_EXISTING=true` 后启动容器（账本缺失、损坏、篡改或被截断时容器将直接拒绝绑定端口并退出）。
6. **回滚后必检项**：
   - 核对容器健康检查通过，启动重放无报错。
   - 核验恢复后：旧已注销账号不可登录/会话失效、旧已停用账号仍保持停用、普通撤销会话不可复活、存活账号数据完整。
   - 立即补跑一次在线热备并确认 `/admin` 显示最新热备状态正常；若失败则立即排查并响应告警。
