# Ubuntu 服务器部署说明

默认架构：

```text
Internet  →  :80 (Nginx)  →  127.0.0.1:3000 (Node 面板)
                         ↘  Bot (systemd, 出站 Discord/Make)
```

- 面板**只监听本机** `127.0.0.1:3000`，不对公网开 3000
- 外网通过 **Nginx :80** 访问，无图形界面也可
- 首次打开 `http://服务器IP/` 自动进入开始向导

## 前置条件

- Ubuntu（22.04 / 24.04 均可）
- Node.js **22+**（面板使用 `node:sqlite`）

```bash
# 安装 Node（若尚未安装）
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## 一键部署

把 `application/` 目录传到服务器（或 `git`/`scp`），然后：

```bash
cd /path/to/application
sudo DISCORD_TOKEN=你的Token \
     DISCORD_GUILD_ID=服务器ID \
     DISCORD_TEST_CHANNEL_ID=频道ID \
     bash deploy.sh
```

Token 不写进命令行也可以，事后编辑：

```bash
sudo nano /etc/discord-bot.env
sudo systemctl restart discord-bot
```

## 部署后

1. 浏览器打开 **`http://服务器IP/`**（不要加 :3000）
2. 完成开始向导（数据库路径 + 第一个管理员）
3. 登录后配置服务器 / 频道 / Make Webhook
4. 默认 **dry-run**，确认无误后再关闭安全模式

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

## 重跑部署 / 一键卸载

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
- 当前是 HTTP 明文；有域名后可给 Nginx 加 Let's Encrypt（443）
- 卸载默认**保留** `/var/lib/discord-panel`（管理员、配置、消息历史）；要连数据一起删再加 `--purge`
