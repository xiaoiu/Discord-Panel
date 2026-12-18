# 部署、局域网调试与生产运维手册

本文档涵盖 **macOS / Linux 本地开发与局域网调试** 以及 **Ubuntu 服务器 `systemd` + `Nginx` 生产部署** 的完整操作步骤。

---

## 1. 本地隔离运行与移动端局域网访问（仅克隆源码）

> GitHub Release 发布包只面向服务器部署，**不包含 `start-panel.sh`**；使用发布包请直接看第 2 节，用包内的 `deploy.sh` 部署。本节的本地启动说明仅适用于克隆仓库得到的源码。

项目根目录提供的 `start-panel.sh` 会自动将运行期状态隔离在 `.venv/panel-state/` 下，保持源码树绝对干净：

```bash
# 仅本机访问（监听 127.0.0.1:3000）
./start-panel.sh

# 开启局域网双栈监听（监听 :::3000，同时支持 IPv4 与 IPv6）
./start-panel.sh --lan
```

### 手机 / 平板局域网访问要点

1. 确保手机与运行电脑连接在**同一个局域网 Wi-Fi**（且路由器未开启 AP 隔离）。
2. 查看电脑局域网 IP（macOS 可执行 `ipconfig getifaddr en0`），在手机 Safari / Chrome 输入 `http://<电脑局域网IP>:3000/` 即可打开移动端自适应界面。
3. 若 macOS 开启了系统防火墙，请在「系统设置 → 网络 → 防火墙」中允许 `node` 接收传入连接。

---

## 2. Ubuntu 生产环境部署（`systemd` + `Nginx`）

生产环境推荐让 Node 面板仅监听回环地址 `127.0.0.1:3000`，由 Nginx 在前端统一承载 `:80` / `:443` 反向代理：

### 2.1 安装 Node.js 24 LTS

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2.2 执行一键部署脚本

```bash
cd Discord-Panel
sudo DISCORD_TOKEN="你的_Discord_Bot_Token" \
     DISCORD_GUILD_ID="初始服务器ID" \
     DISCORD_TEST_CHANNEL_ID="初始频道ID" \
     bash deploy.sh
```

> 若不希望在命令行历史中留下 Token，可直接运行 `sudo bash deploy.sh`，随后编辑 `/etc/discord-bot.env` 填入 `DISCORD_TOKEN` 并执行 `sudo systemctl restart discord-bot`。

### 2.3 生产目录约定

| 路径 | 说明 |
| :--- | :--- |
| `/opt/discord-panel` | Web 控制台运行代码目录 |
| `/opt/discord-bot/app` | Discord Bot 独立服务目录 |
| `/var/lib/discord-panel/private` | 面板账户库 `accounts.sqlite`、ECC 私钥与路由加密主密钥 |
| `/var/lib/discord-panel/shared` | `bot-config.json` 与消息归档及加密路由库 `received-messages.sqlite` |
| `/etc/discord-bot.env` | Bot 专用环境变量（Token 等敏感凭据，权限 `600`） |
| `/etc/nginx/sites-available/discord-panel` | Nginx 反向代理站点配置 |

### 2.4 日常运维命令

```bash
# 查看面板、Bot 与 Nginx 运行状态
sudo systemctl status discord-panel discord-bot nginx

# 实时追踪面板与 Bot 日志
sudo journalctl -u discord-panel -f
sudo journalctl -u discord-bot -f

# 卸载程序但保留数据库与账号数据
sudo bash /opt/discord-panel/uninstall.sh

# 彻底卸载并销毁所有数据库与配置（不可恢复，请谨慎操作）
sudo bash /opt/discord-panel/uninstall.sh --purge
```

---

## 3. 数据备份与迁移建议

需要备份或迁移服务器时，请务必**同时打包 `private/` 与 `shared/` 两个子目录**：

- `shared/received-messages.sqlite` 中的志愿者路由表依赖 `private/routing.key` 解密；
- 未领取的 `root` 凭据依赖 `private/accounts.sqlite` 中的 `server_keys` 解密；
- 备份前建议先暂停写入或使用 SQLite 在线备份命令（`sqlite3 received-messages.sqlite ".backup backup-messages.sqlite"`），确保 WAL 日志完整落盘。

---

## 4. 常见问题排查（FAQ）

- **问：为什么切换到了真实放行模式，某位志愿者的消息依然没有发到 Make？**
  - **答**：请检查「消息历史」或「志愿者路由」页面，查看该志愿者是否带有黄色 `⚠️ 冲突未转发` 标记。当同一 `UserID` 出现在多位管理者名单中时，系统会强制拦截转发；同分支冲突由中层裁决，跨中层冲突仅 BOSS 最终裁决，管理者可以自己认领，认领记录会留档。
- **问：导入 `.xlsx` 后提示部分行被跳过、UserID 无效？**
  - **答**：常见原因是 Excel 将 18 位数字自动转成了科学计数法（如 `1.23457E+17`）导致低位精度丢失。请先下载面板提供的标准 `.xlsx` 模板（首列已预设 `@` 文本格式），粘贴为纯文本后再导入。
- **问：为什么历史页面看不到部署之前的旧 Discord 聊天记录？**
  - **答**：按隐私与最小权限原则，面板不主动轮询 Discord REST API 拉取历史消息，仅归档 Bot 上线并纳入监听配置后实时收到的新消息。
