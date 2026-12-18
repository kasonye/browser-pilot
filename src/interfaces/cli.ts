import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getBrowserPilotHome } from '../cdp/launcher.js';
import { DaemonClient } from '../daemon/client.js';
import { loadBpConfig } from '../protocol/config.js';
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
import { BP_VERSION } from '../protocol/version.js';
import { runDoctor } from './doctor.js';
import { installAgentSkills } from './skill-installer.js';

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

const BOOLEAN_FLAGS = new Set([
  'headless',
  'ephemeral',
  'full',
  'f',
  'no-fold',
  'interactive',
  'viewport-only',
  'full-page',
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
  'persistent',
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
  'version',
  'v',
]);

const MULTI_VALUE_FLAGS = new Set(['header']);

function isNumericToken(val: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(val);
}

function setFlag(flags: ParsedArgs['flags'], key: string, val: string | boolean): void {
  if (MULTI_VALUE_FLAGS.has(key) && typeof val === 'string') {
    const prev = flags[key];
    if (Array.isArray(prev)) prev.push(val);
    else if (typeof prev === 'string') flags[key] = [prev, val];
    else flags[key] = [val];
    return;
  }
  flags[key] = val;
}

export function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let stopParsingFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (stopParsingFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      stopParsingFlags = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const k = arg.slice(2, eq);
        const v = arg.slice(eq + 1);
        setFlag(flags, k, v);
      } else {
        const k = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(k) && next !== undefined && (!next.startsWith('-') || isNumericToken(next))) {
          setFlag(flags, k, next);
          i++;
        } else {
          setFlag(flags, k, true);
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1 && !isNumericToken(arg)) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        setFlag(flags, arg.slice(1, eq), arg.slice(eq + 1));
      } else {
        const k = arg.slice(1);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(k) && next !== undefined && (!next.startsWith('-') || isNumericToken(next))) {
          setFlag(flags, k, next);
          i++;
        } else {
          setFlag(flags, k, true);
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
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
  }
  return undefined;
}

function strListFlag(flags: ParsedArgs['flags'], ...keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const v = flags[k];
    if (Array.isArray(v)) out.push(...v);
    else if (typeof v === 'string') out.push(v);
  }
  return out;
}

function boolFlag(flags: ParsedArgs['flags'], ...keys: string[]): boolean {
  return keys.some((k) => Boolean(flags[k]));
}

