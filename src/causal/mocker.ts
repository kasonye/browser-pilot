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
 * Converts active mock rules into minimal scoped CDP/BiDi Fetch urlPatterns so
 * unrelated CSS/JS/images bypass interception completely with zero Node RTT overhead!
 */
export function buildScopedFetchPatterns(
  rules: Iterable<Pick<MockRuleInput, 'urlPattern' | 'stage' | 'patchJson'>>
): Array<{ urlPattern: string; requestStage: 'Request' | 'Response' }> {
  const unique = new Map<string, { urlPattern: string; requestStage: 'Request' | 'Response' }>();
  for (const r of rules) {
    const p = r.urlPattern.trim();
    const requestStage: 'Request' | 'Response' = r.stage === 'Response' || r.patchJson ? 'Response' : 'Request';
    const normalized = !p || p === '*' || p === '**' ? '*' : p.includes('*') ? p : `*${p}*`;
    const key = `${requestStage}::${normalized}`;
    if (!unique.has(key)) {
      unique.set(key, { urlPattern: normalized, requestStage });
    }
  }
  if (unique.size === 0) {
    return [{ urlPattern: '*', requestStage: 'Request' }];
  }
  // If wildcard exists for a given stage, collapse narrower patterns for that same stage
  const stages = new Set<'Request' | 'Response'>();
  for (const entry of unique.values()) stages.add(entry.requestStage);
  const out: Array<{ urlPattern: string; requestStage: 'Request' | 'Response' }> = [];
  for (const stage of stages) {
    if (unique.has(`${stage}::*`)) {
      out.push({ urlPattern: '*', requestStage: stage });
    } else {
      for (const entry of unique.values()) {
        if (entry.requestStage === stage) out.push(entry);
      }
    }
  }
  return out;
}

