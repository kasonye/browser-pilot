import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function generateSkillMarkdown(cliCommand = 'bp'): string {
  return `---
name: browser-pilot
description: 'Drive a real live browser interactively like a human QA engineer using Browser-Pilot (${cliCommand} CLI or bp_* MCP tools). Use when testing web UI flows, verifying frontend changes, debugging forms/modals/APIs, or executing end-to-end browser verification without blind trial-and-error test scripts.'
---

# Interactive Browser QA with Browser-Pilot (\`${cliCommand}\`)

## Golden Rules (No Blind Trial-and-Error Scripts!)
1. **NEVER write one-off blind Playwright/Selenium scripts to guess selectors.** Always drive a persistent live browser session interactively: \`Observe -> Act -> Verify\`.
2. **Always act on live \`ref\` IDs (\`e1\`, \`e2\`, ...)** from the latest snapshot or action receipt. Never guess CSS/XPath selectors.
3. **Prefer \`bp_*\` MCP tools (if connected) or \`${cliCommand}\` CLI commands** seamlessly—both connect to the same persistent local daemon.
4. **Read the \`[Telemetry]\` & \`[Result]\` lines on every step**: Browser-Pilot automatically verifies post-action causal effects (\`NO_EFFECT\` catches silent failed clicks!) and surfaces \`HTTP 4xx/5xx\`, \`SOFT_API_ERROR\` (HTTP 200 with error JSON), and \`Console Error\`.
5. **Respect Snapshot Gesture Affordance Tags (\`[dblclick-only]\`, \`[click/dblclick]\`, \`[rightclick-menu]\`, \`[hover-only]\`, \`[draggable]\`)**: When a table row, tree node, or card displays \`[dblclick-only]\` or \`[click/dblclick]\` and your goal is to open/enter its detail view, ALWAYS execute \`dblclick\` (\`op: "dblclick"\`) directly on the FIRST attempt—NEVER waste a turn trying single \`click\` first!
6. **Use Guarded Micro-Batches (\`${cliCommand} batch\` or \`bp_act\` with \`steps[]\`) for multi-field forms**: Fill an entire form and submit cleanly—the built-in circuit breaker automatically halts if any unexpected modal, validation error, or API error occurs mid-batch.

## Core Commands

### 1. Open or Attach Session
\`\`\`bash
# Launch fast persistent browser session (Chromium CDP by default, or --channel firefox for native Firefox BiDi; add --ephemeral for auto-cleaned temp profile)
${cliCommand} open http://localhost:3000 --role reviewer
${cliCommand} open http://localhost:3000 --channel firefox --ephemeral

# Or attach directly to user's already-authenticated Chrome 144+ / Extension
${cliCommand} attach --chrome
${cliCommand} attach --ext
\`\`\`

### 2. Observe Page, Filtered Snapshots, Clean & Set-of-Mark Visuals
\`\`\`bash
# Incremental or full semantic snapshot (occluded background elements are automatically filtered)
${cliCommand} obs --full
${cliCommand} obs --interactive --viewport-only
${cliCommand} obs --find "Submit"
${cliCommand} obs --scroll-find "Row #999"
${cliCommand} obs --som ./artifacts/som-view.webp
${cliCommand} obs --screenshot ./artifacts/clean-view.png --full-page
\`\`\`

### 3. Single Action, Combo Keys, Auto-Ready Wait, Conditional Wait & Guarded Micro-Batch
\`\`\`bash
${cliCommand} act click e12 --wait-ready 1000
${cliCommand} act click --x 320 --y 180
${cliCommand} act press "Control+K"
${cliCommand} act fill e5 "ORD-2026-0042" --submit
${cliCommand} act select e8 "Approve"
${cliCommand} act upload e42 ./sample.pdf
${cliCommand} act wait --wait-text "Report Ready" --timeout 15000

# Fast multi-step form execution (supports mid-batch semantic target queries for newly opened modals!):
${cliCommand} batch '[{"op":"fill","ref":"e3","value":"admin"},{"op":"fill","ref":"e4","value":"secret"},{"op":"click","ref":"e5"},{"op":"click","target":{"role":"button","name":"Confirm"}}]'
\`\`\`

### 4. Web-First Assert, Response Patching, Emulation, Cookies/Storage, HAR & Export Report
\`\`\`bash
# Web-first auto-wait assert (--timeout polls until conditions hold!) + perf budgets + clean UI
${cliCommand} assert --visible "Saved Successfully" --timeout 5000 --no-errors --clean-ui --max-api-ms 1500 --max-cls 0.1 --max-lcp-ms 2500
${cliCommand} assert --downloaded "*.csv"

# CSP-immune perceptual YIQ + anti-aliased visual baseline diff (viewport, --visual-ref, or --full-page!)
${cliCommand} baseline save checkout-ui --visual-ref e20
${cliCommand} assert --visual-match checkout-ui --visual-ref e20 --mask e14,e18 --max-diff 0.5

# Pre-arm confirm/prompt dialog policy (one-shot or --persistent)
${cliCommand} dialog --dismiss
${cliCommand} dialog --accept --prompt "Duplicate order" --persistent

# Scoped live network fault chaos & Response-stage JSON patching
${cliCommand} mock "*/api/checkout" --status 503 --body '{"error":"Service Busy"}' --once
${cliCommand} mock "*/api/profile" --stage response --patch '{"role":"admin"}'
${cliCommand} unmock all

# Multi-dimensional emulation (device, theme, network throttling, headers, geolocation, timezone)
${cliCommand} emulate --device mobile --color dark --network slow-3g --timezone Asia/Tokyo --header "X-QA-Run: 1"

${cliCommand} net --anomalies
${cliCommand} net --req <reqId>
${cliCommand} net --export-har ./reports/session.har
${cliCommand} console --level warn
${cliCommand} ws --last 20
${cliCommand} cookies | ${cliCommand} storage --type local
${cliCommand} tab-close 1
${cliCommand} doctor
${cliCommand} report --out ./reports/qa-report.html --export-spec ./e2e/flow.spec.ts
${cliCommand} close
${cliCommand} cleanup --tests-only
\`\`\`
`;
}