function printHelp(): void {
  console.log(`Browser-Pilot (bp) v1.0 — Dual-Engine (CDP + Firefox BiDi) Interactive Browser QA Engine

Usage:
  bp open [url] [-s <session>] [--role <name>] [--ephemeral] [--viewport <WxH>] [--executable <path>] [--headless] [--strict-https] [--pace human|fast|slow] [--wait-ready <ms>] [--soft-error-rules <json>] [--channel chrome|msedge|chromium|firefox]
  bp attach [--chrome | --ext | --firefox | --cdp <wsOrHttpUrl>] [--pace human|fast|slow] [--filter <urlSubstr>] [-s <session>]
  bp emulate [--device mobile|tablet|desktop] [--color dark|light] [--offline | --online | --network slow-3g|fast-3g] [--header "K: V"] [--geo "lat,lng"] [--grant <perms>] [--timezone <tz>] [--locale <loc>] [--pace human|fast|slow]
  bp dialog [--accept | --dismiss] [--prompt <text>] [--once | --persistent] [--clear] [-s <session>]
  bp baseline <save|diff> <name> [--mask <e1,e2>] [--visual-ref <eN>] [--full-page] [--out <diff.png>] [-s <session>]
  bp obs [--full] [--no-fold] [--interactive] [--viewport-only] [--scope <ref>] [--find <text>] [--scroll-find <text>] [--max-steps <N>] [--max-nodes <N>] [--som <file.webp>] [--screenshot <file.png> [--full-page] [--ref <eN>]] [-s <session>]
  bp act <op> [ref] [value] [--x <n> --y <n>] [--dx <n> --dy <n>] [--scroll-find <text>] [--max-steps <N>] [--wait-text <t>] [--wait-hidden <t>] [--wait-url <u>] [--wait-response <p>] [--wait-ready <ms>] [--timeout <ms>] [--no-retry] [--submit] [--shot] [--note <stepDesc>] [-s <session>]
  bp batch '<jsonStepsArray>' | --file <steps.json> [-s <session>]
  bp assert [--visible <t>] [--hidden <t>] [--ref <eN>] [--val <v>] [--state <st>] [--downloaded <pat>] [--visual-match <name>] [--visual-ref <eN>] [--full-page] [--mask <e1,e2>] [--max-diff <pct>] [--max-api-ms <ms>] [--max-cls <n>] [--max-lcp-ms <ms>] [--timeout <ms>] [--no-errors] [--clean-ui]
  bp mock <urlPattern> [--method <M>] [--stage request|response] [--status <code|503>] [--body <str>] [--patch <jsonObj>] [--delay <ms>] [--abort] [--once | --times <N>]
  bp unmock [idOrPatternOrAll] | bp mocks [-s <session>]
  bp net [--last <N>] [--req <reqId>] [--anomalies] [--export-har <file.har>] [--clear] [-s <session>]
  bp console [--last <N>] [--level log|info|warn|error|debug|uncaught|dialog] [-s <session>]
  bp ws [--last <N>] [--filter <urlSubstr>] [-s <session>]
  bp tabs | bp tab-switch <indexOrUrl> | bp tab-new [url] | bp tab-close [indexOrUrl] [-s <session>]
  bp cookies [--domain <d>] [--clear] [-s <session>]
  bp storage [--type local|session] [--set <k=v>] [--remove <k>] [--clear] [-s <session>]
  bp state-save [file.json] | bp state-load <file.json> [-s <session>]
  bp handoff [--message <prompt>] [--wait-url <u>] [--wait-text <t>]
  bp report [--out <report.html>] [--export-spec <flow.spec.ts>] [-s <session>]
  bp doctor | bp sessions | bp close [-s <session>] [--all] | bp cleanup [--tests-only | --all] [--profiles] [--baselines] [--downloads] [--dry-run] | bp daemon-stop
  bp install-skills [--global] [--project <dir>] [--agent copilot|claude|cursor|codex|opencode|antigravity|all] [--with-rules] [--with-mcp]

Global Options:
  -s, --session <id>   Target browser session name (auto-routes if omitted)
  --json               Print structured JSON response
`);
}

