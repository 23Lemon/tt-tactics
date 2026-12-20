# 封闭容器与本地回环联测指南

本指南供维护者在具备 Docker Engine（及可选 Caddy）的实机环境上独立复现第 9 批容器构建、非 root/只读根文件系统、真实 HTTP 业务闭环、热备防复活恢复与静态产物原子切换。

> **安全边界**：所有联测命令仅在 `127.0.0.1` 回环与临时目录执行；严禁公开任何模拟取信 HTTP 端点，严禁在日志、终端历史或数据库中落盘明文验证令牌、密码或真实 API 密钥。

---

## 1. 版本化镜像构建与静态前端构建

在独立测试主机上从仓库根目录执行，先用 `npm ci` 安装前端依赖。下文沿用同一终端的 `APP_VERSION`。Compose 配置固定了容器名且使用宿主机网络，禁止在已有生产实例的主机上照搬启停命令。

```sh
APP_VERSION="v0.9.0-rc1"
GIT_SHA="$(git rev-parse --short=12 HEAD)"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# 构建独立站静态产物（生成 web/dist/build-meta.json 与注入精确清单的 sw.js）
APP_VERSION="${APP_VERSION}" GIT_SHA="${GIT_SHA}" npm run build:web

# 构建非 root、仅回环后端镜像（从仓库根目录执行，便于复制共享 lib/table-tennis/*.mjs）
docker build -f server/Dockerfile \
  --build-arg APP_UID=1000 \
  --build-arg APP_GID=1000 \
  --build-arg APP_VERSION="${APP_VERSION}" \
  --build-arg GIT_SHA="${GIT_SHA}" \
  --build-arg BUILD_DATE="${BUILD_DATE}" \
  -t "tt-tactics-server:${APP_VERSION}" .
```

---

## 2. 封闭容器内全链路真实 HTTP 联测（进程内模拟邮箱，零公开端点）

以下命令在**只读根文件系统 + 非 root + `cap-drop=ALL` + `no-new-privileges`** 的真实容器约束下直接运行 [server/scripts/closed-e2e-verify.mjs](../server/scripts/closed-e2e-verify.mjs)：

```sh
docker run --rm \
  --read-only \
  --user 1000:1000 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m \
  --pids-limit 128 \
  "tt-tactics-server:${APP_VERSION}" \
  node scripts/closed-e2e-verify.mjs
```

预期输出包含 `"ok":true` 且覆盖全部 7 组检查：
- `health_and_unauth_denial`：健康检查、响应头与未认证拒绝、无 `/api/mock-mail` 端点
- `register_verify_login_logout`：邀请注册、未验证阻断、进程内模拟邮箱点击验证、登录 Cookie、登出失效
- `sync_create_update_conflict`：套路新增、更新与 `409` 乐观锁防覆盖
- `offline_backfill_dedup_and_recovery`：实战补传、`round.id` 重试去重、源套路 `404` 与幂等导入恢复
- `trash_restore_and_deletion_grace`：30 天回收站软删/恢复、注销前完整导出与 7 天冷静期申请/撤销
- `admin_totp_isolation_and_privacy_redline`：普通用户 `403`、未绑定 TOTP `403`、TOTP 短会话（`HttpOnly; SameSite=Strict; Path=/api/admin`）、零私人内容泄露、停用即时踢下线、管理员退出
- `zero_plaintext_token_leakage`：主库、独立撤销账本与日志零明文令牌/Cookie 泄露

---

## 3. 容器内热备与防复活恢复演练

```sh
docker run --rm \
  --read-only \
  --user 1000:1000 \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  "tt-tactics-server:${APP_VERSION}" \
  node scripts/verify-restore.mjs
```

---

## 4. 回环 Compose + Caddy 同源与静态原子切换演练

1. **静态产物原子切换与回滚演练（使用临时目录，不触碰生产路径）**：
   ```sh
   TMP_WEB="$(mktemp -d)"
   TT_WEB_LINK="${TMP_WEB}/web" TT_WEB_RELEASES_DIR="${TMP_WEB}/releases" \
     sh deploy/scripts/switch-web-release.sh deploy ./web/dist rel-a
   TT_WEB_LINK="${TMP_WEB}/web" TT_WEB_RELEASES_DIR="${TMP_WEB}/releases" \
     sh deploy/scripts/switch-web-release.sh deploy ./web/dist rel-b
   TT_WEB_LINK="${TMP_WEB}/web" TT_WEB_RELEASES_DIR="${TMP_WEB}/releases" \
     sh deploy/scripts/switch-web-release.sh rollback
   rm -rf "${TMP_WEB}"
   ```
2. **回环容器启动与监听核验（`APP_RUNTIME_MODE=closed-test`）**：
   - 将 `TT_SERVER_IMAGE` 设为 `tt-tactics-server:${APP_VERSION}`，使用第 1 步构建的镜像。为 `deploy/docker-compose.yml` 设置临时路径 `TT_ENV_FILE`、`TT_DATA_DIR`、`TT_BACKUPS_DIR` 和 `TT_BACKUP_STATUS_DIR`，确认目录权限与容器用户匹配。
   - 在临时 `closed-test.env` 中设置 `HOST=127.0.0.1`、`APP_RUNTIME_MODE=closed-test`、`ENABLE_PRODUCTION_RUNTIME=false`、`APP_ORIGIN=http://127.0.0.1:18799`、`MAIL_PROVIDER=mock`。`AUTH_SECRET` 使用本地 `openssl rand -hex 32` 生成的随机值，勿将命令文本写入配置。确认路径均指向临时环境后启动容器。
   - 执行 `ss -tlnp | grep 3001` 确认仅监听 `127.0.0.1:3001`，绝无 `0.0.0.0:3001`。
   - 启动 `caddy run --config deploy/caddy/Caddyfile.local --adapter caddyfile`，核验：
     - `curl -fsS http://127.0.0.1:18799/api/health` 返回 `{"status":"ok"}`
     - `curl -fsSI http://127.0.0.1:18799/admin` 返回 `Cache-Control: private, no-store, no-cache, must-revalidate`、`X-Robots-Tag: noindex, nofollow, noarchive`、`X-Frame-Options: DENY`
     - 容器健康检查状态 `docker inspect --format '{{.State.Health.Status}}' tt-tactics-api` 为 `healthy`
   - 演练结束后执行 `docker compose -f deploy/docker-compose.yml down` 并清理临时目录。
