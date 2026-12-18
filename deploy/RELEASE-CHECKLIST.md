# 独立自托管站上线前人工核验、发布与回滚清单

本文档贯彻「**构建自动化，生产发布与回退人工批准**」治理原则。CI 流水线（[.github/workflows/independent-site-build.yml](../.github/workflows/independent-site-build.yml)）仅负责自动执行构建、单测、封闭联测、恢复演练与镜像构建校验，**严禁自动发布到生产服务器**。在完成以下全部人工核验并获得维护者明确授权前，不得执行线上发布或对外开放真实账号服务。

> 当前仓库状态：第 1–8 批均已合入 `main`（第 8 批 #47）；第 9 批完成独立站生产运行模式门禁、安全硬化、Resend 免费套餐服务端适配、版本化构建、静态产物原子切换、受控迁移与封闭容器联测脚本，待评审合入；真实域名解析、自动 HTTPS、真实 Resend 发信与生产实机上线归属第 10 批人工执行与授权。

---

## 一、上线前前置授权与门禁清单（全部勾选后方可进入发布）

### 1. 正式域名与 HTTPS 门禁
- [ ] 已购置并完成正式域名 DNS 解析，指向目标轻量云服务器。
- [ ] 已基于 [deploy/caddy/Caddyfile.production.template](caddy/Caddyfile.production.template) 在宿主机 `/srv/tt-tactics/caddy/` 生成正式配置并同步至 `/etc/caddy/Caddyfile`。
- [ ] 已以 `caddy` 服务用户（而非 `root`）通过 `caddy validate`，并平滑 `reload` 完成自动 HTTPS 证书签发。
- [ ] 已确认 HTTPS 生效、HTTP 自动跳转 HTTPS、HSTS、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、Caddy 日志脱敏过滤器（屏蔽 `token`/`resetToken`/`Cookie`/`Authorization`/`Referer`/`Location`）与 `/admin*` 防缓存/防索引响应头生效，且 `/api/*` 反代传递 `X-Real-IP {remote_host}` 并剥离客户端伪造的 `X-Forwarded-Host`。
- [ ] 已确认未启用 HTTPS 前不放开 `/api/*` 与用户登录。

### 2. 生产环境变量、运行模式与密钥安全
- [ ] 已在宿主机受限目录 `/srv/tt-tactics/env/server.env` 独立维护生产变量（文件权限 `0600`，属主与部署用户对齐，严禁入库或打入容器镜像）。
- [ ] 已显式启用生产三元门禁：`NODE_ENV=production`、`APP_RUNTIME_MODE=production`、`ENABLE_PRODUCTION_RUNTIME=true`（缺任一项默认安全关闭）。
- [ ] `AUTH_SECRET` 为独立生成的 ≥ 32 位高熵随机密钥（`openssl rand -hex 32`），无占位值或低熵重复字符。
- [ ] `HOST=127.0.0.1`（严禁 `0.0.0.0`），`TRUST_PROXY=loopback`，确认宿主机公网监听检查中无 `0.0.0.0:3001`。
- [ ] `APP_ORIGIN` 已设为正式精确 `https://<正式域名>`（无路径、无尾斜杠、非 IP、非回环、非占位域名），与浏览器访问源严格同源。
- [ ] `ADMIN_USER_IDS` 仅包含已核对的服务端稳定管理员用户 ID，并已完成 TOTP 双因素绑定与恢复码离线保管。
- [ ] `DB_PATH` 与 `REVOCATION_LEDGER_PATH` 显式指向宿主机 `/srv/tt-tactics/data/` 下**不同文件**，宿主机目录权限 `0750` 且属主与容器非 root `APP_UID:APP_GID` 对齐，禁止全局可写；服务启动、独立迁移与热备入口已通过仅收紧 `umask`（至少 `0027`）保证新建库/账本/WAL/SHM/备份/清单/状态/告警文件不宽于 `0640`；若宿主机存在升级前旧文件，已人工核验权限并对过宽（如 `0644`）目标文件按需执行 `chmod o-rwx`（不自动递归修改、不放宽已有 `0600`）。全新空库首次启动可临时使用 `REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true` 创建并绑定账本，初始化完成后立即移除该变量（生产常态默认强制要求账本已存在，且已有数据的主库绝不允许静默重建账本）。
- [ ] `BACKUP_DIR=/srv/tt-tactics/backups` 与独立于备份卷的状态目录 `/srv/tt-tactics/logs/backup-status`（容器内单独只读挂载为 `/srv/tt-tactics/backup-status:ro`，`BACKUP_STATUS_PATH=/srv/tt-tactics/backup-status/backup-status.json`）已分别挂载，确保备份卷只读/满盘时热备脚本仍可写入 `status: "failed"` 并供 `/admin` 立即读取。
- [ ] 已明确并接受**双卷同时故障限制**：若备份卷（`/srv/tt-tactics/backups`）与独立状态目录（`/srv/tt-tactics/logs/backup-status`）同时不可写或损坏，`/admin` 无法从磁盘读取到更新后的失败状态（将暂留旧状态直至状态卷恢复）；此时须依赖热备脚本非零退出（`exit 1`）与 `sqlite-hot-backup` / `sqlite-backup-status-write` 双告警及时介入。

