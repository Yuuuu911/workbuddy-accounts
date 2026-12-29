# WorkBuddy Accounts (Orca Plugin)

![CodeBuddy / WorkBuddy 多账号管理](./assets/cover.png)

一款面向日常使用者的 **Orca** 多账号管理插件（非官方），用于在 Orca 右侧边栏与左下角状态栏统一管理多个 **CodeBuddy / WorkBuddy** 账号（同时支持**国内版 `codebuddy.cn`** 与**国际版 `codebuddy.ai`**），并兼顾原生对话切号、积分监控与克制防风控设计。

---

## 核心特性

### 1. 极简黑白消费级面板 & 左下角百分比状态栏
- **右侧边栏面板**：采用 Orca 原生主题变量（`--orca-*`）自适应明暗主题，主视图只聚焦「当前使用中的账号 + 剩余积分与到期倒计时 + 一键切换其他账号」，设置与诊断信息收进右上角 `⚙`。
- **左下角极简百分比**：与 Orca 原生用量条风格一致，素色仅展示当前剩余积分百分比（如 `75%`），悬停查看详情，点击刷新。

### 2. 国内版 & 国际版双站无缝登录与切号
- 点击右上角 **「+ 添加账号 ▾」** 可直接选择 **国内版（`codebuddy.cn`）** 或 **国际版（`codebuddy.ai`）** 浏览器 OAuth 登录。
- 等待授权时支持一键 **「复制链接」** 到浏览器无痕/隐私窗口，方便连续添加多个同站账号而不受浏览器 Cookie 串号影响。
- **自动同步 Orca 原生 CodeBuddy 对话**：登录或切换账号时，自动写入官方 CLI 凭据并同步 `~/.codebuddy/settings.json` 的 `endpoint` 与 `CODEBUDDY_INTERNET_ENVIRONMENT`（国内 `internal` / 国际 `external`），切换国内/国际账号后新建对话即生效，避免 `401` 端点不匹配；切号与自动续期时会双向同步最新凭据，防止切回账号时恢复旧快照。
- **直连优先 + 自动代理回退**：避免本地代理节点异常转发 `codebuddy.ai` 导致超时卡死，同时在纯代理网络环境下仍可自动回退系统代理。

### 3. 低风控克制设计（只读余额 + 纯手动单号签到）
- **严格域名白名单**：仅允许请求官方 HTTPS 域名（`codebuddy.cn` / `codebuddy.ai` / `workbuddy.cn` / `workbuddy.ai`），不向任何第三方服务器发送凭据或遥测数据。
- **只读积分与到期追踪**：默认每 30 分钟低频刷新（可改为仅手动 / 15 / 30 / 60 分钟），多账号串行间隔请求不突刺，并校对官方 `TotalCredits` 避免遗漏新套餐码。
- **纯手动单号签到**：
  - 绝不做后台自动签到、一键全签并发扫号、自动发消息刷活跃、猫猫自动旅行或自动抽奖。
  - 点击「签到」时先只读查状态防重复提交，签完当日锁定为「已签」，跨账号强制 5 秒冷却，遇到 `11140` / `429` 立即终止且零重试。

### 4. 智能切号 & 桌面端联动 / 独立多开
- **智能切号策略**：支持「快到期优先」或「余额最多优先」，并可选开启低余额/过期自动切号（默认关闭）。
- **WorkBuddy 桌面端联动**：可选在切换 CLI 账号时同步去除了 `refreshToken` 的凭据给桌面端并自动重启；也支持创建独立目录的多开窗口，互不干扰。
- **凭据安全存储**：优先使用 Orca 加密 `secrets`（OS 钥匙串），无系统钥匙串环境自动回退到本机 `0600` 受限文件；切号原子写入并保留 `.orca-bak` 备份，不触碰聊天数据库。

---

## 安装与使用

### 方式一：通过 Orca CLI 直接从 GitHub 安装

```bash
# 直接安装（推荐）
orca plugin install https://github.com/Yuuuu911/workbuddy-accounts

# 或克隆后以开发模式加载
git clone https://github.com/Yuuuu911/workbuddy-accounts.git
cd workbuddy-accounts
orca plugin dev load .
```

> 本插件使用 `trusted-worker`（用于读写本机 CodeBuddy/WorkBuddy 凭据文件与启停桌面端），首次加载时 Orca 会展示完整权限清单并要求你明确批准。

### 方式二：配合 Orca 原生 CodeBuddy 对话使用

如需在 Orca 新建对话里直接选择 **CodeBuddy**，先全局安装官方 CLI：

```bash
npm install -g @tencent-ai/codebuddy-code
```

之后在右侧 **CodeBuddy 账号** 面板登录或切换账号，新开 CodeBuddy 对话即可直接使用。

---

## 多账号防掉登录与代理直连建议

### 1. 多账号授权请用浏览器无痕窗口，切勿在网页里点「退出登录」
- CodeBuddy 网页 OAuth 签发给 CLI 的 Token 与浏览器网页登录态共享同一个服务端会话（`sid`）。
- 如果在同一个普通浏览器里先登录账号 A，随后为了登录账号 B 在网页上点击了**「退出登录」**，服务端会立即吊销账号 A 的会话（后续请求返回 `401 Session has been revoked, please login again`）。
- **推荐流程**：
  1. 在插件中点击「添加账号」后，点击 **「复制链接」** 并粘贴到浏览器**无痕/隐私窗口**完成账号 A 登录。
  2. 插件提示保存成功后，**直接关闭无痕窗口**（不要点网页里的「退出登录」）。
  3. 添加账号 B 时再新开一个无痕窗口重复操作，使每个账号拥有独立会话、互不吊销。

### 2. 国内版账号建议将国内官方域名加入 `NO_PROXY` 绕过本地代理
- 如果本机配置了全局 `HTTP_PROXY` / `HTTPS_PROXY`，国内站流量经代理转发容易出现 `ECONNRESET` 或触发 CLI 自动回源到备用域名 `wb.tencentbuddy.com`。
- 建议在 `~/.codebuddy/settings.json` 的 `env`（以及本机 Shell 的 `NO_PROXY` / `no_proxy`）中放行国内官方域名，同时保留国际版 `codebuddy.ai` / `workbuddy.ai` 正常走代理：

```json
{
  "env": {
    "NO_PROXY": "localhost,127.0.0.1,::1,codebuddy.cn,.codebuddy.cn,workbuddy.cn,.workbuddy.cn,copilot.tencent.com,.copilot.tencent.com,wb.tencentbuddy.com,.tencentbuddy.com",
    "no_proxy": "localhost,127.0.0.1,::1,codebuddy.cn,.codebuddy.cn,workbuddy.cn,.workbuddy.cn,copilot.tencent.com,.copilot.tencent.com,wb.tencentbuddy.com,.tencentbuddy.com"
  }
}
```

---

## 本地校验与测试

```bash
orca plugin validate . --json
orca plugin test .
```

---

## 隐私与免责声明

- 本项目为非官方开源工具，仅在本地运行，不收集、不上传任何账号信息、凭据或对话记录。
- 积分查询与手动签到均调用官方 Web/CLI 接口，如上游接口或策略变更可能失效；请合理使用，勿高频自动化操作。

## License

[MIT](./LICENSE)
