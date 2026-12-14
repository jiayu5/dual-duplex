import WebSocket from 'ws';
import { BaseRealtimeAdapter } from './base.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

const DEFAULT_QWEN_REALTIME_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
const DEFAULT_QWEN_REALTIME_PATH = '/api-ws/v1/realtime';
const PUBLIC_DASHSCOPE_HOSTS = new Set([
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
]);
const DEFAULT_INIT_TIMEOUT_MS = 10_000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const AUDIO_DELTA_EVENTS = new Set(['response.audio.delta', 'response.output_audio.delta']);
const TRANSCRIPT_DELTA_EVENTS = new Set([
  'response.audio_transcript.delta',
  'response.output_audio_transcript.delta',
  'response.text.delta',
]);
const TRANSCRIPT_DONE_EVENTS = new Set([
  'response.audio_transcript.done',
  'response.output_audio_transcript.done',
  'response.text.done',
]);
const BENIGN_ERROR_CODES = new Set([
  'response_cancel_not_active',
  'conversation_already_has_active_response',
]);

export interface QwenAdapterOptions {
  initTimeoutMs?: number;
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function isPublicDashScopeHost(hostname: string): boolean {
  return PUBLIC_DASHSCOPE_HOSTS.has(hostname.toLowerCase());
}

function isQwen38Model(model: string): boolean {
  return /^qwen3\.8-/i.test(model.trim());
}

function isQwen3FamilyModel(model: string): boolean {
  return /^qwen3(\.\d+)?-/i.test(model.trim());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasConfiguredWorkspaceEndpoint(): boolean {
  const raw =
    process.env.QWEN_REALTIME_URL?.trim() || process.env.QWEN_API_HOST?.trim() || '';
  if (!raw) return false;
  try {
    const normalized = new URL(normalizeQwenRealtimeUrl(raw));
    return !isPublicDashScopeHost(normalized.hostname);
  } catch {
    return false;
  }
}

function defaultVoiceForModel(model: string): string {
  return isQwen38Model(model) ? 'Tina' : 'Cherry';
}

/**
 * Normalizes a Qwen / DashScope Realtime endpoint or bare API host (e.g. from
 * Alibaba Cloud Bailian / MaaS workspace CSV) into a valid WebSocket URL.
 *
 * Plaintext `ws://` / `http://` is permitted only for loopback hosts so API keys
 * are never sent unencrypted over the network.
 */
export function normalizeQwenRealtimeUrl(rawEndpoint?: string): string {
  const trimmed = rawEndpoint?.trim() ?? '';
  if (!trimmed) {
    return DEFAULT_QWEN_REALTIME_URL;
  }

  const withScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `wss://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('无效的 Qwen Realtime Endpoint 格式');
  }

  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error('非本地 Qwen Endpoint 必须使用 wss:// 或 https:// 加密连接');
    }
    parsed.protocol = 'ws:';
  } else if (parsed.protocol === 'ws:') {
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error('非本地 Qwen Endpoint 必须使用 wss:// 或 https:// 加密连接');
    }
  } else if (parsed.protocol !== 'wss:') {
    throw new Error(`不支持的 Qwen Endpoint 协议: ${parsed.protocol}`);
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (
    cleanPath === '' ||
    cleanPath === '/api/v1' ||
    cleanPath === '/compatible-mode/v1'
  ) {
    parsed.pathname = DEFAULT_QWEN_REALTIME_PATH;
  } else {
    parsed.pathname = cleanPath;
  }

  return parsed.toString();
}

export function resolveQwenConnectionTarget(
  rawEndpoint: string | undefined,
  requestedModel: string | undefined,
  fallbackModel: string,
): { url: string; model: string; hostname: string } {
  const parsed = new URL(normalizeQwenRealtimeUrl(rawEndpoint));
  const explicitModel = requestedModel?.trim() || '';
  const queryModel = parsed.searchParams.get('model')?.trim() || '';
  const effectiveModel = explicitModel || queryModel || fallbackModel;

  parsed.searchParams.set('model', effectiveModel);
  return {
    url: parsed.toString(),
    model: effectiveModel,
    hostname: parsed.hostname.toLowerCase(),
  };
}

export class QwenOmniRealtimeAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities;

  private readonly initTimeoutMs: number;
  private ws: WebSocket | null = null;
  private connectionGen = 0;
  private eventSeq = 0;
  private activeModel = '';
  private activeVoice = '';
  private redactedHostPattern: RegExp | null = null;
  private activeResponseId: string | null = null;
  private pendingTextResponses = 0;
  private cancelledPendingTextResponses = 0;
  private sentUserTextItemSeq = 0;
  private ackedUserTextItemSeq = 0;
  private vadCancelClearAtTextItemSeq: number | null = null;
  private deferredResponseCreate = false;
  private awaitingVadResponse = false;
  private cancelPendingVadResponse = false;
  private readonly cancellingResponseIds = new Set<string>();
  private readonly cancelledResponses = new Set<string>();
  private dropAudioUntilResponse = false;
  private lastUpstreamError = '';
  private sessionInitialized = false;
  private pendingConnectCancel: ((reason: Error) => void) | null = null;
  private onSessionCreatedHook: (() => void) | null = null;
  private onSessionUpdatedHook: (() => void) | null = null;
  private onInitErrorHook: ((err: Error) => void) | null = null;

  constructor(options: QwenAdapterOptions = {}) {
    super();
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const workspaceConfigured = hasConfiguredWorkspaceEndpoint();
    const defaultModel =
      process.env.QWEN_REALTIME_MODEL?.trim() ||
      (workspaceConfigured ? 'qwen3.8-omni-flash-realtime' : 'qwen3-omni-flash-realtime');
    const defaultVoice =
      process.env.QWEN_REALTIME_VOICE?.trim() || defaultVoiceForModel(defaultModel);

    this.capabilities = {
      id: 'qwen',
      displayName: 'Qwen-Omni Realtime (阿里云百炼)',
      description: '阿里云通义千问端到端实时多模态语音大模型，支持 Qwen3.8-Omni 全双工低延迟对话',
      inputSampleRate: 16000,
      outputSampleRate: 24000,
      supportsTextInput: true,
      supportsBargeIn: true,
      defaultModel,
      defaultVoice,
      availableModels: [
        'qwen3.8-omni-flash-realtime',
        'qwen3-omni-flash-realtime',
        'qwen-omni-turbo-realtime',
        'qwen2.5-omni-7b',
      ],
      availableVoices: ['Tina', 'Cherry', 'Chelsie', 'Serena', 'Ethan'],
      credentialFields: [
        {
          key: 'apiKey',
          label: 'DashScope API Key',
          secret: true,
          placeholder: '留空则读取 .env 的 DASHSCOPE_API_KEY',
          required: true,
        },
        {
          key: 'endpoint',
          label: 'Custom WS Endpoint / API Host (可选)',
          placeholder: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        },
      ],
    };
  }

  async connect(config: AdapterSessionConfig): Promise<void> {
    const gen = ++this.connectionGen;
    await this.teardownActiveConnection(new Error('Qwen-Omni Realtime 连接已被新会话取代'));
    if (gen !== this.connectionGen) {
      throw new Error('Qwen-Omni Realtime 连接已取消');
    }

    this.sessionConfig = { ...config };
    this.resetTurnState();

    const allowEnvKey = !this.hasCustomClientEndpoint(config);
    const apiKey = this.resolveCredential(config, 'apiKey', 'DASHSCOPE_API_KEY', allowEnvKey);
    if (!apiKey) {
      throw new Error(
        allowEnvKey
          ? '缺少阿里云百炼 DASHSCOPE_API_KEY，请在 .env 中配置或在页面设置中填写。'
          : '使用自定义 Qwen Endpoint 时必须同时提供客户端 API Key（禁止将服务端 .env 密钥发送到自定义地址）。',
      );
    }

    const rawEndpoint =
      config.endpoint?.trim() ||
      config.credentials?.endpoint?.trim() ||
      process.env.QWEN_REALTIME_URL?.trim() ||
      process.env.QWEN_API_HOST?.trim() ||
      DEFAULT_QWEN_REALTIME_URL;

    const target = resolveQwenConnectionTarget(
      rawEndpoint,
      config.model,
      this.capabilities.defaultModel,
    );

    if (isQwen38Model(target.model) && isPublicDashScopeHost(target.hostname)) {
      throw new Error(
        `模型 ${target.model} 需要配置阿里云百炼专属工作空间 Endpoint（如 wss://ws-<workspace>.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime），无法直连公共域名 ${target.hostname}。`,
      );
    }

