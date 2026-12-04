import { DaemonClient } from '../daemon/client.js';
import { BpError } from '../protocol/errors.js';

/**
 * Ultra-Lean 6-Primitive MCP Server over Stdio (JSON-RPC 2.0).
 * Supports BOTH newline-delimited JSON (MCP 2024-11-05 / 2025-03-26) and Content-Length framing.
 * Avoids dumping 70+ verbose tool schemas into the LLM's context window!
 */

const TOOLS_DEFINITION = [
  {
    name: 'bp_session',
    description:
      'Manage persistent live browser sessions: open Chrome/Edge/Firefox, attach to running browser, emulate device/theme/timezone, pre-arm JS dialog policy (confirm/prompt), save/diff visual baselines, or manage tabs & auth state.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'open',
            'attach',
            'emulate',
            'dialog',
            'save_baseline',
            'diff_baseline',
            'list',
            'tabs',
            'switch_tab',
            'new_tab',
            'save_state',
            'load_state',
            'close',
          ],
        },
        sessionId: { type: 'string', description: 'Session identifier (default: "default")' },
        url: { type: 'string', description: 'Initial URL for open or new_tab' },
        role: { type: 'string', description: 'Persistent profile role name (e.g. "admin", "reviewer")' },
        channel: {
          type: 'string',
          enum: ['chrome', 'msedge', 'chromium', 'firefox'],
          description: 'Browser engine channel (Chromium CDP or native Firefox WebDriver BiDi)',
        },
        headless: { type: 'boolean', description: 'Run headless (default false so user can watch live)' },
        attachMode: { type: 'string', enum: ['chrome-auto', 'extension', 'cdp-url', 'firefox-bidi'] },
        cdpUrl: { type: 'string' },
        tabTarget: { type: 'string', description: 'Tab index or URL substring for switch_tab' },
        stateFile: { type: 'string', description: 'Path to auth state JSON file' },
        device: { type: 'string', enum: ['desktop', 'tablet', 'mobile'], description: 'Device preset for emulate' },
        colorScheme: { type: 'string', enum: ['dark', 'light', 'no-preference'], description: 'Color scheme override' },
        offline: { type: 'boolean', description: 'Toggle offline network disconnection' },
        timezoneId: { type: 'string', description: 'IANA timezone ID (e.g. "Asia/Tokyo", "America/New_York")' },
        locale: { type: 'string', description: 'BCP-47 locale override (e.g. "ja-JP", "en-US")' },
        pace: {
          type: 'string',
          enum: ['human', 'fast', 'slow'],
          description: 'Action pacing: "human" (default in headed mode: natural pointer glide & progressive typing), "slow" (demo pace), or "fast" (instant)',
        },
        dialogAction: { type: 'string', enum: ['accept', 'dismiss'], description: 'Policy for next alert/confirm/prompt' },
        promptText: { type: 'string', description: 'Text input for window.prompt() dialog' },
        baselineName: { type: 'string', description: 'Visual baseline name for save_baseline / diff_baseline' },
        diffOutPath: { type: 'string', description: 'Optional output PNG path for highlighted visual diff' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bp_observe',
    description:
      'Capture 4-way fused semantic page snapshot (DOMSnapshot paintOrders + AXTree + React/Vue probe). Automatically filters occluded background elements and supports Set-of-Mark visual screenshots.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        full: { type: 'boolean', description: 'Force full tree instead of incremental delta' },
        noFold: { type: 'boolean', description: 'Disable automatic folding of large repeating table rows' },
        scopeRef: { type: 'string', description: 'Subtree root ref (e.g. "e40")' },
        find: { type: 'string', description: 'Filter elements matching text/label' },
        somPath: { type: 'string', description: 'Optional file path to save Set-of-Mark [eN] annotated WebP screenshot' },
      },
    },
  },
  {
    name: 'bp_act',
    description:
      'Execute a single physical browser action OR a guarded micro-batch array of steps (with automatic circuit-breaker halt on unexpected modals, NO_EFFECT silent failures, or API/Console errors).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        op: {
          type: 'string',
          enum: [
            'click',
            'dblclick',
            'rightclick',
            'hover',
            'fill',
            'type',
            'press',
            'select',
            'check',
            'uncheck',
            'upload',
            'scroll',
            'drag',
            'goto',
            'reload',
            'back',
            'forward',
            'eval',
            'wait',
          ],
        },
        ref: { type: 'string', description: 'Target element ref from snapshot (e.g. "e12")' },
        targetRef: { type: 'string', description: 'Destination element ref for drag' },
        value: { type: 'string', description: 'Text to fill/type, option to select, key to press, URL, or JS expression' },
        files: { type: 'array', items: { type: 'string' }, description: 'File paths for upload' },
        submit: { type: 'boolean', description: 'Press Enter after fill/type' },
        stepNote: { type: 'string', description: 'Human-readable test step description for HTML report' },
        steps: {
          type: 'array',
          description: 'Optional guarded micro-batch array of { op, ref, value, files, submit, stepNote } steps',
          items: { type: 'object' },
        },
      },
    },
  },
  {
    name: 'bp_assert',
    description:
      'Verify UI visibility, element value/state, URL, completed file downloads, pixel-level visual baseline match, Web Vitals/API latency budgets, zero HTTP/Soft-API/Console errors, and zero UI rendering smells.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        visibleText: { type: 'string' },
        hiddenText: { type: 'string' },
        ref: { type: 'string' },
        expectedValue: { type: 'string' },
        expectedState: { type: 'string', enum: ['enabled', 'disabled', 'checked', 'unchecked', 'visible'] },
        urlIncludes: { type: 'string' },
        noNetworkErrors: { type: 'boolean' },
        noConsoleErrors: { type: 'boolean' },
        noUiAnomalies: { type: 'boolean', description: 'Assert zero frontend UI smells / rendering anomalies' },
        downloadedFile: { type: 'string', description: 'Verify a non-empty file matching pattern finished downloading (e.g. "*.csv")' },
        visualBaseline: { type: 'string', description: 'Compare viewport against saved baseline name' },
        maxDiffPercent: { type: 'number', description: 'Max allowed visual pixel diff percentage (default 0.5)' },
        diffOutPath: { type: 'string', description: 'Optional file path to save red-highlighted visual diff PNG' },
        maxApiLatencyMs: { type: 'number', description: 'Fail if slowest API call exceeded this duration in ms' },
        maxCls: { type: 'number', description: 'Fail if Cumulative Layout Shift (CLS) exceeded threshold (e.g. 0.1)' },
        note: { type: 'string' },
      },
    },
  },
  {
    name: 'bp_telemetry',
    description:
      'Inspect captured HTTP 4xx/5xx & Soft-API errors, inspect payloads, clear telemetry, OR inject/clear live network mocks & fault chaos rules (503, latency, abort, --once retry testing).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        reqId: { type: 'string', description: 'Specific request ID to inspect full request/response body' },
        last: { type: 'number', description: 'Number of recent requests to list (default 20)' },
        anomaliesOnly: { type: 'boolean', description: 'Only return failed or soft-error API calls' },
        clear: { type: 'boolean' },
        mock: {
          type: 'object',
          description:
            'Add a live network mock/fault rule: { urlPattern, method?, status?, body?, contentType?, delayMs?, abortError?, times? }',
        },
        unmock: {
          type: 'string',
          description: 'Remove mock rule by id, urlPattern, or "all"',
        },
        listMocks: {
          type: 'boolean',
          description: 'List active network mock rules and hit counts',
        },
      },
    },
  },
  {
    name: 'bp_report',
    description:
      'Export the recorded interactive QA trajectory as a standalone visual HTML verification report and/or Playwright .spec.ts regression test.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        htmlPath: { type: 'string', description: 'Output HTML report file path' },
        specPath: { type: 'string', description: 'Optional Playwright .spec.ts output path' },
      },
    },
  },
];

