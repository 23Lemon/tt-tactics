# 独立站后端服务（`server/`）

本目录承载独立自托管站的 Node.js（ESM）后端服务，采用独立依赖与锁文件，与仓库根目录依赖、GitHub Pages 与 ChatGPT Site 保持隔离。

完整技术方案与八批串行演进计划见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../DEPLOYMENT.md](../DEPLOYMENT.md)

## 当前范围（第 1–7 批已合并 + 第 8 批：容器编排、在线热备/异地/告警与恢复演练，待合并）

在第 1 批回环骨架与第 2 批核心云端同步（均已合并）的基础上，本批接入真实 Better Auth 认证与安全门禁：

- **运行与配置安全边界**：
  - 仅允许绑定本机回环地址（默认 `127.0.0.1:3001`）。
  - 认证密钥 `AUTH_SECRET`（或 `BETTER_AUTH_SECRET`）**无固定默认值**；未配置时默认拒绝访问（业务路由返回 `401`，`/api/auth/*` 与 `/api/admin/mfa/*`、`/api/admin/session*` 返回 `503`）。
  - 本批仅支持本机回环 + 内存模拟邮件验证，**严禁在 `NODE_ENV=production` 或非回环 `APP_ORIGIN` 下启用**。
- **增量持久化迁移（兼容第 2 批既有库）**：
  - 在不改写 `drizzle/0000_initial_sync.sql` 的前提下新增增量迁移 `drizzle/0001_auth_and_security.sql`，补充 Better Auth 核心表（`user`、`session`、`account`、`verification`）及安全表（`invite_codes`、`invite_redemptions`、`consumed_tokens`、`admin_mfa`、`admin_recovery_codes`、`admin_sessions`、`security_events`）。
  - `session.token`、`verification.identifier`、`invite_codes.code_hash`、`admin_recovery_codes.code_hash`、`admin_sessions.token_hash`、`consumed_tokens.token_hash` 均以单向摘要/HMAC 落库；管理员 TOTP 密钥以 AES-256-GCM 加密存储（`admin_mfa.secret_enc`），数据库与日志均不保存明文敏感链接、验证码或令牌。
- **邀请制注册、邮箱验证与账号安全**：
  - 默认邀请制注册（`AUTH_REGISTRATION_MODE=invite-only`），支持限次、限时、即时停用与 SQLite `BEGIN IMMEDIATE` 原子并发扣减；允许不同邮箱使用重复昵称。
  - 邮箱验证完成前禁止登录与全部云端业务读写（`/api/routines`、`/api/routines/import`、`/api/preferences` 均强制核验 `emailVerified === true`）；验证链接单次消费防重放。
  - 密码重置采用短时单用令牌，重置成功后立即撤销该账号全部普通会话与管理员会话并发送安全提醒。
  - 换绑邮箱须先校验当前密码，再经「原邮箱确认 → 新邮箱验证」两步完成，完成后撤销其他设备与管理员会话并向新旧邮箱同时发送安全提醒。
  - 异常安全提醒覆盖新设备/新环境登录、连续登录失败、密码修改/重置、换绑邮箱与管理员二次验证异常/恢复码消费；本地模拟邮件仅驻留内存供测试或封闭模拟读取，无任何公开取信 HTTP 端点。
- **多设备 30 天滑动会话**：
  - 普通用户会话默认 30 天有效期、按 1 天滑动窗口续期，并在业务接口请求中同步回传刷新 Cookie。
  - 提供多设备会话列表（仅返回不透明摘要与元信息，不暴露原始会话 Cookie 令牌）、单设备撤销（`POST /api/auth/revoke-session`）、撤销其他设备（`POST /api/auth/revoke-other-sessions`）、全部撤销（`POST /api/auth/revoke-sessions`）与登出（`POST /api/auth/sign-out`），严格按当前账号隔离。
