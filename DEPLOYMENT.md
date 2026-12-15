# 独立后端服务器与部署交接文档

本文档记录乒乓球发接发技战术分析平台独立后端的服务器初始化现状、运行环境、安全边界与后续部署规范，供维护者及后续 AI 开发工具（Codex、Antigravity 等）长期维护和接手使用。

> **安全红线**：本文档及 Git 仓库内**严禁**记录真实公网/内网 IP、实例 ID、密码、私钥、Token 或运行时 `.env` 密钥。实际连接信息统一由本机 `~/.ssh/config` 管理；服务器运行时密钥统一存放在宿主机 `/srv/tt-tactics/env/`。

---

## 1. 操作系统及服务器配置

| 项目 | 当前配置 |
| --- | --- |
| 云平台与地域 | 腾讯云 Lighthouse 轻量应用服务器，东京地域（海外节点，后续绑定域名无需 ICP 备案） |
| 硬件规格 | 2 vCPU、2 GB RAM、40 GB SSD（可用约 31 GB）、20 Mbps 峰值带宽、512 GB/月流量 |
| 操作系统 | Ubuntu Server 26.04 LTS（`resolute`，64-bit，Linux `7.0.0-43-generic`） |
| 时区与时间同步 | `Asia/Shanghai`（CST, `+0800`），`chrony` NTP 同步已启用 |
| Swap 与内存调优 | 2 GiB Swap（`/swap.img`），`/etc/sysctl.d/99-server-tuning.conf` 设置 `vm.swappiness=10`、`vm.vfs_cache_pressure=50` |
| 日志容量控制 | `/etc/systemd/journald.conf.d/size-limit.conf` 限制 `SystemMaxUse=200M`、`RuntimeMaxUse=50M`、`MaxRetentionSec=1month` |
| 宿主机辅助工具 | `sqlite3`（3.46.1，用于后续在线热备与应急排查）、`curl`、`ufw`、`fail2ban`、`unattended-upgrades` |

- 保持极简原则：未安装宝塔、1Panel 或其他无关面板与后台服务；保留腾讯云基础 `tat_agent` 以便紧急情况下从控制台网页终端恢复。

---

## 2. SSH 连接方式及权限管理

### 2.1 账号与权限设计

- **日常运维与部署账号**：`deploy`（`uid=1002`, `gid=1002`）
  - 所属组：`deploy`、`sudo`、`docker`
  - 创建方式为禁用密码登录（`--disabled-password`），仅允许 SSH 密钥认证
  - 通过 `/etc/sudoers.d/90-deploy` 配置免密 `sudo`（仅限密钥登录后使用）
- **限制外部登录范围**：`/etc/ssh/sshd_config.d/01-hardening.conf` 设置 `AllowUsers deploy`，外部 SSH 仅放行 `deploy` 账号，`root` 与默认 `ubuntu` 账号均禁止经公网 SSH 登录。

### 2.2 本机 SSH 配置约定

实际服务器 IP 与私钥路径**仅保存在本地开发机**，约定在 `~/.ssh/config`（权限 `600`）中使用别名 `tt-lighthouse`：

```sshconfig
Host tt-lighthouse
  HostName <SERVER_IP>
  User deploy
  Port 22
  IdentityFile ~/.ssh/tt-tactics-lighthouse
  IdentitiesOnly yes
  ServerAliveInterval 60
  ServerAliveCountMax 3
```

常用连接命令：

```sh
ssh tt-lighthouse
```

- 密钥类型：`ed25519`（私钥权限 `600`，仅存于个人本机 `~/.ssh/`，切勿提交到仓库或跨不可信渠道传输）。
- 更换开发机或新增协作者时，在新机器上单独生成新的 `ed25519` 密钥对，将新公钥追加到服务器 `/home/deploy/.ssh/authorized_keys`，并按上述模板配置本地 `~/.ssh/config`。

---

## 3. Docker 和 Docker Compose 环境

- **安装来源**：Docker 官方 Ubuntu `resolute` 软件源（`/etc/apt/sources.list.d/docker.sources`）
- **当前版本**：
  - Docker Engine：`29.10.2`
  - Docker Compose 插件：`v5.8.1`（命令为 `docker compose`）
