<div align="center">
<img src="./public/discord-symbol.svg" alt="Discord Panel 图标" width="128">

# Discord Volunteer Console

**专为Pragat Foundation定制的协作团队的 Discord Bot 出站控制面板**

[![Node.js](https://img.shields.io/badge/Node.js-22%2B%20%7C%20node%3Asqlite-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#快速开始)
[![Security](https://img.shields.io/badge/Crypto-AES--256--GCM%20%2B%20P--256%20ECDH-5865F2?style=flat-square&logo=LetsEncrypt&logoColor=white)](./docs/wiki/Security-and-Access-Control.md)
[![Routing](https://img.shields.io/badge/Roster-.xlsx%20Encrypted%20Routing-7C3AED?style=flat-square)](./docs/wiki/Volunteer-Routing-and-Conflicts.md)
[![Visibility](https://img.shields.io/badge/Repository-Public-1E293B?style=flat-square&logo=github)](#安全边界与脱敏说明)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square)](./LICENSE)

[**百科总览**](./docs/wiki/Home.md) · [**系统架构**](./docs/wiki/Architecture-and-Dataflow.md) · [**志愿者加密路由**](./docs/wiki/Volunteer-Routing-and-Conflicts.md) · [**安全与权限模型**](./docs/wiki/Security-and-Access-Control.md) · [**部署与运维手册**](./docs/wiki/Deployment-and-Operations.md)

</div>

---

## 项目简介

**Discord Volunteer Console（Discord 志愿者控制台）** 是一套轻量、自托管、零外部数据库依赖（基于 Node.js 原生 `node:sqlite`）的双进程运维与协作平台。它将 **Discord Gateway 监听机器人** 与 **Web 管理控制台** 解耦运行，在保护 Bot Token 与 Webhook 完整地址不外泄的前提下，提供本地消息只读归档、`.xlsx` 志愿者名单加密导入、跨管理者归属冲突自动拦截，以及默认开启的 `Dry-run` 出站安全保护。

---

## 核心特性概览

| 模块 | 核心能力 | 安全与工程细节 |
| :--- | :--- | :--- |
| **总览与安全阀** | 实时展示监听服务器、父频道、Thread 与启用 Webhook 数量 | 默认启用 `Dry-run` 拦截 Make 转发和补发。连续点击顶栏账户徽章五次可选择安全档位 |
| **志愿者加密路由** | 支持 `.xlsx` 批量导入与单条录入志愿者 `UserID → 负责管理者` 映射 | 落盘采用 `AES-256-GCM` 加密载荷 + `HMAC-SHA256` 盲索引，数据库不留明文名单 |
| **冲突拦截与裁决** | 同一 `UserID` 同时存在于多位管理者名单时，涉及的管理者、其上级中层与 BOSS 均可见；跨中层冲突仅 BOSS 最终裁决 | 命中冲突的消息自动**暂停 Make 转发**，在本地标记为待处理，等待上级确认归属 |
| **消息历史归档** | 按服务器与父频道 / Thread 分页查阅本地归档消息、回执状态与附件 | 仅归档启用后实际接收的消息，不回查 Discord 历史 API；支持关键词即时检索 |
| **多目标 Webhook** | 配置任意数量的 HTTPS Make Webhook 目标并支持独立启停 | 提交后永久掩码化展示，完整 URL 仅保存在服务端受控配置中，不写入前端或日志 |
| **账户与审计体系** | 四层组织（BOSS `boss` → 中层 `middle` → 管理者 `manager` → 志愿者；`root` 隐藏灾备）+ 独立操作审计页 | 登录全程采用 `PBKDF2 + HMAC` 挑战-应答零明文传输，保留最近 5 次密码轮换防重用记录 |

---

## 路由与回执

- **志愿者路由 → 待处理冲突消息**。按人员和涉及的管理者分组，逐条勾选或全选本组。「仅确认归属」保留历史消息，可稍后在「已确认未补发」中选择。「确认并补发」会列出所选消息、管理者和一个 Make 目标，二次确认后才排队。未选消息保持待确认。
- **志愿者路由 → 未匹配路由**。对监听范围内提及 Bot 且有正文的真人消息，无名单匹配时按配置条数判断。只有一个 Webhook 且有效、启用时才可转发。两条及以上时暂停该消息并通知 BOSS 和 Root，停用项也计数。已匹配名单保留原来的专属目标或「跟随全部已启用目标」选择。
- **服务器与频道 → Bot 设置 → 排错模式**。BOSS 和 Root 可开启 Discord 消息回执，默认关闭。开启后在监听范围内也会回复未提及 Bot 的真人消息。该开关与 Make 安全档位独立。手动补发不会另发 Discord 回执。
- **开始向导和账户管理**。新用户名限 2–64 位英文字母或数字，`root` 保留。已有账户不自动改名。

升级已有环境时须同时更新面板和 Bot 才能使用这些发送规则。先查看 [升级说明](docs/UPGRADE.md) 和 [冲突处理指南](docs/wiki/Volunteer-Routing-and-Conflicts.md)。

---

## 系统架构与消息流转

```mermaid
flowchart LR
    subgraph Discord["Discord 平台"]
        DG["Gateway 消息事件"]
        DR["英文接收回执"]
    end

    subgraph Runtime["受控服务端 (Node.js 22+)"]
        BOT["Bot 监听进程<br/>bot-index.js"]
        DB_MSG[("received-messages.sqlite<br/>消息归档 + 加密路由表")]
        DB_ACC[("accounts.sqlite<br/>挑战验证器 + 审计日志")]
        WEB["Web 控制台服务<br/>server.js (:3000)"]
    end

    subgraph Decision["志愿者路由判定"]
        UNIQ["按名单匹配 / 未匹配且只有一个目标"]
        CONF["跨管理者名单冲突<br/>暂停转发 · 标记待确认"]
    end

    MAKE["Make.com Webhooks<br/>(HTTPS 目标组)"]
    ADMIN["管理者 / 中层 / BOSS<br/>Web 控制台裁决"]

    DG --> BOT
    BOT -->|"仅排错模式开启时回复"| DR
    BOT <-->|"HMAC 盲索引查表"| DB_MSG
    BOT --> UNIQ
    BOT --> CONF
    UNIQ -->|"Live 模式放行 / Dry-run 仅记录"| MAKE
    CONF -->|"保留消息 + 冲突警告"| DB_MSG
    WEB <--> DB_MSG
    WEB <--> DB_ACC
    ADMIN -->|"导入 .xlsx / 确认唯一归属"| WEB
```

---

## 快速开始

### 1. 环境要求

- **操作系统**：macOS / Ubuntu 22.04+ / Debian 12+
- **运行环境**：Node.js **22.5+**（推荐使用 Node.js 24 LTS 或更高版本，内置 `node:sqlite`）

### 2. 服务器部署与升级

从 GitHub Releases 下载工作流生成的 `Discord-Panel-*.zip` 或 `Discord-Panel-*.tar.gz`，对照同一版本的 `SHA256SUMS.txt` 校验后解压。两个包都在根目录提供 `deploy.sh`、`upgrade.sh` 和 `uninstall.sh`。GitHub 自动生成的 Source code 下载项保留仓库源码，未经过英文转换。

- **新服务器**按[部署说明](./docs/DEPLOY.md)使用 `deploy.sh`。
- **已有 systemd 安装**先备份，再从解压目录运行 `sudo bash upgrade.sh --source . --dry-run`。核对计划后去掉 `--dry-run` 执行升级。当前脚本只接受 `VERSION=1.3.2`。
- **默认只替换面板代码**，升级期间面板和 Bot 都会短暂停机。只有显式加上 `--update-bot` 才会替换独立 Bot 的代码及本地补丁。详见[升级与回滚](./docs/UPGRADE.md)。

请保留解压目录中的 `tools/`，从包根目录执行 `bash upgrade.sh --source . --verify-only` 可单独核对每个文件。升级或预检遇到校验异常会显示 WARNING，默认选择 No。只有明确选择 Yes 后回车才能继续，`--yes` 无法跳过此警告。彻底卸载 `--purge` 也需要单独确认。自动化首次部署可用 `sudo bash deploy.sh --yes`。所有终端工具支持 `--help` 和 `NO_COLOR=1`。

发布包不含 `start-panel.sh`、测试或文档目录。以下本地启动步骤适用于克隆的仓库。

### 3. 安装依赖与本地启动（仅克隆源码）

```bash
# 1. 安装应用依赖（discord.js 与 exceljs）
npm install

# 2. 本机回环模式启动（默认监听 http://127.0.0.1:3000）
bash start-panel.sh

# 3. 局域网双栈模式启动（支持手机 / 平板通过局域网 IP 访问）
bash start-panel.sh --lan
```

首次启动并打开浏览器访问 `http://127.0.0.1:3000/setup.html` 时，系统会自动引导完成 **SQLite 数据库路径校验** 与 **首个 BOSS 账号初始化**。

### 4. 常用环境变量

| 变量名 | 默认值（`start-panel.sh`） | 说明 |
| :--- | :--- | :--- |
| `PANEL_HOST` | `127.0.0.1`（`--lan` 时为 `::`） | 面板 HTTP 监听地址 |
| `PANEL_PORT` | `3000` | 面板 HTTP 监听端口 |
| `PANEL_STATE_DIR` | `.venv/panel-state` | 隔离存放 `private/`（账户与密钥）与 `shared/`（配置与归档库）的状态根目录 |
| `PANEL_ROUTING_KEY` | 自动生成 32 字节密钥文件 | 可选外部注入的志愿者路由 `AES-256-GCM` 主密钥 |

---

## 界面与体验设计

- **工程化清晰布局**：融合深靛紫渐变品牌侧栏、1Panel 风格高信噪比卡片与 Google Material Design 3 自适应导航抽屉（宽屏折叠 Rail / 中屏 Drawer / 手机端原生感底部 Tab 栏与 Bottom Sheet 弹窗）。
- **丝滑主题切换**：默认跟随系统 `prefers-color-scheme` 自动切换深色/浅色模式；点击左上角 Discord 徽标即可触发无阻塞三段式天鹅绒表面过渡与图标回弹旋转。
- **Windows 10 20H2+ 亚克力堆叠通知**：独立视口悬浮层，支持多条通知并发堆叠、各自独立倒计时、悬停暂停与移动端上滑手势关闭。
- **仓库源码支持简体中文和英文**。发布包的界面、系统提示和导出模板使用英文，仍可识别中文 Excel 表头。

---

## 仓库目录结构

```text
.
├── server.js / bot-index.js                 # 面板与 Bot 入口
├── start-panel.sh                           # 本地与局域网隔离环境一键启动脚本（仅仓库源码，发布包不含）
├── deploy.sh / uninstall.sh                 # Ubuntu systemd + Nginx 部署与卸载脚本
├── upgrade.sh                               # 已有 systemd 安装的升级脚本，默认保留独立 Bot 代码
├── package.json / package-lock.json         # Node 依赖与脚本
├── bot/                                     # Discord 消息解析、回执、冲突拦截与 Make 转发
├── lib/                                     # 加密、会话、SQLite 存储与志愿者路由核心库
├── routes/                                  # REST API 路由
├── public/                                  # 前端视图、样式与双语引擎
├── tests/                                   # 访问策略、账号迁移与安全回归测试
├── tools/panel-cli.sh                       # 终端菜单、进度与风险确认
├── tools/reissue-root.js                    # Root 灾备凭据重发工具
└── docs/                                    # 部署/升级说明与工程百科
```

---

## 工程百科（Wiki 专题导览）

想要深入了解内部机制、冲突裁决流程或生产环境配置，请直接阅读仓库内置百科：

1. [**百科首页与全局导览（Home）**](./docs/wiki/Home.md) —— 页面路由清单、核心概念速查与目录指引
2. [**系统架构与双库存储模型**](./docs/wiki/Architecture-and-Dataflow.md) —— 双进程协作机制、SQLite 表结构与严格 CSP 渲染管线
3. [**志愿者加密路由与冲突裁决指南**](./docs/wiki/Volunteer-Routing-and-Conflicts.md) —— `.xlsx` 导入规范、盲索引加密存储、跨管理者可见性与冲突处理流程
4. [**安全架构、零明文认证与权限矩阵**](./docs/wiki/Security-and-Access-Control.md) —— PBKDF2 挑战-应答、一次性 `root` 灾备信封与四层账号权限边界
5. [**部署、局域网调试与生产运维手册**](./docs/wiki/Deployment-and-Operations.md) —— 局域网访问、Ubuntu + Nginx + systemd 生产上线、数据备份与排障

---

## 安全边界与脱敏说明

本仓库严格通过 `.gitignore` 排除运行期状态目录（`.venv/`、`panel-state/`、`private/`、`shared/`）、SQLite 数据库文件（`*.sqlite*`）、自动生成的 ECC/AES 密钥文件（`*.key`、`*.pem`）及第三方依赖目录（`node_modules/`）。在生产公网环境部署时，请务必配合 Nginx / Caddy 启用 HTTPS（TLS）反向代理。

---

## 许可证

本项目采用 [GNU General Public License v3.0](./LICENSE) 许可证。
