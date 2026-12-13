# Discord Volunteer Console 工程百科（Wiki）

欢迎查阅 **Discord Volunteer Console（Discord 志愿者控制台）** 官方工程百科。本文档库系统梳理了控制台的整体架构、加密志愿者路由规范、零明文安全认证体系以及生产运维流程。

---

## 百科章节导航

| 章节 | 主题说明 | 适用读者 |
| :--- | :--- | :--- |
| [**1. 系统架构与双库存储模型**](./Architecture-and-Dataflow.md) | Web 面板与 Discord Bot 的双进程边界、SQLite 双数据库 Schema、服务端布局注入与严格 CSP 策略 | 开发者 / 架构维护者 |
| [**2. 志愿者加密路由与冲突裁决**](./Volunteer-Routing-and-Conflicts.md) | `.xlsx` 模板与表头映射、`AES-256-GCM` + `HMAC-SHA256` 盲索引加密、跨中层/BOSS 可见性与 `⚠️` 冲突裁决流 | BOSS / 中层 / 管理者 |
| [**3. 安全架构、零明文认证与权限**](./Security-and-Access-Control.md) | 挑战-应答（Challenge-Response）登录、一次性 `root` 应急凭据双因子加密、四层账号权限表与安全档位滑块 | 安全审计 / BOSS |
| [**4. 部署、局域网调试与生产运维**](./Deployment-and-Operations.md) | 本地 `.venv` 隔离启动、手机端局域网调试、Ubuntu + Nginx + systemd 一键部署、数据备份与排障指南 | 运维工程师 / 部署人员 |

---

## 控制台页面路由速查

| URL 路径 | 页面名称 | 最低访问角色 | 功能定位 |
| :--- | :--- | :--- | :--- |
| `/setup.html` | 开始向导（Setup Wizard） | 仅首次未初始化时开放 | 校验 SQLite 存储路径并创建首个 BOSS 账号 |
| `/` | 总览（Overview） | `manager` / `middle` / `boss` | 按作用域查看统计指标、当前保护状态与常用入口 |
| `/history.html` | 消息历史（Message History） | `manager` / `middle` / `boss` | 按作用域分页翻阅登记频道内的归档消息；未归属消息仅 BOSS 可见 |
| `/servers.html` | 服务器与频道（Servers & Channels） | `boss` | 配置监听的 Discord Guild ID、父频道 ID 与独立 Thread ID |
| `/webhooks.html` | Make Webhook | `manager` / `middle` / `boss` | 按管理者用户名前缀作用域添加、启停或替换 Make Webhook 目标（掩码化保存） |
| `/routing.html` | 志愿者路由（Volunteer Routing） | `manager` / `middle` / `boss` | 按作用域导入 `.xlsx` 加密名单并处理冲突；跨中层冲突仅 BOSS 最终裁决 |
| `/collaboration.html` | 账户与协作（Accounts & Collaboration） | `manager` / `middle` / `boss` | 修改个人密码、查看轮换记录；BOSS/中层按层级管理账号，初始 BOSS 领取 Root 凭据 |
| `/audit.html` | 操作记录（Audit Log） | `manager` / `middle` / `boss` | 按作用域检索审计日志；BOSS 可见全部 |

---

## 核心设计原则

1. **默认安全拦截（Safe by Default）**：系统初始及配置保存时均保持 `DRY_RUN = true`，未经过明确二次确认绝不向外部 Webhook 发送真实请求。
2. **敏感凭据最小暴露**：面板进程完全不读取 Discord Bot Token；用户密码永不明文过网；志愿者名单落库全字段加密。
3. **冲突宁停勿错**：一旦发现同一志愿者 `UserID` 同时登记在两位管理者名下，宁可原地留存消息并亮起黄色警告 `⚠️` 等待人工核实，也绝不错误转发。