- **守护进程配置**（`/etc/docker/daemon.json`）：
  - `log-driver`: `json-file`（`max-size: 10m`、`max-file: 3`，防止容器日志撑满 40 GB SSD）
  - `live-restore`: `true`
- **权限**：`deploy` 已加入 `docker` 组，可直接无 `sudo` 运行 `docker` 与 `docker compose`。
- **端口绑定红线**：
  - Docker 默认会直接修改 iptables 规则并绕过 UFW。因此所有后端及内部容器**必须**仅绑定到回环地址（例如 `127.0.0.1:3000:3000`），**严禁**将后端端口发布到 `0.0.0.0`。

---

## 4. Caddy 配置及域名规划

- **安装来源**：Caddy 官方 Cloudsmith 稳定源（`/etc/apt/sources.list.d/caddy-stable.list`）
- **当前版本**：`v2.11.9`（systemd 托管，运行用户 `caddy:caddy`，本地管理接口 `localhost:2019`）
- **访问日志**：`/var/log/caddy/access.log`（JSON 格式，内置轮转 `10MiB` / 保留 5 份 / 14 天）

### 4.1 当前阶段配置（未绑定正式域名）

当前配置文件位于 `/etc/caddy/Caddyfile`：

- 显式设置 `auto_https off`，**仅监听 HTTP 80 端口**，443 端口当前无服务监听。
- 路由行为：
  - `GET /healthz` → `200 OK`（返回 `ok`，用于基础探活）
  - `/api/*` → `503 Service Unavailable`（在正式域名与 HTTPS 就绪前明确拒绝 API 访问）
  - `/` → `200 OK`（纯文本初始化占位）
- **上线门禁**：未绑定正式域名并启用 HTTPS 前，**不得**对外开放真实用户注册/登录、会话 Cookie 或用户数据同步接口。

### 4.2 目标同源架构与正式域名模板

未来采用**同域名前后端架构**：前端静态资源与 `/api/*` 后端接口挂在同一正式域名下，由 Caddy 统一终结 TLS 并做路径分发，避免不必要的 CORS 跨域配置：

- `/` 及静态资源 → `/srv/tt-tactics/web`（或反代本地前端容器）
- `/api/*` → 反向代理至 `127.0.0.1:3000`（Node.js 后端容器）

宿主机已预置可直接启用的模板 `/srv/tt-tactics/caddy/Caddyfile.domain.example`。域名 DNS `A` 记录解析生效后：

```sh
# 1. 复制模板并将 example.com 替换为正式域名
sudo cp /srv/tt-tactics/caddy/Caddyfile.domain.example /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile

# 2. 格式化并以 caddy 用户校验配置（切勿以 root 直接运行 validate，以免生成 root 属主日志文件）
sudo caddy fmt --overwrite /etc/caddy/Caddyfile
sudo -u caddy caddy validate --config /etc/caddy/Caddyfile

# 3. 平滑重载，Caddy 将自动申请并续期 Let's Encrypt 证书
sudo systemctl reload caddy
```

---

## 5. 项目部署目录及数据持久化目录

所有项目部署与持久化文件统一规划在 `/srv/tt-tactics/` 下（属主均为 `deploy:deploy`，UID/GID `1002:1002`）：

| 目录 / 文件 | 权限 | 用途与持久化约定 |
| --- | --- | --- |
| `/srv/tt-tactics/app/` | `755` | Docker Compose 编排文件（如 `compose.yaml`）、发布配置与运维脚本 |
| `/srv/tt-tactics/web/` | `755` | 同域名前端静态构建产物目录（`caddy` 用户可读） |
| `/srv/tt-tactics/data/` | `750` | **SQLite 持久化数据目录**（存放 `.db`、`-wal`、`-shm` 文件，独立于容器与镜像生命周期） |
| `/srv/tt-tactics/backups/` | `750` | SQLite 在线热备目录（存放 `sqlite3 .backup` 生成的快照文件） |
| `/srv/tt-tactics/env/` | `700` | 运行时环境变量与密钥文件（如 `backend.env`），**严禁进入 Git 或镜像层** |
| `/srv/tt-tactics/logs/` | `750` | 应用或定时备份脚本日志（Caddy 日志位于 `/var/log/caddy/`） |
| `/srv/tt-tactics/caddy/` | `755` | 正式域名 Caddyfile 模板（`Caddyfile.domain.example`） |
| `/srv/tt-tactics/README.md` | `664` | 宿主机本地目录速查说明 |