### 3. 外部服务与第 10 批运行接口核对
- [ ] **Resend 真实发信（生产必需）**：已在 Resend 完成正式发信域名 SPF/DKIM 验证，已显式配置 `MAIL_PROVIDER=resend`、`RESEND_API_KEY` 为真实高熵非占位密钥、`MAIL_FROM` 为已验证正式域名地址（禁止 `resend.dev`）、`MAIL_BRAND_NAME` 与 `MAIL_SITE_URL`（等于 `APP_ORIGIN`）已核对、`MAIL_DAILY_LIMIT=90`（硬上限 `100`）/ `MAIL_MONTHLY_LIMIT=2700`（硬上限 `3000`）保守限额保护已启用。
- [ ] **加密异地 30 天备份接口（可选另行授权）**：如需启用，须按 `server/src/backup-offsite.mjs` 契约接入目标存储适配器并独立离线保管 ≥ 32 字节加密密钥。
- [ ] **六类去重告警接口（可选另行授权）**：如需启用，须按 `server/src/alerts.mjs` 契约（`downtime`、`tls_cert`、`resource_traffic`、`service_error`、`deploy_failed`、`backup_failed`）接入通知通道（默认支持本地 `ALERT_LOG_PATH` JSONL 与 `ALERT_STATE_PATH` 冷却去重状态）。
- [ ] **宿主机依赖与权限已就绪**：已安装 Docker Engine + Compose v2、Caddy v2、Node.js ≥ 22.13（宿主机定时热备脚本使用）与 `flock`；`/srv/tt-tactics`（建议 `0751`/`0755` 或同组 `0750`）、`/srv/tt-tactics/releases/web` 与 `/srv/tt-tactics/web` 软链接对 `caddy` 服务用户具备遍历与只读权限（目录 `0755`、文件 `0644`，无全局写）。

### 4. 发布前自动化检查与实机封闭演练核对
- [ ] 目标合并提交的 GitHub Actions 构建工作流（`.github/workflows/independent-site-build.yml`）全绿。
- [ ] 根目录 `npm test`、`npm run test:web`、`cd server && npm test` 全量通过。
- [ ] 已按 [deploy/CLOSED-VERIFICATION.md](CLOSED-VERIFICATION.md) 在目标 Docker 环境实跑版本化镜像构建、只读非 root 容器内 `node scripts/closed-e2e-verify.mjs` 与 `node scripts/verify-restore.mjs` 且全部通过。
- [ ] 如具备本地 Caddy 与 Chrome，已核对 `node web/test/browser-batch8-caddy-walkthrough.mjs` 与相关无头浏览器回归演练。

---

## 二、人工批准发布与升级步骤（单机轻量部署）

1. **记录发布基线**：记录当前线上镜像版本标签（`TT_SERVER_IMAGE`）、当前静态版本（`sh /srv/tt-tactics/app/deploy/scripts/switch-web-release.sh status`）及目标 Git `main` 提交 SHA。
2. **先执行在线热备（强制）**：在任何容器升级或 Drizzle 迁移前，先在宿主机执行在线一致性热备：
   ```sh
   sh /srv/tt-tactics/app/deploy/scripts/backup-cron.sh
   ```
   核对输出 `"ok": true`、`"verified": true`、`"statusWriteOk": true` 以及 `/srv/tt-tactics/logs/backup-status/backup-status.json` 状态为 `"ok"`。
3. **留存独立撤销账本只读审计副本（严禁在回滚时用旧账本覆盖新账本）**。
4. **受控校验迁移（可选预检）**：使用目标版本镜像以只读根文件系统执行一次幂等迁移预检：
   ```sh
   docker compose -f /srv/tt-tactics/app/deploy/docker-compose.yml run --rm --no-deps tt-tactics-api node scripts/migrate.mjs
   ```
   核对输出 `"ok": true`、`"journalMode": "wal"`、`"integrity": "ok"`。
5. **原子切换前端静态产物**：将已审核构建且含 `build-meta.json` 的 `web/dist/` 原子切换至 `/srv/tt-tactics/web`：
   ```sh
   sh /srv/tt-tactics/app/deploy/scripts/switch-web-release.sh deploy <已校验-web-dist-路径> <版本号>
   ```
