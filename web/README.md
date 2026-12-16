# 独立自托管站前端入口（`web/`）

本目录承载独立自托管站的前端 Vite 入口，直接共享 [app/rally/](../app/rally/) 品牌工作台与 [lib/table-tennis/](../lib/table-tennis/) 物理/技战术引擎，与 GitHub Pages（`pages/`、`docs/`）和 ChatGPT Site（`app/page.tsx`）保持存储与发布隔离。

整体技术方案、八批串行路线图与后端文档见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../server/README.md](../server/README.md)

## 当前范围（第 4 批：游客本地完整工作流、迁入询问与跨站互通）

- **游客本地完整工作流**：无需登录即可在本地 IndexedDB（独立库名 `tt-tactics:web:guest:v1`）与游客偏好区（`tt-tactics:web:prefs:v1:guest`）完整使用「我发球 / 我接发」双模式、多线路与续板、套路笔记本、局后实战记录，以及跨站 JSON 单条分享（v1–v3）与整库备份（v1–v7）导入导出。
- **PWA 基础能力与隐私边界**：提供 `manifest.webmanifest` 与基础静态壳 Service Worker（`public/sw.js`）；Service Worker 严格绕过全部 `/api/*`、非 `GET`、跨源以及 `Cache-Control: no-store / private` 响应，绝不缓存用户私有业务接口数据。
- **真实对接第 3 批认证与云端同步**：通过同源 `/api/auth/*`、`/api/routines`、`/api/routines/import` 与 `/api/preferences` 接入邀请注册、邮箱验证门禁、登录/登出、密码重置与多设备会话管理。
- **游客数据迁入安全机制**：
  - 登录后检测到本机游客数据（套路、实战或游客偏好）时弹出显式三选弹窗，**默认选中「迁入并保留本机副本」**，另提供「迁入并在确认成功后仅清除已迁入且未变的游客数据」与「跳过迁入」。
  - 套路库迁入 `importId` 由 `(accountId, routinesHash)` 确定性派生为稳定 UUID（不依赖 `localStorage` 写入成功，且与偏好哈希解耦），网络超时或本地存储写失败后重试仍严格幂等，且仅修改偏好不会重复导入整库。
  - 迁入弹窗绑定所展示的 `snapshotHash`；展示到提交期间若他处修改/新增本机游客数据，立即中止并刷新最新清单要求重新确认，绝不上传或清除未确认内容。
  - 迁入失败或返回条数异常时**绝不删除**本机游客数据；选择清除前须核验当前云端对应记录仍完整匹配（`/api/routines/import?verifyLive=1` 与实时云端列表双重核验），若 `keep` 后云端套路已被删除或修改则阻止删除并明确提示，避免误删本机唯一原件。
  - 选择清除时，在单次 IndexedDB 事务内逐条比对当前指纹与已迁入快照指纹，仅清除未变记录，期间被修改或新建的游客记录完整保留；若账号已有云端偏好或遇 `409` 未写入游客偏好，保留本机游客偏好并准确提示。
  - 通过单标签/跨标签独占锁（`navigator.locks` + `localStorage` 租约兜底）、跨标签认证状态同步，以及服务端 `X-TT-Expected-Account` 乐观账号断言（不匹配返回 `409 ACCOUNT_MISMATCH`），防止并发迁入与跨账号误写。
- **未保存草稿严格隔离**：游客草稿（`web:guest`）与不同已登录账号草稿（`web:user:<userId>`）独立分桶，且与 GitHub Pages / ChatGPT Site 草稿互不串用。

## 本地开发、构建与测试

在仓库根目录执行（仅限本机回环联调，不触碰 GitHub Pages `docs/` 或 ChatGPT Site）：

```sh
# 运行第 4 批自动化与端到端集成测试
npm run test:web

# 构建独立站静态产物（输出到 web/dist/，已忽略不入库）
npm run build:web

# 本机回环开发模式（默认 http://127.0.0.1:18797，同源反代 /api 到 http://127.0.0.1:3001）
npm run dev:web

# 本机回环静态预览（服务 web/dist/ 并同源反代 /api，便于验证 PWA Service Worker）
npm run preview:web
```

联调本地后端时，请将后端 `APP_ORIGIN` 设为前端访问的回环源（如 `http://127.0.0.1:18797` 或 `http://127.0.0.1:18798`）以确保同源校验与会话 Cookie 生效。

## 本批未包含项（留待后续批次）

- 第 5 批：已登录账号离线缓存、离线实战持久补传队列、退出三选一清理与源套路已删恢复。
- 第 6–8 批：30 天回收站、7 天冷静期注销与防复活、私有管理页、Docker/Caddy 编排与真实线上部署。
