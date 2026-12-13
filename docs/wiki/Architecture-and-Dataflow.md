# 系统架构与双库存储模型

Discord Volunteer Console 采用**前后端无构建依赖、Bot 与面板进程解耦、双 SQLite 库隔离存储**的轻量级工程设计，无需安装 Redis、PostgreSQL 或前端打包链即可直接运行。

---

## 1. 双进程协作关系

```mermaid
flowchart TB
    subgraph State["共享受控目录 (PANEL_STATE_DIR)"]
        direction LR
        PRIV["private/<br/>accounts.sqlite<br/>server-ecc密钥 / routing.key<br/>panel-settings.json"]
        SHAR["shared/<br/>bot-config.json<br/>received-messages.sqlite"]
    end

    PANEL["Web 控制台进程 (server.js)<br/>HTTP 路由 · 认证审计 · 加密名单管理"]
    BOT["Discord Bot 进程 (bot-index.js)<br/>Gateway 监听 · 冲突拦截 · Make 推送"]

    PANEL <-->|"读写账户、密钥与面板私有设置"| PRIV
    PANEL <-->|"写入监听配置 · 读取归档 · 管理加密路由"| SHAR
    BOT <-->|"热重载 bot-config.json · 写入归档消息"| SHAR
    BOT -.->|"读取 routing.key 执行盲索引查表"| PRIV
```

- **进程职责隔离**：
  - `server.js` 只负责 HTTP 管理界面与本地 SQLite 读写，**不加载 Discord Token，也不主动发起外网请求**。
  - `bot-index.js` 通过 Discord Gateway 接收实时消息，自动监听 `shared/bot-config.json` 变更实现热加载，并根据消息提及状态与志愿者路由表决定归档、拦截或推送到 Make。

---

## 2. 双 SQLite 数据库模型

系统使用 Node.js 内置 `node:sqlite`（开启 `WAL` 日志模式以支持高并发读写）：

### 2.1 账户与审计库（`private/accounts.sqlite`）

| 数据表 | 核心字段 | 用途说明 |
| :--- | :--- | :--- |
| `users` | `id`, `username`, `role`, `supervisor_username`, `login_salt`, `login_verifier`, `disabled`, `hidden` | 存储 BOSS/中层/管理者账户、管理者上级中层与 PBKDF2 派生验证器（无明文密码） |
| `password_history` | `user_id`, `verifier`, `action`, `created_at` | 记录每个账户的历史验证器，强制新密码不得与最近 5 次重复 |
| `server_keys` | `id`, `public_pem`, `private_pem`, `fingerprint` | 服务端 P-256 椭圆曲线密钥对，用于封装一次性 `root` 凭据 |
| `root_credentials` | `envelope_json`, `server_key_fingerprint`, `claimed_at` | 存放未领取的 `root` 加密信封，一经领取立即擦除 `envelope_json` |
| `audit_log` | `id`, `ts`, `actor`, `action`, `target`, `ip`, `result`, `detail_json` | 只增不删的安全审计流水表 |

### 2.2 消息归档与志愿者路由库（`shared/received-messages.sqlite`）

| 数据表 | 核心字段 | 用途说明 |
| :--- | :--- | :--- |
| `received_messages` | `message_id`, `guild_id`, `channel_id`, `user_id`, `content`, `make_status`, `receipt_status`, `conflict_flag`, `conflict_status`, `conflict_reason`, `conflict_managers_json`, `routing_manager`, `resolved_by` | 存储监听范围内收到的消息原文、附件元数据、Make 投递状态及路由冲突裁决信息 |
| `volunteer_routes` | `id`, `user_id_hash`, `manager_hash`, `encrypted_payload`, `key_version`, `created_by`, `updated_at` | 存储 `HMAC-SHA256` 盲索引与 `AES-256-GCM` 密文载荷，通过 `(user_id_hash, manager_hash)` 唯一约束支持跨管理者并存检测 |

---

## 3. 前端渲染与严格 CSP 管线

- **零重复布局壳（`lib/render.js`）**：各业务页面（`index.html`、`routing.html` 等）仅维护纯粹的 `<section class="view">` 视图片段，服务端通过 `public/layouts/app-shell.html` 统一拼装顶栏、自适应导航栏、移动端底部 Tab 与全局安全弹窗。
- **严格内容安全策略（CSP）**：`lib/http-util.js` 默认下发 `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'`，彻底阻断内联脚本注入（XSS）。
- **无闪烁首屏主题（`public/theme-init.js`）**：在样式表渲染前同步读取当前会话主题或系统 `prefers-color-scheme`，杜绝深色模式下的首屏白闪。