    const voice =
      config.voice?.trim() ||
      process.env.QWEN_REALTIME_VOICE?.trim() ||
      defaultVoiceForModel(target.model);

    this.activeModel = target.model;
    this.activeVoice = voice;
    this.redactedHostPattern =
      allowEnvKey && !isPublicDashScopeHost(target.hostname)
        ? new RegExp(escapeRegExp(target.hostname), 'gi')
        : null;
    this.setState('connecting');

    await new Promise<void>((resolve, reject) => {
      if (gen !== this.connectionGen) {
        reject(new Error('Qwen-Omni Realtime 连接已取消'));
        return;
      }

      const ws = new WebSocket(target.url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      });
      this.ws = ws;

      let settled = false;
      let updateSent = false;

      const clearHandshakeHooks = () => {
        clearTimeout(initTimer);
        if (this.pendingConnectCancel === cancelHook) {
          this.pendingConnectCancel = null;
        }
        this.onSessionCreatedHook = null;
        this.onSessionUpdatedHook = null;
        this.onInitErrorHook = null;
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearHandshakeHooks();
        resolve();
      };

      const finishReject = (err: Error, closeSocket = true) => {
        if (settled) return;
        settled = true;
        clearHandshakeHooks();
        if (this.ws === ws) {
          this.connected = false;
          this.ws = null;
          this.activeResponseId = null;
          if (gen === this.connectionGen) {
            this.setState('idle');
          }
        }
        if (
          closeSocket &&
          (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
        ) {
          try {
            ws.close();
          } catch {
            // ignore close error during failed connect teardown
          }
        }
        reject(err);
      };

      const initTimer = setTimeout(() => {
        finishReject(
          new Error(
            `Qwen-Omni Realtime 会话初始化超时（等待 session.updated 超过 ${this.initTimeoutMs}ms）`,
          ),
        );
      }, this.initTimeoutMs);

      const cancelHook = (reason: Error) => {
        finishReject(reason, true);
      };
      this.pendingConnectCancel = cancelHook;

      this.onSessionCreatedHook = () => {
        if (settled || this.ws !== ws || gen !== this.connectionGen || updateSent) return;
        updateSent = true;
        this.sendSessionUpdate({
          voice,
          systemPrompt: config.systemPrompt,
        });
      };

      this.onSessionUpdatedHook = () => {
        if (settled || this.ws !== ws || gen !== this.connectionGen || !updateSent) return;
        this.sessionInitialized = true;
        this.connected = true;
        this.lastUpstreamError = '';
        this.setState('listening');
        this.emit('ready', { provider: 'qwen', model: target.model, voice });
        finishResolve();
      };

      this.onInitErrorHook = (err: Error) => {
        finishReject(
          new Error(`Qwen-Omni Realtime 会话初始化失败: ${this.sanitizeText(err.message)}`),
        );
      };

      ws.on('message', (raw) => {
        if (this.ws !== ws || gen !== this.connectionGen) return;
        this.handleServerMessage(raw.toString('utf8'));
      });

      ws.on('error', (err) => {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const sanitized = this.sanitizeText(rawMessage);
        if (!settled) {
          finishReject(new Error(`Qwen-Omni Realtime 连接失败: ${sanitized}`), false);
        } else if (this.ws === ws && gen === this.connectionGen) {
          this.emit('error', { message: `Qwen WS 错误: ${sanitized}`, recoverable: false });
        }
      });

      ws.on('close', (code, reason) => {
        const rawReason = this.sanitizeText(reason.toString('utf8').trim());
        let reasonText = `code=${code}`;
        if (rawReason) {
          reasonText = `code=${code} (${rawReason})`;
        } else if (this.lastUpstreamError) {
          reasonText = `code=${code}: ${this.sanitizeText(this.lastUpstreamError)}`;
        }

        if (!settled) {
          finishReject(new Error(`Qwen-Omni Realtime 连接已关闭 (${reasonText})`), false);
          return;
        }
        if (this.ws !== ws || gen !== this.connectionGen) return;

        this.connected = false;
        this.ws = null;
        this.resetTurnState();
        this.setState('idle');
        this.emit('closed', { reason: reasonText });
      });
    });
  }

  private resetTurnState(): void {
    this.activeResponseId = null;
    this.pendingTextResponses = 0;
    this.cancelledPendingTextResponses = 0;
    this.sentUserTextItemSeq = 0;
    this.ackedUserTextItemSeq = 0;
    this.vadCancelClearAtTextItemSeq = null;
    this.deferredResponseCreate = false;
    this.awaitingVadResponse = false;
    this.cancelPendingVadResponse = false;
    this.cancellingResponseIds.clear();
    this.cancelledResponses.clear();
    this.dropAudioUntilResponse = false;
    this.lastUpstreamError = '';
    this.sessionInitialized = false;
  }

  private sanitizeText(message: string): string {
    if (!this.redactedHostPattern || !message) return message;
    return message.replace(this.redactedHostPattern, '<configured-qwen-host>');
  }

  private nextEventId(prefix: string): string {
    this.eventSeq += 1;
    return `${prefix}_${Date.now()}_${this.eventSeq}`;
  }

  private markResponseCancelled(responseId: string | null): void {
    if (!responseId) return;
    this.cancelledResponses.add(responseId);
    if (this.cancelledResponses.size > 64) {
      const oldest = this.cancelledResponses.values().next().value;
      if (oldest) this.cancelledResponses.delete(oldest);
    }
  }

  private isCancelledResponse(responseId: unknown): boolean {
    return (
      typeof responseId === 'string' &&
      responseId.length > 0 &&
      this.cancelledResponses.has(responseId)
    );
  }

  private canDispatchResponseCreateNow(): boolean {
    return (
      !this.activeResponseId &&
      this.pendingTextResponses === 0 &&
      this.cancellingResponseIds.size === 0 &&
      this.cancelledPendingTextResponses === 0
    );
  }

  private flushDeferredResponseCreate(): void {
    if (!this.connected || !this.deferredResponseCreate) return;
    if (!this.canDispatchResponseCreateNow()) return;

    this.deferredResponseCreate = false;
    this.pendingTextResponses += 1;
    this.sendJson({ event_id: this.nextEventId('resp'), type: 'response.create' });
    this.setState('thinking');
  }

  private sendSessionUpdate(config: Partial<AdapterSessionConfig>): void {
    // Always derive audio format schema from the model bound to the live WS connection.
    const model = this.activeModel || this.capabilities.defaultModel;
    const voice = config.voice?.trim() || this.activeVoice || this.capabilities.defaultVoice;
    this.activeVoice = voice;
    const instructions = config.systemPrompt ?? this.sessionConfig.systemPrompt ?? '';
    const isQwen3 = isQwen3FamilyModel(model);

    const sessionPayload: Record<string, unknown> = {
      modalities: ['text', 'audio'],
      voice,
      instructions,
      input_audio_format: isQwen3 ? 'pcm' : 'pcm16',
      output_audio_format: isQwen3 ? 'pcm' : 'pcm24',
      turn_detection: {
        type: 'server_vad',
        threshold: 0.5,
        prefix_padding_ms: 300,
        silence_duration_ms: 600,
        create_response: true,
        interrupt_response: true,
      },
    };

    if (!isQwen3) {
      sessionPayload.smooth_output = true;
    }

    this.sendJson({
      event_id: this.nextEventId('evt'),
      type: 'session.update',
      session: sessionPayload,
    });
  }

  private handleServerMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;

    const type = String(msg.type ?? '');

    if (AUDIO_DELTA_EVENTS.has(type)) {
      if (this.dropAudioUntilResponse || this.isCancelledResponse(msg.response_id)) return;
      const delta = typeof msg.delta === 'string' ? msg.delta : '';
      if (delta) {
        this.setState('speaking');
        this.emit('audio', {
          pcm16: Buffer.from(delta, 'base64'),
          sampleRate: this.capabilities.outputSampleRate,
        });
      }
      return;
    }

    if (TRANSCRIPT_DELTA_EVENTS.has(type)) {
      if (this.dropAudioUntilResponse || this.isCancelledResponse(msg.response_id)) return;
      const delta = typeof msg.delta === 'string' ? msg.delta : '';
      if (delta) {
        this.emit('transcript', {
          role: 'assistant',
          text: delta,
          isFinal: false,
          itemId: typeof msg.item_id === 'string' ? msg.item_id : undefined,
        });
      }
      return;
    }

    if (TRANSCRIPT_DONE_EVENTS.has(type)) {
      if (this.dropAudioUntilResponse || this.isCancelledResponse(msg.response_id)) return;
      const text =
        typeof msg.transcript === 'string'
          ? msg.transcript
          : typeof msg.text === 'string'
            ? msg.text
            : '';
      if (text) {
        this.emit('transcript', {
          role: 'assistant',
          text,
          isFinal: true,
          itemId: typeof msg.item_id === 'string' ? msg.item_id : undefined,
        });
      }
      return;
    }

    switch (type) {
      case 'session.created': {
        this.onSessionCreatedHook?.();
        break;
      }
      case 'session.updated': {
        this.lastUpstreamError = '';
        this.onSessionUpdatedHook?.();
        break;
      }
      case 'conversation.item.created': {
        // Track user input_text acknowledgements in FIFO order so an older item's
        // acknowledgement cannot clear a newer post-interrupt VAD cancellation guard.
        const item = msg.item as
          | { role?: string; content?: Array<{ type?: string }> }
          | undefined;
        if (
          item?.role === 'user' &&
          Array.isArray(item.content) &&
          item.content.some((part) => part?.type === 'input_text')
        ) {
          this.ackedUserTextItemSeq += 1;
          if (
            this.vadCancelClearAtTextItemSeq !== null &&
            this.ackedUserTextItemSeq >= this.vadCancelClearAtTextItemSeq
          ) {
            this.cancelPendingVadResponse = false;
            this.vadCancelClearAtTextItemSeq = null;
          }
        }
        break;
      }
      case 'input_audio_buffer.speech_started': {
        // Server VAD has `interrupt_response: true`, so upstream owns cancellation.
        // We mark any active turn cancelled locally and flush client playback immediately
        // without sending an unscoped `response.cancel` that could cancel the next turn.
        this.dropAudioUntilResponse = true;
        this.awaitingVadResponse = false;
        this.cancelPendingVadResponse = false;
        this.vadCancelClearAtTextItemSeq = null;
        if (this.activeResponseId) {
          this.markResponseCancelled(this.activeResponseId);
          this.activeResponseId = null;
        }
        this.emit('interrupted', { reason: 'user_speech' });
        this.setState('listening');
        break;
      }
      case 'input_audio_buffer.speech_stopped': {
        this.awaitingVadResponse = true;
        this.cancelPendingVadResponse = false;
        this.vadCancelClearAtTextItemSeq = null;
        this.setState('thinking');
        break;
      }
      case 'response.created': {
        const response = msg.response as { id?: string } | undefined;
        const responseId = typeof response?.id === 'string' ? response.id : null;

        if (this.cancelledPendingTextResponses > 0) {
          this.cancelledPendingTextResponses -= 1;
          this.markResponseCancelled(responseId);
          if (responseId) {
            this.cancellingResponseIds.add(responseId);
          }
          this.activeResponseId = null;
          this.dropAudioUntilResponse = true;
          this.sendJson({ event_id: this.nextEventId('cancel'), type: 'response.cancel' });
          break;
        }

        if (this.cancelPendingVadResponse) {
          this.cancelPendingVadResponse = false;
          this.vadCancelClearAtTextItemSeq = null;
          this.markResponseCancelled(responseId);
          if (responseId) {
            this.cancellingResponseIds.add(responseId);
          }
          this.activeResponseId = null;
          this.dropAudioUntilResponse = true;
          this.sendJson({ event_id: this.nextEventId('cancel'), type: 'response.cancel' });
          break;
        }

        if (this.pendingTextResponses > 0) {
          this.pendingTextResponses -= 1;
        }
        this.awaitingVadResponse = false;
        this.activeResponseId = responseId;
        this.dropAudioUntilResponse = false;
        this.lastUpstreamError = '';
        this.setState('thinking');
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
        if (transcript) {
          this.emit('transcript', {
            role: 'user',
            text: transcript,
            isFinal: true,
            itemId: typeof msg.item_id === 'string' ? msg.item_id : undefined,
          });
        }
        break;
      }
      case 'response.done': {
        const response = msg.response as
          | {
              id?: string;
              status?: string;
              status_details?: { error?: { code?: string; message?: string }; reason?: string };
            }
          | undefined;
        const responseId = typeof response?.id === 'string' ? response.id : null;
        if (responseId) {
          this.cancellingResponseIds.delete(responseId);
        }

        if (responseId && this.activeResponseId && responseId !== this.activeResponseId) {
          this.flushDeferredResponseCreate();
          break;
        }

        const wasLocallyCancelled = this.isCancelledResponse(responseId);
        if (response?.status === 'cancelled' && responseId) {
          this.markResponseCancelled(responseId);
        }

        if (!responseId || responseId === this.activeResponseId) {
          this.activeResponseId = null;
        }

        if (response?.status === 'completed') {
          this.lastUpstreamError = '';
        } else if (response?.status === 'failed') {
          const errCode = response.status_details?.error?.code;
          const errMsg =
            response.status_details?.error?.message ||
            response.status_details?.reason ||
            'Qwen-Omni 响应生成失败';
          this.emit('error', {
            code: errCode,
            message: this.sanitizeText(errCode ? `[${errCode}] ${errMsg}` : errMsg),
            recoverable: true,
          });
        }

        if (this.deferredResponseCreate && this.canDispatchResponseCreateNow()) {
          this.flushDeferredResponseCreate();
          break;
        }

        if (!wasLocallyCancelled) {
          this.setState('listening');
        }
        break;
      }
      case 'error': {
        const errObj = msg.error as { code?: string; message?: string } | undefined;
        const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
        const message = errObj?.message || 'Qwen-Omni Realtime 返回错误';
        const formatted = this.sanitizeText(code ? `[${code}] ${message}` : message);
        this.lastUpstreamError = formatted;

        if (!this.sessionInitialized && this.onInitErrorHook) {
          this.onInitErrorHook(new Error(formatted));
          break;
        }

        if (code === 'conversation_already_has_active_response') {
          if (this.cancelledPendingTextResponses > 0) {
            this.cancelledPendingTextResponses -= 1;
          } else if (this.pendingTextResponses > 0) {
            this.pendingTextResponses -= 1;
            this.deferredResponseCreate = true;
          }
          this.flushDeferredResponseCreate();
          break;
        }

        if (code && BENIGN_ERROR_CODES.has(code)) {
          break;
        }

        if (this.cancelledPendingTextResponses > 0) {
          this.cancelledPendingTextResponses -= 1;
        } else if (this.pendingTextResponses > 0) {
          this.pendingTextResponses -= 1;
        }

        this.emit('error', {
          code,
          message: formatted,
          recoverable: true,
        });
        break;
      }
      default:
        break;
    }
  }

  sendAudio(pcm16: Buffer): void {
    if (!this.connected || pcm16.length === 0) return;
    this.sendJson({
      event_id: this.nextEventId('aud'),
      type: 'input_audio_buffer.append',
      audio: pcm16.toString('base64'),
    });
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.connected || !trimmed) return;

    this.sentUserTextItemSeq += 1;
    if (this.cancelPendingVadResponse && this.vadCancelClearAtTextItemSeq === null) {
      this.vadCancelClearAtTextItemSeq = this.sentUserTextItemSeq;
    }

    this.emit('transcript', { role: 'user', text: trimmed, isFinal: true });
    this.sendJson({
      event_id: this.nextEventId('txt'),
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: trimmed }],
      },
    });

    if (this.canDispatchResponseCreateNow()) {
      this.pendingTextResponses += 1;
      this.sendJson({ event_id: this.nextEventId('resp'), type: 'response.create' });
    } else {
      this.deferredResponseCreate = true;
    }
    this.setState('thinking');
  }

  interrupt(): void {
    if (!this.connected) return;
    this.dropAudioUntilResponse = true;
    this.deferredResponseCreate = false;

    if (this.activeResponseId) {
      this.markResponseCancelled(this.activeResponseId);
      this.cancellingResponseIds.add(this.activeResponseId);
      this.sendJson({ event_id: this.nextEventId('cancel'), type: 'response.cancel' });
      this.activeResponseId = null;
    }

    if (this.pendingTextResponses > 0) {
      this.cancelledPendingTextResponses += this.pendingTextResponses;
      this.pendingTextResponses = 0;
    }

    if (this.awaitingVadResponse) {
      this.awaitingVadResponse = false;
      this.cancelPendingVadResponse = true;
      this.vadCancelClearAtTextItemSeq = null;
    }

    this.sendJson({ event_id: this.nextEventId('clear'), type: 'input_audio_buffer.clear' });
    this.emit('interrupted', { reason: 'manual' });
    this.setState('listening');
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    // Model cannot be changed mid-socket; preserve sessionConfig updates for voice/instructions.
    const { model: _ignoredModel, ...livePatch } = patch;
    this.sessionConfig = { ...this.sessionConfig, ...livePatch };
    if (this.connected) {
      this.sendSessionUpdate(livePatch);
    }
  }

  private async teardownActiveConnection(cancelReason: Error): Promise<void> {
    const ws = this.ws;
    const cancelConnect = this.pendingConnectCancel;

    this.connected = false;
    this.ws = null;
    this.pendingConnectCancel = null;
    this.resetTurnState();

    if (cancelConnect) {
      cancelConnect(cancelReason);
    }

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ws.close();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  async disconnect(): Promise<void> {
    const gen = ++this.connectionGen;
    await this.teardownActiveConnection(new Error('Qwen-Omni Realtime 连接已取消'));
    if (gen === this.connectionGen) {
      this.setState('idle');
    }
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