### Node.js + SQLite + Drizzle ORM 持久化注意事项

1. **挂载方式与权限对齐**：将 `/srv/tt-tactics/data` 绑定挂载至后端容器（例如 `/srv/tt-tactics/data:/app/data`），并在 `compose.yaml` 中指定 `user: "1002:1002"`（与 `deploy` 对齐）或显式对齐容器内非 root 用户 UID/GID，避免使用 `root` 运行或放宽为 `777`。
2. **WAL 模式与单实例写入**：SQLite 生产环境建议开启 `WAL` 模式并配置合理的 `busy_timeout`；后端按单写实例运行，避免多容器并发挂载同一 SQLite 文件。
3. **Drizzle 迁移**：结构变更先在本地/测试库验证迁移脚本，线上执行迁移前**必须先用 `sqlite3 .backup` 做热备**。
4. **安全热备**：严禁在服务写入期间直接 `cp` 数据库文件；应使用宿主机 `sqlite3` 执行一致性在线备份：
   ```sh
   sqlite3 /srv/tt-tactics/data/app.db ".backup '/srv/tt-tactics/backups/app-$(date +%Y%m%d-%H%M%S).db'"
   ```

---

## 6. 已完成的安全配置

- **系统更新与自动补丁**：已完成全量 `apt upgrade` 并重启生效；`/etc/apt/apt.conf.d/20auto-upgrades` 已启用 `unattended-upgrades` 每日自动安全更新（不强制自动重启）。
- **SSH 加固**（`/etc/ssh/sshd_config.d/01-hardening.conf`，文件名前缀 `01-` 确保优先于 `50-cloud-init.conf` 生效）：
  - `PermitRootLogin no`
  - `PasswordAuthentication no`
  - `KbdInteractiveAuthentication no`
  - `PubkeyAuthentication yes`
  - `PermitEmptyPasswords no`
  - `MaxAuthTries 3`、`LoginGraceTime 30`
  - `X11Forwarding no`、`AllowAgentForwarding no`、`AllowTcpForwarding local`
  - `AllowUsers deploy`
- **防暴力破解**：`fail2ban` 已启用（`/etc/fail2ban/jail.d/sshd.local`），监控 `/var/log/auth.log`，10 分钟内失败 5 次封禁 1 小时。
- **双层防火墙**：腾讯云控制台防火墙 + 宿主机 `ufw` 双重限制入站流量。
- **HTTPS 门禁**：未绑定正式域名与启用 HTTPS 前，Caddy 屏蔽 `/api/*` 且不对外暴露任何认证或数据服务。

---

## 7. 防火墙及端口配置

### 7.1 外部防火墙（腾讯云控制台）与宿主机防火墙（UFW）

| 端口 / 协议 | 腾讯云控制台防火墙 | 宿主机 UFW | 用途说明 |
| --- | --- | --- | --- |
| `22/tcp` | 允许（全部 IPv4） | 允许（IPv4/IPv6） | SSH 仅密钥登录（配合 `fail2ban`） |
| `80/tcp` | 允许（全部 IPv4） | 允许（IPv4/IPv6） | Caddy HTTP（当前占位探活；未来用于 ACME HTTP-01 验证及自动跳转 HTTPS） |
| `443/tcp` | 允许（全部 IPv4） | 允许（IPv4/IPv6） | Caddy HTTPS（当前未监听，待正式域名启用自动 HTTPS） |
| `ICMP` | 允许 | 默认 | 基础连通性探测 |
| 其它入站端口 | 拒绝 | 默认拒绝（`deny incoming`） | 不对外暴露任何后端或数据库端口 |

### 7.2 端口监听规划

- **公网监听**：仅 `22/tcp`（`sshd`）、`80/tcp`（`caddy`，正式域名就绪后增加 `443/tcp`）。
- **仅本机回环（`127.0.0.1`）**：
  - `127.0.0.1:2019`：Caddy 管理 API（仅本机可达）
  - `127.0.0.1:3000`：预留给后续 Node.js 后端容器（严禁绑定 `0.0.0.0`）

