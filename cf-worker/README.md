# Yasuser on Cloudflare Workers + D1

将 Yasuser 迁移到 **Cloudflare Workers + D1** 的无服务器版本，免费额度即可轻松支撑中小流量的个人短链服务（如 `https://u.kfd.me`）。

## 特性亮点

- **免费额度友好**：内联前端与 SVG Favicon（首页加载仅消耗 1 次 Worker 请求），热点短链使用 CF Edge Cache 缓存，访问计数通过 `ctx.waitUntil` 异步更新。
- **算法升级**：
  - 使用 D1 自增序列 + 可逆双射混淆（固定 6 位 Base62），不可顺序遍历，且与历史 2~4 位旧短码零冲突。
  - 使用 SHA-256 哈希去重并二次核验原链接，彻底避免哈希碰撞与自定义短码覆盖问题。
- **原生支持 Monetag 与 3 秒中转页**：
  - 浏览器访问短链时展示 3 秒倒计时安全提示与 Monetag 广告页。
  - `curl` 等 CLI 客户端默认保持 302 直接跳转，完全兼容原版 Yasuser 用法。
  - 内置 Monetag `<meta name="monetag">` 验证标签与 `/sw.js` Service Worker 路由。
- **历史数据无缝迁移**：配套 `cmd/migrate-d1` 工具，一键将旧版 BoltDB（`yasuser.db`）或 Redis 数据导出为 D1 SQL，保留全部历史短码与访问计数。

---

## 快速部署步骤

### 1. 安装依赖并创建 D1 数据库

```bash
cd cf-worker
npm install
npx wrangler login
npx wrangler d1 create yasuser-db
```

将命令行输出的 `database_id` 填入 `cf-worker/wrangler.toml` 中的 `database_id`，然后初始化表结构：

```bash
npx wrangler d1 migrations apply yasuser-db --remote
```

### 2. 迁移线上历史数据（BoltDB 或 Redis）

在仓库根目录执行导出工具（若线上 BoltDB 仍在运行，由于 BoltDB 文件排他锁，建议先复制一份 `cp yasuser.db yasuser.bak.db` 或停机后导出）：

```bash
# 从 BoltDB 导出
go run ./cmd/migrate-d1 -dbtype bolt -dbpath /path/to/yasuser.bak.db -out ./cf-worker/migrate.sql

# 或从 Redis 导出
go run ./cmd/migrate-d1 -dbtype redis -redis redis://localhost:6379 -out ./cf-worker/migrate.sql
```

将生成的 SQL 导入到 Cloudflare D1：

```bash
cd cf-worker
npx wrangler d1 execute yasuser-db --remote --file=./migrate.sql
```

> 导出的 SQL 默认跳过已过期的旧链接（可通过 `-skip-expired=false` 保留），并保留全部历史短码（如 `1C`、`kfd`）和访问计数。

### 3. 配置 Monetag

打开 `cf-worker/wrangler.toml` 的 `[vars]` 区域（或使用 `npx wrangler secret put` 注入）：

1. **站点验证（二选一）**：
   - Meta 标签方式：把 Monetag 后台给出的 `content` 填到 `MONETAG_META_CONTENT`。
   - `sw.js` 文件方式：把下载的 `sw.js` 内容填到 `MONETAG_SW_JS`（部署后可直接访问 `https://u.kfd.me/sw.js` 验证）。
2. **中转页广告脚本**：
   - 在 Monetag 后台创建广告位（推荐 MultiTag / Vignette / In-Page Push），复制 `<script ...></script>` 代码。
   - 使用 Secret 注入（推荐，避免把广告代码提交到 Git）：
     ```bash
     npx wrangler secret put MONETAG_AD_SCRIPT
     ```
     或者直接填到 `wrangler.toml` 的 `MONETAG_AD_SCRIPT`。
3. **等待秒数**：
   - 默认 `REDIRECT_DELAY_SECONDS = "3"`（等待 3 秒自动跳转，页面同时提供「立即跳转」按钮）。
   - 设为 `"0"` 可临时关闭中转页恢复直接 302 跳转。

### 4. 部署并绑定域名

```bash
cd cf-worker
npx wrangler deploy
```

部署完成后，在 Cloudflare Dashboard → **Workers & Pages** → `yasuser` → **Settings** → **Domains & Routes** 中绑定自定义域名 `u.kfd.me`（或取消注释 `wrangler.toml` 中的 `routes` 配置再执行 `wrangler deploy`）。

---

## 本地开发与测试

```bash
cd cf-worker
npm run typecheck
npm test

# 本地初始化 D1 并启动预览
npm run d1:migrate:local
npm run dev
```

## 常用配置说明（`wrangler.toml`）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DOMAIN` | `https://u.kfd.me` | 返回短链使用的主域名 |
| `REDIRECT_DELAY_SECONDS` | `3` | 中转页倒计时秒数（`0` 为关闭中转页） |
| `INTERSTITIAL_FOR_CLI` | `false` | `curl` 等 CLI 访问是否也走中转页 |
| `TRACK_VISITS` | `true` | 是否异步累加 D1 访问次数（超高流量时可设为 `false` 节省 D1 写额度） |
| `ENABLE_REDIRECT_CHECK` | `true` | 缩短 URL 时是否拦截 3xx 重定向目标 |
| `GA_ID` | `""` | Google Analytics 4 衡量 ID（如 `G-XXXXXXXXXX`） |
| `MONETAG_META_CONTENT` | `""` | Monetag 站点验证 `<meta name="monetag">` 的 `content` |
| `MONETAG_AD_SCRIPT` | `""` | 注入 3 秒中转页的 Monetag 广告 `<script>` 标签 |
| `MONETAG_INDEX_SCRIPT` | `""` | （可选）注入首页的 Monetag 广告 `<script>` 标签 |
| `MONETAG_SW_JS` | `""` | `/sw.js` 内容，用于 Monetag 站点验证与 Push 通知 |
