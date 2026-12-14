import { EventEmitter } from 'node:events';
import type {
  AdapterCapabilities,
  AdapterEventListener,
  AdapterEventMap,
  AdapterEventName,
  AdapterSessionConfig,
  AgentState,
  RealtimeModelAdapter,
} from './types.js';

export abstract class BaseRealtimeAdapter implements RealtimeModelAdapter {
  abstract readonly capabilities: AdapterCapabilities;

  protected readonly emitter = new EventEmitter();
  protected connected = false;
  protected currentState: AgentState = 'idle';
  protected sessionConfig: AdapterSessionConfig = {};

  get isConnected(): boolean {
    return this.connected;
  }

  on<K extends AdapterEventName>(event: K, listener: AdapterEventListener<K>): this {
    this.emitter.on(event, listener);
    return this;
  }

  off<K extends AdapterEventName>(event: K, listener: AdapterEventListener<K>): this {
    this.emitter.off(event, listener);
    return this;
  }

  protected emit<K extends AdapterEventName>(event: K, payload: AdapterEventMap[K]): void {
    if (event === 'error' && this.emitter.listenerCount('error') === 0) {
      return;
    }
    this.emitter.emit(event, payload);
  }

  protected setState(state: AgentState): void {
    if (this.currentState !== state) {
      this.currentState = state;
      this.emit('state', { state });
    }
  }

  protected resolveCredential(
    config: AdapterSessionConfig,
    key: string,
    envKey: string,
    allowEnvFallback = true,
  ): string {
    const fromConfig = config.credentials?.[key]?.trim();
    if (fromConfig) return fromConfig;
    if (!allowEnvFallback) return '';
    return process.env[envKey]?.trim() ?? '';
  }

  protected hasCustomClientEndpoint(config: AdapterSessionConfig): boolean {
    return Boolean(
      config.endpoint?.trim() ||
        config.credentials?.endpoint?.trim() ||
        config.credentials?.baseUrl?.trim(),
    );
  }

  abstract connect(config: AdapterSessionConfig): Promise<void>;
  abstract sendAudio(pcm16: Buffer): void;
  abstract sendText(text: string): void;
  abstract interrupt(): void;
  abstract updateConfig(patch: Partial<AdapterSessionConfig>): void;
  abstract disconnect(): Promise<void>;
}