6. **版本化启动/切换回环容器**：
   ```sh
   TT_SERVER_IMAGE="tt-tactics-server:<版本号>" \
     docker compose -f /srv/tt-tactics/app/deploy/docker-compose.yml up -d
   ```
7. **上线后冒烟核验**：
   - `curl -fsS http://127.0.0.1:3001/api/health` 返回 `{"status":"ok"}` 且含 `Cache-Control: no-store`。
   - `docker inspect --format '{{.State.Health.Status}}' tt-tactics-api` 为 `healthy`。
   - 公网 HTTPS 访问 `https://<正式域名>/api/health` 返回 `{"status":"ok"}`；`https://<正式域名>/build-meta.json` 返回目标版本号且 `Cache-Control: no-cache`；`/api/routines` 未登录返回 `401`。
   - 检查 `ss -tlnp` 确认 `3001` 仅监听 `127.0.0.1`，无 `0.0.0.0:3001`。
   - 核验浏览器经正式域名登录 Cookie 含 `__Secure-better-auth.session_token`（`HttpOnly; Secure; SameSite=Lax`），管理员 TOTP 登录 Cookie 含 `__Secure-tt_admin_session`（`HttpOnly; Secure; SameSite=Strict; Path=/api/admin`），`/admin` 响应含 `no-store`、`noindex`、`X-Frame-Options: DENY`，且「最近备份状态」如实显示最近热备结果。
   - 使用受控测试账号实测一次真实邮件链接（验证/重置）点击跳转回独立站并可用。
   - 确认现有 GitHub Pages 与 ChatGPT Site 入口完全不受影响。

---

## 三、人工批准回滚与灾备恢复清单

### 场景 A：仅应用代码/镜像与静态前端回退（数据库结构向后兼容）
1. 回滚静态前端软链接至上一版本：
   ```sh
   sh /srv/tt-tactics/app/deploy/scripts/switch-web-release.sh rollback
   ```
2. 停止当前容器并切回上一个已验证镜像版本标签：
   ```sh
   TT_SERVER_IMAGE="tt-tactics-server:<上一已验证版本>" \
     docker compose -f /srv/tt-tactics/app/deploy/docker-compose.yml up -d
   ```
3. 复验 `/api/health`、`/build-meta.json`、容器 `healthy`、仅回环监听与核心读写。

### 场景 B：需从 SQLite 历史在线热备回滚主库（强防复活约束）
> **红线警告**：回滚主业务库 `tt-tactics.sqlite` 时，**严禁回滚、删除或替换独立持久撤销账本 `revocation-ledger.sqlite`**！必须保留最新完整独立撤销账本，由服务端启动前强制校验 HMAC 链并幂等重放，确保已注销账号、已停用账号及已撤销普通/管理会话均不复活。

1. **停写停服**：停止 `tt-tactics-api` 容器，确认无残留进程持有 `tt-tactics.sqlite` 句柄。
2. **留存故障现场**：将当前主库及其 `-wal` / `-shm` 移至隔离目录（勿直接覆盖丢失现场）。
3. **核验目标热备完整性**：确认所选 `/srv/tt-tactics/backups/tt-tactics-backup-*.sqlite` 对应的 `.manifest.json` SHA-256 与 `PRAGMA integrity_check` 为 `ok`。
4. **还原主库文件（不含旧 `-wal`/`-shm`，不触碰独立撤销账本）**：
   - 将目标热备文件复制到 `/srv/tt-tactics/data/tt-tactics.sqlite` 并对齐非 root 属主与 `0640` 权限。
   - 确保目标位置无遗留旧 `-wal` / `-shm` 文件。
5. **启用强制账本校验启动**：
   - 设置 `REVOCATION_LEDGER_REQUIRE_EXISTING=true` 后启动目标版本容器（账本缺失、损坏、篡改或被截断时容器将直接拒绝绑定端口并退出）。
6. **回滚后必检项**：
   - 核对容器健康检查通过，启动重放无报错。
   - 核验恢复后：旧已注销账号不可登录/会话失效、旧已停用账号仍保持停用、普通撤销会话不可复活、存活账号数据完整。
   - **邮件额度对账（必做）**：由于 `mail_quota_counters` 位于主业务库，主库回退会同步回退本地当日/当月已发计数；重新放开流量前须核对 Resend 控制台当日/当月实际发送量，必要时临时调低 `MAIL_DAILY_LIMIT` / `MAIL_MONTHLY_LIMIT` 以防超出免费套餐 `100/日`、`3000/月` 上限。
   - 立即补跑一次在线热备并确认 `/admin` 显示最新热备状态正常；若失败则立即排查并响应告警。
