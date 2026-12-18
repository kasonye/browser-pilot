# Browser-Pilot (`bp`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20.19](https://img.shields.io/badge/Node.js-%3E%3D20.19-339933.svg)](https://nodejs.org/)
[![Dual Protocol: CDP + WebDriver BiDi](https://img.shields.io/badge/Engines-Chromium%20CDP%20%7C%20Firefox%20BiDi-FF7139.svg)](./README.md)
[![MCP Compatible](https://img.shields.io/badge/MCP-2025--03--26-059669.svg)](https://modelcontextprotocol.io/)

**[English](./README.md)** | **[简体中文](./README.zh-CN.md)**

**Browser-Pilot (`bp`)** is an ultra-fast, high-accuracy, **zero-LLM-lock-in** interactive browser automation and QA verification engine built natively on **Chromium CDP** and **Firefox W3C WebDriver BiDi** (with zero Playwright, Puppeteer, or `geckodriver` dependencies).

It turns any AI coding agent (**GitHub Copilot**, **Claude Code**, **OpenAI Codex**, **OpenCode**, **Cursor**, **Antigravity**) into an interactive human-like QA engineer—replacing brittle *"write a blind test script $\rightarrow$ crash on selector $\rightarrow$ edit script $\rightarrow$ re-run from step 1"* loops with a persistent, real-time **`Observe -> Act -> Verify`** loop.

---

## Why Browser-Pilot?

Traditional browser automation tools force AI coding agents into painful trade-offs:
- **Blind Script Loops**: Guessing CSS/XPath selectors from source code fails repeatedly on dynamic modals, portals, hydration delays, and async state transitions.
- **Pure Accessibility Tree Blindness**: Over 50% of real-world enterprise SPAs contain custom `<div onClick>` controls, icon buttons, or rich-text iframes without WAI-ARIA attributes—making them invisible to standard A11y-only MCP tools.
- **Context Bloat & Latency**: Streaming 70+ MCP tool schemas and full-page DOM trees on every turn exhausts context windows and slows inference.
- **Silent False Positives**: Standard drivers return `Success` whenever a mouse click dispatches—even if the click hit an unhydrated component, was swallowed by a backdrop, or triggered a backend `HTTP 200 { code: 5001, success: false }` soft error.

Browser-Pilot solves all four at the protocol and engine level.

---

## Core Architecture & Capabilities

```
External AI Agent (GitHub Copilot / Claude Code / Codex / OpenCode / Cursor / Antigravity)
        │
        ├── Fast CLI (`bp`)  ──┐
        └── 6-Tool Lean MCP  ──┴──► Named Pipe / Unix Socket Daemon (< 2ms IPC)
                                           │
             ┌─────────────────────────────┼─────────────────────────────┐
             ▼                             ▼                             ▼
   4-Way Perception Fusion      Framework-Safe Actuation      Causal & QA Telemetry
  • DOMSnapshot (paintOrders)   • 5-Point Hit-Test & SafePt   • NO_EFFECT Click Verifier
  • Accessibility.getFullAXTree • React _valueTracker Sync    • ~32ms Adaptive Quiescence
  • React/Vue Fiber Probe       • Guarded Micro-Batching      • SSE / WebSocket Immunity
  • Incremental Delta & SoM     • Virtual Scroll & Dropzone   • HTTP & JSON Soft-Error Sniff
             │                             │                             │
             └─────────────────────────────┼─────────────────────────────┘
                                           ▼
        Chromium / Chrome / Edge (--remote-debugging-pipe | Chrome 144+ Attach | MV3 Extension)
```

### 1. Native Dual-Protocol Multiplexer (Chromium CDP + Firefox WebDriver BiDi)
- **Chromium Family (Chrome, Edge, Brave, Chromium)**: Communicates over OS-level anonymous pipes (`--remote-debugging-pipe` on `stdio[3]/stdio[4]`) or WebSockets, eliminating intermediate driver overhead.
- **Mozilla Firefox (v129+ / v141+ Gecko)**: Connects directly to Firefox's built-in **W3C WebDriver BiDi** Remote Agent (`ws://127.0.0.1:<port>/session` via `--channel firefox`) with **zero `geckodriver` dependency**, including BiDi `network.addDataCollector` response body inspection for Soft-API Error sniffing.
- Sub-2ms local daemon IPC via Windows Named Pipes (`\\.\pipe\browser-pilot-daemon-v1`) and Unix Domain Sockets.

### 2. 4-Way Perception Fusion, First-Turn Gesture Introspection & Incremental Diffs
- Merges **CDP `DOMSnapshot` (`paintOrders` Z-stacking)** + **`Accessibility.getFullAXTree`** + **C++ `DOMDebugger.getEventListeners` Subtree Introspection** + **In-Page Framework Probe** (detecting React `__reactProps$`/`__reactFiber$`, Vue 3 `_vei` & Vue 2, native `addEventListener`, and table `TBODY/TABLE` delegation).
- **Zero-Guesswork Gesture Affordance Tags (`[dblclick-only]`, `[click/dblclick]`, `[rightclick-menu]`, `[hover-only]`)**: Explicitly surfaces double-click vs single-click row/card affordances in snapshots on Turn #1 (so agents never waste a failed `click` before trying `dblclick`), automatically upgrades accidental `click` calls on `[dblclick-only]` targets, and solves row safe-points that avoid nested inline Delete/Download buttons.
- **6-Point Blink Hit-Test (Open & Closed Shadow DOM Piercing) & Nested Iframe Matrix Alignment**: Recursively pierces both Open and Closed Shadow DOM (`attachShadow` preload hook + `deepElementFromPoint`) and arbitrarily nested same-origin iframes (`frameElement` accumulation), filters out background controls blocked by modal backdrops, shifts click coordinates to an unoccluded quadrant when a floating badge covers an element's center, and strictly isolates out-of-process (`OOP`) iframes per owning tab with zero cross-tab leakage.
- **Pattern-Aware Table Folding, Smart Delta Promotion & Reflow-Free Scanning (80%–90% Token Reduction)**: Batches `data-bp-id` attribute stamps after layout reads to avoid forced reflows, collapses homogeneous middle rows of large data tables (preserving headers, sample rows, and post-table pagination controls; override via `--no-fold`), emits compact **Incremental Structural Deltas** (auto-promoting massive view swaps to clean full snapshots), and accelerates intermediate micro-batch steps with lightweight scans.

### 3. Framework-Safe Physical Actuation, Portal Select & Self-Healing Batches
- **1-Step Searchable & Async Portal Combobox Resolution**: Calling `select` on non-native `<div role="combobox">` / AntD / MUI / Radix dropdowns (including Shadow DOM and searchable async pickers) automatically opens the trigger, types a filter query when a search input is present, waits for async options to mount, scrolls/matches the option, and clicks it in one atomic command.
- **React `_valueTracker` Sync, Editor APIs, Dynamic File Chooser, Unicode Keystrokes & HTML5 DnD Fallback**: Synchronizes native prototype setters with React internal value trackers, probes TinyMCE/Quill editor instances directly, intercepts dynamically created detached `<input type="file">` choosers (`Page.setInterceptFileChooserDialog`), uses Unicode/CJK-safe `Input.insertText` + ASCII physical keystroke fallback for masked inputs, and synthesizes HTML5 `DragEvent` `DataTransfer` sequences when synthetic mouse drags don't open OS drag sessions.
- **Guarded Micro-Batching with Semantic `ref` Self-Healing**: Execute multi-field form sequences in a single agent turn. Automatically heals detached `ref`s across React subtree unmount/remount cycles via semantic fingerprints, while a sub-millisecond circuit breaker halts immediately on unexpected modals or API errors.
- **Human-Like Pointer Cursor & Progressive Typing Choreography**: In headed mode (`--pace human` by default, or `--pace slow` for live demos / `--pace fast` for instant speed), renders a realistic OS-style arrow mouse pointer SVG that glides smoothly across fields, dips naturally on click with a soft blue ripple, streams text character-by-character with live caret progression, and pauses naturally between form fields (automatically hidden during screenshots; `0ms` overhead in headless mode).

### 4. Post-Action Causal Verification, Live Fault Chaos & UI Hygiene Scanner
- **Zero Silent No-Ops (`NO_EFFECT`)**: Verifies every interactive action caused at least one causal signal (DOM mutation, value/URL/focus change, dialog, download, or outbound network request). Automatically performs one hydration-gap retry before reporting `NO_EFFECT`.
- **Spinner & SSE-Immune Adaptive Quiescence**: Tracks causal non-streaming `fetch/XHR` requests + transient loading spinners (`[aria-busy="true"]`, `.spinner-border`, `.ant-spin-spinning`) + two-frame `requestAnimationFrame` DOM stability (`~32ms`), never hanging on persistent `EventSource` (SSE) or `WebSocket` connections.
- **Full-Stack Error Sniffing & Zero-Token UI Smell Scanner**: Every action receipt surfaces `HTTP 4xx/5xx`, uncaught console errors, **HTTP 200 JSON Soft-API & GraphQL `errors[]` Errors** (with sensitive header redaction and monotonic ring-buffer checkpoints), full console/WebSocket inspection (`bp console`, `bp ws`), and automatic `< 1.5ms` frontend rendering smell detection (`undefined` / `NaN` / `[object Object]` / `Invalid Date` template leaks, broken `<img>` assets, unintended horizontal page overflow, and overlapping buttons).
- **Scoped Dual-Engine Live Network Mocking & Fault Chaos (`bp mock`)**: Dynamically intercept only matching URL patterns across both Chromium CDP and Firefox WebDriver BiDi (zero overhead on static assets) to simulate `503` outages, network aborts, latency spikes, and `--once` single-shot transient failures—plus 1-command responsive mobile, dark-mode, offline, timezone, and locale emulation (`bp emulate`).
- **CSP-Immune Pure-Node Visual Diff with Dynamic Masking, Deep Conditional Waits, Hardened Relay & Ephemeral Hygiene (`v0.8`)**: Compare viewport baselines pixel-by-pixel using a zero-dependency pure Node.js PNG engine (`node:zlib`) immune to strict `img-src 'self'` CSPs with `--mask` dynamic region exclusion; wait locally across Shadow DOM & iframes on `--wait-text`/`--wait-hidden`/`--wait-url`/`--wait-response` and wrap-around/horizontal `--scroll-find`; auto-redact sensitive JSON/form request bodies (`password`, `token`, `apiKey`), authenticate local MV3 extension `/cdp` relays with per-daemon secret tokens (with multi-tab + auto-reconnect support), auto-upgrade stale idle daemons on version mismatch, stream accurate magic-byte MIME MCP `image` blocks, launch zero-clutter `--ephemeral` sessions (`bp cleanup`), and compile verified trajectories into runnable Playwright `.spec.ts` suites.

---

## Benchmarks (Chromium 158, Torture Test Arena)

| Operation | Latency |
| :--- | :--- |
| **4-Way Fusion Scan (Simple Page / Complex SPA Page)** | `5ms – 25ms` |
| **Named Pipe Daemon IPC Round-Trip** | `< 2ms` warm (`~10ms` cold) |
| **Full Interactive Step (IPC + Click + Quiescence + Causal Verify + Delta Scan)** | `~65ms` (local UI) / `~165ms` (async API with live SSE active) |
| **3-Step Guarded Micro-Batch (Fill Controlled Input + Select + Submit)** | `~255ms` total (`~85ms` / step) |

---

## Installation

### Prerequisites
- **Node.js** `>= 20.19.0`
- **Google Chrome**, **Microsoft Edge**, or **Chromium** installed locally

### Build from Source & Link Globally

```bash
git clone https://github.com/kasonye/browser-pilot.git
cd browser-pilot
npm install
npm run build
npm link
```

Once linked, both `bp` (CLI) and `bp-mcp` (Stdio MCP Server) are available globally.

---

## Agent & IDE Integration

### One-Command Auto-Setup

Use `bp install-skills` to automatically install the interactive QA skill (`SKILL.md`), behavioral guardrails (preventing agents from writing throwaway blind test scripts), and MCP server entries—non-destructively preserving any existing MCP servers:

```bash
# Install globally for ALL supported agents (Copilot, Claude Code, Codex, OpenCode, Antigravity)
bp install-skills --global --with-rules --with-mcp

# Or target a single ecosystem (e.g., GitHub Copilot only)
bp install-skills --global --agent copilot --with-rules --with-mcp

# Or install at the repository/workspace level (.github/, .vscode/, .agents/, .claude/)
bp install-skills --project . --with-rules --with-mcp
```

### Manual MCP Configuration

#### GitHub Copilot (VS Code & JetBrains IDEs)
Add to `.vscode/mcp.json`, VS Code User `mcp.json`, or JetBrains Copilot `mcp.json` (`%LOCALAPPDATA%\github-copilot\intellij\mcp.json` on Windows / `~/.config/github-copilot/intellij/mcp.json` on macOS & Linux):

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
*(Tip: If your GUI IDE does not inherit your shell `PATH`, set `"command"` to the absolute path of `node` and `"args"` to `["/absolute/path/to/browser-pilot/dist/mcp.js"]`—`bp install-skills --with-mcp` resolves this automatically.)*

#### Claude Code / Cursor / Antigravity (`mcp_config.json`)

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

## Attaching to an Already-Logged-In Browser

Browser-Pilot supports three connection modes:

1. **Managed Persistent Role Profiles (Default)**:
   ```bash
   bp open http://localhost:3000 --role reviewer
   ```
   Launches a dedicated Chromium window via `--remote-debugging-pipe` with cookies and storage persisted under `~/.browser-pilot/profiles/reviewer`.
2. **Chrome 144+ Native Live Attach (`--chrome`)**:
   Enable **Allow remote debugging for this browser instance** once at `chrome://inspect/#remote-debugging`, then run:
   ```bash
   bp attach --chrome
   ```
3. **Zero-Restart Chrome MV3 Extension Bridge (`--ext`)**:
   Load the unpacked extension from `./extension` in `chrome://extensions` (Developer Mode), click the **Browser-Pilot** toolbar icon on any active tab (`ON` badge appears), and run:
   ```bash
   bp attach --ext
   ```

---

## CLI Reference (`bp`)

```bash
# Session, Device Emulation & Tab Management (Chrome / Edge / Chromium / Firefox)
bp open [url] [-s <session>] [--role <name>] [--ephemeral] [--viewport <WxH>] [--headless] [--channel chrome|msedge|chromium|firefox]
bp attach [--chrome | --ext | --firefox | --cdp <wsOrHttpUrl>] [--filter <urlSubstr>] [-s <session>]
bp emulate [--device mobile|tablet|desktop] [--color dark|light] [--offline | --online] [--timezone <tz>] [--locale <loc>]
bp tabs | bp tab-switch <indexOrUrl> | bp tab-new [url] [-s <session>]
bp state-save [auth.json] | bp state-load <auth.json> [-s <session>]
bp sessions | bp close [-s <session>] [--all] | bp cleanup [--tests-only | --all] [--dry-run] | bp daemon-stop

# 4-Way Perception & Set-of-Mark Visuals
bp obs [--full] [--no-fold] [--scope <ref>] [--find <query>] [--scroll-find <query>] [--som ./artifacts/som.webp] [-s <session>]

# Single-Step Actuation, Combo Keys, Canvas Coords, Conditional Wait & Guarded Micro-Batching
bp act click e12
bp act click --x 320 --y 180
bp act press "Control+K"
bp act fill e5 "ORD-2026-0042" --submit
bp act select e8 "Urgent Priority"
bp act upload e42 ./sample.pdf
bp act wait --wait-text "Report Ready" --timeout 15000
bp batch '[{"op":"fill","ref":"e3","value":"alice"},{"op":"fill","ref":"e4","value":"secret"},{"op":"click","ref":"e5"}]'

# Live Network Fault Chaos, Masked Visual Baselines, Dialogs, Console/WS Telemetry & Reports
bp mock "*/api/checkout" --status 503 --body '{"error":"Service Busy"}' --once
bp unmock all
bp dialog --dismiss
bp dialog --accept --prompt "Duplicate order"
bp baseline save checkout-ui
bp baseline diff checkout-ui --mask e14,e18 --out ./reports/diff.png
bp assert --visible "Saved Successfully" --downloaded "*.csv" --visual-match checkout-ui --mask e14 --max-api-ms 1500 --max-cls 0.1 --no-errors --clean-ui
bp net --anomalies
bp net --req <reqId>
bp console --level warn
bp ws --last 20
bp handoff --message "Complete SSO/2FA in browser, then press Enter to continue"
bp report --out ./reports/qa-report.html --export-spec ./e2e/flow.spec.ts
```

---

## Lean 6-Tool MCP Surface (`bp-mcp`)

Instead of polluting the model context with dozens of granular tools, `bp-mcp` exposes **6 high-cohesion primitives**:

| Tool | Purpose |
| :--- | :--- |
| `bp_session` | `open`, `attach`, `emulate`, `dialog` (`accept`/`dismiss`/`promptText`), `save_baseline`, `diff_baseline`, `list`, `tabs`, `switch_tab`, `new_tab`, `save_state`, `load_state`, `close` |
| `bp_observe` | Full or incremental semantic snapshot (with automatic `[UI Anomalies]` & Web Vitals), text search, scope filtering, Set-of-Mark (`[eN]`) screenshot |
| `bp_act` | Single physical action (`click`, `fill`, `select`, `upload`, `press`, `drag`, `scroll`, `goto`, `eval`) or guarded `steps[]` micro-batch |
| `bp_assert` | Multi-dimensional UI + URL + `downloadedFile` + `visualBaseline` pixel diff + `maxApiLatencyMs`/`maxCls` + zero API/Console/UI-smell checkpoints |
| `bp_telemetry` | Inspect failed/soft-error API payloads OR inject/clear live network mocks & `--once` fault chaos rules |
| `bp_report` | Export standalone visual HTML verification report and/or runnable production Playwright `.spec.ts` regression test |

---

## Development & Testing

```bash
npm run build       # Bundle in-page micro-kernel + daemon + CLI + MCP + MV3 extension
npm run typecheck   # Strict TypeScript compiler check
npm test            # Run unit tests + 22-scenario Chromium CDP & 11-scenario Firefox BiDi Torture Suites
```

## License

Released under the [MIT License](./LICENSE).
