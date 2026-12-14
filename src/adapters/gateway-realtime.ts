import {
  LlmKeyExchanger,
  sharedLlmKeyExchanger,
} from '../auth/llm-key-exchanger.js';
import { BaseRealtimeAdapter } from './base.js';
import { OpenAIRealtimeAdapter, type OpenAIAdapterOptions } from './openai.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

export interface GatewayRealtimeAdapterOptions extends OpenAIAdapterOptions {
  keyExchanger?: LlmKeyExchanger;
}

/**
 * Standalone adapter that connects to an OpenAI-compatible Realtime gateway
 * using short-lived virtual keys exchanged via `POST /llm/key` (Devise flow).
 *
 * Completely isolated from the standard `openai`, `gemini`, `qwen`, `doubao`,
 * and `mock` adapters: it composes `LlmKeyExchanger` + `OpenAIRealtimeAdapter`
 * without altering any other provider's behavior.
 */
export class GatewayRealtimeAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities = {
    id: 'gateway-openai',
    displayName: '动态凭据网关 Realtime (POST /llm/key)',
    description:
      '独立模块：通过用户 JWT + ClientID 调 POST /llm/key 换取短期虚拟 Key 与网关地址，自动发现可用 realtime 模型',
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    supportsTextInput: true,
    supportsBargeIn: true,
    defaultModel: process.env.GATEWAY_REALTIME_MODEL || '',
    defaultVoice: process.env.GATEWAY_REALTIME_VOICE || 'marin',
    availableModels: ['', 'gpt-realtime', 'gpt-realtime-1.5', 'gpt-realtime-mini'],
    availableVoices: [
      'marin',
      'cedar',
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'sage',
      'shimmer',
      'verse',
    ],
    credentialFields: [
      {
        key: 'authServerUrl',
        label: 'Auth Server URL (留空读 .env GATEWAY_AUTH_SERVER_URL)',
        placeholder: 'https://your-auth-server.example.com',
      },
      {
        key: 'userToken',
        label: 'User JWT Token (留空读 .env GATEWAY_USER_TOKEN)',
        secret: true,
        placeholder: 'eyJ...',
      },
      {
        key: 'clientId',
        label: 'Client ID (留空读 .env GATEWAY_CLIENT_ID)',
        placeholder: 'device-client-id',
      },
      {
        key: 'proxyUrl',
        label: 'HTTP(S) Proxy URL (可选)',
        placeholder: 'http://127.0.0.1:7890',
      },
    ],
  };

  private readonly keyExchanger: LlmKeyExchanger;
  private readonly innerOptions: OpenAIAdapterOptions;
  private readonly fetchImpl: typeof fetch;

  private inner: OpenAIRealtimeAdapter | null = null;
  private connectSeq = 0;

  constructor(opts: GatewayRealtimeAdapterOptions = {}) {
    super();
    this.keyExchanger = opts.keyExchanger ?? sharedLlmKeyExchanger;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.innerOptions = {
      modelResolver: opts.modelResolver,
      fetchImpl: opts.fetchImpl,
    };
  }

  async connect(config: AdapterSessionConfig): Promise<void> {
    const seq = ++this.connectSeq;
    this.sessionConfig = { ...config };

    const clientSuppliedAuthServer = Boolean(config.credentials?.authServerUrl?.trim());
    const allowEnvSecrets = !clientSuppliedAuthServer;

    const authServerUrl = (
      config.credentials?.authServerUrl?.trim() ||
      process.env.GATEWAY_AUTH_SERVER_URL?.trim() ||
      ''
    ).replace(/\/+$/, '');
    const exchangePath = (
      config.credentials?.exchangePath?.trim() ||
      process.env.GATEWAY_AUTH_KEY_PATH?.trim() ||
      '/llm/key'
    ).trim();
    const userToken = this.resolveCredential(
      config,
      'userToken',
      'GATEWAY_USER_TOKEN',
      allowEnvSecrets,
    );
    const clientId = this.resolveCredential(
      config,
      'clientId',
      'GATEWAY_CLIENT_ID',
      allowEnvSecrets,
    );

    if (!authServerUrl) {
      throw new Error(
        '缺少 Auth Server URL，请在 .env 中配置 GATEWAY_AUTH_SERVER_URL 或在页面设置中填写。',
      );
    }
    if (!userToken || !clientId) {
      throw new Error(
        allowEnvSecrets
          ? '缺少 GATEWAY_USER_TOKEN 或 GATEWAY_CLIENT_ID，请在 .env 或页面设置中填写。'
          : '使用自定义 Auth Server URL 时必须同时提供客户端 userToken 与 clientId（禁止将服务端 .env 凭据发送到自定义地址）。',
      );
    }

    this.setState('connecting');

    const exchangeReq = {
      authServerUrl,
      exchangePath,
      userToken,
      clientId,
      fetchImpl: this.fetchImpl,
    };

    const grant = await this.keyExchanger.getGrant(exchangeReq);
    if (seq !== this.connectSeq) {
      return;
    }

    const inner = new OpenAIRealtimeAdapter(this.innerOptions);
    this.inner = inner;

    const isCurrent = () => seq === this.connectSeq && this.inner === inner;

    inner.on('ready', (info) => {
      if (!isCurrent()) return;
      this.connected = true;
      this.emit('ready', {
        provider: 'gateway-openai',
        model: info.model,
        voice: info.voice,
      });
    });

    inner.on('audio', (evt) => {
      if (isCurrent()) this.emit('audio', evt);
    });

    inner.on('transcript', (evt) => {
      if (isCurrent()) this.emit('transcript', evt);
    });

    inner.on('interrupted', (evt) => {
      if (isCurrent()) this.emit('interrupted', evt);
    });

    inner.on('state', (evt) => {
      if (isCurrent()) this.setState(evt.state);
    });

    inner.on('error', (evt) => {
      if (!isCurrent()) return;
      if (/401|unauthorized|invalid_api_key/i.test(`${evt.code ?? ''} ${evt.message}`)) {
        this.keyExchanger.invalidate(exchangeReq);
      }
      this.emit('error', evt);
    });

    inner.on('closed', (evt) => {
      if (!isCurrent()) return;
      this.connected = false;
      this.inner = null;
      this.setState('idle');
      this.emit('closed', evt);
    });

    try {
      await inner.connect({
        model: config.model ?? this.capabilities.defaultModel,
        voice: config.voice || this.capabilities.defaultVoice,
        systemPrompt: config.systemPrompt,
        credentials: {
          apiKey: grant.key,
          baseUrl: grant.openaiBaseUrl,
          ...(config.credentials?.proxyUrl ? { proxyUrl: config.credentials.proxyUrl } : {}),
        },
      });
      if (seq !== this.connectSeq) {
        await inner.disconnect();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|unauthorized|invalid_api_key/i.test(msg)) {
        this.keyExchanger.invalidate(exchangeReq);
      }
      await inner.disconnect().catch(() => {});
      if (isCurrent()) {
        this.inner = null;
        this.connected = false;
        this.setState('idle');
      }
      throw err;
    }
  }

  sendAudio(pcm16: Buffer): void {
    this.inner?.sendAudio(pcm16);
  }

  sendText(text: string): void {
    this.inner?.sendText(text);
  }

  interrupt(): void {
    this.inner?.interrupt();
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
    this.inner?.updateConfig(patch);
  }

  async disconnect(): Promise<void> {
    this.connectSeq += 1;
    this.connected = false;
    const prev = this.inner;
    this.inner = null;
    if (prev) {
      await prev.disconnect().catch(() => {});
    }
    this.setState('idle');
  }
}
