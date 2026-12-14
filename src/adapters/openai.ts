import WebSocket from 'ws';
import { resolveWsProxyAgent } from '../net/proxy.js';
import { BaseRealtimeAdapter } from './base.js';
import {
  RealtimeModelResolver,
  sharedOpenAIModelResolver,
} from './openai-models.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

const AUDIO_DELTA_EVENTS = new Set(['response.output_audio.delta', 'response.audio.delta']);
const AUDIO_DONE_EVENTS = new Set(['response.output_audio.done', 'response.audio.done']);
const TRANSCRIPT_DELTA_EVENTS = new Set([
  'response.output_audio_transcript.delta',
  'response.audio_transcript.delta',
]);
const TRANSCRIPT_DONE_EVENTS = new Set([
  'response.output_audio_transcript.done',
  'response.audio_transcript.done',
]);

interface ActiveOutputItem {
  itemId: string;
  contentIndex: number;
  sentSamples: number;
  startedAt: number;
}

export interface OpenAIAdapterOptions {
  modelResolver?: RealtimeModelResolver;
  fetchImpl?: typeof fetch;
}

/**
 * OpenAI Realtime API adapter (supports both direct OpenAI endpoints and
 * LiteLLM / OpenAI-compatible Realtime gateways, following Devise patterns):
 *
 * - Derives WS URL automatically from `OPENAI_BASE_URL` (e.g. `https://.../v1` -> `wss://.../v1/realtime`)
 *   or uses explicit `OPENAI_REALTIME_URL`.
 * - Optional dynamic realtime model discovery via `GET <baseUrl>/model/info`
 *   with `noteConnected` / `markUnavailable` health tracking.
 * - Supports outbound HTTP(S) proxy (`OPENAI_PROXY_URL` / `HTTPS_PROXY` / `HTTP_PROXY`).
 * - Supports both GA (`response.output_audio.*`) and beta (`response.audio.*`) events.
 * - Clean full-duplex barge-in: tracks cancelled responses/items to drop late deltas,
 *   sends `response.cancel` + `conversation.item.truncate`, and distinguishes voice
 *   barge-in (preserves `input_audio_buffer`) from manual interrupt (`input_audio_buffer.clear`).
 * - Preserves readable upstream `error` messages when gateways close with code 1005.
 */
