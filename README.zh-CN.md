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
  • DOMSnapshot (paintOrders 层序)   • 五点命中预检与安全点击点偏移     • NO_EFFECT 静默假点击拦截自愈
  • Accessibility.getFullAXTree      • React _valueTracker 原型同步    • ~32ms 自适应微静默放行
  • React/Vue 组件实例穿透探针        • 带断路器的受保护微批执行         • 自动免疫 SSE / WebSocket 干扰
  • 增量结构 Delta & SoM 视觉锚点     • 嵌套虚拟滚动寻路与拖拽上传合成   • HTTP 异常与 JSON 业务软报错嗅探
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
- 单次并行拉取 `DOMSnapshot`（含真实绘制层序 `paintOrders`）+ `AXTree` + **Blink C++ `DOMDebugger.getEventListeners` 全树监听器表** + 页面常驻探针（穿透提取 React `__reactProps$/__reactFiber$`、Vue 3 生产态 `_vei`、原生 `addEventListener` 及表格 `TBODY/TABLE` 委托事件）。
- **首回合手势标签直出（`[dblclick-only]` / `[click/dblclick]` / `[rightclick-menu]` / `[hover-only]`）**：在首次观察快照中直接标明需双击打开的表格行与卡片，彻底告别“先盲点一次单击失败后再试双击”的低效试错；对仅绑定双击的节点自动将误发的 `click` 升维为 `dblclick`，且点击表格行时自动避开行内嵌套的删除/下载子按钮。
- **六点命中求解（穿透 Open/Closed Shadow DOM）与多层嵌套 Iframe 坐标对齐**：通过 `attachShadow` 预加载 Hook 与 `deepElementFromPoint` 递归穿透开放与闭合 Shadow DOM 以及任意层级嵌套同源 Iframe（`frameElement` 递归累加），数学级屏蔽被 Modal 遮罩挡在底层的背景按钮，按钮中心被角标局部遮挡时自动偏移至安全象限，并按归属 Tab 严格隔离跨域 `OOP-Iframe` 杜绝多页签串台。
- **零重排批量打标、大表格折叠与增量 Delta（节省 80%～90% Token）**：扫描时先完成全部布局读取再批量写 `data-bp-id` 消除 Forced Reflow，中间微批步骤启用轻量扫描进一步提速；长数据表自动折叠中间重复行（完整保留表头、首尾样本行与表格下方的翻页/提交按钮，可通过 `--no-fold` 展开），同页交互仅回传增量变更节点并在视图大面积重绘时自动升回全量快照。

### 3. 一步穿透自定义下拉、物理键流回退 + 自愈型受保护微批
- **非原生异步/搜索 Portal 浮层下拉框一步选择**：对 `<div role="combobox">`（AntD `showSearch` / MUI Autocomplete / Radix / Shadow DOM 下拉组件）调用 `select` 时，自动完成“点击展开 $\rightarrow$ 检测搜索框自动键入筛选词 $\rightarrow$ 等待异步浮层渲染 $\rightarrow$ 检索滚动定位选项 $\rightarrow$ 物理点击选中”。
- **React `_valueTracker` 同步、动态文件选择器拦截、Unicode 键流回退与 HTML5 原生拖拽**：内置 TinyMCE / Quill 编辑器探针；支持拦截点击按钮动态创建的游离 `<input type="file">` 文件选择框（`Page.setInterceptFileChooserDialog`）；掩码框回退对中文/Unicode 自动走 `Input.insertText` 避免丢字；对 HTML5 `draggable` 拖拽自动补充平滑多步插值与 `DragEvent` `DataTransfer` 兜底。
- **语义指纹热重绑 + 毫秒级微批断路器**：微批填表过程中即使遭遇 React 整块表单 `unmount -> remount` 节点重建，也能通过 `{ role, name, tag, ordinal }` 语义指纹自动无感热重绑 `ref`；一旦出现意外弹窗或接口报错则毫秒级原地熔断。
- **拟真鼠标指针 SVG 与拟人化流式填表节奏**：有头模式下默认启用 `human` 节奏（支持 `--pace human|slow|fast` 随时切换），展示带白色描边与阴影的**拟真鼠标箭头指针 SVG**（平滑曲线滑行、点击按压回弹、柔和浅蓝水波纹与焦点框），输入框采用接近真人的**逐字符流式打字与光标推进**，微批多字段间自带自然目光切换停顿（截图瞬间自动隐藏；无头模式下自动切换 `fast` 零延迟极速执行）。

