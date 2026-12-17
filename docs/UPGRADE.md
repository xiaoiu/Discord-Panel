# 升级已有的 Discord Panel

`upgrade.sh` 适用于已经安装面板和独立 Bot 的 Linux systemd 服务器。当前脚本检查新包内的 `VERSION=1.3.2`。首次安装请阅读[部署说明](./DEPLOY.md)。已有服务器请勿用 `deploy.sh` 重装或用 `uninstall.sh --purge` 更新。

## 1. 选择升级范围

| 执行方式 | 面板 | 独立 Bot |
| --- | --- | --- |
| 默认 | 替换代码并安装依赖 | 保留现有代码和本地补丁，Bot 端新功能不会生效 |
| 加上 `--update-bot` | 同上 | 替换代码、共享模块和依赖，会覆盖本地补丁 |
| 加上 `--dry-run` | 执行预检并打印计划 | 不停止服务，不创建升级快照 |

正式升级会短暂停止两个服务，以便备份一致的状态。脚本保留状态目录、systemd 单元、环境文件和 Nginx 配置。启动时应用可能迁移数据库，请安排维护时间。

## 2. 升级前准备

- 先独立备份面板、Bot、数据库、密钥、环境文件和服务配置。检查备份空间及恢复方法。自定义到状态目录之外的数据库和外部密钥需要单独备份。
- 确认服务器有 Node.js（推荐 24）、npm、Python 3、rsync、tar、curl 和 systemd。正式升级需要能通过 `npm ci` 安装锁定的依赖。
- 确认面板单元显式设置 `PANEL_HOST=127.0.0.1` 和正确的 `PANEL_PORT`。如需替换 Bot，检查 `/etc/discord-bot.env` 中的 Token、服务器 ID 和频道 ID，先保存本地补丁。
- 从同一次 GitHub Release 下载 `Discord-Panel-*.zip` 或 `Discord-Panel-*.tar.gz` 及 `SHA256SUMS.txt`。工作流生成的两个包都使用英文界面，根目录包含 `upgrade.sh`。GitHub 自动生成的 Source code 下载项未经过英文转换。

在仅存放本次下载文件的目录中校验。所选文件必须显示 `OK`，如校验失败请停止。

```bash
sha256sum --check --ignore-missing SHA256SUMS.txt
```

将所选压缩包解压到一个新的独立目录，进入包含 `VERSION`、`server.js` 和 `upgrade.sh` 的目录。当前发布包使用平铺目录，两个格式都请先解压。脚本的直接 ZIP 输入仅兼容含 `application/` 的旧包。

## 3. 预检与执行

默认路径如下。自定义部署须在预检和实际运行时传入相同的环境变量，可先运行 `bash upgrade.sh --help` 查看支持的选项。安装、状态、备份和新包目录不能互相包含。

| 环境变量 | 默认值 |
| --- | --- |
| `APP_ROOT` | `/opt/discord-panel` |
| `BOT_ROOT` | `/opt/discord-bot/app` |
| `STATE_DIR` | `/var/lib/discord-panel`，含 `private/` 和 `shared/` |
| `BACKUP_ROOT` | `/var/backups/discord-panel` |
| `PANEL_UNIT` / `BOT_UNIT` | `discord-panel.service` / `discord-bot.service` |

先在新包根目录预检。若要同时替换 Bot，在预检和正式命令中都加上 `--update-bot`。

```bash
sudo bash upgrade.sh --source . --dry-run
```

核对源目录、目标目录、备份位置、Bot 更新范围和服务端口。确认后再运行下面的命令，按提示输入 `yes`。

```bash
sudo bash upgrade.sh --source .
```

脚本停止两个服务，生成 `preupgrade-1.3.2-时间戳/` 快照，再同步代码并安装依赖。面板目录通过 `rsync --delete` 同步，请提前保存安装目录内自行添加的文件。包内没有内嵌校验清单时脚本会提示，下载文件的校验应在解压前完成。

## 4. 验证与恢复

```bash
sudo systemctl is-active discord-panel discord-bot
curl -fsS http://127.0.0.1:3000/api/setup/status
```

自定义部署请替换服务名和端口。确认两个服务均为 `active`，面板返回 HTTP 200，已有安装没有重新进入初始化流程。默认模式下，原 Bot 启动失败可能只产生警告，请单独确认其状态。

登录后检查账户管理、历史消息、志愿者路由及转发安全模式。首次打开旧账号库时，`admin` 迁移为 `boss`，`operator` 迁移为 `middle`，`manager` 保持原角色。请 BOSS 为未分配的管理者指定上级中层，并核对 Webhook 名称的管理者前缀。未归属的消息仅 BOSS 可见。

若修改文件后升级失败，脚本会尝试恢复快照并启动服务。请核对恢复日志与服务状态。若恢复不完整，停止两个服务，保留现场和快照，查看 `ROLLBACK_INFO.txt`。从同一份快照恢复 `app-panel.tar.gz`、`app-bot.tar.gz` 和 `state.tar.gz` 至各自原目录，并核对外部数据库、密钥和文件权限。确认恢复一致后再启动服务并重复验证。快照含敏感信息，请限制访问。
