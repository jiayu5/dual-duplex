import { createHash } from 'node:crypto';

/**
 * Standalone short-lived LLM gateway credential exchanger (`POST /llm/key`).
 *
 * Mirrors the Devise credential flow without coupling to any specific adapter:
 * - Exchanges a user JWT + clientId for a short-lived virtual gateway key and
 *   OpenAI-compatible base URL (`base_urls.openai`).
 * - Memory-only (never written to disk).
 * - Uses monotonic clock (`performance.now()`) for TTL and background
 *   stale-while-revalidate renewal.
 * - Coalesces concurrent exchanges per credential scope.
 */

const MIN_RENEW_AFTER_S = 60;
const MAX_RENEW_AFTER_S = 24 * 3600;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface LlmKeyExchangeRequest {
  authServerUrl: string;
  exchangePath?: string;
  userToken: string;
  clientId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LlmGatewayGrant {
  key: string;
  openaiBaseUrl: string;
  renewAtMono: number;
  expiresAtMono: number;
}

interface ScopeEntry {
  grant: LlmGatewayGrant | null;
  inflight: Promise<LlmGatewayGrant> | null;
}

function clampRenewAfter(renewAfter: unknown, expiresIn: number): number {
  const ceiling = Math.min(MAX_RENEW_AFTER_S, Math.max(expiresIn - 30, 1));
  const n = Number(renewAfter);
  if (!Number.isFinite(n) || n <= 0) {
    return Math.min(Math.floor(expiresIn / 2), ceiling);
  }
  return Math.min(Math.max(n, MIN_RENEW_AFTER_S), ceiling);
}

export class LlmKeyExchanger {
  private readonly scopes = new Map<string, ScopeEntry>();

  static scopeKey(
    authServerUrl: string,
    exchangePath: string,
    clientId: string,
    userToken: string,
  ): string {
    const base = authServerUrl.replace(/\/+$/, '');
    const tokenHash = createHash('sha256').update(userToken).digest('hex').slice(0, 16);
    return `${base}${exchangePath}::${clientId}::${tokenHash}`;
  }

  private getScope(key: string): ScopeEntry {
    let entry = this.scopes.get(key);
    if (!entry) {
      entry = { grant: null, inflight: null };
      this.scopes.set(key, entry);
    }
    return entry;
  }

  private async exchangeOnce(req: LlmKeyExchangeRequest): Promise<LlmGatewayGrant> {
    const fetchImpl = req.fetchImpl ?? fetch;
    const base = req.authServerUrl.replace(/\/+$/, '');
    const rawPath = (req.exchangePath || '/llm/key').trim();
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const url = `${base}${path}`;

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${req.userToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ clientId: req.clientId }),
      signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`凭据兑换失败 (${path}): HTTP ${res.status}`);
    }

    const body = (await res.json()) as Record<string, unknown>;
    const payload = (
      body && typeof body.data === 'object' && body.data !== null ? body.data : body
    ) as Record<string, unknown>;

    const key = typeof payload?.key === 'string' ? payload.key.trim() : '';
    if (!key) {
      throw new Error('凭据兑换响应缺少有效的 key');
    }

    const baseUrls = payload?.base_urls as Record<string, unknown> | undefined;
    const openaiBaseUrl =
      typeof baseUrls?.openai === 'string' ? baseUrls.openai.trim().replace(/\/+$/, '') : '';
    if (!openaiBaseUrl) {
      throw new Error('凭据兑换响应缺少 base_urls.openai 网关地址');
    }

    const expiresIn = Number(payload?.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new Error('凭据兑换响应缺少有效的 expires_in');
    }

    const renewAfter = clampRenewAfter(payload?.renew_after, expiresIn);
    const now = performance.now();

    return {
      key,
      openaiBaseUrl,
      renewAtMono: now + renewAfter * 1000,
      expiresAtMono: now + expiresIn * 1000,
    };
  }

  private refresh(scope: ScopeEntry, req: LlmKeyExchangeRequest): Promise<LlmGatewayGrant> {
    if (scope.inflight) return scope.inflight;
    scope.inflight = this.exchangeOnce(req)
      .then((grant) => {
        scope.grant = grant;
        return grant;
      })
      .finally(() => {
        scope.inflight = null;
      });
    return scope.inflight;
  }

  /**
   * Returns a valid in-memory grant, exchanging or renewing via `POST /llm/key` as needed.
   */
  async getGrant(req: LlmKeyExchangeRequest): Promise<LlmGatewayGrant> {
    const exchangePath = (req.exchangePath || '/llm/key').trim();
    const scopeKey = LlmKeyExchanger.scopeKey(
      req.authServerUrl,
      exchangePath,
      req.clientId,
      req.userToken,
    );
    const scope = this.getScope(scopeKey);
    const now = performance.now();

    if (scope.grant && now < scope.grant.expiresAtMono) {
      if (now >= scope.grant.renewAtMono && !scope.inflight) {
        // Stale-while-revalidate background renewal; keep using valid current key
        this.refresh(scope, req).catch(() => {});
      }
      return scope.grant;
    }

    return this.refresh(scope, req);
  }

  invalidate(req: Pick<LlmKeyExchangeRequest, 'authServerUrl' | 'exchangePath' | 'clientId' | 'userToken'>): void {
    const exchangePath = (req.exchangePath || '/llm/key').trim();
    const scopeKey = LlmKeyExchanger.scopeKey(
      req.authServerUrl,
      exchangePath,
      req.clientId,
      req.userToken,
    );
    const scope = this.scopes.get(scopeKey);
    if (scope) {
      scope.grant = null;
    }
  }

  reset(): void {
    this.scopes.clear();
  }
}

export const sharedLlmKeyExchanger = new LlmKeyExchanger();