const client = new DaemonClient();
let useContentLengthFraming = false;

function sendJsonRpc(msg: Record<string, unknown>): void {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleToolCall(name: string, args: Record<string, any> = {}): Promise<{ text: string; isError?: boolean }> {
  const sid: string = args.sessionId ?? 'default';

  switch (name) {
    case 'bp_session': {
      switch (args.action) {
        case 'open': {
          const r = await client.call(
            'session.open',
            {
              sessionId: sid,
              url: args.url,
              role: args.role,
              headless: args.headless,
              pace: args.pace,
              browserChannel: args.channel,
            },
            sid
          );
          return { text: `[Session "${r.sessionId}"] ${r.reused ? 'Reused' : 'Opened'}\n${r.snapshot.formatted}` };
        }
        case 'attach': {
          const targetSid = args.sessionId ?? 'live';
          const r = await client.call(
            'session.attach',
            { sessionId: targetSid, mode: args.attachMode ?? 'chrome-auto', cdpUrl: args.cdpUrl, pace: args.pace },
            targetSid
          );
          return { text: `[Attached "${r.sessionId}"]\n${r.snapshot.formatted}` };
        }
        case 'list': {
          const list = await client.call('session.list', {}, sid);
          return { text: JSON.stringify(list, null, 2) };
        }
        case 'tabs': {
          const tabs = await client.call('session.tabs', {}, sid);
          return { text: JSON.stringify(tabs, null, 2) };
        }
        case 'switch_tab': {
          const res = await client.call('session.switchTab', { target: args.tabTarget ?? 0 }, sid);
          return { text: `Switched to tab [${res.index}] "${res.title}" (${res.url})` };
        }
        case 'new_tab': {
          const res = await client.call('session.newTab', { url: args.url ?? 'about:blank' }, sid);
          return { text: `Opened tab [${res.index}] ${res.url}` };
        }
        case 'save_state': {
          const res = await client.call('session.saveState', { filePath: args.stateFile ?? 'auth-state.json' }, sid);
          return { text: `Saved auth state to ${res.path}` };
        }
        case 'load_state': {
          await client.call('session.loadState', { filePath: args.stateFile ?? 'auth-state.json' }, sid);
          return { text: `Loaded auth state from ${args.stateFile ?? 'auth-state.json'}` };
        }
        case 'emulate': {
          const applied = await client.call(
            'session.emulate',
            {
              device: args.device,
              colorScheme: args.colorScheme,
              offline: args.offline,
              timezoneId: args.timezoneId,
              locale: args.locale,
              pace: args.pace,
            },
            sid
          );
          return { text: `Applied environment emulation: ${JSON.stringify(applied)}` };
        }
        case 'dialog': {
          const pol = await client.call(
            'session.dialog',
            {
              action: args.dialogAction ?? 'accept',
              promptText: args.promptText,
              once: true,
            },
            sid
          );
          return { text: `Pre-armed dialog policy: ${JSON.stringify(pol)}` };
        }
        case 'save_baseline': {
          const saved = await client.call(
            'visual.saveBaseline',
            { name: args.baselineName ?? 'default' },
            sid
          );
          return { text: `Saved visual baseline "${saved.name}" to ${saved.filePath}` };
        }
        case 'diff_baseline': {
          const diff = await client.call(
            'visual.diffBaseline',
            { name: args.baselineName ?? 'default', outPath: args.diffOutPath },
            sid
          );
          return { text: JSON.stringify(diff, null, 2) };
        }
        case 'close': {
          const res = await client.call('session.close', {}, sid);
          return { text: `Closed session(s): ${res.closed.join(', ')}` };
        }
        default:
          throw new BpError('INVALID_PARAMS', `Unsupported bp_session action: ${String(args.action)}`);
      }
    }

    case 'bp_observe': {
      const r = await client.call(
        'observe',
        { full: args.full, noFold: args.noFold, scopeRef: args.scopeRef, find: args.find, somPath: args.somPath },
        sid
      );
      return { text: r.formatted };
    }

    case 'bp_act': {
      if (Array.isArray(args.steps) && args.steps.length > 0) {
        const b = await client.call('batch', { steps: args.steps }, sid);
        return { text: b.formatted, isError: !b.ok };
      }
      const r = await client.call(
        'act',
        {
          command: {
            op: args.op,
            ref: args.ref,
            targetRef: args.targetRef,
            value: args.value,
            files: args.files,
            submit: args.submit,
            stepNote: args.stepNote,
          },
        },
        sid
      );
      return { text: r.formatted, isError: !r.ok };
    }

    case 'bp_assert': {
      const r = await client.call('assert', args, sid);
      return { text: r.formatted, isError: !r.passed };
    }

    case 'bp_telemetry': {
      if (args.mock && typeof args.mock === 'object') {
        const added = await client.call('network.mock', args.mock, sid);
        return { text: JSON.stringify(added, null, 2) };
      }
      if (args.unmock !== undefined) {
        const rem = await client.call('network.unmock', { idOrAll: String(args.unmock) }, sid);
        return { text: JSON.stringify(rem, null, 2) };
      }
      if (args.listMocks) {
        const rules = await client.call('network.mocks', {}, sid);
        return { text: JSON.stringify(rules, null, 2) };
      }
      if (args.clear) {
        await client.call('telemetry.clear', {}, sid);
        return { text: 'Telemetry cleared.' };
      }
      const list = await client.call(
        'telemetry.inspect',
        { reqId: args.reqId, last: args.last ?? 20, anomaliesOnly: args.anomaliesOnly },
        sid
      );
      return { text: JSON.stringify(list, null, 2) };
    }

    case 'bp_report': {
      const r = await client.call(
        'report.export',
        { htmlPath: args.htmlPath ?? './reports/bp-report.html', specPath: args.specPath },
        sid
      );
      return { text: JSON.stringify(r, null, 2) };
    }

    default:
      throw new BpError('INVALID_PARAMS', `Unknown MCP tool: ${name}`);
  }
}

async function handleJsonRpcMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return;

  // Notifications have no id
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  try {
    switch (msg.method) {
      case 'initialize': {
        const clientProto = msg.params?.protocolVersion ?? '2024-11-05';
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: { name: 'browser-pilot', version: '0.5.2' },
          },
        });
        return;
      }

      case 'ping': {
        sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      case 'tools/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: TOOLS_DEFINITION },
        });
        return;
      }

      case 'tools/call': {
        const toolName: string = msg.params?.name;
        const toolArgs: Record<string, any> = msg.params?.arguments ?? {};
        try {
          const out = await handleToolCall(toolName, toolArgs);
          sendJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: out.text }],
              ...(out.isError ? { isError: true } : {}),
            },
          });
        } catch (toolErr) {
          const errText =
            toolErr instanceof BpError
              ? `[${toolErr.code}] ${toolErr.message}${toolErr.suggestion ? `\nHint: ${toolErr.suggestion}` : ''}`
              : toolErr instanceof Error
                ? toolErr.message
                : String(toolErr);
          sendJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: errText }],
              isError: true,
            },
          });
        }
        return;
      }

      default: {
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
        });
      }
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let rawBuf = Buffer.alloc(0);

process.stdin.on('data', (chunk: Buffer) => {
  rawBuf = Buffer.concat([rawBuf, chunk]);

  while (rawBuf.length > 0) {
    const headerStart = rawBuf.subarray(0, 20).toString('utf8');
    if (headerStart.startsWith('Content-Length:')) {
      useContentLengthFraming = true;
      const sepIdx = rawBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) break;
      const headerStr = rawBuf.subarray(0, sepIdx).toString('utf8');
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        rawBuf = rawBuf.subarray(sepIdx + 4);
        continue;
      }
      const len = Number(match[1]);
      const bodyStart = sepIdx + 4;
      if (rawBuf.length < bodyStart + len) break;
      const bodyStr = rawBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
      rawBuf = rawBuf.subarray(bodyStart + len);
      try {
        void handleJsonRpcMessage(JSON.parse(bodyStr));
      } catch {
        // ignore malformed frame
      }
    } else {
      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        void handleJsonRpcMessage(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
  }
});
