import type { CdpSession } from '../cdp/multiplexer.js';
import type { MockRuleInfo, MockRuleInput } from '../protocol/ipc.js';

interface InternalMockRule extends MockRuleInfo {
  matcher: (url: string) => boolean;
}

function compileUrlMatcher(pattern: string): (url: string) => boolean {
  if (pattern === '*' || pattern === '**') return () => true;
  if (pattern.includes('*')) {
    const escaped = pattern
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    const regex = new RegExp(`^${escaped}$`, 'i');
    return (url: string) => regex.test(url);
  }
  return (url: string) => url.includes(pattern);
}

/**
 * Dual-Engine Live Network Route & Fault Chaos Injector:
 * Works seamlessly across BOTH Chromium CDP (Fetch.*) and Firefox WebDriver BiDi (network.addIntercept).
 * Supports --once transient fault injection, latency delays, HTTP 4xx/5xx payloads, and hard network aborts.
 */
export class NetworkMocker {
  private nextRuleNum = 1;
  private readonly rules = new Map<string, InternalMockRule>();
  private readonly boundSessions = new WeakSet<CdpSession>();
  private readonly enabledSessions = new Set<CdpSession>();

  async addRule(pageSession: CdpSession, input: MockRuleInput): Promise<MockRuleInfo> {
    const id = `mock_${this.nextRuleNum++}`;
    const rule: InternalMockRule = {
      ...input,
      id,
      method: input.method?.toUpperCase(),
      status: input.status ?? 200,
      contentType: input.contentType ?? 'application/json',
      hitCount: 0,
      matcher: compileUrlMatcher(input.urlPattern),
    };
    this.rules.set(id, rule);
    await this.ensureSessionInterception(pageSession);
    return this.toPublicInfo(rule);
  }

  async removeRules(pageSession: CdpSession, idOrAll?: string): Promise<string[]> {
    const removed: string[] = [];
    if (!idOrAll || idOrAll === 'all') {
      removed.push(...this.rules.keys());
      this.rules.clear();
    } else if (this.rules.has(idOrAll)) {
      this.rules.delete(idOrAll);
      removed.push(idOrAll);
    } else {
      // Also allow removing by urlPattern match
      for (const [k, r] of this.rules.entries()) {
        if (r.urlPattern === idOrAll) {
          this.rules.delete(k);
          removed.push(k);
        }
      }
    }

    if (this.rules.size === 0) {
      await this.disableAllInterceptions();
    }
    void pageSession;
    return removed;
  }

  listRules(): MockRuleInfo[] {
    return Array.from(this.rules.values()).map((r) => this.toPublicInfo(r));
  }

  async ensureSessionInterception(session: CdpSession): Promise<void> {
    if (this.rules.size === 0) return;

    if (!this.boundSessions.has(session)) {
      this.boundSessions.add(session);
      session.on('Fetch.requestPaused', (params: any) => {
        void this.handlePausedRequest(session, params);
      });
    }

    if (!this.enabledSessions.has(session)) {
      this.enabledSessions.add(session);
      await session
        .send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        })
        .catch(() => {});
    }
  }

  private async disableAllInterceptions(): Promise<void> {
    for (const s of Array.from(this.enabledSessions)) {
      this.enabledSessions.delete(s);
      await s.send('Fetch.disable').catch(() => {});
    }
  }

  private async handlePausedRequest(session: CdpSession, params: any): Promise<void> {
    const requestId: string = params.requestId;
    const reqUrl: string = params.request?.url ?? '';
    const reqMethod: string = (params.request?.method ?? 'GET').toUpperCase();

    let matchedRule: InternalMockRule | undefined;
    for (const r of this.rules.values()) {
      if (r.method && r.method !== reqMethod) continue;
      if (r.times !== undefined && r.hitCount >= r.times) continue;
      if (r.matcher(reqUrl)) {
        matchedRule = r;
        break;
      }
    }

    if (!matchedRule) {
      await session.send('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }

    matchedRule.hitCount++;
    if (matchedRule.times !== undefined && matchedRule.hitCount >= matchedRule.times) {
      this.rules.delete(matchedRule.id);
    }

    if (matchedRule.delayMs && matchedRule.delayMs > 0) {
      await new Promise((r) => setTimeout(r, matchedRule!.delayMs));
    }

    try {
      if (matchedRule.abortError) {
        await session.send('Fetch.failRequest', {
          requestId,
          errorReason: 'Failed',
        });
      } else {
        const headersMap: Record<string, string> = {
          'Content-Type': matchedRule.contentType ?? 'application/json',
          'Access-Control-Allow-Origin': '*',
          ...(matchedRule.headers ?? {}),
        };
        const responseHeaders = Object.entries(headersMap).map(([name, value]) => ({
          name,
          value,
        }));
        const bodyB64 = Buffer.from(matchedRule.body ?? '', 'utf8').toString('base64');

        await session.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: matchedRule.status ?? 200,
          responseHeaders,
          body: bodyB64,
        });
      }
    } catch {
      // Request may have been canceled if page navigated away
    } finally {
      if (this.rules.size === 0) {
        await this.disableAllInterceptions();
      }
    }
  }

  private toPublicInfo(r: InternalMockRule): MockRuleInfo {
    return {
      id: r.id,
      urlPattern: r.urlPattern,
      method: r.method,
      status: r.status,
      body: r.body,
      contentType: r.contentType,
      headers: r.headers,
      delayMs: r.delayMs,
      abortError: r.abortError,
      times: r.times,
      hitCount: r.hitCount,
    };
  }
}
