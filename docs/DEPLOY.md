# Ubuntu 服务器部署说明

默认架构：

```text
Internet  →  :80 (Nginx)  →  127.0.0.1:3000 (Node 面板)
                         ↘  Bot (systemd, 出站 Discord/Make)
```

- 面板**只监听本机** `127.0.0.1:3000`，不对公网开 3000
- 外网通过 **Nginx :80** 访问，无图形界面也可
- 首次打开 `http://服务器IP/` 自动进入开始向导
- 默认配置没有 TLS；只适合隔离测试。生产使用前必须先在 Nginx 或前置反向代理配置 HTTPS，再输入真实账号凭据或业务数据。

## 前置条件

- Ubuntu（22.04 / 24.04 均可）
- Node.js **22+**（面板使用 `node:sqlite`）

```bash
# 安装 Node（若尚未安装）
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 一键部署

把仓库根目录传到服务器（或 `git`/`scp`），然后：

```bash
cd /path/to/Discord-Panel
sudo DISCORD_TOKEN=你的Token \
     DISCORD_GUILD_ID=服务器ID \
     DISCORD_TEST_CHANNEL_ID=频道ID \
     bash deploy.sh
```

请保留完整的 `tools/` 目录。运行 `bash deploy.sh --help` 可查看选项。部署前会显示安装目录、公共端口和服务变更，默认选择 No。核对无误后选择 Yes 并回车。自动化部署可显式传入 `--yes`。设置 `NO_COLOR=1` 可关闭彩色文字。

脚本会在面板与 Bot 安装目录分别按锁文件运行 `npm ci --omit=dev --ignore-scripts`，不执行依赖安装脚本。应用代码和 `node_modules` 保持 root 所有、服务账户只读；`/var/lib/discord-panel/shared` 使用组共享权限供面板与 Bot 共同写入。面板仅绑定 `127.0.0.1`，所以 `PANEL_TRUST_PROXY=true` 只信任 loopback 对端；本机 Nginx 会用 `$remote_addr` 覆写 `X-Real-IP`。不要把面板端口暴露到公网，也不要将该设置用于可被非本机代理连接的面板服务。

Token 不写进命令行也可以，事后编辑：

```bash
sudo nano /etc/discord-bot.env
sudo systemctl restart discord-bot
```

## 部署后

1. 浏览器打开 **`http://服务器IP/`**（不要加 :3000）
2. 完成开始向导（数据库路径 + 第一个 BOSS 账号）
3. 登录后由 BOSS 配置服务器 / 频道；按 BOSS → 中层 → 管理者创建账号，并把每名管理者分配给一名中层
4. 默认 **dry-run** 会拦截 Make 请求和手动补发。Discord 消息回执默认关闭。需要排错时，由 BOSS 或 Root 在「服务器与频道 → Bot 设置」临时开启「排错模式」。即使没有提及 Bot，监听范围内的真人消息也会收到回复。排错后请关闭。
5. 开始向导和账户管理创建的用户名只能包含 2–64 位英文字母或数字。`root` 为保留名称。

## 服务管理

```bash
sudo systemctl status discord-panel discord-bot nginx
sudo journalctl -u discord-panel -f
sudo journalctl -u discord-bot -f
sudo nginx -t && sudo systemctl reload nginx
```

## 目录布局

| 路径 | 用途 |
|---|---|
| `/opt/discord-panel` | 面板源码 |
| `/opt/discord-bot/app` | Bot 入口 |
| `/var/lib/discord-panel/private` | 用户与面板设置 |
| `/var/lib/discord-panel/shared` | bot-config + SQLite |
| `/etc/discord-bot.env` | Discord Token / Guild / Channel |
| `/etc/nginx/sites-available/discord-panel` | Nginx 反代配置 |

`shared/` 目录设为 `2770`（setgid），其中既有子目录设为 `2770`、普通文件设为 `0660`；两个 systemd 服务使用 `UMask=0007`，让 SQLite 主库及 WAL/SHM 文件可由两个进程共同访问。Bot 服务只能写 `shared/`，不能写应用代码、面板私有目录或 Discord 环境文件。

## 重新部署与卸载

已有安装更新代码请按[升级说明](./UPGRADE.md)操作。重新部署会重写服务配置。普通卸载保留状态目录和 Bot 环境文件，`--yes` 可以跳过普通卸载确认。`--purge` 会显示永久删除警告，即使传入 `--yes` 也须在终端中明确选择 Yes。

```bash
# 重跑（不会覆盖 /etc/discord-bot.env）
sudo bash /opt/discord-panel/deploy.sh

# 卸载：停服务、删程序与 Nginx 站点；保留数据库和账号
sudo bash /opt/discord-panel/uninstall.sh

# 卸载并清空数据（用户、配置、消息历史全删，不可恢复）
sudo bash /opt/discord-panel/uninstall.sh --purge
```

也可在源码目录执行同一脚本（`uninstall.sh` 已随 `deploy.sh` 拷到 `/opt/discord-panel`）。

## 注意

- **不要**把 `PANEL_HOST` 改成 `0.0.0.0`；保持 `127.0.0.1`，只让 Nginx 暴露 80
- Nginx 默认仍是 HTTP 明文；不要在此状态下进行公网生产登录。配置域名证书后，应在 Nginx 加 HTTPS（443）并将 HTTP 重定向到 HTTPS，或由可信前置代理终止 TLS。
- 卸载默认**保留** `/var/lib/discord-panel`（账号、配置、消息历史）；要连数据一起删再加 `--purge`


## 账号层级

日常账号分为 `boss`（BOSS）、`middle`（中层）、`manager`（管理者）；志愿者没有面板账号，`root` 仅作隐藏灾备。BOSS 可见并管理全部业务数据和全局配置；中层只能管理自己下属管理者的账号、Webhook、人员名单、消息历史、冲突与告警；管理者只能处理自己的范围。存量角色在打开账号库时自动迁移：`admin` → `boss`、`operator` → `middle`、`manager` → `manager`。存量管理者默认未分配上级中层，未分配期间仅 BOSS 可见/可管理，部署后应由 BOSS 在“账户列表”中逐个分配。Webhook 目标继续用负责管理者用户名作名称前缀隔离，例如 `managerName-目标名`。