function deepMergeJson(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMergeJson(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Dual-Engine Live Network Route, Fault Chaos & Response JSON Patching Engine:
 * Works seamlessly across BOTH Chromium CDP (Fetch.*) and Firefox WebDriver BiDi (network.addIntercept).
 * Uses scoped URL patterns so non-matching assets flow natively without round-tripping through Node.
 */
export class NetworkMocker {
  private nextRuleNum = 1;
  private readonly rules = new Map<string, InternalMockRule>();
  private readonly boundSessions = new WeakSet<CdpSession>();
  private readonly enabledSessions = new Set<CdpSession>();

  async addRule(pageSession: CdpSession, input: MockRuleInput): Promise<MockRuleInfo> {
    const id = `mock_${this.nextRuleNum++}`;
    const stage: 'Request' | 'Response' = input.stage === 'Response' || input.patchJson ? 'Response' : 'Request';
    const rule: InternalMockRule = {
      ...input,
      id,
      stage,
      method: input.method?.toUpperCase(),
      status: input.status,
      contentType: input.contentType ?? 'application/json',
      hitCount: 0,
      matcher: compileUrlMatcher(input.urlPattern),
    };
    this.rules.set(id, rule);
    await this.syncSessionInterception(pageSession);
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
      for (const [k, r] of this.rules.entries()) {
        if (r.urlPattern === idOrAll) {
          this.rules.delete(k);
          removed.push(k);
        }
      }
    }

    if (this.rules.size === 0) {
      await this.disableAllInterceptions();
    } else {
      await this.resyncAllEnabledSessions();
    }
    void pageSession;
    return removed;
  }

  listRules(): MockRuleInfo[] {
    return Array.from(this.rules.values()).map((r) => this.toPublicInfo(r));
  }

  async ensureSessionInterception(session: CdpSession): Promise<void> {
    if (this.rules.size === 0) return;
    await this.syncSessionInterception(session);
  }

  private async syncSessionInterception(session: CdpSession): Promise<void> {
    if (!this.boundSessions.has(session)) {
      this.boundSessions.add(session);
      session.on('Fetch.requestPaused', (params: any) => {
        void this.handlePausedRequest(session, params);
      });
    }

    this.enabledSessions.add(session);
    const patterns = buildScopedFetchPatterns(this.rules.values());
    await session.send('Fetch.enable', { patterns }).catch(() => {});
  }

  private async resyncAllEnabledSessions(): Promise<void> {
    const patterns = buildScopedFetchPatterns(this.rules.values());
    for (const s of Array.from(this.enabledSessions)) {
      await s.send('Fetch.enable', { patterns }).catch(() => {});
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
    const isResponseStage = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
    const currentStage: 'Request' | 'Response' = isResponseStage ? 'Response' : 'Request';

    let matchedRule: InternalMockRule | undefined;
    for (const r of this.rules.values()) {
      const ruleStage = r.stage ?? 'Request';
      if (ruleStage !== currentStage) continue;
      if (r.method && r.method !== reqMethod) continue;
      if (r.times !== undefined && r.hitCount >= r.times) continue;
      if (r.matcher(reqUrl)) {
        matchedRule = r;
        break;
      }
    }

    if (!matchedRule) {
      const continueMethod = isResponseStage ? 'Fetch.continueResponse' : 'Fetch.continueRequest';
      await session.send(continueMethod, { requestId }).catch(() => {});
      return;
    }

    matchedRule.hitCount++;
    let ruleExpired = false;
    if (matchedRule.times !== undefined && matchedRule.hitCount >= matchedRule.times) {
      this.rules.delete(matchedRule.id);
      ruleExpired = true;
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
      } else if (isResponseStage) {
        let origBodyText = '';
        try {
          const origBody = await session.send<{ body: string; base64Encoded: boolean }>(
            'Fetch.getResponseBody',
            { requestId },
            3000
          );
          origBodyText = origBody.base64Encoded
            ? Buffer.from(origBody.body, 'base64').toString('utf8')
            : origBody.body;
        } catch {
          origBodyText = '';
        }

        let finalBody = matchedRule.body ?? origBodyText;
        if (matchedRule.patchJson) {
          try {
            const parsed = JSON.parse(origBodyText || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              finalBody = JSON.stringify(deepMergeJson(parsed as Record<string, unknown>, matchedRule.patchJson));
            } else {
              finalBody = JSON.stringify(matchedRule.patchJson);
            }
          } catch {
            finalBody = JSON.stringify(matchedRule.patchJson);
          }
        }

        const existingHeaders: Array<{ name: string; value: string }> = Array.isArray(params.responseHeaders)
          ? params.responseHeaders.filter(
              (h: { name: string }) =>
                h.name.toLowerCase() !== 'content-length' &&
                h.name.toLowerCase() !== 'content-encoding' &&
                h.name.toLowerCase() !== 'transfer-encoding'
            )
          : [];
        if (matchedRule.headers) {
          for (const [name, value] of Object.entries(matchedRule.headers)) {
            const idx = existingHeaders.findIndex((h) => h.name.toLowerCase() === name.toLowerCase());
            if (idx >= 0) existingHeaders[idx].value = value;
            else existingHeaders.push({ name, value });
          }
        }
        if (!existingHeaders.some((h) => h.name.toLowerCase() === 'content-type')) {
          existingHeaders.push({ name: 'Content-Type', value: matchedRule.contentType ?? 'application/json' });
        }

        await session.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: matchedRule.status ?? params.responseStatusCode ?? 200,
          responseHeaders: existingHeaders,
          body: Buffer.from(finalBody, 'utf8').toString('base64'),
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
      } else if (ruleExpired) {
        await this.resyncAllEnabledSessions();
      }
    }
  }

  private toPublicInfo(r: InternalMockRule): MockRuleInfo {
    return {
      id: r.id,
      urlPattern: r.urlPattern,
      method: r.method,
      stage: r.stage,
      status: r.status ?? 200,
      body: r.body,
      patchJson: r.patchJson,
      contentType: r.contentType,
      headers: r.headers,
      delayMs: r.delayMs,
      abortError: r.abortError,
      times: r.times,
      hitCount: r.hitCount,
    };
  }
}