export function buildActionFromCli(pos: string[], flags: ParsedArgs['flags']): ActionCommand {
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
    readyTimeoutMs: numFlag('wait-ready'),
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

  return {
    ...base,
    op,
    ref: pos[2],
    value: pos.length >= 4 ? pos.slice(3).join(' ') : strFlag(flags, 'val', 'value'),
  } as ActionCommand;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { positionals, flags } = parseArgv(argv);
  const cmd = positionals[0];
  const jsonOut = boolFlag(flags, 'json');
  const explicitSessionId = strFlag(flags, 's', 'session');
  const { config: bpConfig } = loadBpConfig();

  if (boolFlag(flags, 'version', 'v') || cmd === 'version') {
    console.log(BP_VERSION);
    return;
  }

  if (!cmd || cmd === 'help' || boolFlag(flags, 'help', 'h')) {
    printHelp();
    return;
  }

  if (cmd === 'doctor') {
    const report = await runDoctor();
    if (jsonOut) console.log(JSON.stringify(report, null, 2));
    else console.log(report.formatted);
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

  const client = new DaemonClient();

  const output = (data: any, formattedText?: string) => {
    if (jsonOut || !formattedText) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formattedText);
    }
  };

  if (cmd === 'handoff') {
    const waitUrl = strFlag(flags, 'wait-url');
    const waitText = strFlag(flags, 'wait-text');
    const waitHidden = strFlag(flags, 'wait-hidden');
    const promptMsg =
      strFlag(flags, 'message', 'm') ??
      'Human-in-the-loop pause: Complete login/verification in the browser, then press Enter to resume...';

    if (waitUrl || waitText || waitHidden) {
      const res = await client.call(
        'session.handoff',
        {
          message: promptMsg,
          waitForUrl: waitUrl,
          waitForText: waitText,
          waitForHidden: waitHidden,
          timeoutMs: strFlag(flags, 'timeout') ? Number(strFlag(flags, 'timeout')) : 120_000,
        },
        explicitSessionId,
        305_000
      );
      output(res, `[Handoff Completed]\n${res.snapshot.formatted}`);
      return;
    }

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

  switch (cmd) {
    case 'open': {
      const url = positionals[1] ?? strFlag(flags, 'url');
      const vpRaw = strFlag(flags, 'viewport');
      let viewport: { width: number; height: number } | undefined = bpConfig.viewport;
      if (vpRaw) {
        const m = /^(\d+)[xX,](\d+)$/.exec(vpRaw.trim());
        if (m) viewport = { width: Number(m[1]), height: Number(m[2]) };
      }
      const softErrRaw = strFlag(flags, 'soft-error-rules');
      const softErrorRules = softErrRaw ? JSON.parse(softErrRaw) : bpConfig.softErrorRules;
      const openSid = explicitSessionId ?? 'default';
      const res = await client.call(
        'session.open',
        {
          sessionId: openSid,
          url,
          role: strFlag(flags, 'role') ?? bpConfig.defaultRole,
          ephemeral: boolFlag(flags, 'ephemeral'),
          baselineDir: bpConfig.baselineDir,
          headless: flags['headless'] !== undefined ? boolFlag(flags, 'headless') : bpConfig.headless,
          ignoreHTTPSErrors: boolFlag(flags, 'strict-https') ? false : (bpConfig.ignoreHTTPSErrors ?? true),
          pace: (strFlag(flags, 'pace') as any) ?? bpConfig.pace,
          browserChannel: (strFlag(flags, 'channel') as any) ?? bpConfig.defaultChannel,
          executablePath: strFlag(flags, 'executable'),
          viewport,
          softErrorRules,
          telemetryIgnorePatterns: bpConfig.telemetryIgnorePatterns,
          readyTimeoutMs: strFlag(flags, 'wait-ready') ? Number(strFlag(flags, 'wait-ready')) : bpConfig.readyTimeoutMs,
        },
        openSid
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
      // Default to 'default' session so subsequent `bp obs` / `bp act` work out-of-the-box without `-s live`!
      const attachSid = explicitSessionId ?? 'default';
      const res = await client.call(
        'session.attach',
        {
          sessionId: attachSid,
          mode,
          cdpUrl: strFlag(flags, 'cdp'),
          targetUrlFilter: strFlag(flags, 'filter'),
          pace: (strFlag(flags, 'pace') as any) ?? bpConfig.pace,
          softErrorRules: bpConfig.softErrorRules,
          telemetryIgnorePatterns: bpConfig.telemetryIgnorePatterns,
          readyTimeoutMs: bpConfig.readyTimeoutMs,
        },
        attachSid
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
          interactiveOnly: boolFlag(flags, 'interactive'),
          viewportOnly: boolFlag(flags, 'viewport-only'),
          scopeRef: strFlag(flags, 'scope'),
          find: strFlag(flags, 'find'),
          scrollToFind: strFlag(flags, 'scroll-find'),
          scrollMaxSteps: strFlag(flags, 'max-steps') ? Number(strFlag(flags, 'max-steps')) : undefined,
          maxNodes: strFlag(flags, 'max-nodes') ? Number(strFlag(flags, 'max-nodes')) : undefined,
          somPath: strFlag(flags, 'som'),
          screenshotPath: strFlag(flags, 'screenshot'),
          fullPage: boolFlag(flags, 'full-page'),
          screenshotRef: strFlag(flags, 'ref'),
        },
        explicitSessionId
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
        explicitSessionId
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
      const res = await client.call('batch', { steps }, explicitSessionId);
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
        visualRef: strFlag(flags, 'visual-ref'),
        fullPageVisual: boolFlag(flags, 'full-page'),
        maskRefs: strFlag(flags, 'mask')
          ? strFlag(flags, 'mask')!.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined,
        maxDiffPercent: strFlag(flags, 'max-diff') ? Number(strFlag(flags, 'max-diff')) : undefined,
        diffOutPath: strFlag(flags, 'diff-out'),
        maxApiLatencyMs: strFlag(flags, 'max-api-ms') ? Number(strFlag(flags, 'max-api-ms')) : undefined,
        maxCls: strFlag(flags, 'max-cls') ? Number(strFlag(flags, 'max-cls')) : undefined,
        maxLcpMs: strFlag(flags, 'max-lcp-ms') ? Number(strFlag(flags, 'max-lcp-ms')) : undefined,
        timeoutMs: strFlag(flags, 'timeout') ? Number(strFlag(flags, 'timeout')) : undefined,
        note: strFlag(flags, 'note'),
      };
      const res = await client.call('assert', opts as Record<string, unknown>, explicitSessionId);
      output(res, res.formatted);
      if (!res.passed) process.exitCode = 1;
      break;
    }

    case 'dialog': {
      const clear = boolFlag(flags, 'clear');
      const action = boolFlag(flags, 'dismiss') ? 'dismiss' : 'accept';
      const promptText = strFlag(flags, 'prompt');
      const once = boolFlag(flags, 'persistent') ? false : true;
      const res = await client.call(
        'session.dialog',
        { clear, action, promptText, once },
        explicitSessionId
      );
      output(res, `[Dialog Policy] ${JSON.stringify(res)}`);
      break;
    }

    case 'baseline': {
      const sub = positionals[1] ?? 'save';
      const name = positionals[2] ?? 'default';
      const visualRef = strFlag(flags, 'visual-ref', 'ref');
      const fullPage = boolFlag(flags, 'full-page');
      if (sub === 'save') {
        const res = await client.call<{ name: string; filePath: string }>(
          'visual.saveBaseline',
          { name, visualRef, fullPage },
          explicitSessionId
        );
        output(res, `[Baseline Saved] "${res.name}" -> ${res.filePath}`);
      } else if (sub === 'diff') {
        const maskRaw = strFlag(flags, 'mask');
        const maskRefs = maskRaw ? maskRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const res = await client.call<VisualDiffResult>(
          'visual.diffBaseline',
          { name, outPath: strFlag(flags, 'out'), maskRefs, visualRef, fullPage },
          explicitSessionId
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
      const extraHeaders: Record<string, string> = {};
      for (const h of strListFlag(flags, 'header')) {
        const colon = h.indexOf(':');
        if (colon > 0) {
          extraHeaders[h.slice(0, colon).trim()] = h.slice(colon + 1).trim();
        }
      }
      const geoRaw = strFlag(flags, 'geo');
      let geolocation: EmulationOptions['geolocation'];
      if (geoRaw) {
        const [lat, lng] = geoRaw.split(',').map(Number);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          geolocation = { latitude: lat, longitude: lng };
        }
      }
      const grantRaw = strFlag(flags, 'grant');
      const permissions = grantRaw ? grantRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

      const opts: EmulationOptions = {
        device: strFlag(flags, 'device') as any,
        colorScheme: strFlag(flags, 'color', 'color-scheme') as any,
        offline: boolFlag(flags, 'offline') ? true : boolFlag(flags, 'online') ? false : undefined,
        networkPreset: strFlag(flags, 'network') as any,
        ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
        ...(geolocation ? { geolocation } : {}),
        ...(permissions ? { permissions } : {}),
        timezoneId: strFlag(flags, 'timezone', 'tz'),
        locale: strFlag(flags, 'locale'),
        pace: strFlag(flags, 'pace') as any,
      };
      const res = await client.call('session.emulate', opts as Record<string, unknown>, explicitSessionId);
      output(res, `[Emulate] Applied environment overrides: ${JSON.stringify(res)}`);
      break;
    }

    case 'mock': {
      const urlPattern = positionals[1] ?? strFlag(flags, 'url');
      if (!urlPattern) {
        throw new BpError('INVALID_PARAMS', 'bp mock requires <urlPattern> (e.g. bp mock "*/api/pay" --status 503 --once)');
      }
      const patchRaw = strFlag(flags, 'patch');
      const stageRaw = strFlag(flags, 'stage')?.toLowerCase();
      const rule: MockRuleInput = {
        urlPattern,
        method: strFlag(flags, 'method'),
        stage: stageRaw === 'response' || patchRaw ? 'Response' : 'Request',
        status: strFlag(flags, 'status') ? Number(strFlag(flags, 'status')) : undefined,
        body: strFlag(flags, 'body'),
        patchJson: patchRaw ? JSON.parse(patchRaw) : undefined,
        contentType: strFlag(flags, 'content-type', 'type'),
        delayMs: strFlag(flags, 'delay') ? Number(strFlag(flags, 'delay')) : undefined,
        abortError: boolFlag(flags, 'abort'),
        times: boolFlag(flags, 'once')
          ? 1
          : strFlag(flags, 'times')
            ? Number(strFlag(flags, 'times'))
            : undefined,
      };
      const res = await client.call<MockRuleInfo>('network.mock', rule as unknown as Record<string, unknown>, explicitSessionId);
      output(
        res,
        `[Mock Added] ${res.id}: [${res.stage ?? 'Request'}] ${res.method ?? 'ANY'} ${res.urlPattern} -> ${
          res.abortError ? 'ABORT' : res.patchJson ? 'PATCH JSON' : `HTTP ${res.status}`
        }${res.delayMs ? ` (+${res.delayMs}ms)` : ''}${res.times ? ` [times=${res.times}]` : ''}`
      );
      break;
    }

    case 'unmock': {
      const idOrAll = positionals[1] ?? 'all';
      const res = await client.call<{ removed: string[] }>('network.unmock', { idOrAll }, explicitSessionId);
      output(res, `[Mock Removed] ${res.removed.join(', ') || 'none'}`);
      break;
    }

    case 'mocks': {
      const rules = await client.call<MockRuleInfo[]>('network.mocks', {}, explicitSessionId);
      output(
        rules,
        rules.length === 0
          ? '[Mocks] No active network mock rules.'
          : rules
              .map(
                (r) =>
                  `- [${r.id}] (${r.stage ?? 'Request'}) ${r.method ?? 'ANY'} ${r.urlPattern} -> ${
                    r.abortError ? 'ABORT' : r.patchJson ? 'PATCH JSON' : `HTTP ${r.status}`
                  } (hits=${r.hitCount}${r.times ? `/${r.times}` : ''})`
              )
              .join('\n')
      );
      break;
    }

    case 'net': {
      const harOut = strFlag(flags, 'export-har');
      if (harOut) {
        const res = await client.call<{ path: string; entryCount: number }>(
          'telemetry.exportHar',
          { outPath: harOut },
          explicitSessionId
        );
        output(res, `[HAR Exported] ${res.entryCount} entries -> ${res.path}`);
        break;
      }
      if (boolFlag(flags, 'clear')) {
        const res = await client.call('telemetry.clear', {}, explicitSessionId);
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
        explicitSessionId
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
        explicitSessionId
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
        explicitSessionId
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
      const tabs = await client.call<any[]>('session.tabs', {}, explicitSessionId);
      output(
        tabs,
        tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] "${t.title}" — ${t.url}`).join('\n')
      );
      break;
    }

    case 'tab-switch': {
      const res = await client.call('session.switchTab', { target: positionals[1] ?? '0' }, explicitSessionId);
      output(res, `[Tab Switched] [${res.index}] "${res.title}" — ${res.url}`);
      break;
    }

    case 'tab-new': {
      const res = await client.call('session.newTab', { url: positionals[1] ?? 'about:blank' }, explicitSessionId);
      output(res, `[New Tab] [${res.index}] ${res.url}`);
      break;
    }

    case 'tab-close': {
      const res = await client.call('session.closeTab', { target: positionals[1] }, explicitSessionId);
      output(res, `[Tab Closed] ${res.closedTargetId} (remaining=${res.remainingTabs})`);
      break;
    }

    case 'cookies': {
      const action = boolFlag(flags, 'clear') ? 'clear' : 'list';
      const res = await client.call(
        'session.cookies',
        { action, domain: strFlag(flags, 'domain'), name: strFlag(flags, 'name') },
        explicitSessionId
      );
      output(
        res,
        res.cleared
          ? '[Cookies] Cleared.'
          : `[Cookies] ${(res.cookies ?? []).length} cookie(s):\n${(res.cookies ?? [])
              .map((c: any) => `  ${c.domain}${c.path} | ${c.name}=${String(c.value ?? '').slice(0, 24)}`)
              .join('\n')}`
      );
      break;
    }

    case 'storage': {
      const storageType = strFlag(flags, 'type') === 'session' ? 'session' : 'local';
      const setRaw = strFlag(flags, 'set');
      const removeKey = strFlag(flags, 'remove');
      let params: Record<string, unknown> = { storageType, action: 'get' };
      if (boolFlag(flags, 'clear')) {
        params = { storageType, action: 'clear' };
      } else if (setRaw) {
        const eq = setRaw.indexOf('=');
        params = {
          storageType,
          action: 'set',
          key: eq > 0 ? setRaw.slice(0, eq) : setRaw,
          value: eq > 0 ? setRaw.slice(eq + 1) : '',
        };
      } else if (removeKey) {
        params = { storageType, action: 'remove', key: removeKey };
      }
      const res = await client.call('session.storage', params, explicitSessionId);
      output(res, JSON.stringify(res, null, 2));
      break;
    }

    case 'state-save': {
      const res = await client.call(
        'session.saveState',
        { filePath: positionals[1] ?? 'auth-state.json' },
        explicitSessionId
      );
      output(res, `[Storage State Saved] ${res.path}`);
      break;
    }

    case 'state-load': {
      const res = await client.call(
        'session.loadState',
        { filePath: positionals[1] ?? 'auth-state.json' },
        explicitSessionId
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
        explicitSessionId
      );
      output(
        res,
        `[Report Exported] HTML: ${res.htmlPath ?? 'none'}${res.specPath ? ` | Spec: ${res.specPath}` : ''}`
      );
      break;
    }

    case 'sessions': {
      const list = await client.call<any[]>('session.list', {}, explicitSessionId);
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
      const res = await client.call('session.close', { all: boolFlag(flags, 'all') }, explicitSessionId);
      output(res, `[Closed] ${res.closed.join(', ') || 'none'}`);
      break;
    }

    case 'daemon-stop': {
      const res = await client.call('shutdown', {}, explicitSessionId);
      output(res, '[Daemon] Shutting down.');
      break;
    }

    default:
      throw new BpError('INVALID_PARAMS', `Unknown command "${cmd}". Run "bp --help" for usage.`);
  }
}

const isEntryPoint = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(argv1);
    return (
      selfPath === entryPath ||
      path.basename(entryPath).toLowerCase() === 'cli.js' ||
      path.basename(entryPath).toLowerCase() === 'bp' ||
      path.basename(entryPath).toLowerCase() === 'bp.cmd'
    );
  } catch {
    return true;
  }
})();

if (isEntryPoint) {
  main().catch((err) => {
    if (err instanceof BpError) {
      console.error(`[${err.code}] ${err.message}`);
      if (err.suggestion) console.error(`Hint: ${err.suggestion}`);
    } else {
      console.error('[ERROR]', err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  });
}