- **管理员最小特权、TOTP 短会话与第 7 批私有管理接口**：
  - 管理员身份仅由服务端 `ADMIN_USER_IDS` 中的稳定用户 ID 指定，禁止客户端通过注册、资料更新或请求头自助提权。
  - 管理员须先完成密码校验 + `otpauth` TOTP 初始化与确认（`POST /api/admin/mfa/setup`、`POST /api/admin/mfa/confirm`），之后通过 TOTP（带时间步防重放）或一次性并发安全恢复码（`POST /api/admin/session/verify`）换取短管理会话 Cookie（默认 15 分钟，`HttpOnly` + `SameSite=Strict` + `Path=/api/admin`，绑定当前父 Better Auth 会话，父会话撤销即级联失效）。
  - 增量迁移 `drizzle/0003_admin_panel_and_metrics.sql` 在不改写 `0000`/`0001`/`0002` 的前提下新增 `account_controls`、`site_settings`、`daily_active_users`、`feature_usage_daily` 与 `admin_audit_logs` 表。
  - 新增并统一门禁保护 `GET /api/admin/overview`、`GET /api/admin/users`、`POST /api/admin/users/:userId/disable`、`POST /api/admin/users/:userId/enable`、`GET /api/admin/invites`、`POST /api/admin/invites`、`POST /api/admin/invites/:inviteId/disable`、`GET /api/admin/settings`、`PUT /api/admin/settings/registration`；全部 `/api/admin/*` 响应强制 `Cache-Control: private, no-store, no-cache, must-revalidate`、`Pragma: no-cache`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex, nofollow, noarchive` 与同源/防跨站校验。
  - 账号停用立即撤销目标账号全部普通会话与管理会话，并写入独立持久撤销账本（`ACCOUNT_DISABLED` / `ACCOUNT_ENABLED`）防止热备回滚复活（永久注销墓碑始终优先，停用前旧会话在恢复启用后仍不可复活；禁止管理员自停）；邀请码创建明文仅返回一次、库中仅存 HMAC 摘要；注册三模式（`open` / `invite-only` / `closed`）实时生效并持久化。
  - 账号列表与邀请码列表均支持 `limit` / `offset` 完整翻页；`/api/admin/users` 按严格白名单仅返回账号状态、脱敏邮箱与在线会话数（不查询也不返回逐人套路数或复盘数），日/周/月活、注册量、功能次数与套路/复盘总量仅在 `/api/admin/overview` 全站汇总输出；注册模式与账号停用状态读取遇数据库异常时强制失败关闭（`503 AUTH_STORAGE_UNAVAILABLE`），正常无设置记录时沿用初始配置；实时性能（无样本为 `null`）与如实反映真实/未知状态的最近备份信息不暴露宿主机绝对路径；严禁返回私人业务正文或提供代登接口（相关探针均返回 `404`）。
- **第 6 批 30 天回收站、7 天注销冷静期与独立持久撤销账本**：
  - 增量迁移 `drizzle/0002_trash_and_account_deletion.sql` 在不改写 `0000`/`0001` 的前提下为 `routines` 增加 `deleted_at`/`purge_after` 与索引，并新增 `account_deletions` 与 `ledger_sync_state` 表。
  - `DELETE /api/routines`（保持双版本校验与返回形态）将套路软删除至 30 天回收站；新增 `GET /api/routines/trash`、`POST /api/routines/trash/restore`、`DELETE /api/routines/trash`（双版本彻底删除）、`POST /api/routines/trash/empty`，严格按账号隔离且绝不影响在用套路；满 30 天即精确拒绝恢复（`410 TRASH_ITEM_EXPIRED`）并由启动与定时维护任务自动清理。
  - 新增 `GET /api/account/export`（导出含标准 v1–v7 `routineLibrary`、回收站、偏好与非敏感账号信息的完整 JSON）、`GET /api/account/deletion`、`POST /api/account/deletion/request`（须验证当前密码 + 确认邮箱，已启用 TOTP 的管理员同时校验动态码/恢复码，立即撤销其他设备与管理员会话并进入 7 天冷静期）与 `POST /api/account/deletion/cancel`（7 天内可撤销；满 7 天即时阻断访问并彻底清除全表数据）。
  - 独立持久撤销账本（`src/revocation-ledger.mjs`，默认独立于 `DB_PATH` 的 SQLite 文件，WAL + `synchronous=FULL` + HMAC 链与元数据封印）仅存储不可逆 HMAC 摘要，覆盖已注销账号墓碑、注销申请（保留原 7 天截止日）与冷静期撤销状态（彻删优先），以及存活账号的旧密码、单/多/全设备会话、管理员短会话、一次性恢复码、消费令牌与旧邮箱撤销；遵循「先持久化独立账本再变更主库」跨库失败关闭顺序，`startServer` 与 `createAuthService` 在开放访问前强制校验账本并按最新状态幂等重放，缺失/损坏/篡改/截断/错密钥均拒绝启动。
- **第 8 批在线热备、加密异地/去重告警接口与恢复演练**：
  - `src/backup-runner.mjs` 与 `scripts/run-backup.mjs`（`npm run backup:run`）基于 SQLite 在线 `.backup()` API 生成一致性热备，自动执行 `PRAGMA integrity_check` / `foreign_key_check` / 核心表核验并生成 SHA-256 清单，默认本机保留 7 天，且严禁将独立持久撤销账本打包进主库热备。
  - `src/metrics.mjs` 读取最近备份状态时优先以权威状态文件（`BACKUP_STATUS_PATH` 或向后兼容的 `BACKUP_DIR/backup-status.json`）为准：默认部署（Compose/Dockerfile/cron/env 示例）将状态文件独立置于 `/srv/tt-tactics/logs/backup-status/backup-status.json` 并单独只读挂载到容器 `/srv/tt-tactics/backup-status:ro`；备份目录发生 `chmod 0500/0000`、`mkdir`/列目录/清理失败时仍可写入 `status: "failed"` 并派发告警，确保旧成功 `.sqlite` 文件仍在时 `/admin` 明确显示失败且清洗宿主机路径；即使状态文件自身写入失败（例如双卷同时不可写），脚本仍返回非零退出码并派发 `sqlite-hot-backup` 与 `sqlite-backup-status-write` 告警（双卷均坏时 `/admin` 无法看到更新状态，须依赖告警与定时任务监控）。
  - `src/backup-offsite.mjs` 定义 30 天加密异地备份契约（AES-256-GCM 认证加密、防篡改/防错密钥失败关闭、30 天到期清理），内置禁用适配器与本地加密目录模拟适配器（零外部云请求）。
  - `src/alerts.mjs` 定义六类运维告警（`downtime`、`tls_cert`、`resource_traffic`、`service_error`、`deploy_failed`、`backup_failed`）与冷却期去重抑制、严重度升级穿透、恢复通知及路径/密钥清洗契约。
  - `scripts/verify-restore.mjs`（`npm run verify:restore`）覆盖热备回滚后注销账号、停用账号（含重新启用后旧会话）、普通单设备撤销与普通登出会话、旧密码与一次性恢复码全部零复活，以及缺失/篡改账本阻断启动、重复重放 100% 幂等与失败热备覆盖旧成功文件展示。
  - `Dockerfile` 与 `Dockerfile.dockerignore` 以非 root `node` 用户运行，默认仅监听 `127.0.0.1:3001`，配合 `deploy/docker-compose.yml` 与 `deploy/caddy/` 实现仅回环同源部署。
- **同源校验与敏感请求限流**：
  - 所有写请求强制同源（`Origin` / `Referer` / `Sec-Fetch-Site`）校验，敏感认证与管理员 MFA 接口均启用速率限制（超限返回 `429` 与 `Retry-After`）。

## 本地运行、封闭模拟与测试

要求 Node.js `>= 22.13.0`。在 `server/` 目录内独立安装与运行，不触碰仓库根目录依赖：

```sh
cd server
npm ci
npm test
npm run sim:auth
npm run backup:run -- --db-path /tmp/sample.sqlite --backup-dir /tmp/sample-backups
npm run verify:restore
```

- `npm test`：运行全量服务端测试（配置与安全门禁、共享契约、第 2 批同步、第 3 批认证安全、第 6 批回收站/注销/热备防复活、第 7 批私有管理门禁/隐私审计与第 8 批在线热备/7 天清理/失败状态覆盖/30 天加密异地/六类告警去重/恢复防复活与编排安全审计）。
- `npm run sim:auth`：启动本机临时回环封闭模拟流程（随机临时密钥 + 临时 SQLite WAL 库 + 内存模拟邮件），端到端验证邀请注册、邮箱验证、云端套路同步、多设备单撤销与管理员 TOTP 短会话，不输出任何令牌、链接或邮箱。
- `npm run backup:run`：执行一次 SQLite 在线一致性热备、完整性校验、7 天轮转清理并更新状态 JSON（支持 `--simulate-failure` 模拟失败）。
- `npm run verify:restore`：执行本地在线热备 → 注销账号、停用账号、普通撤销/登出会话、密码重置与恢复码消费 → 模拟备份失败覆盖旧成功文件 → 回滚旧热备 → 校验缺失/篡改账本失败关闭 → 多次幂等重放 → 零复活验证闭环演练。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 仅允许回环地址（`127.0.0.1`、`::1`、`localhost`） |
| `PORT` | `3001` | 监听端口（`0`–`65535`） |
| `DB_PATH` | `server/data/tt-tactics.sqlite` | SQLite 持久化文件路径（要求文件路径以支持 WAL） |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` 锁等待毫秒数（`100`–`60000`） |
| `AUTH_SECRET` | 无默认值 | 至少 32 位随机高熵密钥；未配置时认证与业务默认拒绝；禁止使用常见占位值 |
| `APP_ORIGIN` | 由回环监听地址派生 | 第 3 批仅允许本机回环 `http://` 源，非回环或 `NODE_ENV=production` 将拒绝启动 |
| `AUTH_REGISTRATION_MODE` | `invite-only` | 注册策略：`invite-only`（默认）/ `closed` / `open` |
| `ADMIN_USER_IDS` | 空 | 逗号分隔的服务端可信稳定管理员用户 ID 列表 |
| `SESSION_EXPIRES_IN_SECONDS` | `2592000`（30 天） | 普通用户多设备会话有效期（秒） |
| `SESSION_UPDATE_AGE_SECONDS` | `86400`（1 天） | 普通用户会话滑动续期触发间隔（秒） |
| `PASSWORD_RESET_TTL_SECONDS` | `900`（15 分钟） | 密码重置单次令牌有效期（`60`–`1800` 秒） |
| `EMAIL_VERIFICATION_TTL_SECONDS` | `1800`（30 分钟） | 邮箱验证/换绑令牌有效期（`60`–`3600` 秒） |
| `ADMIN_SESSION_TTL_SECONDS` | `900`（15 分钟） | 管理员 TOTP 短会话有效期（`60`–`1800` 秒） |
| `REVOCATION_LEDGER_PATH` | 独立于 `DB_PATH` 的同级或 `server/data/revocation-ledger.sqlite` | 独立持久撤销账本文件路径（禁止与 `DB_PATH` 相同或使用 `:memory:`） |
| `REVOCATION_LEDGER_REQUIRE_EXISTING` | `false` | 设为 `true` 时（如恢复演练/灾备启动）若撤销账本缺失则直接拒绝启动 |
| `TRASH_RETENTION_SECONDS` | `2592000`（30 天） | 回收站保留期（秒，60 秒–365 天） |
| `ACCOUNT_DELETION_GRACE_SECONDS` | `604800`（7 天） | 账号注销冷静期（秒，60 秒–90 天） |
| `CLEANUP_INTERVAL_MS` | `900000`（15 分钟） | 过期回收站与到期注销自动清理间隔毫秒数（`0` 仅禁用定时，不禁用启动/实时校验） |
| `BACKUP_STATUS_PATH` | 空（未配置） | 可选：热备状态 JSON 文件路径；未配置或文件不存在时管理页如实显示 `unknown` |
| `BACKUP_DIR` | 空（未配置） | 可选：热备文件目录路径；未配置或无备份文件时管理页如实显示 `unknown`，且不向前端暴露绝对路径 |

