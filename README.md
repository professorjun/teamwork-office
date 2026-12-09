<div align="center">
  <img src="assets/logo.png" alt="Teamwork Office Logo" width="128" height="128" />
  <h1>Teamwork 办公室 (<code>teamwork-office</code>)</h1>
  <p><strong>Pixel-art MCP App visualizer for Antigravity <code>/teamwork</code> multi-agents</strong></p>
  <p>有几个智能体在工作，工位上就出现几个智能体，实时展示输入输出；没干活就去茶水间喝咖啡摸鱼，或推门去室外花园散步。</p>
  <p>
    <img src="https://img.shields.io/badge/Antigravity-MCP%20App-3b82f6?style=flat-square" alt="Antigravity MCP App" />
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-22c55e?style=flat-square" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square" alt="TypeScript" />
    <img src="https://img.shields.io/badge/CSP-Zero%20CDN%20Offline-8b5cf6?style=flat-square" alt="Strict Offline CSP" />
    <img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="License MIT" />
  </p>
  <p>
    <code>npx github:professorjun/teamwork-office</code>
  </p>
</div>

## 界面预览

### 真实 `/teamwork` 多智能体直连监控（8 个工位工作中 + 7 个茶水间/花园摸鱼）

![Teamwork 办公室真实多智能体直连监控截图](assets/preview-live.jpg)

### 内置演示/沙盒模式预览

![Teamwork 办公室沙盒模式运行截图](assets/preview.png)

---

## 核心特性

1. **像素风开罗风格 2D 办公室场景**
   - 纯 Canvas 程序化像素绘制，零外部图片与 CDN 依赖。
   - **动态工位铁律**：办公区仅按当前正在工位工作的智能体数量动态生成/收起工位（绝不渲染空工位）。
   - **三大功能分区**：主办公区（动态工位 + `IN → OUT` 摘要气泡）、室内茶水间摸鱼角（咖啡机、沙发、绿植与小猫）以及带推拉门的室外花园林荫道（草坪、石板路、树木、长椅）。
   - **自适应双主题与双视口**：自动响应 Antigravity 宿主明/暗主题切换（白天暖阳 / 深夜加班氛围），兼容右侧边栏（`aux_pane`）窄屏与左侧全局视图（`global`）宽屏布局。

2. **智能体动态状态机与交互详情**
   - 支持 `THINKING`、`TOOL_CALLING`、`WORKING`、`RETURNING`、`IDLE`、`LOUNGING`、`GARDEN_WALKING` 全生命周期状态。
   - 空闲智能体自动离开办公区并触发空桌回收，前往茶水间或室外花园散步（附带趣味摸鱼气泡）；当检测到新输入、收到 `send_message` 或模型/工具启动时，触发 `!` 唤醒提示并小跑回工位。
   - 点击任意智能体（无论是工作还是摸鱼）即可展开详情抽屉，查看角色档案、Token 统计、完整 `IN → OUT` 历史流与工具调用耗时轨迹。

3. **只读双源实时数据采集（零宿主侵入）**
   - **源 1 — 生命周期 Hook 采集**：通过 `hooks.json` 监听 `SessionStart`、`PreInvocation`、`PostToolUse`、`PostInvocation`、`Stop`，轻量落盘到插件专属数据目录 `PLUGIN_DATA`（默认启用零权限副作用的 `teamwork-office-observer`；`PreToolUse` 拆分为默认关闭的 `teamwork-office-pretool`，绝不绕过或阻塞宿主工具审批门控）。
   - **源 2 — 只读日志与会话树关联**：MCP Server 轮询读取本地 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` 与 `transcript_full.jsonl`（结合可选的只读会话元数据），按 `parentConversationId` 与 `invoke_subagent` 关联还原 `/teamwork` 协同树。

4. **沙盒演示与一键隐私脱敏**
   - 顶部工具栏内置「演示/沙盒模式」开关（支持播放、步进与手动唤醒测试），无需真实多智能体任务即可直观预览完整动画与交互流程。
   - 内置「隐私脱敏」一键开关，在视图与日志展示层实时遮蔽本地绝对路径、私钥、URL 凭据、API Key / Token / JWT / CSRF 敏感字段。

---

## 目录结构

```text
teamwork-office/
├── plugin.json             # Antigravity 插件清单
├── mcp_config.json         # MCP Server 启动配置（${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── hooks.json              # 生命周期 Hook 声明（含安全拆分策略）
├── assets/
│   ├── logo.png            # 512x512 像素风透明背景应用 Logo
│   ├── logo.svg            # 128x128 像素风矢量徽章 Logo（备用）
│   ├── preview-live.jpg    # 真实 /teamwork 多智能体直连监控截图
│   └── preview.png         # 内置演示/沙盒模式运行截图
├── bin/
│   └── cli.mjs             # npx / npm 一键安装与卸载 CLI 入口
├── src/
│   ├── shared/             # 共享类型、数据目录解析、隐私脱敏器、状态机、演示剧本
│   ├── hook/               # 并发安全 Hook 事件落盘接收器
│   ├── server/             # 双源日志解析、父子会话发现与手写 JSON-RPC stdio MCP Server
│   └── ui/                 # @modelcontextprotocol/ext-apps 桥接、像素 Canvas 渲染与抽屉面板
├── scripts/
│   ├── build.mjs           # esbuild 打包 + 单文件离线 HTML 生成 + 严格 CSP 校验
│   └── install.mjs         # 一键只读安全部署到 ~/.gemini/config/plugins/teamwork-office/
├── install.ps1             # Windows PowerShell 一键安装入口（纯 ASCII）
└── tests/                  # 单元测试、集成测试、CSP 校验与无头浏览器 CDP E2E 测试
```

---

## 快速开始：一键安装（`npx`）或源码构建

### 环境要求
- Node.js `>= 22.13`（推荐 `v24.x`）
- npm

### 方式一：一行 `npx` 一键安装（推荐，免克隆源码）
```bash
# 直接从 GitHub 拉取、构建并安装到 ~/.gemini/config/plugins/teamwork-office/
npx github:professorjun/teamwork-office