export const STRICT_QA_RULE_BLOCK = `
<!-- browser-pilot-qa-rules:start -->
## Browser Verification & QA Rules (Browser-Pilot)
- **Prohibit Blind Script Trial-and-Error**: Do NOT write temporary one-off Playwright/Python/Node scripts to blindly guess DOM selectors or debug UI flows.
- **Mandatory Interactive Live Verification**: Always use \`bp\` (Browser-Pilot CLI) or \`bp_*\` MCP tools (\`bp_session\`, \`bp_observe\`, \`bp_act\`, \`bp_assert\`, \`bp_telemetry\`, \`bp_report\`) to open a persistent browser session, inspect live \`[eN]\` semantic refs, act step-by-step (or via guarded micro-batch), and verify both UI state and \`[Telemetry]\` API/Console health.
- **First-Turn Gesture Precision**: Check snapshot affordance flags (\`[dblclick-only]\`, \`[click/dblclick]\`, \`[rightclick-menu]\`, \`[hover-only]\`) before acting; use \`dblclick\` directly on the first attempt when opening rows/items marked with \`dblclick\`.
- **Export Only After Live Verification**: Only generate \`.spec.ts\` regression scripts AFTER the exact flow has been interactively verified end-to-end in the live browser.
<!-- browser-pilot-qa-rules:end -->
`.trim();

export interface InstallSkillsResult {
  installedPaths: string[];
  updatedRuleFiles: string[];
  updatedMcpFiles: string[];
}

function resolveMcpEntryScript(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'mcp.js'),
    path.resolve(currentDir, '../../dist/mcp.js'),
  ];
  return (candidates.find((c) => fs.existsSync(c)) ?? candidates[0]).replace(/\\/g, '/');
}

function getCopilotDirs(): {
  jetbrainsSkillsDir: string;
  intellijGlobalInstructions: string;
  intellijMcpJson: string;
  vscodeUserMcpJson: string;
} {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const roamingAppData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    return {
      jetbrainsSkillsDir: path.join(localAppData, 'github-copilot', 'jetbrains-skills'),
      intellijGlobalInstructions: path.join(localAppData, 'github-copilot', 'intellij', 'global-copilot-instructions.md'),
      intellijMcpJson: path.join(localAppData, 'github-copilot', 'intellij', 'mcp.json'),
      vscodeUserMcpJson: path.join(roamingAppData, 'Code', 'User', 'mcp.json'),
    };
  }
  if (process.platform === 'darwin') {
    return {
      jetbrainsSkillsDir: path.join(home, '.config', 'github-copilot', 'jetbrains-skills'),
      intellijGlobalInstructions: path.join(home, '.config', 'github-copilot', 'intellij', 'global-copilot-instructions.md'),
      intellijMcpJson: path.join(home, '.config', 'github-copilot', 'intellij', 'mcp.json'),
      vscodeUserMcpJson: path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'),
    };
  }
  return {
    jetbrainsSkillsDir: path.join(home, '.config', 'github-copilot', 'jetbrains-skills'),
    intellijGlobalInstructions: path.join(home, '.config', 'github-copilot', 'intellij', 'global-copilot-instructions.md'),
    intellijMcpJson: path.join(home, '.config', 'github-copilot', 'intellij', 'mcp.json'),
    vscodeUserMcpJson: path.join(home, '.config', 'Code', 'User', 'mcp.json'),
  };
}

