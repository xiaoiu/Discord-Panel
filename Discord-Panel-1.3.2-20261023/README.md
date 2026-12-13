# Discord Panel 1.3.2 · 界面重设计版

本包基于提供的 1.3.2 项目，重新设计了 Discord 志愿者控制台的视觉呈现，保留原有页面、业务功能和部署文件。项目尚未部署到生产环境。

## 改动

- 统一总览、消息历史、服务器与频道、Make Webhook、志愿者路由、账户与协作、操作记录、登录和首次设置的排版与组件样式，使用中性界面、Discord 品牌色和清晰的状态提示。
- 保留中英文界面和独立页面地址；页面片段仍由 `application/lib/render.js` 与 `application/public/layouts/app-shell.html` 组合为完整页面。
- 明暗主题由左上角 Discord 图标切换，从图标位置向外扩散；动画期间忽略重复点击。支持减弱动态效果，并为不支持 View Transitions 的浏览器提供降级效果。
- 保留志愿者 UserID 归属冲突的黄色 ⚠️ 警告和原有处理逻辑。深色模式沿用原有的颜色变量。

## 内容与校验

- `application/`：完整应用源码、部署和卸载脚本、测试及随包附带的 Node 依赖快照。部署脚本会忽略该快照，并按 `package-lock.json` 为面板和 Bot 分别执行 `npm ci --omit=dev --ignore-scripts`；手动运行源码前也应按锁文件重装依赖。`package.json` 将 `unzipper` 固定覆盖到 `0.12.5`，避免 ExcelJS 锁定旧版传递依赖。测试源码中的固定账户和密码仅为测试夹具，不是生产凭据。
- `SHA256SUMS.txt`：本次交付的普通文件 SHA-256 清单，覆盖应用依赖及历史记录，但不包含清单自身和符号链接。解压后在本目录运行 `sha256sum -c SHA256SUMS.txt`。
- `verification/original-*`：原包的说明、来源清单、校验文件和冒烟报告，仅作为历史记录。原清单与此次交付内容不完全一致，不能用于验证本改版；原冒烟报告也不能代表本版测试结果。

本包不包含此次本地预览生成的测试账户数据库、会话或密钥。`application/VERSION` 中的构建日期沿用原包，不表示本次重设计的日期。

## 本次检查

在本地隔离实例完成首次设置和登录，检查了总览及其余六个页面的导航、主要内容和部分表单；执行 `npm run check` 和 `node tests/security-regression.js`，14 组安全回归通过。对主面板及首次设置页的主题切换进行了逻辑测试，覆盖动画锁、系统主题变化、降级和减弱动态效果。

未连接 Discord 或 Make，也未启动 Bot；未对生产数据和配置进行测试。界面验证使用空白测试数据，不能代替生产环境的完整验收。

## 部署提醒

请先阅读 `application/UPGRADE.md` 和 `application/DEPLOY.md`，并备份现有代码、状态和服务配置。`application/deploy.sh` 是面板加 Bot 的全量部署脚本，会复制 Bot、安装锁定依赖、重写服务及代理配置并重启服务；不要将其当作面板专用更新器。包内 Bot 代码不代表已经合并你独立部署的 Bot 修复，避免覆盖已有补丁。默认 Nginx 仍只提供 HTTP；在输入真实凭据或用于生产前，必须先配置 HTTPS 终止。
