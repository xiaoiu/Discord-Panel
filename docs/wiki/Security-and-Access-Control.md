# 安全架构、零明文认证与权限矩阵

控制台针对内网 HTTP 部署环境与多人分级协作场景，从登录协议、应急凭据保管到出站阀门设计了多层纵深防御。

---

## 1. 零明文挑战-应答登录（Challenge-Response）

即使在尚未部署 TLS 的局域网 HTTP 环境下，用户输入的原始密码也**永远不会出现在网络请求报文中**：

```mermaid
sequenceDiagram
    participant B as 浏览器端 (login-crypto.js)
    participant S as 服务端 (routes/auth.js)

    B->>S: 1. POST /api/login/challenge { username }
    S-->>B: 返回随机一次性 challenge + 用户专属 PBKDF2 salt
    Note over B: 本地计算 verifier = PBKDF2-SHA256(password, salt, 210000)<br/>本地计算 proof = HMAC-SHA256(verifier, challenge + username)
    B->>S: 2. POST /api/login { username, challengeId, proof }
    Note over S: 校验单次 challenge 有效性并比对 HMAC(storedVerifier, ...)<br/>销毁已使用的 challenge（防重放）
    S-->>B: 下发 HttpOnly 会话 Cookie + 随机 CSRF Token
```

- **防暴力破解限流**：同一来源 IP 连续失败达到阈值自动触发 15 分钟冷却锁定。
- **密码轮换约束**：密码长度强制不少于 12 位，且不得与最近 **5 次**历史密码重复。
- **CSRF 严格校验**：所有写操作（`POST` / `PUT` / `PATCH` / `DELETE`）均通过常量时间比对（`crypto.timingSafeEqual`）验证 `X-CSRF-Token` 请求头。

---

## 2. 一次性 `root` 应急凭据（双因子加密信封）

首次完成开始向导创建初始管理员时，系统会自动生成一个隐藏的 `root` 灾备账户及 16 位高熵随机密码：

- **双因子绑定加密（`lib/crypto-ecc.js`）**：`root` 凭据同时绑定**初始管理员的密码派生验证器（Knowledge Factor）**与**本机 `accounts.sqlite` 中的 P-256 ECC 私钥（Device Factor）**，经 `AES-256-GCM` 封装存入 `root_bootstrap` 表。
- **阅后即焚**：仅初始管理员可在「账户与协作」页面重新验证自身密码后解密查看**唯一一次**；解密返回的同一事务内立即将数据库中的密文信封彻底清空。
- **防误锁兜底**：`root` 在账户管理列表中完全隐藏，且任何管理员调用用户修改/删除接口操作 `root` 均会被服务端直接拒绝，用于团队权限误操作时的最高接管。

---

## 3. 四级角色权限对比矩阵

| 功能模块 / 操作项 | 协作者 (`operator`) | 管理协作者 (`manager`) | 管理员 (`admin`) | Root 超管 (`root`) |
| :--- | :---: | :---: | :---: | :---: |
| 查看总览指标与消息历史归档 | ✅ | ✅ | ✅ | ✅ |
| 修改本人登录密码与查看本人轮换记录 | ✅ | ✅ | ✅ | ✅ |
| 配置监听服务器、父频道与 Thread ID | — | ✅ | ✅ | ✅ |
| 配置与启停 Make Webhook 目标 | — | ✅ | ✅ | ✅ |
| 志愿者路由：导入本人名单 / 查看并裁决涉己冲突 | — | ✅ | ✅ | ✅ |
| 志愿者路由：**BOSS 全局视角**（查看全员名单与任意冲突） | — | — | ✅ | ✅ |
| 切换出站安全档位（`Dry-run` ↔ `Live`） | — | ✅ | ✅ | ✅ |
| 创建、停用、删除面板账户与查看全量操作审计 | — | — | ✅ | ✅ |
| 账户列表隐身且免疫任何停用 / 降级 / 删除操作 | — | — | — | ✅ |

---

## 4. 出站安全档位滑块（防误触设计）

为防止日常调试或导入名单期间误向线上 Make 流程推送测试数据：

- 页面不直接暴露一键裸开关；具备管理权限的成员需在右上角**个人账户徽章上快速连续点击 5 次**，方可唤出「出站安全档位」弹窗。
- 弹窗提供 **「安全拦截（Dry-run 保护）」** 与 **「真实放行（Live 实时推送）」** 两档分段滑块，切换到真实放行并点击应用时还会弹出二次确认框，且每次切换均记入管理员审计日志。
