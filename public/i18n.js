'use strict';
(() => {
  const TRANSLATED_ATTRS = ['placeholder', 'aria-label', 'title', 'data-conflict-tip'];
  const ATTR_SELECTOR = TRANSLATED_ATTRS.map((a) => `[${a}]`).join(',');

  const messages = {
    // Brand & theme
    'Discord 志愿者控制台': 'Discord Volunteer Console',
    '切换到深色模式': 'Switch to dark mode',
    '切换到浅色模式': 'Switch to light mode',
    '点击 Discord 图标切换到深色模式': 'Click the Discord icon to switch to dark mode',
    '点击 Discord 图标切换到浅色模式': 'Click the Discord icon to switch to light mode',
    '已切换到深色模式': 'Switched to dark mode',
    '已切换到浅色模式': 'Switched to light mode',
    '可以通过点击左上角Discord图标进行切换': 'Click the top-left Discord icon to switch themes.',
    '志愿者控制台': 'Volunteer Console',

    // Login & navigation
    '让日常管理': 'Keep daily operations',
    '更清晰有序。': 'clear and organized.',
    '在一个工作区内查看 Bot 状态、消息归档与目标设置。': 'Monitor bot status, message archives, and webhook routing in one workspace.',
    '服务器与频道': 'Servers & Channels',
    '消息历史': 'Message History',
    '欢迎回来': 'Welcome back',
    '面板登录': 'Panel sign in',
    '当前账户': 'Current account',
    '运行总览': 'Operations overview',
    '请使用 BOSS、中层或管理者账户登录控制台。': 'Sign in with a BOSS, middle, or manager account.',
    '账号': 'Username',
    '密码': 'Password',
    '登录': 'Sign in',
    '管理界面 · Discord 消息与路由配置': 'Admin console · Discord message archive & routing',
    '跳至主内容': 'Skip to main content',
    '控制台导航栏': 'Console navigation',
    '切换侧边导航': 'Toggle navigation drawer',
    '主导航': 'Main navigation',
    '监控': 'Monitoring',
    '路由配置': 'Routing',
    '系统管理': 'Administration',
    '总览': 'Overview',
    '志愿者路由': 'Volunteer Routing',
    '账户与协作': 'Accounts & Collaboration',
    '展开子菜单': 'Toggle submenu',
    '操作记录': 'Audit Log',
    '退出登录': 'Sign out',
    '手机底部导航': 'Mobile navigation',
    '历史': 'History',
    '账户': 'Account',
    '控制面板在线': 'Control panel online',
    'HTTP · 暂未启用 TLS': 'HTTP · TLS not enabled',
    '控制面板在线 · HTTP 暂未启用 TLS': 'Control panel online · HTTP without TLS',
    'HTTP 明文连接 · 请避免在不可信网络登录': 'Unencrypted HTTP connection · avoid signing in on untrusted networks',
    'HTTPS · TLS 已启用': 'HTTPS · TLS enabled',
    '控制面板在线 · HTTPS TLS 已启用': 'Control panel online · HTTPS with TLS',
    'HTTPS 加密连接': 'Encrypted HTTPS connection',
    '工作区 / DISCORD BOT': 'WORKSPACE / DISCORD BOT',

    // Language & notifications
    '面板语言': 'Panel language',
    '面板显示语言': 'Control panel display language',
    '语言设置': 'Language settings',
    '简体中文': '简体中文',
    'English': 'English',
    '机器人消息语言': 'Bot message language',
    '简体中文 + English（默认）': '简体中文 + English (default)',
    '仅简体中文': 'Simplified Chinese only',
    'English only': 'English only',
    '分别设置面板显示语言与机器人在 Discord 中发送的文字语言。': 'Set the control panel display language independently from the language the bot posts in Discord.',
    '此选项只影响机器人在 Discord 中发送的接收回执，不会翻译用户原文，也不会更改 Make 数据。': 'This option only affects receipt messages posted by the bot in Discord. It does not translate user messages or alter Make payloads.',
    '系统通知': 'Notification',
    '操作未完成': 'Action could not be completed',
    '关闭通知': 'Dismiss notification',

    // Overview
    '你好，': 'Hello, ',
    '运行状态': 'System status',
    '查看 Discord Bot 的配置、消息历史和目标状态。': 'Monitor Discord bot configuration, archived messages, and delivery targets.',
    '运行概览': 'System Overview',
    '已配置服务器': 'Configured servers',
    '监听频道': 'Monitored channels',
    '已配置 Thread': 'Configured threads',
    '启用的 Make 目标': 'Enabled Make targets',
    'dry-run 下不会发送': 'Paused while in dry-run',
    '包含父频道': 'Includes parent channels',
    '按 Thread ID 匹配': 'Matched by thread ID',
    '安全与运行': 'Safety & Operations',
    '当前保护状态': 'Protection status',
    '已启用': 'Enabled',
    'Make 出站发送被阻止': 'Outbound Make delivery blocked',
    'Make 出站发送已开放': 'Outbound Make delivery enabled',
    'Bot 不会向任何 Make Webhook 发出请求。': 'The bot will not send requests to any Make webhook.',
    'Bot 收到符合条件的提及后，会向已配置且启用的 Make Webhook 发送消息。': 'When an eligible mention arrives, the bot delivers the payload to configured and enabled Make webhooks.',
    'Webhook 链接仅显示掩码': 'Webhook URLs are masked',
    '完整地址只存于服务器，不写入页面或日志': 'Full URLs stay encrypted on the server and never appear in pages or logs.',
    '面板不读取 Discord Bot Token': 'Bot token isolated from panel',
    'Token 仅由现有 Bot 服务使用': 'The Discord bot token is accessed exclusively by the bot process.',
    '快速入口': 'Quick Links',
    '管理操作': 'Management',
    '查看消息历史': 'View message history',
    '编辑服务器与频道': 'Configure servers & channels',
    '管理多个 Make 目标': 'Manage Make webhooks',
    '管理志愿者路由': 'Manage routing',
    '管理志愿者路由与冲突': 'Manage volunteer routing & conflicts',
    '管理志愿者路由与冲突裁决': 'Manage volunteer routing & conflicts',
    '志愿者路由已启用': 'Volunteer routing is active',
    '志愿者加密路由已启用': 'Volunteer routing is active',
    '支持导入 .xlsx 表格建立志愿者与管理者的路由映射；检测到同一 UserID 归属冲突时自动保留消息、暂停转发并标记黄色警告 ⚠️ 等待上级确认。': 'Import .xlsx rosters to map volunteers to managers. When a UserID appears on multiple rosters, messages are archived locally, held from Make delivery, and flagged with a yellow warning ⚠️ until ownership is confirmed.',
    '支持导入 .xlsx 表格建立志愿者与管理者的加密映射；检测到同一 UserID 归属冲突时自动保留消息、暂停转发并标记黄色警告 ⚠️ 等待上级裁决。': 'Import .xlsx rosters to map volunteers to managers. When a UserID appears on multiple rosters, messages are archived locally, held from Make delivery, and flagged with a yellow warning ⚠️ until ownership is confirmed.',
    '尚未启用志愿者自动分配': 'Volunteer auto-assignment is not enabled',
    '后续可扩展为上传志愿者名单、按已定义的映射规则路由给管理者；分配规则尚未确定，因此目前不会创建或触发该流程。': 'Reserved for uploading volunteer rosters and routing messages to managers based on mapping rules.',

    // Message history
    '本地归档 · 只读': 'Local archive · read-only',
    '只显示 Bot 实际接收并纳入当前监听范围的消息；记录保存在服务器本机，每页最多 100 条，可持续向前翻阅。归档从启用后开始，不会回查或导入更早的 Discord 历史。': 'Shows only messages received by the bot within the monitored scope. Records are stored locally on this server (up to 100 per page). Archiving begins once enabled; older Discord history is never backfilled.',
    '服务器': 'Server',
    '频道': 'Channel',
    '频道 / Thread': 'Channel / Thread',
    '筛选已加载消息': 'Filter loaded messages',
    '按发送者或内容关键词筛选…': 'Filter by sender or message keyword…',
    '读取最新消息': 'Load latest messages',
    '选择服务器和频道后读取': 'Select a server and channel to load messages',
    '加载更早的 100 条': 'Load 100 older messages',
    '还没有归档消息': 'No archived messages yet',
    '选中 Bot 当前监听范围内的频道或 Thread；收到新消息后即可在此查看。更早的 Discord 消息不会自动导入。': 'Select a monitored channel or thread. New messages will appear here once received; older Discord messages are not imported.',
    '先配置服务器 ID': 'Configure a server ID first',
    '读取本地归档索引…': 'Loading local archive index…',
    '请先配置频道或 Thread ID': 'Configure a channel or thread ID first',
    '本地归档索引读取失败': 'Failed to load local archive index',
    '准备读取历史消息': 'Ready to load message history',
    '点击“读取最新消息”。': 'Click “Load latest messages” to view records.',
    '尚未读取': 'Not loaded yet',
    '请先选择服务器和频道。': 'Please select a server and channel first.',
    '暂无归档消息 · 归档仅从 Bot 启用后接收的新消息开始': 'No archived messages · archiving starts with new messages received after enabling the bot',
    '这个频道目前没有归档消息': 'No archived messages in this channel',
    '归档只记录 Bot 在当前监听范围内启用后实际收到的新消息，不会导入 Discord 的旧消息。收到新消息后重新读取即可。': 'Only new messages received while monitored are archived; historical Discord messages are not imported. Reload once new messages arrive.',
    '没有匹配筛选条件的消息': 'No matching messages',
    '请调整或清空筛选关键词以查看全部已加载消息。': 'Adjust or clear your filter keyword to see all loaded messages.',
    '处理中': 'Processing',
    '待处理': 'Pending',
    '未提及 Bot': 'Bot not mentioned',
    'Bot 消息 · 仅归档': 'Bot message · archived only',
    'dry-run · 未发送': 'Dry-run · not sent',
    '提及但无正文': 'Mention without text',
    '无启用目标': 'No enabled targets',
    '未尝试发送': 'Not attempted',
    '已发送': 'Sent',
    '部分失败': 'Partially failed',
    '发送失败': 'Delivery failed',
    '已归档': 'Archived',
    '路由冲突 · 未转发': 'Routing conflict · held',
    '冲突已处理': 'Conflict resolved',
    '冲突已裁决': 'Conflict resolved',
    '路由校验异常 · 已拦截': 'Routing error · blocked',
    '专属目标未启用 · 已拦截': 'Dedicated target disabled · blocked',
    '⚠️ 冲突未转发': '⚠️ Conflict held',
    '前往志愿者路由确认归属 →': 'Confirm ownership in Volunteer Routing →',
    '未知用户': 'Unknown user',
    '（无文字内容）': '(no text content)',
    '（空消息）': '(empty message)',
    '已回执': 'Acknowledged',
    '回执失败': 'Acknowledgment failed',
    '未回执': 'Not acknowledged',
    '回执中': 'Acknowledgment pending',
    '回执状态未知': 'Acknowledgment status unknown',
    '附件': 'Attachment',

    // Servers & Channels
    '手动编辑 Discord 服务器、父频道及具体 Thread ID。Bot 通过现有 Gateway 接收消息；面板不回查 Discord API，保存后 Bot 会自动加载新配置。': 'Configure Discord servers, parent channels, and specific thread IDs. The bot receives events via its Gateway connection and reloads saved settings automatically without polling the Discord API.',
    '＋ 添加服务器': '+ Add server',
    '配置范围': 'Monitoring scope',
    '请填写 Bot 已加入的服务器 ID、频道 ID 和 Thread ID。Bot 将监听选中父频道及其下属 Thread，并可单独指定 Thread；ID 可从 Discord 客户端复制。': 'Enter IDs for servers, parent channels, and threads the bot has joined. Monitoring a parent channel automatically covers its child threads, or you can list specific thread IDs directly.',
    '保存时 DRY_RUN 保持 true；不发送 Make 请求。': 'Saving preserves DRY_RUN protection; no outbound Make requests are sent.',
    '有未保存的更改': 'Unsaved changes',
    '保存服务器配置': 'Save server settings',
    '服务器名称': 'Server name',
    '服务器 ID': 'Server ID',
    '监听的父频道 ID': 'Monitored parent channel IDs',
    '每行或逗号分隔一个 ID': 'One ID per line or comma-separated',
    '监听这些频道，以及它们下属的 Thread。也可粘贴 Forum / 文字频道 ID。': 'Monitors these channels and all threads under them. Text or forum channel IDs are supported.',
    '单独监听的 Thread ID': 'Directly monitored thread IDs',
    '每行或逗号分隔一个 Thread ID': 'One thread ID per line or comma-separated',
    '可直接加入特定 Thread；需 Bot 拥有查看频道与读取消息历史权限。': 'Monitors specific threads directly; requires View Channel and Read Message History permissions.',
    '移除': 'Remove',
    '尚未配置服务器': 'No servers configured',
    '点击“添加服务器”，手动填写 Discord 服务器 ID。': 'Click “+ Add server” to add a Discord server ID.',
    'Discord 服务器': 'Discord Server',

    // Webhooks
    '可配置多个 Make Webhook。完整地址仅在保存时提交，重新载入后只显示掩码。': 'Configure one or more Make webhooks. Full URLs are transmitted only when saving and remain masked afterward.',
    '＋ 添加 Webhook': '+ Add webhook',
    '当前为 dry-run': 'Dry-run mode active',
    'Bot 即使检测到提及，也只记录“计划发送”；不会向任何 Make Webhook 发出请求。': 'Even when a mention is detected, the bot only logs a planned delivery and sends nothing to Make webhooks.',
    '检测到符合条件的提及后，Bot 会向已配置且启用的 Make Webhook 发送真实消息。': 'When an eligible mention is detected, the bot delivers live payloads to all configured and enabled Make webhooks.',
    '移除 Webhook 后点击保存即可生效。': 'Click Save after removing a webhook to apply changes.',
    '保存 Webhook 配置': 'Save webhook settings',
    '尚未配置 Webhook': 'No webhooks configured',
    '可添加一个或多个 Make Webhook；没有配置也不会触发发送。': 'Add one or more Make webhooks. Nothing is sent while none are configured.',
    '目标': 'Target',
    'Make 目标': 'Make webhook',
    'Make 默认目标': 'Default Make webhook',
    '已隐藏': 'Hidden',
    '已保存（隐藏）': 'Saved (hidden)',
    '尚未配置地址': 'URL not configured',
    'Webhook 名称': 'Webhook name',
    'HTTPS Make Webhook': 'HTTPS Make webhook URL',
    '留空保留当前地址；填写新地址以替换': 'Leave blank to keep existing URL, or paste a new URL to replace it',
    '粘贴 HTTPS Make Webhook 地址': 'Paste an HTTPS Make webhook URL',
    '启用（dry-run 时仍不会发送）': 'Enabled (still paused during dry-run)',
    '配置已保存，Bot 将自动加载。Make 仍处于 dry-run。': 'Settings saved. The bot will reload automatically; Make remains in dry-run.',
    '配置已保存，Bot 将自动加载。': 'Settings saved. The bot will reload automatically.',
    '配置未发生变化。': 'No configuration changes to save.',

    // Volunteer Routing & Conflict Resolution
    '下载 .xlsx 模板': 'Download .xlsx Template',
    '刷新状态': 'Refresh',
    '管理志愿者 UserID 与负责管理者的路由映射，拦截并处理跨名单归属冲突': 'Manage volunteer UserID routing mappings and resolve cross-roster ownership conflicts',
    '路由映射': 'Routing mappings',
    '当前视角可见条目': 'Visible in current scope',
    '冲突 UserID': 'Conflicting UserIDs',
    '多名单重复归属': 'Listed on multiple rosters',
    '冲突消息': 'Conflict messages',
    '已拦截暂不转发': 'Intercepted before delivery',
    '专属目标告警': 'Target alerts',
    '失效已停发': 'Paused on target failure',
    '待处理冲突消息': 'Pending Conflict Messages',
    '同分支冲突由中层处理 · 跨中层冲突由 BOSS 处理': 'Same-branch conflicts: middle · Cross-branch conflicts: BOSS',
    '暂无待处理冲突消息，冲突触发时将自动拦截并标记 ⚠️ 显示于此': 'No pending conflict messages. Conflicts are automatically held and marked ⚠️ here',
    '专属 Webhook 失效告警': 'Dedicated Webhook Failure Alerts',
    '目标失效即停发，不向其他通道广播': 'Delivery pauses on target failure; never broadcast elsewhere',
    '专属 Webhook 通道状态正常，当前无停发告警': 'All dedicated webhook targets are healthy with no paused alerts',
    '专属目标失效 · 已停发': 'Dedicated target unavailable · paused',
    '路由名单': 'Routing Roster',
    '0 条映射': '0 mappings',
    '仅看冲突': 'Conflicts only',
    '搜索 UserID、姓名、管理者或备注': 'Search UserID, name, manager, or note',
    '志愿者 / UserID': 'Volunteer / UserID',
    '归属状态': 'Ownership',
    '操作': 'Actions',
    '调整搜索关键词或关闭“仅看冲突”即可查看全部条目': 'Adjust your search keyword or turn off “Conflicts only” to view all entries',
    '在右侧上传 .xlsx 表格或添加单条映射，导入后自动保存至数据库': 'Upload an .xlsx sheet or add a single entry on the right to save mappings',
    '录入与同步': 'Intake & Sync',
    '批量导入': 'Batch import',
    '单条新增': 'Single entry',
    'Excel 文件（.xlsx）': 'Excel file (.xlsx)',
    '支持列：UserID、志愿者姓名、负责管理者、Make目标ID、备注': 'Columns: UserID, Volunteer Name, Manager, Make Target ID, Note',
    '默认负责管理者': 'Default manager',
    '表格未填写负责管理者时使用': 'Used when the manager column is blank',
    '志愿者 UserID': 'Volunteer UserID',
    '17–20 位数字': '17–20 digits',
    '专属 Make 目标': 'Dedicated Make target',
    '保存路由映射': 'Save mapping',
    '导入并保存': 'Import & Save',
    '正在解析并导入数据库…': 'Parsing and importing entries into the database…',
    '志愿者路由已保存。': 'Volunteer routing entry saved.',
    '跨中层冲突 · 仅 BOSS 可处理': 'Cross-middle conflict · BOSS only',
    '处理路由冲突': 'Routing conflict resolved',
    '多名单重复 UserID 自动拦截转发，等待上级确认归属': 'Duplicate UserIDs across rosters are held from forwarding until ownership is confirmed',
    '普通管理者仅可将冲突归属让渡给对方，不可自行认领': 'Managers can only yield contested ownership to the other party',
    'BOSS 全局视角': 'BOSS global view',
    '表格导入（.xlsx）': 'Excel Import (.xlsx)',
    '按权限隔离视图': 'Role-scoped view',
    'BOSS 全局视角（可见全部名单与冲突）': 'BOSS global view (all rosters & conflicts)',
    '选择 Excel 文件（仅支持 .xlsx）': 'Select Excel file (.xlsx only)',
    '支持表头：UserID、志愿者姓名、负责管理者、Make目标ID(可选)、备注(可选)。': 'Supported columns: UserID, Volunteer Name, Manager, Make Target ID (optional), Note (optional).',
    '默认负责管理者（表格未填时生效）': 'Default manager (when blank in sheet)',
    '导入并加密保存': 'Import & Encrypt',
    '支持通过 Excel（.xlsx）表格导入志愿者名单并经 AES-256-GCM 加密写入数据库。若同一 UserID 同时出现在多位管理者名单中，涉及的管理者、其上级中层与 BOSS 均可查看；跨中层冲突仅 BOSS 最终裁决，Bot 收到其消息后将保留入库、暂不转发并标记黄色警告，等待上级确认归属。': 'Import volunteer rosters from Excel (.xlsx) spreadsheets with AES-256-GCM database encryption. If a UserID appears on multiple managers’ rosters, the involved managers, their supervising middles, and BOSS can view it, and incoming messages are archived locally without forwarding—flagged with a yellow warning ⚠️ until ownership is confirmed.',
    '待确认冲突消息': 'Pending Conflict Messages',
    '⚠️ 0 条待确认': '⚠️ 0 pending',
    '同一 UserID 存在于多个管理者名单时，消息不会被转发，而是保留在此并标记黄色警告 ⚠️；同分支冲突可由中层裁决，跨中层冲突仅 BOSS 最终裁决；管理者只能让渡给对方。': 'When a UserID is listed under multiple managers, incoming messages are held here with a yellow warning ⚠️ instead of being forwarded. A same-branch middle or BOSS must review and confirm ownership.',
    '当前没有待确认的冲突消息': 'No pending conflict messages',
    '当同一 UserID 同时存在于多位管理者名单中且收到消息时，系统会自动拦截转发、保留消息并标记黄色警告 ⚠️ 在此等待上级确认。': 'When a message arrives from a UserID listed on multiple managers’ rosters, forwarding is paused automatically and the message is held here with a yellow warning ⚠️ awaiting confirmation.',
    '多位管理者': 'Multiple managers',
    '同步清理重复路由': 'Remove duplicate roster entries',
    '确认归属': 'Confirm ownership',
    '志愿者加密路由名单': 'Encrypted Volunteer Roster',
    '共 0 条映射': '0 mappings',
    '筛选名单': 'Filter roster',
    '按 UserID、志愿者姓名或负责管理者筛选…': 'Filter by UserID, volunteer name, or manager…',
    '仅看冲突条目': 'Conflicts only',
    '没有匹配的路由记录': 'No matching routing entries',
    '尚未导入志愿者路由名单': 'No volunteer roster imported yet',
    '请调整筛选关键词或关闭“仅看冲突条目”。': 'Adjust your filter keyword or turn off “Conflicts only”.',
    '点击上方“下载 .xlsx 模板”，填好后导入即可加密存入数据库。': 'Click “Download .xlsx Template” above, fill in your roster, and import it to store encrypted mappings.',
    '未填姓名': 'Unnamed volunteer',
    '唯一归属': 'Assigned',
    '志愿者 UserID（17–20 位数字）': 'Volunteer UserID (17–20 digits)',
    '例如 123456789012345678': 'e.g. 123456789012345678',
    '志愿者姓名': 'Volunteer name',
    '可选': 'Optional',
    '负责管理者': 'Assigned manager',
    '专属 Make 目标（可选）': 'Dedicated Make target (optional)',
    '跟随全部已启用目标': 'Use all enabled targets',
    '＋ 添加单条映射': '+ Add mapping',
    'USERID同时存在于两个管理者的名单当中，需要进一步确认是谁的': 'This UserID appears on two managers’ rosters and requires confirmation of ownership.',
    '已移除志愿者路由记录。': 'Volunteer routing entry removed.',
    '请先选择 .xlsx 文件。': 'Please select an .xlsx file first.',
    '仅支持 .xlsx 格式的 Excel 文件。': 'Only .xlsx Excel files are supported.',
    '正在解析并加密导入数据库…': 'Parsing and encrypting entries into the database…',
    '志愿者路由已加密保存。': 'Volunteer routing entry encrypted and saved.',
    '⚠️ 检测到跨管理者冲突': '⚠️ Cross-manager conflict detected',

    // Accounts & Collaboration
    '账户列表': 'Accounts',
    '账户列表 · Discord 志愿者控制台': 'Accounts · Discord Volunteer Console',
    '查看与管理当前视角下的全部面板账户，支持按用户名搜索、按角色筛选及调整权限': 'View and manage panel accounts in your scope with search, role filtering, and permission controls',
    '创建面板账户': 'Create account',
    '已有面板账户': 'Existing panel accounts',
    '0 个账户': '0 accounts',
    '搜索用户名或上级中层': 'Search username or supervising middle',
    '全部角色': 'All roles',
    '查看账户列表': 'View account list',
    '没有匹配的面板账户': 'No matching panel accounts',
    '暂无可管理的面板账户': 'No manageable panel accounts',
    '请调整搜索关键词或角色筛选条件': 'Adjust your search keyword or role filter',
    '点击右上角“创建面板账户”即可添加新账户': 'Click “Create account” above to add a new account',
    '日常账号分为 BOSS、中层与管理者；志愿者不使用面板账号': 'Daily accounts are BOSS, middle, and manager. Volunteers do not use panel accounts',
    '保留最近 5 次变更；新密码不能与最近使用过的密码相同': 'Keeps the last 5 changes; new passwords cannot reuse recent ones',
    '加密存放在 accounts.sqlite（AES-256-GCM + P-256 ECDH）；需初始 BOSS 密码与服务器密钥同时正确才能解密，领取后立即清除': 'Encrypted in accounts.sqlite (AES-256-GCM + P-256 ECDH). Requires both the initial BOSS password and server key, and is wiped upon claim',
    '记录登录、密码变更、账户与安全设置操作，点击进入二级页面查看完整审计列表': 'Records logins, password changes, account edits, and security changes. Open the full audit log',
    '日常账号分为 BOSS、中层与管理者；志愿者不使用面板账号。': 'Daily accounts are BOSS, middle, and manager. Volunteers do not use panel accounts.',
    '账号安全': 'Account security',
    '修改我的密码': 'Change my password',
    '当前密码': 'Current password',
    '新密码（至少 12 位）': 'New password (at least 12 characters)',
    '再次输入新密码': 'Confirm new password',
    '更新密码': 'Update password',
    '密码轮换记录': 'Password rotation history',
    'PASSWORD ROTATION': 'PASSWORD ROTATION',
    '保留最近 5 次变更；新密码不能与最近使用过的密码相同。': 'Tracks your last 5 password changes. Recent passwords cannot be reused.',
    '暂无轮换记录': 'No rotation history yet',
    '修改密码后会在此显示最近记录。': 'Recent password changes will appear here.',
    '初始化创建': 'Created during setup',
    '创建账户': 'Account created',
    '本人修改': 'Changed by user',
    '上级重置': 'Reset by supervisor',
    '历史导入': 'Imported',
    '一次性 Root 凭据': 'One-time root credentials',
    '验证并查看': 'Verify & reveal',
    '初始随机密码仅可领取一次；需要重新输入初始 BOSS密码验证。领取后加密 TXT 将立即清空。': 'The initial random root password can only be claimed once by verifying the initial BOSS password. The encrypted record is wiped immediately afterward.',
    '加密存放在 accounts.sqlite（AES-256-GCM + P-256 ECDH）；需初始 BOSS密码与服务器密钥同时正确才能解密。领取后立即清除。': 'Encrypted in accounts.sqlite (AES-256-GCM + P-256 ECDH). Decryption requires both the initial BOSS password and server key, and is wiped immediately upon claim.',
    '领取一次性 Root 凭据': 'Claim one-time root credentials',
    '请使用初始 BOSS密码验证。凭据只显示一次，请立即复制到密码管理器。': 'Verify with the initial BOSS password. These credentials are shown only once—save them to a password manager immediately.',
    '初始 BOSS密码': 'Initial administrator password',
    '验证并显示': 'Verify & reveal',
    '完成并关闭': 'Done & close',
    '复制密码': 'Copy password',
    '一次性密码': 'One-time password',
    'Root 密码已复制。请立即保存在密码管理器中。': 'Root password copied. Save it in a password manager immediately.',
    '无法自动复制，请手动复制当前显示的密码。': 'Automatic copy failed. Please copy the displayed password manually.',
    '面板账户': 'Panel accounts',
    '刷新': 'Refresh',
    '用户名': 'Username',
    '临时密码（至少 12 位）': 'Temporary password (at least 12 characters)',
    '角色': 'Role',
    '管理者': 'Manager',
    '中层': 'Middle',
    'BOSS': 'BOSS',
    '上级中层': 'Supervising middle',
    '未分配（仅 BOSS 可见）': 'Unassigned (BOSS only)',
    '未分配': 'Unassigned',
    '添加账户': 'Add account',
    'Root 灾备': 'Root recovery',
    '未知角色': 'Unknown role',
    '跨中层冲突 · 仅 BOSS 可裁决': 'Cross-middle conflict · BOSS decision only',
    '暂无可选管理者': 'No manager available',
    '已停用': 'Disabled',
    '可登录': 'Active',
    '启用': 'Enable',
    '停用': 'Disable',
    '删除': 'Delete',
    '账户已启用': 'Account enabled.',
    '账户已停用': 'Account disabled.',
    '账户已删除，消息历史未受影响。': 'Account deleted. Archived message history was not affected.',
    '账户已创建。请通过安全渠道告知临时密码，并提醒用户首次登录后修改。': 'Account created. Share the temporary password over a secure channel and ask the user to change it after signing in.',
    '两次输入的新密码不一致。': 'The new passwords do not match.',
    '密码已更新。': 'Password updated.',
    '机器人消息语言已更新。': 'Bot message language updated.',
    '机器人消息语言未发生变化。': 'Bot message language was unchanged.',
    '记录登录、密码变更、账户与安全设置操作。点击进入二级页面查看完整审计列表。': 'Tracks sign-ins, password changes, account updates, and safety mode switches. Open the audit log to inspect all events.',
    '查看操作记录': 'View audit log',
    '志愿者 → 管理者路由': 'Volunteer → Manager Routing',
    '支持 .xlsx 表格加密导入志愿者名单；冲突 UserID 涉及的管理者、其上级中层与 BOSS 可见；跨中层冲突仅 BOSS 最终裁决，冲突消息暂停转发并打黄色警告 ⚠️ 等待裁决。': 'Import .xlsx volunteer rosters with encrypted storage. Conflicting UserIDs are visible to the involved managers, their supervising middles, and BOSS; messages are held with a yellow warning ⚠️ until resolved.',
    '未启用': 'Not enabled',
    '预留扩展方向：上传志愿者名单、配置管理者映射、生成对应 Make 路由目标。当前未收集名单或映射规则，故保持关闭。': 'Reserved for uploading volunteer rosters and routing messages to assigned managers.',
    '自动分配与推送': 'Automatic assignment & delivery',
    '不可用 · 等待规则定义': 'Unavailable · awaiting rules',

    // Audit Log
    '返回账户与协作': 'Back to Accounts & Collaboration',
    'AUDIT LOG': 'AUDIT LOG',
    '记录登录、密码变更、账户管理与安全模式切换操作。BOSS 可见全部；中层仅见自己与下属管理者范围；管理者仅见自己。': 'Logs sign-ins, password changes, account management, and safety mode changes. BOSS sees all; middles see themselves and subordinate managers; managers see only themselves.',
    '审计记录 · 按作用域可见': 'Audit log · scoped visibility',
    '筛选操作记录': 'Filter audit log',
    '按操作类型、操作人或目标筛选…': 'Filter by action, actor, or target…',
    '读取最近操作记录…': 'Loading recent audit events…',
    '加载更早记录': 'Load older events',
    '暂无操作记录': 'No audit events yet',
    '登录、改密、账户与安全设置操作会记录在此。': 'Sign-ins, password changes, account updates, and safety settings will be recorded here.',
    '没有匹配筛选条件的操作记录': 'No matching audit events',
    '请调整或清空筛选关键词。': 'Adjust or clear your filter keyword.',
    '账号登录': 'Account sign-in',
    '账号退出': 'Account sign-out',
    '修改密码': 'Password changed',
    '更新账户': 'Account updated',
    '删除账户': 'Account deleted',
    '初始化部署完成': 'Initial setup completed',
    '更新 Bot 配置': 'Bot configuration updated',
    '更改消息语言': 'Bot message language changed',
    '开启安全模式': 'Safety mode enabled',
    '关闭安全模式': 'Safety mode disabled',
    '生成 Root 凭据': 'Root credentials generated',
    '领取 Root 凭据': 'Root credentials revealed',
    'Root 凭据已领取': 'Root credentials claimed',
    '导入志愿者路由表': 'Volunteer roster imported',
    '更新志愿者路由': 'Volunteer route saved',
    '删除志愿者路由': 'Volunteer route removed',
    '裁决路由冲突': 'Routing conflict resolved',

    // Safety Mode Dialog & Badges
    '当前账户': 'Current account',
    '连续快速点击五次打开安全模式选择': 'Click 5 times quickly to open outbound safety settings',
    '点击切换安全模式': 'Click to switch safety mode',
    '安全设置': 'Safety settings',
    '选择安全模式': 'Choose safety mode',
    '开启安全模式（阻止所有 Make 请求）': 'Enable safety mode (block all Make requests)',
    '关闭安全模式（允许真实发送）': 'Disable safety mode (allow live delivery)',
    '取消': 'Cancel',
    '安全模式已开启': 'Safety mode is on',
    '安全模式已关闭': 'Safety mode is off',
    '安全模式：已开启': 'Safety mode: on',
    '安全模式：已关闭': 'Safety mode: off',
    '出站安全档位': 'Outbound Safety Level',
    '选择安全模式档位': 'Select outbound safety level',
    '安全拦截': 'Safe Block',
    'Dry-run 保护': 'Dry-run protection',
    '真实放行': 'Live Delivery',
    'Live 实时推送': 'Live webhook push',
    '安全档位滑块': 'Safety level slider',
    '拦截出站': 'Block outbound',
    '实时推送': 'Live delivery',
    '安全模式（阻止所有 Make 请求）': 'Safety Mode (Block all Make requests)',
    '真实放行（允许向 Make 发送请求）': 'Live Delivery (Send requests to Make)',
    '仅在本地归档消息并记录“计划发送”，不会向任何 Make Webhook 发起网络请求。适合日常保护与规则核对。': 'Archives messages locally and logs planned deliveries without sending network requests to any Make webhook. Ideal for day-to-day protection and rule verification.',
    '检测到符合条件的提及后，立即向所有已配置且启用的 Make Webhook 发送真实消息。': 'Immediately sends live payloads to configured and enabled Make webhooks whenever an eligible mention is received.',
    '当前已生效': 'Currently active',
    '应用更改': 'Apply changes',
    '关闭安全模式后，符合条件的消息将被发送到已配置且启用的 Make Webhook。确认关闭并允许真实发送？': 'Disabling safety mode will send eligible messages to configured and enabled Make webhooks. Are you sure you want to enable live delivery?',
    '安全模式已开启；Bot 将阻止所有 Make 请求。': 'Safety mode enabled; the bot will block all outbound Make requests.',
    '安全模式已关闭；Bot 将向已配置的 Make Webhook 发送真实消息。': 'Safety mode disabled; the bot will now deliver live messages to enabled Make webhooks.',

    // Setup Wizard
    'FIRST-RUN SETUP': 'FIRST-RUN SETUP',
    'SETUP WIZARD': 'SETUP WIZARD',
    '开始向导': 'Set up your console',
    '初始化部署。': 'for first deployment.',
    '配置 SQL 数据库路径，并创建第一个 BOSS 账号。': 'Configure the SQLite database path and create your initial BOSS account.',
    '数据库初始化': 'Database setup',
    'BOSS 账号': 'BOSS account',
    '中英文界面': 'Bilingual UI (ZH / EN)',
    '欢迎使用开始向导': 'Welcome to the Setup Wizard',
    '首次部署时填写数据库与 BOSS 信息。完成后可直接登录控制台。': 'Configure your database path and BOSS credentials for first-time deployment, then sign right in.',
    '向导步骤': 'Setup steps',
    '数据库': 'Database',
    '数据目录': 'Data directory',
    '完成': 'Finish',
    '配置 SQL 数据库': 'Configure SQL Database',
    '面板与 Bot 共用本地 SQLite 数据库，用于保存消息归档。请确认数据文件路径可写。': 'The panel and bot share a local SQLite database for message archives and encrypted routing. Ensure the file path is writable.',
    '数据库文件路径': 'Database file path',
    '默认位于共享数据目录下的 received-messages.sqlite': 'Defaults to received-messages.sqlite inside the shared data directory',
    '数据目录（状态根路径）': 'Data directory (state root)',
    '用户配置与 Bot 配置写入此目录下的 private / shared 子目录': 'Account and bot settings are stored under private / shared subdirectories here',
    '由 PANEL_STATE_DIR 决定；private / shared 子目录写入用户与 Bot 配置': 'Controlled by PANEL_STATE_DIR; stores account and bot settings under private / shared subdirectories',
    '测试并初始化数据库': 'Test & initialize database',
    '下一步': 'Next',
    '上一步': 'Back',
    '创建第一个 BOSS': 'Create Initial BOSS',
    '该账号用于登录控制台。请使用至少 12 位的强密码，并妥善保存。': 'Use this account to sign in to the console. Choose a strong password of at least 12 characters and store it safely.',
    'BOSS 用户名': 'BOSS username',
    '2–64 位字母、数字或 . _ @ -': '2–64 characters: letters, digits, or . _ @ -',
    '密码（至少 12 位）': 'Password (at least 12 characters)',
    '确认密码': 'Confirm password',
    '确认并完成初始化': 'Review & Finish Setup',
    '请核对下列信息。提交后将写入数据库配置并创建 BOSS 账号。': 'Review the summary below. Submitting writes the database configuration and creates your BOSS account.',
    '数据库文件': 'Database file',
    '完成初始化': 'Finish setup',
    '初始化完成': 'Setup Complete',
    '数据库与 BOSS 账号已就绪。现在可以登录控制台。': 'Your database and BOSS account are ready. You can now sign in to the console.',
    '数据库已初始化': 'Database initialized',
    'BOSS 账号已创建': 'BOSS account created',
    '界面语言可随时切换': 'Switch UI language anytime',
    '右上角选择简体中文或 English': 'Choose 简体中文 or English from the top-right selector',
    '前往登录': 'Continue to sign in',
    '开始向导 · 仅在首次部署时运行': 'Setup wizard · runs only during initial deployment',
    '正在检查数据库路径…': 'Checking database path…',
    '数据库路径可用，已创建或验证数据表。': 'Database path verified and tables initialized.',
    '数据库检查完成。': 'Database check completed.',

    // Page titles
    '开始向导 · Discord 志愿者控制台': 'Setup Wizard · Discord Volunteer Console',
    '消息历史 · Discord 志愿者控制台': 'Message History · Discord Volunteer Console',
    '服务器与频道 · Discord 志愿者控制台': 'Servers & Channels · Discord Volunteer Console',
    'Make Webhook · Discord 志愿者控制台': 'Make Webhooks · Discord Volunteer Console',
    '志愿者路由 · Discord 志愿者控制台': 'Volunteer Routing · Discord Volunteer Console',
    '账户与协作 · Discord 志愿者控制台': 'Accounts & Collaboration · Discord Volunteer Console',
    '操作记录 · Discord 志愿者控制台': 'Audit Log · Discord Volunteer Console',

    // Validation & Backend API error messages
    '登录已过期，请重新登录': 'Your session has expired. Please sign in again.',
    '请先登录': 'Please sign in first.',
    '请填写账号': 'Please enter your username.',
    '账号或密码不正确': 'Incorrect username or password.',
    '登录尝试过多，请稍后再试': 'Too many sign-in attempts. Please try again later.',
    '账户已停用或不存在，请重新登录': 'This account is disabled or no longer exists. Please sign in again.',
    '验证请求已过期或已使用，请重新登录': 'Sign-in challenge expired or was already used. Please sign in again.',
    '账户待升级，请使用密码登录一次': 'Account security upgrade pending. Please sign in once with your password.',
    '安全校验失败，请刷新后重试': 'Security token check failed. Refresh the page and try again.',
    '此操作需要 BOSS 权限': 'BOSS permission is required for this action.',
    '此操作需要 BOSS 或中层权限': 'BOSS or middle permission is required for this action.',
    '当前账户无权执行此操作': 'Your account cannot perform this action.',
    '服务器暂时无法处理请求': 'The server could not process your request right now.',
    '请求内容过大': 'Request payload is too large.',
    '请求格式无效': 'Invalid request format.',
    '未找到': 'Resource not found.',
    '安全模式值无效': 'Invalid safety mode value.',
    '关闭安全模式必须明确确认': 'Explicit confirmation is required to disable safety mode.',
    '机器人消息语言无效': 'Invalid bot message language.',
    '新密码需至少 12 个字符': 'Password must be at least 12 characters long.',
    '新密码不能与最近 5 次使用过的密码相同': 'New password cannot match any of your last 5 passwords.',
    '用户名需为 2–64 位字母、数字或 . _ @ -': 'Username must be 2–64 characters using letters, digits, or . _ @ -',
    '请填写数据库文件路径': 'Please enter a database file path.',
    '数据库文件路径应以 .sqlite 或 .db 结尾': 'Database file path must end with .sqlite or .db.',
    '请填写数据目录': 'Please enter a data directory.',
    '初始化向导已完成，无法再次运行': 'Setup wizard has already been completed and cannot run again.',
    '数据库文件路径无效': 'Invalid database file path.',
    '数据目录无效': 'Invalid data directory.',
    '数据库文件必须位于数据目录或状态目录内': 'Database file must be located inside the data or state directory.',
    '无法初始化数据库文件，请检查路径权限': 'Could not initialize the database file. Check directory permissions.',
    '一次性凭据已领取或不存在': 'One-time credentials have already been claimed or do not exist.',
    '账户缺少登录证明材料': 'Account is missing sign-in verification material.',
    '缺少登录证明材料': 'Missing sign-in verification material.',
    '登录证明材料格式无效': 'Invalid sign-in verification material format.',
    '验证请求已过期，请重试': 'Verification challenge expired. Please try again.',
    '无法验证身份；请使用创建该凭据时初始 BOSS 的密码': 'Identity verification failed. Use the password of the initial BOSS who created this credential.',
    '缺少身份验证': 'Authentication is required.',
    '服务器密钥不匹配，无法解密凭据': 'Server key mismatch; unable to decrypt credentials.',
    '无法解密一次性凭据；请使用创建该凭据时初始 BOSS 的密码': 'Could not decrypt one-time credentials. Use the initial BOSS’s password.',
    '只有初始 BOSS可以领取初始凭据': 'Only the initial BOSS can claim these credentials.',
    '初始 BOSS当前密码不正确': 'Incorrect initial BOSS password.',
    '当前密码验证失败': 'Current password verification failed.',
    '当前密码不正确': 'Incorrect current password.',
    '未找到该用户': 'User account not found.',
    '此用户名已存在': 'This username is already taken.',
    '角色无效': 'Invalid account role.',
    '不能停用当前登录账号': 'You cannot disable your own active account.',
    '不能停用或降级最后一个可用 BOSS': 'Cannot disable or demote the last active BOSS.',
    '不能删除当前登录账号': 'You cannot delete your own active account.',
    '不能删除最后一个可用 BOSS': 'Cannot delete the last active BOSS.',
    '频道 ID 列表格式无效': 'Invalid channel ID list format.',
    '频道或 Thread ID 无效': 'Invalid channel or thread ID.',
    'Webhook 必须是有效的 HTTPS Make 链接': 'Webhook URL must be a valid HTTPS Make endpoint.',
    '仅接受 HTTPS 的 Make Webhook 地址': 'Only HTTPS Make webhook URLs are accepted.',
    '服务器列表格式无效': 'Invalid server list format.',
    '服务器 ID 无效': 'Invalid server ID.',
    '服务器 ID 不能重复': 'Duplicate server IDs are not allowed.',
    'Webhook 目标列表格式无效': 'Invalid webhook target list format.',
    'Webhook 目标 ID 无效': 'Invalid webhook target ID.',
    '历史分页游标无效': 'Invalid history pagination cursor.',
    '该服务器尚未加入面板配置': 'This server has not been added to the panel configuration.',
    '服务器或频道 ID 无效': 'Invalid server or channel ID.',
    '请选择要上传的 .xlsx 文件': 'Please select an .xlsx file to upload.',
    '仅支持 .xlsx 格式的 Excel 表格文件': 'Only .xlsx Excel spreadsheet files are supported.',
    '文件内容解码失败': 'Failed to decode uploaded file content.',
    'Excel 文件为空或超过 8 MB 限制': 'Excel file is empty or exceeds the 8 MB size limit.',
    'Excel 解析失败，请确认是有效的 .xlsx 文件': 'Failed to parse workbook. Ensure the file is a valid .xlsx spreadsheet.',
    'Excel 文件中没有可用的工作表': 'No worksheet found in the uploaded .xlsx file.',
    'UserID 格式无效，需为 17–20 位 Discord 数字 ID': 'Invalid UserID format; must be a 17–20 digit Discord snowflake ID.',
    '缺少负责管理者用户名': 'Assigned manager username is required.',
    'UserID 无效': 'Invalid UserID.',
    '请选择归属管理者': 'Please select an assigned manager.',
    '无权删除此路由记录': 'You do not have permission to remove this routing entry.',
    '路由记录不存在': 'Routing entry does not exist.',
    '路由记录保存失败': 'Failed to save routing entry.',
    '冲突裁决失败': 'Failed to resolve routing conflict.',
    '无权裁决与您无关的冲突记录': 'You do not have permission to resolve conflicts outside your roster.',
    '仅可在当前冲突涉及的管理者之间确认归属': 'Ownership can only be assigned among the managers involved in this conflict.',
    '管理者仅可将冲突归属让渡给对方；如需裁决归入本人名下，请由中层或 BOSS 确认': 'Managers may yield a conflicted UserID to the peer manager; claiming contested ownership requires a middle or BOSS decision.',
    '指定的负责管理者不存在或不在当前作用域内': 'The specified manager does not exist or is outside your scope.',
    '指定的专属 Make 目标不存在': 'The specified dedicated Make target does not exist.',
    '目标冲突消息不存在': 'Target conflict message was not found.',
    '消息与 UserID 不匹配': 'Message ID does not belong to the specified UserID.',
    '未找到该 UserID 的待裁决记录': 'No pending conflict records found for this UserID.',
    '路由密钥或加密数据异常，无法执行裁决': 'Routing key or encrypted data error; unable to resolve conflict.',
    '仅支持有效的 .xlsx 格式文件': 'Only valid .xlsx files are supported.',
    'Excel 压缩结构损坏，无法解析': 'Corrupted Excel archive structure.',
    'Excel 内部条目数量超出安全限制': 'Excel archive entry count exceeds safety limit.',
    'Excel 压缩目录超出安全限制': 'Excel archive directory exceeds safety limit.',
    'Excel 压缩目录签名无效': 'Invalid Excel archive directory signature.',
    'Excel 解压体积超出安全上限': 'Excel uncompressed entry size exceeds safety limit.',
    'Excel 解压总体积超出 32 MB 安全上限': 'Total uncompressed Excel size exceeds the 32 MB safety limit.',
    'Excel 内部路径不合法': 'Invalid internal path inside Excel archive.',
    'Excel 压缩目录条目不完整': 'Incomplete Excel archive directory entries.',
    '数据校验未通过': 'Validation failed',
    '密码轮换历史校验缺失，请刷新页面后重试': 'Password rotation history verification is missing. Refresh the page and try again.',
    '当前浏览器缺少加密安全随机数支持': 'Your browser does not support a cryptographically secure random number generator.',
    '审计分页游标无效': 'Invalid audit log pagination cursor.',
    '缺少操作类型': 'Action type is required.',
    '面板尚未完成初始化，请先完成开始向导': 'Control panel setup is not complete. Please finish the setup wizard first.',
  };

  const dynamic = [
    // Webhook & safety status
    [/^Make 目标 (\d+)$/, 'Make webhook $1'],
    [/^已保存：/, 'Saved: '],
    [/^当前状态：安全模式已开启$/, 'Current status: Safety mode is on'],
    [/^当前状态：安全模式已关闭$/, 'Current status: Safety mode is off'],
    [/^当前状态：/, 'Current status: '],
    [/^请求失败（(\d+)）$/, 'Request failed (HTTP $1)'],
    [/^请为“(.+?)”填写 Make Webhook 地址$/, 'Please enter a Make webhook URL for “$1”.'],
    [/^新密码不能与最近 (\d+) 次使用过的密码相同$/, (_, n) => `New password cannot match any of your last ${n} ${Number(n) === 1 ? 'password' : 'passwords'}.`],

    // Message history & receipts
    [/^频道 \/ Thread (\S+) · 消息 (\S+) · ([^·]+?) · (\d+) 个目标(?: · 归属 (.+))?$/, (_, chId, msgId, receipt, count, owner) => {
      const rText = messages[receipt.trim()] || receipt.trim();
      const tText = `${count} ${Number(count) === 1 ? 'target' : 'targets'}`;
      const oText = owner ? ` · Assigned to ${owner}` : '';
      return `Channel / Thread ${chId} · Message ${msgId} · ${rText} · ${tText}${oText}`;
    }],
    [/^频道 · /, 'Channel · '],
    [/^频道 ·/, 'Channel ·'],
    [/^频道 \/ Thread /, 'Channel / Thread '],
    [/^附件 · /, 'Attachment · '],
    [/^消息接收回执$/, 'Message receipt'],
    [/^接收时间：/, 'Received at: '],
    [/^原文：/, 'Original message: '],
    [/^Discord 用户名：/, 'Discord username: '],
    [/^服务器 Nickname：/, 'Server nickname: '],
    [/^解析出的 Nickname：/, 'Resolved nickname: '],
    [/^去掉 Translator 后：/, 'Volunteer name (without Translator): '],
    [/^已显示 (\d+) 条 · 可继续向前加载$/, (_, n) => `Showing ${n} ${Number(n) === 1 ? 'message' : 'messages'} · older messages available`],
    [/^已显示 (\d+) 条 · 已到可读取的最早消息$/, (_, n) => `Showing ${n} ${Number(n) === 1 ? 'message' : 'messages'} · earliest archived message reached`],
    [/^已显示 (\d+) 条$/, (_, n) => `Showing ${n} ${Number(n) === 1 ? 'message' : 'messages'}`],
    [/^(\d+) 个目标$/, (_, n) => `${n} ${Number(n) === 1 ? 'target' : 'targets'}`],
    [/^(\d+) KB$/, '$1 KB'],

    // Accounts & Audit
    [/^已加载 (\d+) 条操作记录$/, (_, n) => `Loaded ${n} audit ${Number(n) === 1 ? 'event' : 'events'}`],
    [/^确定删除账户“(.+?)”吗？该账户将无法再登录；此操作不可撤销，但不会删除消息历史。$/, 'Delete account “$1”? This user will no longer be able to sign in. This action cannot be undone, though archived messages will be preserved.'],
    [/^(.+?) \((Root 灾备|BOSS|中层|管理者)\)$/, (_, user, role) => `${user} (${messages[role] || role})`],
    [/（未启用）$/, ' (disabled)'],

    // Volunteer Routing & Conflict Resolution
    [/^中层视角 · (.+?)（仅下属管理者分支）$/, 'Middle view · $1 (subordinate manager branch only)'],
    [/^管理者视角 · (.+?)（仅本人名单与涉及本人的冲突）$/, 'Manager view · $1 (own roster and own conflicts only)'],
    [/^中层视角 · (.+)$/, 'Middle view · $1'],
    [/^管理者视角 · (.+)$/, 'Manager view · $1'],
    [/^⚠️ (\d+) 条待确认$/, '⚠️ $1 pending'],
    [/^(\d+) 条$/, '$1'],
    [/^涉及管理者：(.+)$/, (_, list) => `Managers involved: ${list === '多位管理者' ? 'Multiple managers' : list}`],
    [/^消息 ID: (\S+) · 频道: (\S+)$/, 'Message ID: $1 · Channel: $2'],
    [/^归属：(.+)$/, 'Assign to: $1'],
    [/^已确认归属给 (.+?)，冲突标记已解除。$/, 'Ownership confirmed for $1. Conflict flag cleared.'],
    [/^(?:共 )?(\d+) 条映射 · (\d+) 个冲突(?: UserID)?$/, (_, total, conf) => `${total} ${Number(total) === 1 ? 'mapping' : 'mappings'} · ${conf} ${Number(conf) === 1 ? 'conflict' : 'conflicts'}`],
    [/^(?:共 )?(\d+) 条映射$/, (_, total) => `${total} ${Number(total) === 1 ? 'mapping' : 'mappings'}`],
    [/^未填姓名 · (.+)$/, 'Unnamed volunteer · $1'],
    [/^管理者：(.+)$/, 'Manager: $1'],
    [/^⚠️ 冲突 \((.+)\)$/, '⚠️ Conflict ($1)'],
    [/^归属给 (.+)$/, 'Assign to $1'],
    [/^确认将 UserID (\S+) 唯一归属给管理者“(.+?)”，并移除其他冲突名单中的该 UserID？$/, 'Assign UserID $1 exclusively to manager “$2” and remove it from other conflicting rosters?'],
    [/^已将 (\S+) 确认归属给 (.+?)。$/, 'Assigned UserID $1 to $2.'],
    [/^成功(?:加密)?导入 (\d+) 条(?:，跳过 (\d+) 条)?(?:，检测到 (\d+) 个跨管理者冲突 UserID)?。$/, (_, imp, skip, conf) => {
      let out = `Imported ${imp} ${Number(imp) === 1 ? 'entry' : 'entries'}`;
      if (skip) out += `, skipped ${skip}`;
      if (conf) out += `, and detected ${conf} cross-manager conflicting ${Number(conf) === 1 ? 'UserID' : 'UserIDs'}`;
      return `${out}.`;
    }],
    [/^⚠️ 发现 (\d+) 个冲突 UserID$/, (_, c) => `⚠️ ${c} conflicting ${Number(c) === 1 ? 'UserID' : 'UserIDs'} found`],
    [/^显示 (\d+) \/ (\d+) 个账户$/, 'Showing $1 of $2 accounts'],
    [/^(\d+) 个账户$/, (_, c) => `${c} ${Number(c) === 1 ? 'account' : 'accounts'}`],
    [/^第 (\d+) 行：UserID 无效（需为 17–20 位数字）$/, 'Row $1: Invalid UserID (must be 17–20 digits)'],
    [/^第 (\d+) 行：(.+)$/, (_, rowNum, detail) => `Row ${rowNum}: ${messages[detail] || detail}`],
    [/^Excel 行数超过 (\d+) 行安全上限$/, 'Excel sheet exceeds the $1-row safety limit.'],
  ];

  const textRecords = new WeakMap();
  const attributeRecords = new WeakMap();
  const ignored = 'script,style,textarea,.message-content,.message-author,.conflict-card-content,.routing-row-sub,.user-row strong,.audit-meta,.avatar-fallback,#welcome-name,[data-no-i18n]';
  let locale = 'zh-CN';

  function translate(value, targetLocale = locale, contextEl = null) {
    const source = String(value ?? '');
    if (targetLocale !== 'en') return source;
    const leading = source.match(/^\s*/)?.[0] || '';
    const trailing = source.match(/\s*$/)?.[0] || '';
    const body = source.slice(leading.length, source.length - trailing.length || source.length);
    if (!body) return source;
    if (body === '服务器' && contextEl?.closest?.('.mobile-tab-label')) {
      return `${leading}Servers${trailing}`;
    }
    if (Object.prototype.hasOwnProperty.call(messages, body)) {
      return `${leading}${messages[body]}${trailing}`;
    }
    let result = body;
    for (const [pattern, replacement] of dynamic) {
      result = result.replace(pattern, replacement);
    }
    return `${leading}${result}${trailing}`;
  }

  function translateTextNode(node) {
    const parent = node.parentElement;
    if (!parent || parent.closest(ignored)) return;
    const current = node.nodeValue ?? '';
    let record = textRecords.get(node);
    if (!record) {
      record = { source: current, last: current };
      textRecords.set(node, record);
    } else if (current !== record.last) {
      record.source = current;
    }
    const next = translate(record.source, locale, parent);
    if (current !== next) node.nodeValue = next;
    record.last = next;
  }

  function translateAttribute(element, name) {
    const current = element.getAttribute(name);
    if (current == null) return;
    let records = attributeRecords.get(element);
    if (!records) { records = new Map(); attributeRecords.set(element, records); }
    let record = records.get(name);
    if (!record) { record = { source: current, last: current }; records.set(name, record); }
    else if (current !== record.last) record.source = current;
    const next = translate(record.source, locale, element);
    if (current !== next) element.setAttribute(name, next);
    record.last = next;
  }

  function apply(root = document) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) { translateTextNode(root); return; }
    if (root.nodeType === Node.ELEMENT_NODE) {
      if (!root.matches(ignored)) {
        for (const name of TRANSLATED_ATTRS) translateAttribute(root, name);
      }
      root.querySelectorAll?.(ATTR_SELECTOR).forEach((el) => {
        if (!el.closest(ignored)) {
          for (const name of TRANSLATED_ATTRS) translateAttribute(el, name);
        }
      });
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) translateTextNode(walker.currentNode);
  }

  const pageTitles = {
    'overview': ['Discord 志愿者控制台', 'Discord Volunteer Console'],
    'history': ['消息历史 · Discord 志愿者控制台', 'Message History · Discord Volunteer Console'],
    'configuration': ['服务器与频道 · Discord 志愿者控制台', 'Servers & Channels · Discord Volunteer Console'],
    'webhooks': ['Make Webhook · Discord 志愿者控制台', 'Make Webhooks · Discord Volunteer Console'],
    'routing': ['志愿者路由 · Discord 志愿者控制台', 'Volunteer Routing · Discord Volunteer Console'],
    'accounts': ['账户列表 · Discord 志愿者控制台', 'Accounts · Discord Volunteer Console'],
    'collaboration': ['账户与协作 · Discord 志愿者控制台', 'Accounts & Collaboration · Discord Volunteer Console'],
    'audit': ['操作记录 · Discord 志愿者控制台', 'Audit Log · Discord Volunteer Console'],
    'setup': ['开始向导 · Discord 志愿者控制台', 'Setup Wizard · Discord Volunteer Console'],
  };

  function setLocale(next) {
    locale = next === 'en' ? 'en' : 'zh-CN';
    try { localStorage.setItem('discordPanelLocale', locale); } catch { /* storage may be disabled */ }
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-Hans';
    const pageKey = document.body?.dataset?.page || 'overview';
    const titles = pageTitles[pageKey] || pageTitles.overview;
    document.title = locale === 'en' ? titles[1] : titles[0];
    document.querySelectorAll('.panel-language-select').forEach((select) => { select.value = locale; });
    apply(document.documentElement);
    try { window.dispatchEvent(new CustomEvent('panel-locale-change', { detail: { locale } })); } catch { /* ignore */ }
  }

  try { locale = localStorage.getItem('discordPanelLocale') === 'en' ? 'en' : 'zh-CN'; } catch { locale = 'zh-CN'; }
  window.panelI18n = { text: (value) => translate(value), setLocale, getLocale: () => locale, apply };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') translateTextNode(record.target);
      else if (record.type === 'attributes') {
        if (!record.target.closest?.(ignored)) {
          translateAttribute(record.target, record.attributeName);
        }
      } else {
        for (const node of record.addedNodes) apply(node);
      }
    }
  });
  observer.observe(document.body || document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: TRANSLATED_ATTRS,
  });
  document.querySelectorAll('.panel-language-select').forEach((select) => {
    select.value = locale;
    select.addEventListener('change', () => setLocale(select.value));
  });
  setLocale(locale);
})();