---

## 8. 服务启动、停止、重启及日志查看方式

以下操作均在 `ssh tt-lighthouse` 后以 `deploy` 执行：

```sh
# 1. Caddy 反向代理
sudo systemctl status caddy
sudo -u caddy caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy      # 改配置后优先使用平滑重载
sudo systemctl restart caddy
sudo systemctl stop caddy
sudo journalctl -u caddy -n 50 --no-pager
sudo tail -n 50 /var/log/caddy/access.log

# 2. Docker 与后端 Compose 栈（后续放入 /srv/tt-tactics/app 后）
sudo systemctl status docker
sudo systemctl restart docker
cd /srv/tt-tactics/app
docker compose ps
docker compose up -d
docker compose restart
docker compose down
docker compose logs -f --tail=100

# 3. 安全与防火墙状态
sudo ufw status verbose
sudo fail2ban-client status sshd
sudo journalctl -u ssh -n 50 --no-pager

# 4. 资源与监听端口排查
free -h && df -h /
sudo ss -tulpn
```

---

## 9. 后续部署流程及注意事项

### 9.1 业务上线标准流程（阶段二及以后）

1. **开发与代码审查**：所有后端代码、Docker 配置、Drizzle 迁移与文档变更均在 `codex/` 分支开发，经 PR 审查并合入 `main` 后再发布。
2. **域名与 HTTPS 启用**：完成域名 DNS 解析，按第 4.2 节切换 `/etc/caddy/Caddyfile` 并确认 HTTPS 证书签发与 HTTP→HTTPS 跳转生效。
3. **运行密钥准备**：在宿主机 `/srv/tt-tactics/env/backend.env` 写入生产环境变量（`chmod 600`），不写入仓库与镜像。
4. **数据备份与迁移**：首次上线或更新表结构前先执行 `sqlite3 .backup`；再通过受控迁移步骤应用 Drizzle 迁移。
5. **容器与静态资源部署**：
   - 将后端 `compose.yaml` 部署至 `/srv/tt-tactics/app/`，确认仅绑定 `127.0.0.1:3000` 并挂载 `/srv/tt-tactics/data`。
   - 若前端采用同源静态托管，将构建产物同步至 `/srv/tt-tactics/web/`。
6. **上线验收**：验证 `https://<DOMAIN>/healthz`、同源 `/api/*` 响应、Cookie/Session 安全属性（`Secure`、`HttpOnly`、`SameSite`）以及容器重启后 SQLite 数据持久化。

### 9.2 注意事项

- **与现有线上版本隔离**：独立后端部署与现有 **GitHub Pages**（`23lemon.github.io/tt-tactics/`）及 **ChatGPT Site** 完全解耦，互不影响。
- **2 GB 内存构建约束**：机器内存为 2 GB（另配 2 GB Swap），建议优先在本地或 CI 构建容器镜像/静态产物再推送拉取，避免在生产机上同时运行重型构建任务与线上服务。
- **SSH 隧道调试**：如需临时查看仅绑定 `127.0.0.1` 的本机端口，可使用本地端口转发（已保留 `AllowTcpForwarding local`），例如 `ssh -N -L 3000:127.0.0.1:3000 tt-lighthouse`，不要临时放开防火墙端口。

---

## 10. 当前尚未完成的事项

- [ ] 购买并解析正式域名，将 Caddy 切换为自动 HTTPS 同源配置（切换前保持 `/api/*` 不可用，不开放真实认证与数据服务）
- [ ] 开发与容器化独立后端服务（Node.js + SQLite WAL + Drizzle ORM + 账号认证与云端同步 API）
- [ ] 搭建同域名前端构建与发布接入（对接 `/api` 路径，同时保持现有 GitHub Pages 与 ChatGPT Site 独立运行）
- [ ] 配置 SQLite 定时在线热备（systemd timer / cron 写入 `/srv/tt-tactics/backups/` 并按保留策略清理旧备份，必要时增加异地备份）
- [ ] 在腾讯云控制台配置基础告警（磁盘使用率、内存/CPU、月流量包阈值）及后续自动化部署流程
