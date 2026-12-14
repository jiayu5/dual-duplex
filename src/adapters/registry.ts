import { DoubaoRealtimeAdapter } from './doubao.js';
import { GatewayRealtimeAdapter } from './gateway-realtime.js';
import { GeminiLiveAdapter } from './gemini.js';
import { MockEchoAdapter } from './mock.js';
import { OpenAIRealtimeAdapter } from './openai.js';
import { QwenOmniRealtimeAdapter } from './qwen.js';
import type {
  AdapterCapabilities,
  AdapterFactory,
  ProviderId,
  RealtimeModelAdapter,
} from './types.js';

export class AdapterRegistry {
  private readonly factories = new Map<ProviderId, AdapterFactory>();
  private readonly capabilitiesCache = new Map<ProviderId, AdapterCapabilities>();

  register(factory: AdapterFactory): this {
    const probe = factory();
    const id = probe.capabilities.id;
    this.factories.set(id, factory);
    this.capabilitiesCache.set(id, probe.capabilities);
    return this;
  }

  has(id: ProviderId): boolean {
    return this.factories.has(id);
  }

  create(id: ProviderId): RealtimeModelAdapter {
    const factory = this.factories.get(id);
    if (!factory) {
      throw new Error(`未知的模型适配器: ${id}`);
    }
    return factory();
  }

  listCapabilities(): AdapterCapabilities[] {
    return Array.from(this.capabilitiesCache.values());
  }
}

export function createDefaultRegistry(): AdapterRegistry {
  return new AdapterRegistry()
    .register(() => new MockEchoAdapter())
    .register(() => new OpenAIRealtimeAdapter())
    .register(() => new GatewayRealtimeAdapter())
    .register(() => new GeminiLiveAdapter())
    .register(() => new QwenOmniRealtimeAdapter())
    .register(() => new DoubaoRealtimeAdapter());
}