## 本批未验证边界

- 本机研发环境未安装 Docker Engine，尚未在本地实跑 `docker build` / `docker compose up`（已通过静态安全审计并在 CI 工作流中配置构建校验）。
- 尚未接入真实外部发信服务（SMTP/邮件供应商）、正式域名、Caddy 自动 HTTPS、真实外部异地存储/告警服务以及真实线上生产环境（须按 [../deploy/RELEASE-CHECKLIST.md](../deploy/RELEASE-CHECKLIST.md) 另行核验并获人工批准）。

## 目录结构

- `Dockerfile` / `Dockerfile.dockerignore`：非 root、仅回环默认与内置健康检查的生产级容器构建定义。
- `drizzle/`：`0000_initial_sync.sql`（第 2 批）、`0001_auth_and_security.sql`（第 3 批）、`0002_trash_and_account_deletion.sql`（第 6 批）、`0003_admin_panel_and_metrics.sql`（第 7 批增量迁移）与 `_journal.json`。
- `src/config.mjs`：回环监听、数据库、回收站/注销周期、独立撤销账本、可选备份状态路径与认证安全配置校验（无默认密钥、禁生产启用）。
- `src/crypto-utils.mjs`：HKDF 子密钥派生、HMAC-SHA256 摘要与 AES-256-GCM 密钥加解密。
- `src/revocation-ledger.mjs`：独立持久撤销账本（HMAC 哈希链、完整性封印、跨库失败关闭、账号启停防复活与热备恢复幂等重放）。
- `src/account-deletion.mjs`：注销前完整 JSON 导出、7 天冷静期申请/撤销、到期实时阻断与彻底清理。
- `src/metrics.mjs`：进程内有界滑动窗口性能统计与权威备份状态读取（优先读取 `BACKUP_STATUS_PATH` 或 `BACKUP_DIR/backup-status.json`，失败不被旧成功文件掩盖且清洗宿主机路径）。
- `src/backup-runner.mjs` / `src/backup-offsite.mjs` / `src/alerts.mjs`：SQLite 在线一致热备与 7 天留存、30 天 AES-256-GCM 加密异地备份契约、六类运维告警去重抑制分发器。
- `src/admin-service.mjs`：第 7 批私有管理聚合统计、脱敏账号启停、邀请码管理与注册三模式实时开关。
- `src/db/schema.mjs` / `src/db/client.mjs`：Drizzle 表定义、SQLite WAL 打开与可重复增量迁移。
- `src/mailer.mjs`：仅内存可读的本地模拟邮件通道（零明文日志、无公开取信端点）。
- `src/rate-limit.mjs`：敏感认证、管理员 MFA 与管理操作速率限制器。
- `src/invites.mjs`：邀请码 HMAC 存储、`BEGIN IMMEDIATE` 原子并发扣减/回滚与状态查询。
- `src/admin-auth.mjs`：服务端稳定 ID 管理员校验、`otpauth` TOTP、一次性恢复码与短管理会话。
- `src/auth.mjs`：Better Auth + `@better-auth/drizzle-adapter`（会话令牌 HMAC 摘要包装、停用拦截、动态注册模式、独立账本联防与安全提醒）。
- `src/contracts.mjs` / `src/sync-store.mjs`：共享校验契约、业务同步事务与 30 天回收站存储层。
- `src/app.mjs` / `src/index.mjs`：Hono 路由、性能采集、启动前防复活重放门禁、自动清理定时调度与回环服务启动入口。
- `scripts/local-auth-sim.mjs` / `scripts/run-backup.mjs` / `scripts/verify-restore.mjs`：本机封闭认证模拟（`npm run sim:auth`）、在线热备执行（`npm run backup:run`）与热备恢复防复活演练脚本（`npm run verify:restore`）。
- `test/*.test.mjs`：配置/安全门禁、契约、同步、认证安全、第 6 批回收站/注销防复活、第 7 批私有管理与第 8 批热备/异地/告警/防复活及编排治理测试。