### 4. 动作后因果核验闭环、动态网络混沌注入 + 零 Token 前端坏味道体检
- **终结“静默假成功”（`NO_EFFECT`）**：每次点击/输入后自动核验是否产生至少一项因果信号；若零反应则跨水合间隙自动微重试 1 次，仍无反应明确上报 `NO_EFFECT` 诊断原因。
- **免疫长连接且感知 Spinner 的自适应微静默**：仅追踪当前动作因果派生的非流式 `fetch/XHR` 归零 + 可见加载指示器（`aria-busy`、`.spinner-border`、`.ant-spin-spinning`）退场 + 双 `rAF` 帧稳定，彻底告别 SSE / WebSocket 页面假死与骨架屏抢跑。
- **全栈异常回传与 `< 1.5ms` 前端 UI 坏味道自动体检**：每步回执自动附带 `HTTP 4xx/5xx`、未捕获异常、**`HTTP 200` JSON 业务软报错与 GraphQL `errors[]`**（带敏感请求头自动脱敏与单调序列 checkpoint 防溢出），支持完整 Console 日志（`bp console`）与 WebSocket 帧（`bp ws`）排查，并在不消耗视觉 Token 的前提下自动揪出模板脏值泄漏（`undefined` / `NaN` / `[object Object]` / `Invalid Date`）、破损图片、意外横向滚动条溢出与交互按钮重叠碰撞。
- **按需路由拦截的双核混沌注入（`bp mock`）+ 一键环境仿真（`bp emulate`）**：仅拦截匹配 URL 模式的请求（静态资源零开销直通），在 Chromium 与 Firefox 中动态注入 `503` 报错、弱网延迟、断网阻断以及 `--once` 单次瞬态故障，并支持一键切换移动端视口、暗黑模式、离线断网、跨时区与多语言环境。
- **CSP 免疫视觉对比、穿透式条件等待、安全加固与临时会话治理（`v0.8`）**：内置零依赖纯 Node.js（`node:zlib`）PNG 像素差分引擎，免疫严格 `img-src 'self'` CSP 并支持 `--mask` 屏蔽动态区域；`--wait-text`/`--wait-hidden` 穿透 Open/Closed Shadow DOM 与 Iframe，`--scroll-find` 支持向上折返与横向虚拟列寻路；请求体敏感字段（`password`/`token`/`apiKey`）自动脱敏，本地 MV3 扩展桥升级多标签页 + 自动重连 + 每进程 Secret Token 鉴权，守护进程支持版本不一致自动热重启，MCP 图片按字节头魔数精准标注 MIME，并支持零磁盘残留 `--ephemeral` 会话与 `bp cleanup` 一键清理。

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
# 1. 会话、环境仿真与多标签管理 (支持 Chrome / Edge / Chromium / Firefox)
bp open [url] [-s <session>] [--role <name>] [--ephemeral] [--viewport <WxH>] [--headless] [--channel chrome|msedge|chromium|firefox]
bp attach [--chrome | --ext | --firefox | --cdp <wsOrHttpUrl>] [--filter <urlSubstr>] [-s <session>]
bp emulate [--device mobile|tablet|desktop] [--color dark|light] [--offline | --online] [--timezone <tz>] [--locale <loc>]
bp tabs | bp tab-switch <indexOrUrl> | bp tab-new [url] [-s <session>]
bp state-save [auth.json] | bp state-load <auth.json> [-s <session>]
bp sessions | bp close [-s <session>] [--all] | bp cleanup [--tests-only | --all] [--dry-run] | bp daemon-stop

# 2. 页面感知、虚拟列表寻路与带标号视觉截图 (Set-of-Mark)
bp obs [--full] [--no-fold] [--scope <ref>] [--find <关键字>] [--scroll-find <关键字>] [--som ./reports/som.webp] [-s <session>]

# 3. 单步交互、组合键、Canvas 坐标、条件等待与受保护微批执行
bp act click e12
bp act click --x 320 --y 180
bp act press "Control+K"
bp act fill e5 "ORD-2026-0042" --submit
bp act select e8 "Urgent Priority"
bp act upload e42 ./sample.pdf
bp act wait --wait-text "报表已生成" --timeout 15000
bp batch '[{"op":"fill","ref":"e3","value":"alice"},{"op":"fill","ref":"e4","value":"secret"},{"op":"click","ref":"e5"}]'

# 4. 按需网络混沌注入、掩码视觉对比、弹窗预设、全栈日志/WS 排查与报告导出
bp mock "*/api/checkout" --status 503 --body '{"error":"Service Busy"}' --once
bp unmock all
bp dialog --dismiss
bp dialog --accept --prompt "重复订单退回"
bp baseline save checkout-ui
bp baseline diff checkout-ui --mask e14,e18 --out ./reports/diff.png
bp assert --visible "保存成功" --downloaded "*.csv" --visual-match checkout-ui --mask e14 --max-api-ms 1500 --max-cls 0.1 --no-errors --clean-ui
bp net --anomalies
bp net --req <reqId>
bp console --level warn
bp ws --last 20
bp handoff --message "请在浏览器中手动完成扫码/验证码后按回车继续"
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

本仓库内置了一套覆盖 **22 大 Chromium CDP 场景 + 11 大 Firefox WebDriver BiDi 跨内核场景**（含 Open/Closed Shadow DOM 穿透、双层嵌套 Iframe、动态游离文件选择器、异步搜索下拉框、HTML5 拖拽、向上折返虚拟滚动、组合键、Canvas 坐标点击、动态区域掩码视觉对比等）的自动化真机靶场（`tests/arena/`）：

```bash
npm run build       # 编译页面内微内核、守护进程、CLI、MCP 与 MV3 扩展
npm run typecheck   # 运行严格 TypeScript 类型检查
npm test            # 运行单元测试 + Chromium CDP 与 Firefox BiDi 全量真机靶场套件
```

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源发布。