export type AgentTarget = 'copilot' | 'claude' | 'cursor' | 'codex' | 'opencode' | 'antigravity' | 'all';

export function installAgentSkills(options: {
  global?: boolean;
  projectDir?: string;
  withRules?: boolean;
  withMcp?: boolean;
  agent?: AgentTarget;
  cliCommand?: string;
}): InstallSkillsResult {
  const targetAgent: AgentTarget = options.agent ?? 'all';
  const matchAgent = (a: Exclude<AgentTarget, 'all'>) => targetAgent === 'all' || targetAgent === a;
  const skillContent = generateSkillMarkdown(options.cliCommand ?? 'bp');
  const installedPaths: string[] = [];
  const updatedRuleFiles: string[] = [];
  const updatedMcpFiles: string[] = [];
  const mcpScriptPath = path.resolve(resolveMcpEntryScript());
  const nodeCommand = process.execPath;

  if (options.global) {
    const home = os.homedir();
    const copilot = getCopilotDirs();
    const globalTargets: string[] = [];

    if (matchAgent('copilot')) {
      globalTargets.push(
        path.join(home, '.copilot', 'skills', 'browser-pilot', 'SKILL.md'),
        path.join(copilot.jetbrainsSkillsDir, 'browser-pilot', 'SKILL.md')
      );
    }
    if (matchAgent('antigravity')) {
      globalTargets.push(path.join(home, '.gemini', 'config', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('claude')) {
      globalTargets.push(path.join(home, '.claude', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('cursor')) {
      globalTargets.push(path.join(home, '.cursor', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('codex')) {
      globalTargets.push(path.join(home, '.codex', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('opencode')) {
      globalTargets.push(path.join(home, '.config', 'opencode', 'skills', 'browser-pilot', 'SKILL.md'));
    }

    for (const target of globalTargets) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, skillContent, 'utf8');
      installedPaths.push(target);
    }

    if (options.withRules) {
      if (matchAgent('antigravity')) {
        upsertRuleBlock(path.join(home, '.gemini', 'config', 'GEMINI.md'), updatedRuleFiles);
      }
      if (matchAgent('copilot')) {
        upsertRuleBlock(copilot.intellijGlobalInstructions, updatedRuleFiles);
      }
    }

    if (options.withMcp) {
      if (matchAgent('copilot')) {
        upsertJsonMcpConfig(
          copilot.intellijMcpJson,
          'servers',
          { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
        upsertJsonMcpConfig(
          copilot.vscodeUserMcpJson,
          'servers',
          { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('antigravity')) {
        upsertJsonMcpConfig(
          path.join(home, '.gemini', 'config', 'mcp_config.json'),
          'mcpServers',
          { command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('claude')) {
        upsertJsonMcpConfig(
          path.join(home, '.claude.json'),
          'mcpServers',
          { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('cursor')) {
        upsertJsonMcpConfig(
          path.join(home, '.cursor', 'mcp.json'),
          'mcpServers',
          { command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('opencode')) {
        upsertJsonMcpConfig(
          path.join(home, '.config', 'opencode', 'opencode.json'),
          'mcp',
          { type: 'local', command: [nodeCommand, mcpScriptPath], enabled: true },
          updatedMcpFiles
        );
      }
      if (matchAgent('codex')) {
        upsertCodexTomlMcpConfig(
          path.join(home, '.codex', 'config.toml'),
          nodeCommand,
          mcpScriptPath,
          updatedMcpFiles
        );
      }
    }
  }

  if (options.projectDir || !options.global) {
    const projRoot = path.resolve(options.projectDir ?? process.cwd());
    const projSkillTargets: string[] = [];
    if (matchAgent('copilot')) {
      projSkillTargets.push(path.join(projRoot, '.github', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('antigravity') || matchAgent('codex') || matchAgent('opencode') || matchAgent('cursor')) {
      projSkillTargets.push(path.join(projRoot, '.agents', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('claude')) {
      projSkillTargets.push(path.join(projRoot, '.claude', 'skills', 'browser-pilot', 'SKILL.md'));
    }

    for (const target of projSkillTargets) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, skillContent, 'utf8');
      installedPaths.push(target);
    }

    if (options.withRules) {
      if (matchAgent('copilot')) {
        upsertRuleBlock(path.join(projRoot, '.github', 'copilot-instructions.md'), updatedRuleFiles);
      }
      if (matchAgent('codex') || matchAgent('opencode') || matchAgent('cursor') || targetAgent === 'all') {
        upsertRuleBlock(path.join(projRoot, 'AGENTS.md'), updatedRuleFiles);
      }
      if (matchAgent('antigravity')) {
        upsertRuleBlock(path.join(projRoot, 'GEMINI.md'), updatedRuleFiles);
      }
    }

    if (options.withMcp) {
      if (matchAgent('copilot')) {
        upsertJsonMcpConfig(
          path.join(projRoot, '.vscode', 'mcp.json'),
          'servers',
          { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('claude')) {
        upsertJsonMcpConfig(
          path.join(projRoot, '.mcp.json'),
          'mcpServers',
          { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
      if (matchAgent('cursor')) {
        upsertJsonMcpConfig(
          path.join(projRoot, '.cursor', 'mcp.json'),
          'mcpServers',
          { command: nodeCommand, args: [mcpScriptPath] },
          updatedMcpFiles
        );
      }
    }
  }

  return { installedPaths, updatedRuleFiles, updatedMcpFiles };
}

function upsertJsonMcpConfig(
  filePath: string,
  rootKey: 'servers' | 'mcpServers' | 'mcp',
  serverDef: Record<string, unknown>,
  recordList: string[]
): void {
  let doc: Record<string, any> = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (raw) {
      try {
        doc = JSON.parse(raw);
      } catch {
        // Backup unparseable file rather than clobbering user config
        fs.copyFileSync(filePath, `${filePath}.bak`);
        doc = {};
      }
    }
  }

  // Respect existing root key if file already uses "servers" vs "mcpServers" vs "mcp"
  const effectiveKey =
    rootKey === 'mcp'
      ? 'mcp'
      : doc.servers && typeof doc.servers === 'object'
        ? 'servers'
        : doc.mcpServers && typeof doc.mcpServers === 'object'
          ? 'mcpServers'
          : rootKey;

  if (!doc[effectiveKey] || typeof doc[effectiveKey] !== 'object') {
    doc[effectiveKey] = {};
  }

  doc[effectiveKey]['browser-pilot'] = serverDef;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  recordList.push(filePath);
}

function upsertCodexTomlMcpConfig(
  filePath: string,
  nodeCommand: string,
  mcpScriptPath: string,
  recordList: string[]
): void {
  const startMarker = '# browser-pilot-mcp:start';
  const endMarker = '# browser-pilot-mcp:end';
  const block = [
    startMarker,
    '[mcp_servers.browser-pilot]',
    `command = ${JSON.stringify(nodeCommand)}`,
    `args = [${JSON.stringify(mcpScriptPath)}]`,
    endMarker,
  ].join('\n');

  let existing = '';
  if (fs.existsSync(filePath)) {
    existing = fs.readFileSync(filePath, 'utf8');
  }

  let updated: string;
  if (existing.includes(startMarker) && existing.includes(endMarker)) {
    const s = existing.indexOf(startMarker);
    const e = existing.indexOf(endMarker) + endMarker.length;
    updated = existing.slice(0, s) + block + existing.slice(e);
  } else {
    updated = existing.trim() ? `${existing.trim()}\n\n${block}\n` : `${block}\n`;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, updated, 'utf8');
  recordList.push(filePath);
}

function upsertRuleBlock(filePath: string, recordList: string[]): void {
  const startMarker = '<!-- browser-pilot-qa-rules:start -->';
  const endMarker = '<!-- browser-pilot-qa-rules:end -->';

  let existing = '';
  if (fs.existsSync(filePath)) {
    existing = fs.readFileSync(filePath, 'utf8');
  }

  let updated: string;
  if (existing.includes(startMarker) && existing.includes(endMarker)) {
    const startIdx = existing.indexOf(startMarker);
    const endIdx = existing.indexOf(endMarker) + endMarker.length;
    updated = existing.slice(0, startIdx) + STRICT_QA_RULE_BLOCK + existing.slice(endIdx);
  } else {
    updated = existing.trim() ? `${existing.trim()}\n\n${STRICT_QA_RULE_BLOCK}\n` : `${STRICT_QA_RULE_BLOCK}\n`;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, updated, 'utf8');
  recordList.push(filePath);
}
