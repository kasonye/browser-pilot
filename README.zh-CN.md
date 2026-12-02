# Browser-Pilot (`bp`) — 极致速度与高准确率的 AI 交互式浏览器测试底座

**零内置大模型绑定 · 原生直连 CDP 裸管道 · 四维渲染融合感知 · 零静默假点击 · 前后端全链路遥测**

`Browser-Pilot`（命令行简称 `bp`）专为彻底消灭“AI 盲写自动化测试脚本 $\rightarrow$ 选择器报错崩溃 $\rightarrow$ 反复修改重头跑”的低效死循环而设计。它作为跨 Agent 通用浏览器底座，让 **Claude Code、Codex、OpenCode、Antigravity** 等任意外部 AI 大脑能够像资深人类测试工程师一样，在持久化的真实浏览器会话中**看一步、点一步（或受保护微批连跑）、当场核验 UI 与底层接口健康度**。

---

## 核心特性

1. **原生极速架构（零 Playwright 中间层损耗）**：
   - 托管模式采用 Chromium `--remote-debugging-pipe`（OS 级匿名/命名管道裸流），守护进程采用本地 Named Pipe / Unix Domain Socket（IPC 往返 `< 1ms`）。
   - 自适应微静默等待器（Adaptive Quiescence）精准免疫 **SSE 长连接 (`EventSource`) 与 WebSocket** 干扰，页面稳定后 `~32ms` 毫秒级放行。
2. **四维融合感知 + 增量语义 Diff**：
   - 单次并行融合 `DOMSnapshot`（含 `paintOrders` 渲染层序）+ `AXTree` + 页面内框架探针（穿透识别无 ARIA 的 React `__reactProps$`、Vue 组件、`contenteditable` 富文本）+ **Set-of-Mark (`[e12]`) 高清防重叠视觉标注截图**。
   - 五点 `elementFromPoint` 遮挡求解器：自动屏蔽被弹窗遮罩挡住的背景元素；当按钮中心被角标局部遮挡时，自动偏移至安全点击象限。
   - 页内交互默认返回 **Incremental Delta**，节省 **80%～90%** 上下文 Token。
3. **框架保真物理交互 + 受保护微批熔断器（Guarded Micro-Batch）**：
   - 原生攻克 React `_valueTracker` 受控输入状态脱节陷阱、局部虚拟滚动容器自动居中寻路、以及自定义拖拽上传区（`DataTransfer` 文件流合成）。
   - 支持单回合下发连续表单动作数组，每小步前执行亚毫秒级三项安全不变量检查——一旦中途跳出意外弹窗或接口异常，**断路器立即原地熔断**并返回实时现场。
4. **动作后因果验证（终结“静默假成功”）+ 业务软报错嗅探**：
   - 点击未产生任何 DOM/网络/路由/值变化时自动识别为 `NO_EFFECT`（内置跨水合间隙微重试 1 次，绝不谎报 `OK`）。
   - 每步回执自动附带 `HTTP 4xx/5xx`、**`HTTP 200` 但 JSON 返回 `{ code: 5001, success: false }` 的业务软报错**、以及 `Console / Uncaught` 异常。
5. **双通道接入与一键赋能**：
   - 同时提供 `bp` 极速 CLI、仅含 **6 个高内聚原语**的 `bp-mcp` 服务、Chrome MV3 零重启标签页桥接扩展（`extension/`），以及一键生成可视化 HTML 验收报告与 `.spec.ts` 回归脚本。

---

## 快速构建与安装

```bash
cd D:/IdeaProjects/browser-pilot
npm install
npm run build
npm test          # 运行 8 大魔鬼场景实测靶场 (Torture Arena) 与延迟基准测试
npm link          # 全局注册 bp 与 bp-mcp 命令

# 一键将交互式测试 Skill、MCP 与“禁止盲写临时测试脚本”铁律安装到 GitHub Copilot (IDEA/VS Code)、Claude Code、Codex、OpenCode 与 Antigravity：
bp install-skills --global --with-rules --with-mcp
```

### GitHub Copilot（IntelliJ IDEA / VS Code）配置说明

`bp install-skills --global --with-rules --with-mcp` 会无损合并并保留你原有的其它 MCP 服务（如 `copilot-dbeaver-mcp`），自动配置：
- **IntelliJ IDEA 全局 MCP**：`%LOCALAPPDATA%\github-copilot\intellij\mcp.json`
- **IntelliJ IDEA 全局 Skill 与规则**：`%LOCALAPPDATA%\github-copilot\jetbrains-skills\browser-pilot\SKILL.md` 与 `global-copilot-instructions.md`
- **VS Code 全局 MCP**：`%APPDATA%\Code\User\mcp.json`
- **项目级（`--project .`）**：`.github/skills/browser-pilot/SKILL.md`、`.github/copilot-instructions.md` 与 `.vscode/mcp.json`

如需手动配置到 GitHub Copilot 的 `mcp.json`：
```json
{
  "servers": {
    "browser-pilot": {
      "type": "stdio",
      "command": "node",
      "args": ["D:/IdeaProjects/browser-pilot/dist/mcp.js"]
    }
  }
}
```

## 常用命令速览

```bash
# 1. 启动带角色持久化登录态的浏览器（或秒连本地已打开的 Chrome 144+ / MV3 扩展桥）
bp open http://localhost:3000 --role officer
bp attach --chrome
bp attach --ext

# 2. 观察页面语义树或生成带 [eN] 框标注的视觉截图
bp obs --full
bp obs --find "提交"
bp obs --som ./reports/som-check.webp

# 3. 单步精准交互与受保护微批执行
bp act click e12
bp act fill e5 "EA26110004" --submit
bp act upload e42 ./attachment.pdf
bp batch '[{"op":"fill","ref":"e3","value":"admin"},{"op":"fill","ref":"e4","value":"123456"},{"op":"click","ref":"e5"}]'

# 4. 复合断言、异常接口报文深查与导出 HTML 可视化验收报告
bp assert --visible "保存成功" --no-errors
bp net --anomalies
bp report --out ./reports/case-qa.html --export-spec ./e2e/case.spec.ts
bp close
```
