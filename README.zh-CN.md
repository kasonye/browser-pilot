# Browser-Pilot (`bp`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20.19](https://img.shields.io/badge/Node.js-%3E%3D20.19-339933.svg)](https://nodejs.org/)
[![Dual Protocol: CDP + WebDriver BiDi](https://img.shields.io/badge/Engines-Chromium%20CDP%20%7C%20Firefox%20BiDi-FF7139.svg)](./README.zh-CN.md)
[![MCP Compatible](https://img.shields.io/badge/MCP-2025--03--26-059669.svg)](https://modelcontextprotocol.io/)

**[English](./README.md)** | **[简体中文](./README.zh-CN.md)**

**Browser-Pilot (`bp`)** 是一套原生构建于 **Chromium CDP** 与 **Firefox W3C WebDriver BiDi** 双协议之上的极速、高准确率、**零内置大模型绑定、零第三方驱动依赖（无需 Playwright / Puppeteer / geckodriver）**的交互式浏览器自动化与 QA 验证引擎。

它专为 **GitHub Copilot**、**Claude Code**、**OpenAI Codex**、**OpenCode**、**Cursor**、**Antigravity** 等外部 AI 编程智能体提供通用浏览器手眼底座——彻底取代脆弱低效的*“盲写测试脚本 $\rightarrow$ 选择器报错崩溃 $\rightarrow$ 修改脚本 $\rightarrow$ 从头重跑”*死循环，实现像真人测试工程师一样的 **`观察 (Observe) -> 单步/微批执行 (Act) -> 全栈因果核验 (Verify)`** 实时闭环。

---

## 为什么需要 Browser-Pilot？

传统浏览器自动化方案在配合 AI 智能体时普遍存在四大痛点：
- **盲写脚本反复试错**：仅凭前端源码猜测 DOM 选择器，遇到动态弹窗、异步加载、水合延迟或权限态差异极易中断重来。
- **纯无障碍树（A11y Tree）高盲区**：真实企业级 Web 应用中有超过 50% 的自定义组件（如 `<div onClick>`、纯图标按钮、自定义下拉框、富文本 iframe）缺少标准 ARIA 属性，在常规 MCP 工具中直接“隐身”。
- **上下文膨胀与高延迟**：动辄暴露 70+ 个细碎工具 Schema 并每回合重复回传完整页面树，迅速耗尽上下文窗口并拖慢模型首字延迟。
- **“静默假成功”与接口暗病漏检**：常规驱动只要发出鼠标事件未抛异常即返回成功，无法识别点击落在未水合帧、被遮罩拦截的无反应空点，也无法自动揪出 `HTTP 200` 但业务 JSON 返回 `{ code: 5001, success: false }` 的软报错。

Browser-Pilot 从底层协议与页面微内核层面一次性解决了上述问题。

---

## 核心架构与技术特性

```
外部 AI 智能体 (GitHub Copilot / Claude Code / Codex / OpenCode / Cursor / Antigravity)
        │
        ├── 极速 CLI (`bp`)     ──┐
        └── 6 原语精简 MCP 服务 ──┴──► 本地 Named Pipe / Unix Socket 常驻守护进程 (< 2ms IPC)
                                              │
             ┌────────────────────────────────┼────────────────────────────────┐
             ▼                                ▼                                ▼
     四维融合与增量感知层               框架保真物理执行层                因果验证与全栈遥测层
  • DOMSnapshot + 六点命中求解       • 动作就绪等待与安全点击偏移        • 多根 NO_EFFECT 假点击拦截
  • Accessibility.getFullAXTree      • React/Vue/ProseMirror 同步     • ~32ms 自适应微静默放行
  • React/Vue/Angular/Svelte 探针    • 语义目标自愈型微批执行            • 自动免疫 SSE / WebSocket 干扰
  • 增量 Delta、纯净截图与 SoM       • 虚拟滚动寻路与拖拽上传合成        • HTTP/软报错/HAR 1.2 & UI 体检
             │                                │                                │
             └────────────────────────────────┼────────────────────────────────┘
                                              ▼
        真实浏览器内核 (--remote-debugging-pipe 裸管道 | Chrome 144+ 直连 | MV3 扩展桥)
```

### 1. 原生双协议多路复用器（Chromium CDP + Firefox W3C WebDriver BiDi）
- **Chromium 全家族（Chrome、Edge、Brave、Chromium）**：采用 `--remote-debugging-pipe`（`stdio[3]/stdio[4]` NUL 裸流）直连，绕过中间驱动转发开销，并自动释放同源 `window.open` 子窗口调试锁。
- **Mozilla Firefox（v129+ / v141+ Gecko 火狐内核）**：通过 `--channel firefox` 原生直连 Firefox 内置的 **W3C WebDriver BiDi** 双向 WebSocket 引擎（**零 `geckodriver` 依赖**），包括通过 `network.addDataCollector` 实现与 Chrome 一致的 HTTP 200 JSON 业务软报错嗅探。
- 守护进程采用 Windows Named Pipe / Unix Domain Socket，本地 IPC 往返 `< 2ms`。

### 2. 四维渲染融合感知、首回合手势精确透视 + 增量结构 Diff
- 单次并行拉取 `DOMSnapshot`（`backendNodeId` 与帧映射）+ `AXTree` + **Blink C++ `DOMDebugger.getEventListeners` 全树监听器表** + **模块化页面微内核探针**（覆盖 React `__reactProps$/__reactFiber$`、Vue 3 `_vei`/Vue 2、Angular `__ngContext__`、Svelte `__svelte_meta`、无名 SVG/图标按钮语义推断、表单 `aria-describedby` 报错挂载与表格委托事件）。
- **首回合手势标签直出（`[dblclick-only]` / `[click/dblclick]` / `[rightclick-menu]` / `[hover-only]` / `[draggable]`）**：首次快照直接标明双击行与卡片，误发单击自动升维为 `dblclick`，并自动避开行内嵌套按钮。
- **六点命中求解（跨 Realm 穿透 Open/Closed Shadow DOM）与多层嵌套 Iframe 遮挡链校验**：递归穿透开放/闭合 Shadow DOM（覆盖同源 iframe 独立 Realm）与任意层级嵌套同源 Iframe，逐层核验父帧遮挡，并严格隔离跨域 `OOP-Iframe`；多根 `MutationObserver` 与 OOP-Iframe 独立因果序列彻底消除 Shadow DOM/Iframe 局部更新导致的误双点。
- **单趟扫描、通用表格/卡片列表折叠、过滤模式与纯净截图（节省 80%～90% Token）**：坏图/重复 ID/文本截断合并进主遍历单趟完成消除重复扫描；长表格（`row`）与卡片列表（`listitem`）自动折叠；支持 `--interactive` / `--viewport-only` 过滤防截断，并支持无 SoM 标注框的纯净全页/元素截图（`--screenshot`）。

### 3. 现代富文本兼容、异步搜索下拉 + 语义自愈型受保护微批
- **非原生异步/搜索 Portal 浮层下拉框一步选择**：自动完成点击展开、搜索筛选、异步等待（支持 `--timeout` 自定义超时）、滚动定位与物理选中。
- **React `_valueTracker`、现代富文本编辑器、动态文件选择器、Unicode 键流回退与 HTML5 拖拽**：除 TinyMCE/Quill 外，原生识别 **ProseMirror / TipTap / Slate / Lexical / CodeMirror / Monaco** 并改走物理选区 `Input.insertText` 避免破坏编辑器状态树；支持拦截游离 `<input type="file">`、Unicode 键流与 HTML5 `DragEvent` 兜底。
- **语义指纹热重绑、微批动态目标与动作就绪自动等待**：支持在 `steps[]` 中对中间弹窗新挂载元素使用语义目标 `{ role, name }` 一步完成跨弹窗确认；支持 `--wait-ready <ms>` 等待瞬态 disabled/遮挡解除；遭遇 React 重建自动热重绑 `ref`。
- **拟真鼠标指针 SVG、拟人化打字与全链路密码脱敏**：有头模式默认 `human` 节奏（无头 `fast` 零延迟），HUD 状态条、动作回执、网络请求/响应体及导出报告全链路自动打码密码与敏感 Token。

### 4. 因果核验闭环、响应阶段 JSON 篡改、抗锯齿视觉回归与 v1.0 生产特性
- **多根精准 `NO_EFFECT` 拦截**：覆盖轻 DOM、Open/Closed Shadow DOM、同源及跨域 OOP-Iframe 变更追踪，杜绝假成功与误重试。
- **免疫长连接且感知 Spinner 的自适应微静默**：追踪因果 `fetch/XHR` + 可见加载态 + 双 `rAF` 稳定，彻底告别 SSE / WebSocket 页面假死。
- **全栈异常、HAR 1.2 导出与零 Token UI 体检**：支持 `.bprc.json` 项目级配置 `softErrorRules` 与噪声白名单；支持请求体与响应体双端脱敏、HAR 1.2 归档导出（`bp net --export-har`）、Core Web Vitals（**CLS / LCP / INP / TTFB**）以及单趟 UI 坏味道体检（脏模板值、破损图、重复 DOM ID、按钮文字截断、横向溢出、按钮重叠）。
- **双核故障混沌与响应阶段 JSON 篡改（`bp mock`）+ 全面环境仿真（`bp emulate`）**：除 Request 阶段 `503`/断网/`--once` 外，新增 `--stage response --patch '{"role":"admin"}'` 动态修改真实后端响应 JSON；仿真新增 Slow/Fast 3G 弱网限速、自定义请求头、地理位置与浏览器权限授予。
- **Web-First 自动等待断言、YIQ 抗锯齿视觉回归与工程化完备（`v1.0`）**：`bp assert` 支持 `--timeout` 自动轮询与修正后的全页 `--hidden` 校验；纯 Node.js 零依赖视觉差分升级为 **YIQ 感知色差 + Vysniauskas 抗锯齿豁免**，支持实时 `--mask` 坐标、元素级 `--visual-ref` 与 `--full-page` 对比；新增 `bp doctor` 环境诊断、`bp tab-close` / `bp cookies` / `bp storage`、MCP 持久复用连接与紧凑遥测摘要（节省 ~95% Token）、`/extension` 与 `/cdp` 双向安全鉴权 + MV3 Service Worker 状态持久化恢复，以及支持 `frameLocator()` 与动态 ID 过滤的生产级 Playwright `.spec.ts` 编译器。

---

## 性能基准（Chromium 158 实测）

| 操作类型 | 实测耗时 |
| :--- | :--- |
| **四维融合扫描耗时（常规页 / 复杂 SPA 页）** | `5ms – 25ms` |
| **守护进程本地管道通信往返（Named Pipe IPC）** | 热态 `< 2ms`（冷连接 `~10ms`） |
| **完整单步闭环（IPC + 物理点击 + 微静默 + 因果核验 + 增量重扫）** | `~65ms`（纯前端交互） / `~165ms`（含真实异步 API 且后台挂有活跃 SSE 流） |
| **3 步受保护微批执行（填受控输入框 + 选下拉框 + 点提交）** | 总计 `~255ms`（平均约 `85ms` / 步） |

---

## 快速安装

### 环境要求
- **Node.js** `>= 20.19.0`
- 本机已安装 **Google Chrome**、**Microsoft Edge** 或 **Chromium**

### 源码构建与全局注册

```bash
git clone https://github.com/kasonye/browser-pilot.git
cd browser-pilot
npm install
npm run build
npm link
```

完成后即可在任意终端直接使用 `bp`（CLI 客户端）与 `bp-mcp`（Stdio MCP 服务端）。

---

## 接入 AI 编程工具与 IDE

### 方式一：一键自动配置（推荐）

通过内置的 `bp install-skills` 可一键安装交互式测试 `SKILL.md`、防盲写脚本规则以及 MCP 服务配置（采用增量 JSON 合并，**无损保留配置文件中已有的其它 MCP 服务**）：

```bash
# 全局安装到所有受支持的 Agent（GitHub Copilot、Claude Code、Codex、OpenCode、Antigravity）
bp install-skills --global --with-rules --with-mcp

# 仅针对单一生态全局安装（例如仅配置 GitHub Copilot）
bp install-skills --global --agent copilot --with-rules --with-mcp

# 仅安装到当前项目工作区（生成 .github/、.vscode/、.agents/、.claude/ 配置）
bp install-skills --project . --with-rules --with-mcp
```

### 方式二：手动配置 MCP

#### GitHub Copilot（VS Code 与 JetBrains 全系 IDE）
写入项目 `.vscode/mcp.json`、VS Code 用户级 `mcp.json` 或 JetBrains Copilot 全局 `mcp.json`（Windows 位于 `%LOCALAPPDATA%\github-copilot\intellij\mcp.json`，macOS / Linux 位于 `~/.config/github-copilot/intellij/mcp.json`）：

```json
{
  "servers": {
    "browser-pilot": {
      "type": "stdio",
      "command": "bp-mcp",
      "args": []
    }
  }
}
```
*（注：若图形界面启动的 IDE 未继承终端 `PATH` 环境变量，可将 `"command"` 设为 `node` 可执行文件的绝对路径，`"args"` 设为 `["/path/to/browser-pilot/dist/mcp.js"]`；使用 `bp install-skills --with-mcp` 时会自动绑定当前机器上的绝对路径。）*

#### Claude Code / Cursor / Antigravity（`mcp_config.json`）

```json
{
  "mcpServers": {
    "browser-pilot": {
      "command": "bp-mcp",
      "args": []
    }
  }
}
```

---

## 三种浏览器连接与登录态复用模式

1. **多角色持久化托管模式（默认）**：
   ```bash
   bp open http://localhost:3000 --role reviewer
   ```
   通过 `--remote-debugging-pipe` 启动独立窗口，Cookie 与 Storage 自动按角色保存在 `~/.browser-pilot/profiles/reviewer` 中，后续测试免重复登录，且支持同时开启多个不同角色会话同屏联测。
2. **Chrome 144+ 原生带态秒连（`--chrome`）**：
   在日常使用的 Chrome 地址栏打开 `chrome://inspect/#remote-debugging` 勾选开启远程调试许可后，直接执行：
   ```bash
   bp attach --chrome
   ```
3. **零重启 Chrome MV3 扩展桥接（`--ext`）**：
   在 `chrome://extensions` 开启开发者模式，加载本仓库下的 `./extension` 目录，在需要测试的页面点击工具栏扩展图标（显示绿色 `ON` 角标），随后执行：
   ```bash
   bp attach --ext
   ```

---

## CLI 命令参考（`bp`）

```bash
# 1. 会话、环境仿真、多标签、Cookie/Storage 管理与环境诊断 (Chrome / Edge / Chromium / Firefox)
bp open [url] [-s <session>] [--role <name>] [--ephemeral] [--viewport <WxH>] [--headless] [--wait-ready <ms>] [--channel chrome|msedge|chromium|firefox]
bp attach [--chrome | --ext | --firefox | --cdp <wsOrHttpUrl>] [--filter <urlSubstr>] [-s <session>]
bp emulate [--device mobile|tablet|desktop] [--color dark|light] [--offline | --online | --network slow-3g|fast-3g] [--header "K: V"] [--geo "lat,lng"] [--grant <perms>] [--timezone <tz>] [--locale <loc>]
bp tabs | bp tab-switch <indexOrUrl> | bp tab-new [url] | bp tab-close [indexOrUrl] [-s <session>]
bp cookies [--domain <d>] [--clear] | bp storage [--type local|session] [--set k=v] [--clear] [-s <session>]
bp state-save [auth.json] | bp state-load <auth.json> [-s <session>]
bp doctor | bp sessions | bp close [-s <session>] [--all] | bp cleanup [--tests-only | --all] [--dry-run] | bp daemon-stop

# 2. 页面感知、过滤模式、虚拟列表寻路、纯净截图与 Set-of-Mark
bp obs [--full] [--no-fold] [--interactive] [--viewport-only] [--scope <ref>] [--find <关键字>] [--scroll-find <关键字>] [--som ./reports/som.webp] [--screenshot ./reports/clean.png [--full-page] [--ref <eN>]] [-s <session>]

# 3. 单步交互、就绪等待、组合键、Canvas 坐标、条件等待与语义自愈微批
bp act click e12 --wait-ready 1000
bp act click --x 320 --y 180
bp act press "Control+K"
bp act fill e5 "ORD-2026-0042" --submit
bp act select e8 "Urgent Priority"
bp act upload e42 ./sample.pdf
bp act scroll --dy -450
bp act wait --wait-text "报表已生成" --timeout 15000
bp batch '[{"op":"fill","ref":"e3","value":"alice"},{"op":"fill","ref":"e4","value":"secret"},{"op":"click","ref":"e5"},{"op":"click","target":{"role":"button","name":"确认"}}]'

# 4. 混沌注入与响应篡改、抗锯齿视觉对比、Web-First 断言、HAR/日志排查与报告导出
bp mock "*/api/checkout" --status 503 --body '{"error":"Service Busy"}' --once
bp mock "*/api/profile" --stage response --patch '{"role":"admin"}'
bp unmock all
bp dialog --dismiss
bp dialog --accept --prompt "重复订单退回" --persistent
bp baseline save checkout-ui --visual-ref e20
bp baseline diff checkout-ui --visual-ref e20 --mask e14,e18 --out ./reports/diff.png
bp assert --visible "保存成功" --timeout 5000 --downloaded "*.csv" --visual-match checkout-ui --max-api-ms 1500 --max-cls 0.1 --max-lcp-ms 2500 --no-errors --clean-ui
bp net --anomalies | bp net --req <reqId> | bp net --export-har ./reports/session.har
bp console --level warn | bp ws --last 20
bp handoff --message "请在浏览器中完成扫码/验证码" --wait-url "/dashboard"
bp report --out ./reports/qa-report.html --export-spec ./e2e/flow.spec.ts
```

---

## 6 原语精简版 MCP 工具列表（`bp-mcp`）

| 工具名 | 功能职责 |
| :--- | :--- |
| `bp_session` | 会话开启（`open`）、浏览器附着（`attach`）、环境仿真（`emulate`）、原生弹窗预设（`dialog`）、视觉基准保存/对比（`save_baseline / diff_baseline`）、标签与登录态管理 |
| `bp_observe` | 获取全量/增量语义快照（含自动 `[UI Anomalies]` 坏味道与 Web Vitals 采集）、局部裁剪、关键字检索与 Set-of-Mark 视觉标注截图 |
| `bp_act` | 执行单步物理动作（`click / fill / select / upload / press / drag / scroll / goto / eval`）或受保护 `steps[]` 微批序列 |
| `bp_assert` | 断言可见文案、控件状态、URL、下载落盘（`downloadedFile`）、像素级视觉回归（`visualBaseline`）、慢接口/`CLS` 性能预算及零异常 |
| `bp_telemetry` | 按请求 ID 下钻查看异常 API 报文，或动态添加/清除网络 Mock 与 `--once` 故障混沌规则 |
| `bp_report` | 一键导出独立可视化 HTML 测试验收报告及开箱可跑的生产级 Playwright `.spec.ts` 回归脚本 |

---

## 本地开发与魔鬼靶场测试

本仓库内置了一套覆盖 **17 项核心单元测试 + 24 大 Chromium CDP 场景 + 12 大 Firefox WebDriver BiDi 跨内核场景（共 53 项）**的自动化真机靶场（`tests/arena/`），全面覆盖 Open/Closed Shadow DOM 穿透、多层嵌套与同站/跨站跨域 OOP-Iframe、ProseMirror 富文本输入、动态游离文件选择器、异步搜索下拉框、响应阶段 JSON 篡改、HTML5 拖拽、Web-First 自动等待断言、抗锯齿元素级视觉回归、HAR 1.2 导出与 `/extension` 安全鉴权：

```bash
npm run build       # 编译页面内微内核、守护进程、CLI、MCP 与 MV3 扩展
npm run typecheck   # 运行严格 TypeScript 类型检查
npm test            # 运行单元测试 + Chromium CDP 与 Firefox BiDi 全量真机靶场套件
```

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源发布。
