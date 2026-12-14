import type { AdapterRegistry } from '../adapters/registry.js';
import type {
  AdapterSessionConfig,
  ProviderId,
  RealtimeModelAdapter,
} from '../adapters/types.js';
import {
  CLIENT_DOWNLINK_SAMPLE_RATE,
  CLIENT_UPLINK_SAMPLE_RATE,
  resamplePcm16,
} from '../audio/pcm.js';

export interface SessionTransport {
  sendJson(payload: Record<string, unknown>): void;
  sendBinary(data: Buffer): void;
}

export interface ClientControlMessage {
  type:
    | 'session.start'
    | 'session.switch'
    | 'session.stop'
    | 'session.update'
    | 'input.text'
    | 'input.interrupt';
  provider?: ProviderId;
  config?: AdapterSessionConfig;
  text?: string;
}

/**
 * Manages a single client's full-duplex session and coordinates hot-swapping
 * between realtime model adapters without interrupting the browser audio pipeline.
 */
export class DuplexSession {
  private adapter: RealtimeModelAdapter | null = null;
  private activeProvider: ProviderId | null = null;
  private switchSeq = 0;
  private destroyed = false;

  constructor(
    private readonly registry: AdapterRegistry,
    private readonly transport: SessionTransport,
    private readonly defaultSystemPrompt: string,
  ) {}

  get currentProvider(): ProviderId | null {
    return this.activeProvider;
  }

  get isActive(): boolean {
    return Boolean(this.adapter?.isConnected);
  }

  async handleControlMessage(msg: ClientControlMessage): Promise<void> {
    if (this.destroyed) return;

    switch (msg.type) {
      case 'session.start':
      case 'session.switch': {
        if (!msg.provider) {
          this.transport.sendJson({
            type: 'error',
            message: '缺少 provider 参数',
            recoverable: true,
          });
          return;
        }
        await this.connectProvider(msg.provider, msg.config ?? {});
        break;
      }
      case 'session.stop': {
        this.switchSeq += 1;
        await this.stopCurrentAdapter();
        this.transport.sendJson({ type: 'session.stopped' });
        break;
      }
      case 'session.update': {
        if (this.adapter && msg.config) {
          this.adapter.updateConfig(msg.config);
        }
        break;
      }
      case 'input.text': {
        if (this.adapter?.isConnected && typeof msg.text === 'string' && msg.text.trim()) {
          this.adapter.sendText(msg.text);
        }
        break;
      }
      case 'input.interrupt': {
        if (this.adapter?.isConnected) {
          this.adapter.interrupt();
        } else {
          this.transport.sendJson({ type: 'agent.interrupted', reason: 'manual' });
        }
        break;
      }
      default:
        break;
    }
  }

  handleClientAudio(pcm16At16k: Buffer): void {
    if (this.destroyed || !this.adapter || !this.adapter.isConnected || pcm16At16k.length === 0) {
      return;
    }
    const targetRate = this.adapter.capabilities.inputSampleRate;
    const payload =
      targetRate === CLIENT_UPLINK_SAMPLE_RATE
        ? pcm16At16k
        : resamplePcm16(pcm16At16k, CLIENT_UPLINK_SAMPLE_RATE, targetRate);
    this.adapter.sendAudio(payload);
  }

  async connectProvider(provider: ProviderId, config: AdapterSessionConfig): Promise<void> {
    const seq = ++this.switchSeq;

    // Tear down any previous adapter and flush client playback queue
    await this.stopCurrentAdapter();
    if (this.destroyed || seq !== this.switchSeq) return;

    this.transport.sendJson({ type: 'agent.interrupted', reason: 'manual' });
    this.transport.sendJson({ type: 'agent.state', state: 'connecting' });

    let nextAdapter: RealtimeModelAdapter;
    try {
      nextAdapter = this.registry.create(provider);
    } catch (err) {
      this.transport.sendJson({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        recoverable: true,
      });
      this.transport.sendJson({ type: 'agent.state', state: 'idle' });
      return;
    }

    const mergedConfig: AdapterSessionConfig = {
      ...config,
      systemPrompt: config.systemPrompt?.trim() || this.defaultSystemPrompt,
    };

    const isCurrent = () => !this.destroyed && seq === this.switchSeq && this.adapter === nextAdapter;

    nextAdapter.on('ready', (info) => {
      if (!isCurrent()) return;
      this.transport.sendJson({
        type: 'session.ready',
        provider: info.provider,
        model: info.model,
        voice: info.voice,
        capabilities: nextAdapter.capabilities,
      });
    });

    nextAdapter.on('audio', ({ pcm16, sampleRate }) => {
      if (!isCurrent()) return;
      const out =
        sampleRate === CLIENT_DOWNLINK_SAMPLE_RATE
          ? pcm16
          : resamplePcm16(pcm16, sampleRate, CLIENT_DOWNLINK_SAMPLE_RATE);
      this.transport.sendBinary(out);
    });

    nextAdapter.on('transcript', (evt) => {
      if (!isCurrent()) return;
      if (evt.isFinal && evt.text.trim()) {
        const tag = evt.role === 'user' ? 'User' : 'Assistant';
        console.log(`[Transcript] ${tag}: ${evt.text.trim()}`);
      }
      this.transport.sendJson({
        type: 'transcript',
        ...evt,
      });
    });

    nextAdapter.on('interrupted', (evt) => {
      if (!isCurrent()) return;
      this.transport.sendJson({
        type: 'agent.interrupted',
        reason: evt.reason,
      });
    });

    nextAdapter.on('state', (evt) => {
      if (!isCurrent()) return;
      this.transport.sendJson({
        type: 'agent.state',
        state: evt.state,
      });
    });

    nextAdapter.on('error', (evt) => {
      if (!isCurrent()) return;
      this.transport.sendJson({
        type: 'error',
        code: evt.code,
        message: evt.message,
        recoverable: evt.recoverable ?? true,
      });
    });

    nextAdapter.on('closed', (evt) => {
      if (!isCurrent()) return;
      this.adapter = null;
      this.activeProvider = null;
      this.transport.sendJson({
        type: 'session.stopped',
        reason: evt.reason,
      });
    });

    this.adapter = nextAdapter;
    this.activeProvider = provider;

    try {
      await nextAdapter.connect(mergedConfig);
      if (this.destroyed || seq !== this.switchSeq) {
        await nextAdapter.disconnect();
      }
    } catch (err) {
      const wasCurrent = isCurrent();
      if (wasCurrent) {
        this.adapter = null;
        this.activeProvider = null;
      }
      await nextAdapter.disconnect().catch(() => {});
      if (wasCurrent) {
        this.transport.sendJson({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
          recoverable: true,
        });
        this.transport.sendJson({ type: 'agent.state', state: 'idle' });
      }
    }
  }

  private async stopCurrentAdapter(): Promise<void> {
    const prev = this.adapter;
    this.adapter = null;
    this.activeProvider = null;
    if (prev) {
      try {
        await prev.disconnect();
      } catch {
        // ignore disconnect errors during teardown
      }
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.switchSeq += 1;
    await this.stopCurrentAdapter();
  }
}