# 仅预演校验（不写入磁盘）
npx github:professorjun/teamwork-office --dry-run

# 安装到自定义目录
npx github:professorjun/teamwork-office --target /path/to/plugins/teamwork-office

# 安全卸载已安装插件
npx github:professorjun/teamwork-office uninstall
```
> 安装完成后，Antigravity 会自动发现插件，在右侧边栏 **`+`** 菜单或左侧全局视图打开 **Teamwork 办公室** 即可使用（若发布到 npmjs 后，亦支持 `npx teamwork-office`）。

### 方式二：从源码本地构建、测试与部署

#### 1. 安装依赖与类型检查
```bash
npm install
npm run typecheck
```

### 2. 构建自包含插件产物
```bash
npm run build
```
构建将生成：
- `dist/server.mjs`（零运行时依赖 ESM MCP Server）
- `dist/hook.mjs`（零运行时依赖 ESM Hook 接收器）
- `dist/ui/index.html`（零外部 HTTP/CDN 请求的离线单文件 UI，符合 `default-src 'none'` 严格 CSP）

### 3. 运行自动化测试与无头浏览器 E2E 验收
```bash
# 运行 M1-M3 单元测试、集成测试与 CSP 构建校验
npm test

# 运行无头浏览器（Edge/Chrome CDP）UI 交互与视觉回归测试
npm run test:e2e
```

### 4. 沙盒模式预览
完成 `npm run build` 后，可直接在浏览器打开 `dist/ui/index.html`，或在 Antigravity 中点击任意入口打开「Teamwork 办公室」后开启顶部工具栏的 **「演示/沙盒」** 开关，即可通过控制条播放、单步推进或唤醒摸鱼智能体，无需依赖外部服务或真实会话即可预览全量交互。

### 5. 一键部署到本机 Antigravity 插件目录
```bash
npm run install:local
```
或在 Windows PowerShell 中运行：
```powershell
.\install.ps1
```
脚本仅复制运行所需的自包含产物（`plugin.json`、`mcp_config.json`、`hooks.json`、`README.md`、`assets/logo.svg`、`dist/`）到 `~/.gemini/config/plugins/teamwork-office/`，**不包含源码或 `node_modules/`**，也绝不修改 `~/.gemini/config/config.json` 或其他宿主目录。

---

## 只读安全与隐私说明

- **绝不写入宿主目录**：插件运行期所有状态文件与用户偏好（`preferences.json`）均仅保存在 `PLUGIN_DATA` 目录中，绝不修改 `brain/`、`conversation_summaries.db`、`config.json` 或其他插件配置。
- **默认严格 CSP**：UI 资源 `ui://teamwork-office/index.html` 声明了全空域外连策略（`connectDomains: []`、`resourceDomains: []`、`frameDomains: []`、`baseUriDomains: []`），所有逻辑与像素渲染均在本地离线完成，无任何遥测或外部网络请求。
- **隐私脱敏保护**：开启面板顶部「隐私脱敏」开关后，所有展示中的路径（Windows/POSIX/`file:///`）、API Key（`sk-`、`AIza`、`ghp_`、`AKIA`、`xox*`）、Bearer/JWT Token、URL 凭据与查询参数及 PEM 私钥块均会在渲染与返回前自动遮蔽为 `[REDACTED_*]` 或 `[PATH]/<basename>`。
