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
# Launch fast persistent browser session (Chromium CDP by default, or --channel firefox for native Firefox BiDi)
${cliCommand} open http://localhost:3000 --role reviewer
${cliCommand} open http://localhost:3000 --channel firefox --role reviewer

# Or attach directly to user's already-authenticated Chrome 144+ / Extension
${cliCommand} attach --chrome
${cliCommand} attach --ext
\`\`\`

### 2. Observe Page & Set-of-Mark Visuals
\`\`\`bash
# Incremental or full semantic snapshot (occluded background elements are automatically filtered)
${cliCommand} obs --full
${cliCommand} obs --find "Submit"
${cliCommand} obs --som ./artifacts/som-view.webp
\`\`\`

### 3. Single Action & Guarded Micro-Batch
\`\`\`bash
${cliCommand} act click e12
${cliCommand} act fill e5 "ORD-2026-0042" --submit
${cliCommand} act select e8 "Approve"
${cliCommand} act upload e42 ./sample.pdf

# Fast multi-step form execution with automatic circuit-breaker safety:
${cliCommand} batch '[{"op":"fill","ref":"e3","value":"admin"},{"op":"fill","ref":"e4","value":"secret"},{"op":"click","ref":"e5"}]'
\`\`\`

### 4. Assert, Fault Chaos Mocking, Emulation & Export Report
\`\`\`bash
# Assert UI state + zero API/Console errors + clean UI + downloaded file + perf budget
${cliCommand} assert --visible "Saved Successfully" --no-errors --clean-ui --max-api-ms 1500 --max-cls 0.1
${cliCommand} assert --downloaded "*.csv"

# Pixel-level visual baseline regression diff (zero external deps!)
${cliCommand} baseline save checkout-ui
${cliCommand} assert --visual-match checkout-ui --max-diff 0.5

# Pre-arm confirm/prompt dialog policy (e.g. test Cancel or custom prompt input)
${cliCommand} dialog --dismiss
${cliCommand} dialog --accept --prompt "Duplicate order"

# Live network fault chaos & retry testing (--once auto-expires after 1 hit!)
${cliCommand} mock "*/api/checkout" --status 503 --body '{"error":"Service Busy"}' --once
${cliCommand} unmock all

# 1-command responsive mobile / dark-mode / offline / timezone emulation
${cliCommand} emulate --device mobile --color dark --timezone Asia/Tokyo

${cliCommand} net --anomalies
${cliCommand} net --req <reqId>
${cliCommand} report --out ./reports/qa-report.html --export-spec ./e2e/flow.spec.ts
${cliCommand} close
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

export type AgentTarget = 'copilot' | 'claude' | 'codex' | 'opencode' | 'antigravity' | 'all';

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
    }
  }

  if (options.projectDir || !options.global) {
    const projRoot = path.resolve(options.projectDir ?? process.cwd());
    const projSkillTargets: string[] = [];
    if (matchAgent('copilot')) {
      projSkillTargets.push(path.join(projRoot, '.github', 'skills', 'browser-pilot', 'SKILL.md'));
    }
    if (matchAgent('antigravity') || matchAgent('codex') || matchAgent('opencode')) {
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
      if (matchAgent('codex') || matchAgent('opencode') || targetAgent === 'all') {
        upsertRuleBlock(path.join(projRoot, 'AGENTS.md'), updatedRuleFiles);
      }
      if (matchAgent('antigravity')) {
        upsertRuleBlock(path.join(projRoot, 'GEMINI.md'), updatedRuleFiles);
      }
    }

    if (options.withMcp && matchAgent('copilot')) {
      upsertJsonMcpConfig(
        path.join(projRoot, '.vscode', 'mcp.json'),
        'servers',
        { type: 'stdio', command: nodeCommand, args: [mcpScriptPath] },
        updatedMcpFiles
      );
    }
  }

  return { installedPaths, updatedRuleFiles, updatedMcpFiles };
}

function upsertJsonMcpConfig(
  filePath: string,
  rootKey: 'servers' | 'mcpServers',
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

  // Respect existing root key if file already uses "servers" vs "mcpServers"
  const effectiveKey =
    doc.servers && typeof doc.servers === 'object'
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
