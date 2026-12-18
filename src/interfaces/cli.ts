import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { getBrowserPilotHome } from '../cdp/launcher.js';
import { DaemonClient } from '../daemon/client.js';
import { BpError } from '../protocol/errors.js';
import type {
  ActionCommand,
  ActionOp,
  AssertOptions,
  ConsoleLogEntry,
  EmulationOptions,
  MockRuleInfo,
  MockRuleInput,
  NetworkRecord,
  VisualDiffResult,
  WebSocketFrameEntry,
} from '../protocol/ipc.js';
import { installAgentSkills } from './skill-installer.js';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

const BOOLEAN_FLAGS = new Set([
  'headless',
  'ephemeral',
  'full',
  'f',
  'no-fold',
  'submit',
  'shot',
  'no-verify',
  'no-retry',
  'strict-https',
  'no-errors',
  'no-net-errors',
  'no-console-errors',
  'clean-ui',
  'no-ui-anomalies',
  'anomalies',
  'clear',
  'once',
  'abort',
  'accept',
  'dismiss',
  'offline',
  'online',
  'all',
  'profiles',
  'baselines',
  'downloads',
  'tests-only',
  'dry-run',
  'json',
  'global',
  'g',
  'with-rules',
  'with-mcp',
  'chrome',
  'ext',
  'firefox',
  'help',
  'h',
]);

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const k = arg.slice(2, eq);
        const v = arg.slice(eq + 1);
        flags[k] = v;
      } else {
        const k = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(k) && next && !next.startsWith('-')) {
          flags[k] = next;
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(1, eq)] = arg.slice(eq + 1);
      } else {
        const k = arg.slice(1);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(k) && next && !next.startsWith('-')) {
          flags[k] = next;
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function strFlag(flags: ParsedArgs['flags'], ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function boolFlag(flags: ParsedArgs['flags'], ...keys: string[]): boolean {
  return keys.some((k) => Boolean(flags[k]));
}

function printHelp(): void {
  console.log(`Browser-Pilot (bp) — Dual-Engine (CDP + Firefox BiDi) Interactive Browser QA Engine

Usage:
  bp open [url] [-s <session>] [--role <name>] [--ephemeral] [--viewport <WxH>] [--executable <path>] [--headless] [--strict-https] [--pace human|fast|slow] [--channel chrome|msedge|chromium|firefox]
  bp attach [--chrome | --ext | --firefox | --cdp <wsOrHttpUrl>] [--pace human|fast|slow] [--filter <urlSubstr>] [-s <session>]
  bp emulate [--device mobile|tablet|desktop] [--color dark|light] [--offline | --online] [--timezone <tz>] [--locale <loc>] [--pace human|fast|slow]
  bp dialog [--accept | --dismiss] [--prompt <text>] [--once] [--clear] [-s <session>]
  bp baseline <save|diff> <name> [--mask <e1,e2>] [--out <diff.png>] [-s <session>]
  bp obs [--full] [--no-fold] [--scope <ref>] [--find <text>] [--scroll-find <text>] [--max-steps <N>] [--max-nodes <N>] [--som <file.webp>] [-s <session>]
  bp act <op> [ref] [value] [--x <n> --y <n>] [--dx <n> --dy <n>] [--scroll-find <text>] [--max-steps <N>] [--wait-text <t>] [--wait-hidden <t>] [--wait-url <u>] [--wait-response <p>] [--timeout <ms>] [--no-retry] [--submit] [--shot] [--note <stepDesc>] [-s <session>]
  bp batch '<jsonStepsArray>' | --file <steps.json> [-s <session>]
  bp assert [--visible <t>] [--hidden <t>] [--ref <eN>] [--val <v>] [--state <st>] [--downloaded <pat>] [--visual-match <name>] [--mask <e1,e2>] [--max-diff <pct>] [--max-api-ms <ms>] [--max-cls <n>] [--no-errors] [--clean-ui]
  bp mock <urlPattern> [--method <M>] [--status <code|503>] [--body <str>] [--delay <ms>] [--abort] [--once | --times <N>]
  bp unmock [idOrPatternOrAll] | bp mocks [-s <session>]
  bp net [--last <N>] [--req <reqId>] [--anomalies] [--clear] [-s <session>]
  bp console [--last <N>] [--level log|info|warn|error|debug|uncaught|dialog] [-s <session>]
  bp ws [--last <N>] [--filter <urlSubstr>] [-s <session>]
  bp tabs | bp tab-switch <indexOrUrl> | bp tab-new [url] [-s <session>]
  bp state-save [file.json] | bp state-load <file.json> [-s <session>]
  bp handoff [--message <prompt>]
  bp report [--out <report.html>] [--export-spec <flow.spec.ts>] [-s <session>]
  bp sessions | bp close [-s <session>] [--all] | bp cleanup [--tests-only | --all] [--profiles] [--baselines] [--downloads] [--dry-run] | bp daemon-stop
  bp install-skills [--global] [--project <dir>] [--agent copilot|claude|cursor|codex|opencode|antigravity|all] [--with-rules] [--with-mcp]

Global Options:
  -s, --session <id>   Target browser session name (default: "default")
  --json               Print structured JSON response
`);
}

function buildActionFromCli(pos: string[], flags: ParsedArgs['flags']): ActionCommand {
  const op = pos[1] as ActionOp | undefined;
  if (!op) {
    throw new BpError('INVALID_PARAMS', 'Missing action op (e.g. click, fill, select, press, upload, goto)');
  }

  const numFlag = (...keys: string[]): number | undefined => {
    const raw = strFlag(flags, ...keys);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const base: Partial<ActionCommand> = {
    op,
    x: numFlag('x'),
    y: numFlag('y'),
    targetX: numFlag('target-x'),
    targetY: numFlag('target-y'),
    deltaX: numFlag('dx', 'delta-x'),
    deltaY: numFlag('dy', 'delta-y'),
    scrollToFind: strFlag(flags, 'scroll-find'),
    scrollMaxSteps: numFlag('max-steps'),
    waitForText: strFlag(flags, 'wait-text'),
    waitForHidden: strFlag(flags, 'wait-hidden'),
    waitForUrl: strFlag(flags, 'wait-url'),
    waitForResponse: strFlag(flags, 'wait-response'),
    timeoutMs: numFlag('timeout'),
    submit: boolFlag(flags, 'submit'),
    stepNote: strFlag(flags, 'note'),
    expectEffect: flags['no-verify'] ? false : undefined,
    noRetry: boolFlag(flags, 'no-retry') ? true : undefined,
  };

  if (op === 'goto' || op === 'eval' || op === 'wait') {
    return { ...base, op, value: pos[2] ?? strFlag(flags, 'val', 'value') } as ActionCommand;
  }

  if (op === 'reload' || op === 'back' || op === 'forward') {
    return { ...base, op } as ActionCommand;
  }

  if (op === 'press') {
    if (pos.length >= 4) {
      return { ...base, op, ref: pos[2], value: pos[3] } as ActionCommand;
    }
    return { ...base, op, value: pos[2] ?? 'Enter' } as ActionCommand;
  }

  if (op === 'type') {
    if (pos.length >= 4) {
      return { ...base, op, ref: pos[2], value: pos.slice(3).join(' ') } as ActionCommand;
    }
    return { ...base, op, value: pos[2] ?? '' } as ActionCommand;
  }

  if (op === 'upload') {
    const ref = pos[2];
    const files = pos.slice(3);
    return { ...base, op, ref, files } as ActionCommand;
  }

  if (op === 'drag') {
    return { ...base, op, ref: pos[2], targetRef: pos[3] } as ActionCommand;
  }

  if (op === 'scroll') {
    const arg2 = pos[2];
    const arg3 = pos[3];
    if (arg2 && /^e\d+$/.test(arg2)) {
      const dir = arg3 ?? 'down';
      return {
        ...base,
        op,
        ref: arg2,
        deltaY: base.deltaY ?? (dir === 'up' ? -450 : Number.isFinite(Number(dir)) ? Number(dir) : 450),
      } as ActionCommand;
    }
    const dir = arg2 ?? 'down';
    return {
      ...base,
      op,
      deltaY: base.deltaY ?? (dir === 'up' ? -450 : Number.isFinite(Number(dir)) ? Number(dir) : 450),
    } as ActionCommand;
  }

  // Standard element actions: click, dblclick, rightclick, hover, check, uncheck, fill, select
  return {
    ...base,
    op,
    ref: pos[2],
    value: pos.length >= 4 ? pos.slice(3).join(' ') : strFlag(flags, 'val', 'value'),
  } as ActionCommand;
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgv(process.argv.slice(2));
  const cmd = positionals[0];
  const jsonOut = boolFlag(flags, 'json');
  const sessionId = strFlag(flags, 's', 'session') ?? 'default';

  if (!cmd || cmd === 'help' || boolFlag(flags, 'help', 'h')) {
    printHelp();
    return;
  }

  if (cmd === 'install-skills') {
    const res = installAgentSkills({
      global: boolFlag(flags, 'global', 'g'),
      projectDir: strFlag(flags, 'project'),
      withRules: boolFlag(flags, 'with-rules'),
      withMcp: boolFlag(flags, 'with-mcp'),
      agent: (strFlag(flags, 'agent') as any) ?? 'all',
    });
    if (jsonOut) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log('[Browser-Pilot] Installed interactive QA skills & integrations:');
      for (const p of res.installedPaths) console.log(`  + Skill: ${p}`);
      for (const r of res.updatedRuleFiles) console.log(`  + Rule:  ${r}`);
      for (const m of res.updatedMcpFiles) console.log(`  + MCP:   ${m}`);
    }
    return;
  }

  if (cmd === 'cleanup') {
    const bpHome = getBrowserPilotHome();
    const dryRun = boolFlag(flags, 'dry-run');
    const cleanAll = boolFlag(flags, 'all') && !boolFlag(flags, 'tests-only');
    const explicitCats = boolFlag(flags, 'profiles') || boolFlag(flags, 'baselines') || boolFlag(flags, 'downloads');
    const targetDirs: Array<'profiles' | 'baselines' | 'downloads'> = [];
    if (!explicitCats || boolFlag(flags, 'profiles')) targetDirs.push('profiles');
    if (!explicitCats || boolFlag(flags, 'baselines')) targetDirs.push('baselines');
    if (!explicitCats || boolFlag(flags, 'downloads')) targetDirs.push('downloads');

    const testLeftoverRegex = /^(?:arena-|firefox-fx-|fx-(?:base|role|arena)-)/i;
    const removed: string[] = [];
    let freedBytes = 0;

    const calcSize = (targetPath: string): number => {
      try {
        const st = fs.lstatSync(targetPath);
        if (!st.isDirectory()) return st.size;
        let total = 0;
        for (const entry of fs.readdirSync(targetPath)) {
          total += calcSize(path.join(targetPath, entry));
        }
        return total;
      } catch {
        return 0;
      }
    };

    for (const sub of targetDirs) {
      const dir = path.join(bpHome, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!cleanAll && !testLeftoverRegex.test(name)) continue;
        const fullPath = path.join(dir, name);
        const bytes = calcSize(fullPath);
        if (!dryRun) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch {
            continue;
          }
        }
        removed.push(path.join(sub, name));
        freedBytes += bytes;
      }
    }

    const freedMb = Math.round((freedBytes / (1024 * 1024)) * 10) / 10;
    const summary = { home: bpHome, dryRun, mode: cleanAll ? 'all' : 'tests-only', removedCount: removed.length, freedMb, removed };
    if (jsonOut) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[Cleanup${dryRun ? ' (dry-run)' : ''}] ${removed.length} item(s) (${freedMb} MB) in ${bpHome} [mode=${summary.mode}]`
      );
    }
    return;
  }

  if (cmd === 'handoff') {
    const promptMsg =
      strFlag(flags, 'message', 'm') ??
      'Human-in-the-loop pause: Complete login/verification in the browser, then press Enter to resume...';
    if (!process.stdin.isTTY) {
      console.log(`[Handoff] ${promptMsg}`);
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise<void>((resolve) => {
      rl.question(`[Handoff] ${promptMsg}\n> `, () => {
        rl.close();
        resolve();
      });
    });
    console.log('[Handoff] Resumed.');
    return;
  }

  const client = new DaemonClient();

  const output = (data: any, formattedText?: string) => {
    if (jsonOut || !formattedText) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formattedText);
    }
  };

  switch (cmd) {
    case 'open': {
      const url = positionals[1] ?? strFlag(flags, 'url');
      const vpRaw = strFlag(flags, 'viewport');
      let viewport: { width: number; height: number } | undefined;
      if (vpRaw) {
        const m = /^(\d+)[xX,](\d+)$/.exec(vpRaw.trim());
        if (m) viewport = { width: Number(m[1]), height: Number(m[2]) };
      }
      const res = await client.call(
        'session.open',
        {
          sessionId,
          url,
          role: strFlag(flags, 'role'),
          ephemeral: boolFlag(flags, 'ephemeral'),
          headless: boolFlag(flags, 'headless'),
          ignoreHTTPSErrors: boolFlag(flags, 'strict-https') ? false : true,
          pace: strFlag(flags, 'pace') as any,
          browserChannel: strFlag(flags, 'channel') as any,
          executablePath: strFlag(flags, 'executable'),
          viewport,
        },
        sessionId
      );
      output(res, `[Session "${res.sessionId}"] ${res.reused ? 'Reused' : 'Opened'}\n${res.snapshot.formatted}`);
      break;
    }

    case 'attach': {
      const mode = boolFlag(flags, 'ext')
        ? 'extension'
        : boolFlag(flags, 'firefox')
          ? 'firefox-bidi'
          : flags['cdp']
            ? 'cdp-url'
            : 'chrome-auto';
      const res = await client.call(
        'session.attach',
        {
          sessionId: sessionId === 'default' ? 'live' : sessionId,
          mode,
          cdpUrl: strFlag(flags, 'cdp'),
          targetUrlFilter: strFlag(flags, 'filter'),
          pace: strFlag(flags, 'pace') as any,
        },
        sessionId === 'default' ? 'live' : sessionId
      );
      output(res, `[Attached "${res.sessionId}" (${res.mode})]\n${res.snapshot.formatted}`);
      break;
    }

    case 'obs':
    case 'observe':
    case 'snapshot': {
      const res = await client.call(
        'observe',
        {
          full: boolFlag(flags, 'full', 'f'),
          noFold: boolFlag(flags, 'no-fold'),
          scopeRef: strFlag(flags, 'scope'),
          find: strFlag(flags, 'find'),
          scrollToFind: strFlag(flags, 'scroll-find'),
          scrollMaxSteps: strFlag(flags, 'max-steps') ? Number(strFlag(flags, 'max-steps')) : undefined,
          maxNodes: strFlag(flags, 'max-nodes') ? Number(strFlag(flags, 'max-nodes')) : undefined,
          somPath: strFlag(flags, 'som'),
        },
        sessionId
      );
      output(res, res.formatted);
      break;
    }

    case 'act': {
      const actionCmd = buildActionFromCli(positionals, flags);
      const res = await client.call(
        'act',
        {
          command: actionCmd,
          recordScreenshot: boolFlag(flags, 'shot'),
        },
        sessionId
      );
      output(res, res.formatted);
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'batch': {
      const fileFlag = strFlag(flags, 'file');
      const rawJson = fileFlag ? fs.readFileSync(fileFlag, 'utf8') : positionals[1];
      if (!rawJson) {
        throw new BpError('INVALID_PARAMS', 'batch requires JSON array argument or --file <steps.json>');
      }
      const steps = JSON.parse(rawJson) as ActionCommand[];
      const res = await client.call('batch', { steps }, sessionId);
      output(res, res.formatted);
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'assert': {
      const opts: AssertOptions = {
        visibleText: strFlag(flags, 'visible'),
        hiddenText: strFlag(flags, 'hidden'),
        ref: strFlag(flags, 'ref'),
        expectedValue: strFlag(flags, 'val', 'value'),
        expectedState: strFlag(flags, 'state') as any,
        urlIncludes: strFlag(flags, 'url'),
        noNetworkErrors: boolFlag(flags, 'no-errors', 'no-net-errors'),
        noConsoleErrors: boolFlag(flags, 'no-errors', 'no-console-errors'),
        noUiAnomalies: boolFlag(flags, 'clean-ui', 'no-ui-anomalies'),
        downloadedFile: strFlag(flags, 'downloaded'),
        visualBaseline: strFlag(flags, 'visual-match', 'baseline'),
        maskRefs: strFlag(flags, 'mask')
          ? strFlag(flags, 'mask')!.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined,
        maxDiffPercent: strFlag(flags, 'max-diff') ? Number(strFlag(flags, 'max-diff')) : undefined,
        diffOutPath: strFlag(flags, 'diff-out'),
        maxApiLatencyMs: strFlag(flags, 'max-api-ms') ? Number(strFlag(flags, 'max-api-ms')) : undefined,
        maxCls: strFlag(flags, 'max-cls') ? Number(strFlag(flags, 'max-cls')) : undefined,
        note: strFlag(flags, 'note'),
      };
      const res = await client.call('assert', opts as Record<string, unknown>, sessionId);
      output(res, res.formatted);
      if (!res.passed) process.exitCode = 1;
      break;
    }

    case 'dialog': {
      const clear = boolFlag(flags, 'clear');
      const action = boolFlag(flags, 'dismiss') ? 'dismiss' : 'accept';
      const promptText = strFlag(flags, 'prompt');
      const once = flags['once'] !== undefined ? boolFlag(flags, 'once') : true;
      const res = await client.call(
        'session.dialog',
        { clear, action, promptText, once },
        sessionId
      );
      output(res, `[Dialog Policy] ${JSON.stringify(res)}`);
      break;
    }

    case 'baseline': {
      const sub = positionals[1] ?? 'save';
      const name = positionals[2] ?? 'default';
      if (sub === 'save') {
        const res = await client.call<{ name: string; filePath: string }>(
          'visual.saveBaseline',
          { name },
          sessionId
        );
        output(res, `[Baseline Saved] "${res.name}" -> ${res.filePath}`);
      } else if (sub === 'diff') {
        const maskRaw = strFlag(flags, 'mask');
        const maskRefs = maskRaw ? maskRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const res = await client.call<VisualDiffResult>(
          'visual.diffBaseline',
          { name, outPath: strFlag(flags, 'out'), maskRefs },
          sessionId
        );
        output(
          res,
          `[Visual Diff "${res.name}"] ${res.diffPercent}% changed (${res.diffPixels}/${res.totalPixels} px)${
            res.diffImagePath ? ` -> ${res.diffImagePath}` : ''
          }`
        );
      } else {
        throw new BpError('INVALID_PARAMS', 'bp baseline expects "save <name>" or "diff <name>"');
      }
      break;
    }

    case 'emulate': {
      const opts: EmulationOptions = {
        device: strFlag(flags, 'device') as any,
        colorScheme: strFlag(flags, 'color', 'color-scheme') as any,
        offline: boolFlag(flags, 'offline') ? true : boolFlag(flags, 'online') ? false : undefined,
        timezoneId: strFlag(flags, 'timezone', 'tz'),
        locale: strFlag(flags, 'locale'),
        pace: strFlag(flags, 'pace') as any,
      };
      const res = await client.call('session.emulate', opts as Record<string, unknown>, sessionId);
      output(res, `[Emulate] Applied environment overrides: ${JSON.stringify(res)}`);
      break;
    }

    case 'mock': {
      const urlPattern = positionals[1] ?? strFlag(flags, 'url');
      if (!urlPattern) {
        throw new BpError('INVALID_PARAMS', 'bp mock requires <urlPattern> (e.g. bp mock "*/api/pay" --status 503 --once)');
      }
      const rule: MockRuleInput = {
        urlPattern,
        method: strFlag(flags, 'method'),
        status: strFlag(flags, 'status') ? Number(strFlag(flags, 'status')) : 200,
        body: strFlag(flags, 'body'),
        contentType: strFlag(flags, 'content-type', 'type'),
        delayMs: strFlag(flags, 'delay') ? Number(strFlag(flags, 'delay')) : undefined,
        abortError: boolFlag(flags, 'abort'),
        times: boolFlag(flags, 'once')
          ? 1
          : strFlag(flags, 'times')
            ? Number(strFlag(flags, 'times'))
            : undefined,
      };
      const res = await client.call<MockRuleInfo>('network.mock', rule as unknown as Record<string, unknown>, sessionId);
      output(
        res,
        `[Mock Added] ${res.id}: ${res.method ?? 'ANY'} ${res.urlPattern} -> ${
          res.abortError ? 'ABORT' : `HTTP ${res.status}`
        }${res.delayMs ? ` (+${res.delayMs}ms)` : ''}${res.times ? ` [times=${res.times}]` : ''}`
      );
      break;
    }

    case 'unmock': {
      const idOrAll = positionals[1] ?? 'all';
      const res = await client.call<{ removed: string[] }>('network.unmock', { idOrAll }, sessionId);
      output(res, `[Mock Removed] ${res.removed.join(', ') || 'none'}`);
      break;
    }

    case 'mocks': {
      const rules = await client.call<MockRuleInfo[]>('network.mocks', {}, sessionId);
      output(
        rules,
        rules.length === 0
          ? '[Mocks] No active network mock rules.'
          : rules
              .map(
                (r) =>
                  `- [${r.id}] ${r.method ?? 'ANY'} ${r.urlPattern} -> ${
                    r.abortError ? 'ABORT' : `HTTP ${r.status}`
                  } (hits=${r.hitCount}${r.times ? `/${r.times}` : ''})`
              )
              .join('\n')
      );
      break;
    }

    case 'net': {
      if (boolFlag(flags, 'clear')) {
        const res = await client.call('telemetry.clear', {}, sessionId);
        output(res, '[Telemetry] Cleared network & console history.');
        break;
      }
      const records = await client.call<NetworkRecord[]>(
        'telemetry.inspect',
        {
          reqId: strFlag(flags, 'req'),
          last: strFlag(flags, 'last') ? Number(strFlag(flags, 'last')) : 20,
          anomaliesOnly: boolFlag(flags, 'anomalies'),
        },
        sessionId
      );
      if (jsonOut || strFlag(flags, 'req')) {
        output(records);
      } else {
        const lines = [`[Network] ${records.length} request(s):`];
        for (const r of records) {
          lines.push(
            `  [${r.reqId}] ${r.method} ${r.url} -> ${r.status ?? r.failedText ?? 'PENDING'} (${
              r.durationMs ?? 0
            }ms)${r.anomaly ? `  <-- ${r.anomaly.kind.toUpperCase()}: ${r.anomaly.summary}` : ''}`
          );
        }
        console.log(lines.join('\n'));
      }
      break;
    }

    case 'console': {
      const logs = await client.call<ConsoleLogEntry[]>(
        'telemetry.console',
        {
          last: strFlag(flags, 'last') ? Number(strFlag(flags, 'last')) : 50,
          level: strFlag(flags, 'level'),
        },
        sessionId
      );
      output(
        logs,
        logs.length === 0
          ? '[Console] No captured console messages.'
          : [
              `[Console] ${logs.length} log(s):`,
              ...logs.map(
                (l) => `  [${l.level.toUpperCase()}] ${l.text}${l.url ? ` (${l.url}${l.lineNumber ? `:${l.lineNumber}` : ''})` : ''}`
              ),
            ].join('\n')
      );
      break;
    }

    case 'ws': {
      const frames = await client.call<WebSocketFrameEntry[]>(
        'telemetry.ws',
        {
          last: strFlag(flags, 'last') ? Number(strFlag(flags, 'last')) : 50,
          urlFilter: strFlag(flags, 'filter'),
        },
        sessionId
      );
      output(
        frames,
        frames.length === 0
          ? '[WebSocket] No captured frames.'
          : [
              `[WebSocket] ${frames.length} frame(s):`,
              ...frames.map((f) => `  [${f.direction === 'sent' ? '->' : '<-'}] ${f.url} ${f.payloadPreview}`),
            ].join('\n')
      );
      break;
    }

    case 'tabs': {
      const tabs = await client.call<any[]>('session.tabs', {}, sessionId);
      output(
        tabs,
        tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] "${t.title}" — ${t.url}`).join('\n')
      );
      break;
    }

    case 'tab-switch': {
      const res = await client.call('session.switchTab', { target: positionals[1] ?? '0' }, sessionId);
      output(res, `[Tab Switched] [${res.index}] "${res.title}" — ${res.url}`);
      break;
    }

    case 'tab-new': {
      const res = await client.call('session.newTab', { url: positionals[1] ?? 'about:blank' }, sessionId);
      output(res, `[New Tab] [${res.index}] ${res.url}`);
      break;
    }

    case 'state-save': {
      const res = await client.call(
        'session.saveState',
        { filePath: positionals[1] ?? 'auth-state.json' },
        sessionId
      );
      output(res, `[Storage State Saved] ${res.path}`);
      break;
    }

    case 'state-load': {
      const res = await client.call(
        'session.loadState',
        { filePath: positionals[1] ?? 'auth-state.json' },
        sessionId
      );
      output(res, `[Storage State Loaded]`);
      break;
    }

    case 'report': {
      const res = await client.call(
        'report.export',
        {
          htmlPath: strFlag(flags, 'out') ?? './reports/bp-report.html',
          specPath: strFlag(flags, 'export-spec'),
        },
        sessionId
      );
      output(
        res,
        `[Report Exported] HTML: ${res.htmlPath ?? 'none'}${res.specPath ? ` | Spec: ${res.specPath}` : ''}`
      );
      break;
    }

    case 'sessions': {
      const list = await client.call<any[]>('session.list', {}, sessionId);
      output(
        list,
        list.length === 0
          ? '[Sessions] No active browser sessions.'
          : list
              .map((s) => `- ${s.sessionId} (${s.mode}, role=${s.role}, tabs=${s.tabs.length})`)
              .join('\n')
      );
      break;
    }

    case 'close': {
      const res = await client.call('session.close', { all: boolFlag(flags, 'all') }, sessionId);
      output(res, `[Closed] ${res.closed.join(', ') || 'none'}`);
      break;
    }

    case 'daemon-stop': {
      const res = await client.call('shutdown', {}, sessionId);
      output(res, '[Daemon] Shutting down.');
      break;
    }

    default:
      throw new BpError('INVALID_PARAMS', `Unknown command "${cmd}". Run "bp --help" for usage.`);
  }
}

main().catch((err) => {
  if (err instanceof BpError) {
    console.error(`[${err.code}] ${err.message}`);
    if (err.suggestion) console.error(`Hint: ${err.suggestion}`);
  } else {
    console.error('[ERROR]', err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
});