export class OpenAIRealtimeAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities = {
    id: 'openai',
    displayName: 'OpenAI Realtime (直连 / 兼容网关)',
    description:
      'OpenAI 原生端到端实时语音（支持官方直连及 LiteLLM 兼容网关、semantic_vad、精准打断截断）',
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    supportsTextInput: true,
    supportsBargeIn: true,
    defaultModel: process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime',
    defaultVoice: process.env.OPENAI_REALTIME_VOICE || 'marin',
    availableModels: [
      'gpt-realtime',
      'gpt-realtime-1.5',
      'gpt-4o-realtime-preview',
      'gpt-4o-mini-realtime-preview',
    ],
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
        key: 'apiKey',
        label: 'OpenAI / Gateway API Key',
        secret: true,
        placeholder: '留空则读取 .env 的 OPENAI_API_KEY',
        required: true,
      },
      {
        key: 'baseUrl',
        label: 'OpenAI Base URL (可选，兼容网关如 https://.../v1)',
        placeholder: 'https://api.openai.com/v1',
      },
      {
        key: 'endpoint',
        label: 'Custom WS Endpoint (可选，优先于 Base URL)',
        placeholder: 'wss://api.openai.com/v1/realtime',
      },
      {
        key: 'proxyUrl',
        label: 'HTTP(S) Proxy URL (可选)',
        placeholder: 'http://127.0.0.1:7890',
      },
    ],
  };

  private readonly modelResolver: RealtimeModelResolver;
  private readonly fetchImpl: typeof fetch;

  private ws: WebSocket | null = null;
  private resolvedModel = '';
  private resolvedBaseHttpUrl = '';
  private resolvedApiKey = '';
  private useGaSchema = false;
  private connectSeq = 0;
  private currentResponseId: string | null = null;
  private responseInFlight = false;
  private activeOutputItems = new Map<string, ActiveOutputItem>();
  private cancelledResponses = new Set<string>();
  private cancelledItems = new Set<string>();
  private dropAudioUntilResponse = false;
  private lastUpstreamError = '';

  constructor(opts: OpenAIAdapterOptions = {}) {
    super();
    this.modelResolver = opts.modelResolver ?? sharedOpenAIModelResolver;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private resolveBaseHttpUrl(config: AdapterSessionConfig): string {
    const raw =
      config.credentials?.baseUrl?.trim() ||
      process.env.OPENAI_BASE_URL?.trim() ||
      'https://api.openai.com/v1';
    return raw.replace(/\/+$/, '');
  }

  private resolveRealtimeWsBase(config: AdapterSessionConfig): string {
    const explicitClientWs = config.endpoint?.trim() || config.credentials?.endpoint?.trim() || '';
    if (explicitClientWs) {
      return explicitClientWs.replace(/\/+$/, '');
    }
    if (config.credentials?.baseUrl?.trim()) {
      const httpBase = config.credentials.baseUrl.trim().replace(/\/+$/, '');
      return `${httpBase.replace(/^http/, 'ws')}/realtime`;
    }
    const envWs = process.env.OPENAI_REALTIME_URL?.trim() || '';
    if (envWs) {
      return envWs.replace(/\/+$/, '');
    }
    const httpBase = this.resolveBaseHttpUrl(config);
    return `${httpBase.replace(/^http/, 'ws')}/realtime`;
  }

  private shouldUseModelDiscovery(config: AdapterSessionConfig, baseHttpUrl: string): boolean {
    const flag = (process.env.OPENAI_MODEL_DISCOVERY ?? '').trim().toLowerCase();
    if (flag === 'true' || flag === '1') return true;
    if (flag === 'false' || flag === '0') return false;
    // Auto-enable discovery when pointing at a non-default OpenAI-compatible gateway (e.g. LiteLLM)
    const isCustomGateway = !baseHttpUrl.startsWith('https://api.openai.com');
    const explicitEndpoint = Boolean(
      config.endpoint?.trim() || config.credentials?.endpoint?.trim(),
    );
    return isCustomGateway && !explicitEndpoint;
  }

  private shouldUseGaSchema(wsBase: string, model: string): boolean {
    const mode = (process.env.OPENAI_SESSION_SCHEMA ?? 'auto').trim().toLowerCase();
    if (mode === 'ga') return true;
    if (mode === 'beta') return false;
    // Official api.openai.com non-preview models (e.g. gpt-realtime) use GA schema;
    // preview models and LiteLLM-style gateways use flat beta schema.
    return wsBase.startsWith('wss://api.openai.com') && !/preview/i.test(model);
  }

  async connect(config: AdapterSessionConfig): Promise<void> {
    const seq = ++this.connectSeq;
    this.sessionConfig = { ...config };
    this.resetTurnState();

    const allowEnvKey = !this.hasCustomClientEndpoint(config);
    const apiKey = this.resolveCredential(config, 'apiKey', 'OPENAI_API_KEY', allowEnvKey);
    if (!apiKey) {
      throw new Error(
        allowEnvKey
          ? '缺少 OpenAI API Key，请在 .env 中配置 OPENAI_API_KEY 或在页面设置中填写。'
          : '使用自定义 OpenAI Base URL / Endpoint 时必须同时提供客户端 API Key（禁止将服务端 .env 密钥发送到自定义地址）。',
      );
    }

    const baseHttpUrl = this.resolveBaseHttpUrl(config);
    const wsBase = this.resolveRealtimeWsBase(config);
    const voice = config.voice || this.capabilities.defaultVoice;
    let model = (config.model || this.capabilities.defaultModel).trim();

    if (this.shouldUseModelDiscovery(config, baseHttpUrl)) {
      const picked = await this.modelResolver.resolve({
        preferred: model,
        baseUrl: baseHttpUrl,
        apiKey,
        fetchImpl: this.fetchImpl,
      });
      if (seq !== this.connectSeq) {
        return;
      }
      if (!picked) {
        throw new Error(
          `网关 (${baseHttpUrl}) 暂无可用的 realtime 模型，或所选模型 "${model}" 已被暂时屏蔽。`,
        );
      }
      model = picked.model;
    }

    this.resolvedModel = model;
    this.resolvedBaseHttpUrl = baseHttpUrl;
    this.resolvedApiKey = apiKey;
    this.useGaSchema = this.shouldUseGaSchema(wsBase, model);

    const url = `${wsBase}${wsBase.includes('?') ? '&' : '?'}model=${encodeURIComponent(model)}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
    };

    const betaFlag = (process.env.OPENAI_REALTIME_BETA_HEADER ?? '').trim().toLowerCase();
    const isLegacyPreviewOnOfficial =
      wsBase.startsWith('wss://api.openai.com') && /preview/i.test(model);
    if (
      betaFlag === 'true' ||
      betaFlag === '1' ||
      (betaFlag !== 'false' && !this.useGaSchema && isLegacyPreviewOnOfficial)
    ) {
      headers['OpenAI-Beta'] = 'realtime=v1';
    }

    const agent = resolveWsProxyAgent(config.credentials?.proxyUrl);

    this.setState('connecting');

    await new Promise<void>((resolve, reject) => {
      if (seq !== this.connectSeq) {
        resolve();
        return;
      }

      const ws = new WebSocket(url, {
        headers,
        ...(agent ? { agent } : {}),
      });
      this.ws = ws;

      let settled = false;

      ws.once('open', () => {
        if (seq !== this.connectSeq) {
          ws.close();
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        this.connected = true;
        this.sendSessionUpdate({ model, voice, systemPrompt: config.systemPrompt });
        this.setState('listening');
        this.emit('ready', { provider: 'openai', model, voice });
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('message', (raw, isBinary) => {
        if (!isBinary) {
          this.handleServerMessage(raw.toString('utf8'));
        }
      });

      ws.on('error', (err) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!settled) {
          settled = true;
          reject(new Error(`OpenAI Realtime 连接失败: ${message}`));
        } else {
          this.emit('error', { message: `OpenAI WS 错误: ${message}`, recoverable: false });
        }
      });

      ws.on('close', (code, reason) => {
        const closeReason = reason.toString('utf8') || `code=${code}`;
        const finalReason = this.lastUpstreamError || closeReason;
        this.connected = false;
        this.resetTurnState();
        this.setState('idle');
        if (!settled) {
          settled = true;
          reject(new Error(`OpenAI Realtime 连接已关闭 (${finalReason})`));
        } else {
          this.emit('closed', { reason: finalReason });
        }
      });
    });
  }

  private sendSessionUpdate(config: Partial<AdapterSessionConfig>): void {
    const voice = config.voice || this.sessionConfig.voice || this.capabilities.defaultVoice;
    const instructions = config.systemPrompt ?? this.sessionConfig.systemPrompt ?? '';
    const vadType = (process.env.OPENAI_VAD_TYPE || 'semantic_vad').trim();
    const noiseReduction = (process.env.OPENAI_NOISE_REDUCTION ?? 'near_field').trim();

    const turnDetection =
      vadType === 'server_vad'
        ? {
            type: 'server_vad',
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 500,
            create_response: true,
            interrupt_response: true,
          }
        : {
            type: 'semantic_vad',
            eagerness: 'auto',
            create_response: true,
            interrupt_response: true,
          };

    const rawTranscriptionModel = process.env.OPENAI_TRANSCRIPTION_MODEL;
    const transcriptionModel =
      rawTranscriptionModel === undefined
        ? 'whisper-1'
        : ['none', 'off', 'false'].includes(rawTranscriptionModel.trim().toLowerCase())
          ? ''
          : rawTranscriptionModel.trim() || 'whisper-1';

    const rawTranscriptionLang = process.env.OPENAI_TRANSCRIPTION_LANGUAGE;
    const transcriptionLanguage =
      rawTranscriptionLang === undefined
        ? 'zh'
        : ['auto', 'none', 'off', ''].includes(rawTranscriptionLang.trim().toLowerCase())
          ? ''
          : rawTranscriptionLang.trim();

    const transcriptionConfig = transcriptionModel
      ? {
          model: transcriptionModel,
          ...(transcriptionLanguage ? { language: transcriptionLanguage } : {}),
        }
      : undefined;

    const session: Record<string, unknown> = this.useGaSchema
      ? {
          type: 'realtime',
          instructions,
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: this.capabilities.inputSampleRate },
              turn_detection: turnDetection,
              ...(noiseReduction ? { noise_reduction: { type: noiseReduction } } : {}),
              ...(transcriptionConfig ? { transcription: transcriptionConfig } : {}),
            },
            output: {
              format: { type: 'audio/pcm', rate: this.capabilities.outputSampleRate },
              voice,
            },
          },
        }
      : {
          modalities: ['audio', 'text'],
          instructions,
          voice,
          input_audio_format: 'pcm16',
          output_audio_format: 'pcm16',
          turn_detection: turnDetection,
          ...(noiseReduction
            ? { audio: { input: { noise_reduction: { type: noiseReduction } } } }
            : {}),
          ...(transcriptionConfig
            ? { input_audio_transcription: transcriptionConfig }
            : {}),
        };

    this.sendJson({
      type: 'session.update',
      session,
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
    if (!type) return;

    // Suppress late deltas/transcripts belonging to cancelled responses or items
    const responseObj = msg.response as { id?: string } | undefined;
    const responseId =
      (typeof msg.response_id === 'string' ? msg.response_id : undefined) ?? responseObj?.id;
    const itemId = typeof msg.item_id === 'string' ? msg.item_id : undefined;

    if (type !== 'response.done' && responseId && this.cancelledResponses.has(responseId)) {
      return;
    }
    if (itemId && this.cancelledItems.has(itemId)) {
      return;
    }
    if (
      this.dropAudioUntilResponse &&
      (AUDIO_DELTA_EVENTS.has(type) ||
        TRANSCRIPT_DELTA_EVENTS.has(type) ||
        TRANSCRIPT_DONE_EVENTS.has(type))
    ) {
      return;
    }

    if (AUDIO_DELTA_EVENTS.has(type)) {
      const delta = typeof msg.delta === 'string' ? msg.delta : '';
      if (delta) {
        const pcm = Buffer.from(delta, 'base64');
        if (itemId) {
          const contentIndex = typeof msg.content_index === 'number' ? msg.content_index : 0;
          const key = `${itemId}:${contentIndex}`;
          let item = this.activeOutputItems.get(key);
          if (!item) {
            item = {
              itemId,
              contentIndex,
              sentSamples: 0,
              startedAt: Date.now(),
            };
            this.activeOutputItems.set(key, item);
          }
          item.sentSamples += Math.floor(pcm.length / 2);
        }
        this.setState('speaking');
        this.emit('audio', {
          pcm16: pcm,
          sampleRate: this.capabilities.outputSampleRate,
        });
      }
      return;
    }

    if (TRANSCRIPT_DELTA_EVENTS.has(type)) {
      const delta = typeof msg.delta === 'string' ? msg.delta : '';
      if (delta) {
        this.emit('transcript', {
          role: 'assistant',
          text: delta,
          isFinal: false,
          itemId,
        });
      }
      return;
    }

    if (TRANSCRIPT_DONE_EVENTS.has(type)) {
      const transcript = typeof msg.transcript === 'string' ? msg.transcript : '';
      if (transcript) {
        this.emit('transcript', {
          role: 'assistant',
          text: transcript,
          isFinal: true,
          itemId,
        });
      }
      return;
    }

    if (AUDIO_DONE_EVENTS.has(type)) {
      return;
    }

    switch (type) {
      case 'session.created': {
        if (this.resolvedModel && this.resolvedBaseHttpUrl && this.resolvedApiKey) {
          this.modelResolver.noteConnected(
            this.resolvedBaseHttpUrl,
            this.resolvedApiKey,
            this.resolvedModel,
          );
        }
        break;
      }
      case 'input_audio_buffer.speech_started': {
        this.performInterrupt('user_speech');
        break;
      }
      case 'input_audio_buffer.speech_stopped': {
        this.setState('thinking');
        break;
      }
      case 'response.created': {
        this.currentResponseId = responseId ?? null;
        this.responseInFlight = true;
        this.dropAudioUntilResponse = false;
        this.activeOutputItems.clear();
        this.setState('thinking');
        break;
      }
      case 'conversation.item.input_audio_transcription.delta': {
        const delta = typeof msg.delta === 'string' ? msg.delta : '';
        if (delta) {
          this.emit('transcript', {
            role: 'user',
            text: delta,
            isFinal: false,
            itemId,
          });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
        if (transcript) {
          this.emit('transcript', {
            role: 'user',
            text: transcript,
            isFinal: true,
            itemId,
          });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const errObj = msg.error as { code?: string; message?: string } | undefined;
        console.warn(
          `[OpenAIRealtimeAdapter] input_audio_transcription failed: ${errObj?.code || ''} ${errObj?.message || ''}`.trim(),
        );
        break;
      }
      case 'response.done': {
        if (!responseId || !this.currentResponseId || responseId === this.currentResponseId) {
          this.responseInFlight = false;
          this.currentResponseId = null;
          // Retain activeOutputItems until next response.created or interrupt so
          // mid-playback interruptions after generation completes can still truncate context.
          this.setState('listening');
        }
        break;
      }
      case 'error': {
        const errObj = msg.error as { code?: string; type?: string; message?: string } | undefined;
        const code = errObj?.code || '';
        // Ignore benign race errors when cancelling an already-finished response
        // or truncating an item whose audio ended before the truncate frame arrived.
        if (
          code === 'response_cancel_not_active' ||
          code === 'conversation_already_has_active_response' ||
          code === 'item_truncate_failed' ||
          (code === 'invalid_value' && /shorter than|truncate/i.test(errObj?.message || ''))
        ) {
          console.warn(`[OpenAIRealtimeAdapter] ignored benign race error: ${code}`);
          break;
        }
        const detail = code || errObj?.type || 'upstream_error';
        const readable = errObj?.message
          ? `${detail}: ${String(errObj.message).slice(0, 200)}`
          : detail;
        this.lastUpstreamError = readable;

        if (
          this.resolvedModel &&
          this.resolvedBaseHttpUrl &&
          this.resolvedApiKey &&
          RealtimeModelResolver.isModelUnavailableError(errObj)
        ) {
          this.modelResolver.markUnavailable(
            this.resolvedBaseHttpUrl,
            this.resolvedApiKey,
            this.resolvedModel,
          );
        }

        this.emit('error', {
          code: errObj?.code,
          message: readable,
          recoverable: true,
        });
        break;
      }
      default:
        break;
    }
  }

  private performInterrupt(reason: 'user_speech' | 'manual'): void {
    const items = [...this.activeOutputItems.values()];
    const shouldCancel =
      this.responseInFlight &&
      (!this.currentResponseId || !this.cancelledResponses.has(this.currentResponseId));

    if (this.currentResponseId) {
      this.rememberBounded(this.cancelledResponses, this.currentResponseId);
    }
    for (const item of items) {
      this.rememberBounded(this.cancelledItems, item.itemId);
    }

    this.dropAudioUntilResponse = true;

    // On user_speech, server VAD with interrupt_response:true already cancels the active response,
    // so only send explicit response.cancel on manual interrupt to avoid response_cancel_not_active races.
    if (reason === 'manual' && shouldCancel) {
      this.sendJson({ type: 'response.cancel' });
    }

    // Truncate partially played assistant audio items so server context matches what user heard
    const now = Date.now();
    for (const item of items) {
      const generatedMs = Math.floor(item.sentSamples / (this.capabilities.outputSampleRate / 1000));
      const elapsedMs = Math.max(0, now - item.startedAt);
      const audioEndMs = Math.min(generatedMs, elapsedMs);
      if (audioEndMs > 0 && audioEndMs < generatedMs) {
        this.sendJson({
          type: 'conversation.item.truncate',
          item_id: item.itemId,
          content_index: item.contentIndex,
          audio_end_ms: audioEndMs,
        });
      }
    }
    this.activeOutputItems.clear();

    // Only clear input audio buffer on manual interrupt; voice barge-in must preserve the user's speech
    if (reason === 'manual') {
      this.sendJson({ type: 'input_audio_buffer.clear' });
    }

    this.responseInFlight = false;
    this.currentResponseId = null;
    this.emit('interrupted', { reason });
    this.setState('listening');
  }

  private rememberBounded(set: Set<string>, id: string): void {
    set.add(id);
    if (set.size > 32) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private resetTurnState(): void {
    this.currentResponseId = null;
    this.responseInFlight = false;
    this.activeOutputItems.clear();
    this.cancelledResponses.clear();
    this.cancelledItems.clear();
    this.dropAudioUntilResponse = false;
    this.lastUpstreamError = '';
  }

  sendAudio(pcm16: Buffer): void {
    if (!this.connected || pcm16.length === 0) return;
    this.sendJson({
      type: 'input_audio_buffer.append',
      audio: pcm16.toString('base64'),
    });
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.connected || !trimmed) return;

    if (this.responseInFlight) {
      this.performInterrupt('manual');
    }

    this.emit('transcript', { role: 'user', text: trimmed, isFinal: true });
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: trimmed }],
      },
    });
    this.sendJson({ type: 'response.create' });
    this.setState('thinking');
  }

  interrupt(): void {
    if (!this.connected) return;
    this.performInterrupt('manual');
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
    if (this.connected) {
      this.sendSessionUpdate(patch);
    }
  }

  async disconnect(): Promise<void> {
    this.connectSeq += 1;
    this.connected = false;
    this.resetTurnState();
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
        setTimeout(resolve, 1000);
      });
    }
    this.setState('idle');
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
