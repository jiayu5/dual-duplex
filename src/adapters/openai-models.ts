import { createHash } from 'node:crypto';

/**
 * Dynamic OpenAI / LiteLLM gateway realtime model discovery & health tracking.
 *
 * - Queries `GET <OPENAI_BASE_URL>/model/info` for rows where
 *   `model_info.mode === 'realtime'` and `!model_info.blocked`.
 * - Scopes cache, last-good model, and temporary rejections by (baseUrl, apiKeyHash)
 *   so different gateways/credentials never bleed across sessions.
 * - Keeps a temporary rejection record separate from `/model/info` so a rejected
 *   model isn't immediately re-selected on refresh if the catalog still lists it.
 */

export const MODEL_CACHE_TTL_MS = 5 * 60_000;
export const MODEL_REJECT_TTL_MS = 5 * 60_000;
export const MODEL_FETCH_TIMEOUT_MS = 5_000;

export interface ResolvedRealtimeModel {
  model: string;
  source: 'config' | 'gateway' | 'cached' | 'unverified';
  candidates: string[];
}

interface ScopeState {
  models: string[];
  fetchedAt: number;
  lastGood: string;
  inflight: Promise<string[] | null> | null;
  rejectedUntil: Map<string, number>;
}

export class RealtimeModelResolver {
  private readonly scopes = new Map<string, ScopeState>();

  static scopeKey(baseUrl: string, apiKey: string): string {
    const normalized = baseUrl.replace(/\/+$/, '');
    const keyHash = createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
    return `${normalized}::${keyHash}`;
  }

  static pickRealtimeModels(payload: unknown): string[] {
    const obj = payload as { data?: unknown } | unknown[] | null;
    const rows = Array.isArray(obj)
      ? obj
      : Array.isArray(obj?.data)
        ? (obj.data as unknown[])
        : [];

    const seen = new Map<string, boolean>();
    for (const rawRow of rows) {
      const row = rawRow as {
        model_name?: unknown;
        model_info?: { mode?: unknown; blocked?: unknown };
      };
      const name = typeof row?.model_name === 'string' ? row.model_name.trim() : '';
      if (!name) continue;
      const mode = String(row.model_info?.mode ?? '').toLowerCase();
      if (mode !== 'realtime') continue;
      const alive = !row.model_info?.blocked;
      seen.set(name, (seen.get(name) ?? false) || alive);
    }

    return [...seen.entries()].filter(([, alive]) => alive).map(([name]) => name);
  }

  static isModelUnavailableError(err: { code?: string; message?: string } | undefined): boolean {
    if (!err) return false;
    const code = String(err.code ?? '').toLowerCase();
    const msg = String(err.message ?? '');
    if (code === 'model_not_found' || code === 'model_blocked') return true;
    return /model is blocked|model.{0,30}(not found|does not exist|not exist|unavailable|not supported|not available)|invalid model|unknown model/i.test(
      msg,
    );
  }

  private getScope(baseUrl: string, apiKey: string): ScopeState {
    const key = RealtimeModelResolver.scopeKey(baseUrl, apiKey);
    let state = this.scopes.get(key);
    if (!state) {
      state = {
        models: [],
        fetchedAt: 0,
        lastGood: '',
        inflight: null,
        rejectedUntil: new Map(),
      };
      this.scopes.set(key, state);
    }
    return state;
  }

  private filterActive(scope: ScopeState, models: string[]): string[] {
    const now = Date.now();
    for (const [m, until] of scope.rejectedUntil.entries()) {
      if (until <= now) scope.rejectedUntil.delete(m);
    }
    return models.filter((m) => !scope.rejectedUntil.has(m));
  }

  private choose(scope: ScopeState, models: string[]): string {
    if (models.length === 0) return '';
    if (scope.lastGood && models.includes(scope.lastGood)) return scope.lastGood;
    return models.find((m) => !/mini/i.test(m)) ?? models[0];
  }

  private async fetchList(
    baseUrl: string,
    apiKey: string,
    fetchImpl: typeof fetch,
  ): Promise<string[]> {
    const normalized = baseUrl.replace(/\/+$/, '');
    const res = await fetchImpl(`${normalized}/model/info`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return RealtimeModelResolver.pickRealtimeModels(await res.json());
  }

  private refresh(
    scope: ScopeState,
    baseUrl: string,
    apiKey: string,
    fetchImpl: typeof fetch,
  ): Promise<string[] | null> {
    if (scope.inflight) return scope.inflight;
    scope.inflight = this.fetchList(baseUrl, apiKey, fetchImpl)
      .then((models) => {
        scope.models = models;
        scope.fetchedAt = Date.now();
        return models;
      })
      .catch(() => null)
      .finally(() => {
        scope.inflight = null;
      });
    return scope.inflight;
  }

  async resolve(opts: {
    preferred?: string;
    baseUrl: string;
    apiKey: string;
    fetchImpl?: typeof fetch;
  }): Promise<ResolvedRealtimeModel | null> {
    const preferred = (opts.preferred ?? '').trim();
    const fetchImpl = opts.fetchImpl ?? fetch;
    const scope = this.getScope(opts.baseUrl, opts.apiKey);

    let fresh: string[] | null = null;
    if (!scope.fetchedAt || Date.now() - scope.fetchedAt > MODEL_CACHE_TTL_MS) {
      fresh = await this.refresh(scope, opts.baseUrl, opts.apiKey, fetchImpl);
    }

    const rawModels = fresh ?? scope.models;
    const models = this.filterActive(scope, rawModels);
    const source: 'gateway' | 'cached' = fresh ? 'gateway' : 'cached';

    if (preferred && models.includes(preferred)) {
      return { model: preferred, source: 'config', candidates: models };
    }

    const picked = this.choose(scope, models);
    if (picked) {
      return { model: picked, source, candidates: models };
    }

    if (preferred && !scope.rejectedUntil.has(preferred)) {
      return { model: preferred, source: 'unverified', candidates: models };
    }

    return null;
  }

  noteConnected(baseUrl: string, apiKey: string, model: string): void {
    if (!model) return;
    const scope = this.getScope(baseUrl, apiKey);
    scope.lastGood = model;
    scope.rejectedUntil.delete(model);
  }

  markUnavailable(baseUrl: string, apiKey: string, model: string): void {
    if (!model) return;
    const scope = this.getScope(baseUrl, apiKey);
    scope.rejectedUntil.set(model, Date.now() + MODEL_REJECT_TTL_MS);
    scope.models = scope.models.filter((m) => m !== model);
    scope.fetchedAt = 0;
    if (scope.lastGood === model) {
      scope.lastGood = '';
    }
  }

  reset(): void {
    this.scopes.clear();
  }
}

export const sharedOpenAIModelResolver = new RealtimeModelResolver();
