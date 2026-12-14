import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { BaseRealtimeAdapter } from './base.js';
import {
  DOUBAO_EVENT,
  DOUBAO_MSG_TYPE,
  DOUBAO_SERIALIZATION,
  decodeDoubaoFrame,
  encodeDoubaoFrame,
} from './doubao-protocol.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

export class DoubaoRealtimeAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities = {
    id: 'doubao',
    displayName: '豆包实时语音大模型 (火山引擎)',
    description: '字节跳动原生端到端全双工实时语音大模型（二进制 WebSocket 协议）',
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    supportsTextInput: true,
    supportsBargeIn: true,
    defaultModel: process.env.DOUBAO_RESOURCE_ID || 'volc.speech.dialog',
    defaultVoice: process.env.DOUBAO_SPEAKER || 'zh_female_vv_jupiter_bigtts',
    availableModels: ['volc.speech.dialog'],
    availableVoices: [
      'zh_female_vv_jupiter_bigtts',
      'zh_male_yunzhou_jupiter_bigtts',
      'zh_female_xiaohe_jupiter_bigtts',
    ],
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Volcengine API Key (x-api-key，推荐)',
        secret: true,
        placeholder: '留空则读取 .env DOUBAO_API_KEY',
      },
      {
        key: 'appId',
        label: 'Volcengine App ID (旧版 AK 鉴权可选)',
        placeholder: '使用 API Key 时可留空',
      },
      {
        key: 'accessKey',
        label: 'Volcengine Access Key (旧版 AK 鉴权可选)',
        secret: true,
        placeholder: '使用 API Key 时可留空',
      },
      {
        key: 'appKey',
        label: 'Volcengine App Key (旧版 AK 鉴权可选)',
        secret: true,
        placeholder: '使用 API Key 时可留空',
      },
      {
        key: 'resourceId',
        label: 'Resource ID (默认 volc.speech.dialog)',
        placeholder: 'volc.speech.dialog',
      },
    ],
  };

  private ws: WebSocket | null = null;
  private sessionId = '';
  private suppressAudioUntilTtsEnd = false;
  private latestUserAsrText = '';

  async connect(config: AdapterSessionConfig): Promise<void> {
    this.sessionConfig = { ...config };
    this.suppressAudioUntilTtsEnd = false;
    this.latestUserAsrText = '';
    const allowEnvKey = !this.hasCustomClientEndpoint(config);
    const apiKey = this.resolveCredential(config, 'apiKey', 'DOUBAO_API_KEY', allowEnvKey);
    const appId = this.resolveCredential(config, 'appId', 'DOUBAO_APP_ID', allowEnvKey);
    const accessKey = this.resolveCredential(config, 'accessKey', 'DOUBAO_ACCESS_KEY', allowEnvKey);
    const appKey = this.resolveCredential(config, 'appKey', 'DOUBAO_APP_KEY', allowEnvKey);
    const resourceId =
      config.credentials?.resourceId?.trim() ||
      config.model ||
      process.env.DOUBAO_RESOURCE_ID ||
      'volc.speech.dialog';
    const speaker = config.voice || this.capabilities.defaultVoice;

    if (!apiKey && (!appId || !accessKey)) {
      throw new Error(
        allowEnvKey
          ? '缺少火山引擎 DOUBAO_API_KEY（或 DOUBAO_APP_ID + DOUBAO_ACCESS_KEY），请在 .env 或页面设置中填写。'
          : '使用自定义豆包 Endpoint 时必须同时提供客户端凭据（禁止将服务端 .env 密钥发送到自定义地址）。',
      );
    }

    const url =
      config.endpoint?.trim() ||
      process.env.DOUBAO_REALTIME_URL ||
      'wss://openspeech.bytedance.com/api/v3/realtime/dialogue';

    const headers: Record<string, string> = apiKey
      ? {
          'x-api-key': apiKey,
          'X-Api-Resource-Id': resourceId,
          'X-Api-Connect-Id': randomUUID(),
        }
      : {
          'X-Api-App-ID': appId,
          'X-Api-Access-Key': accessKey,
          ...(appKey ? { 'X-Api-App-Key': appKey } : {}),
          'X-Api-Resource-Id': resourceId,
          'X-Api-Connect-Id': randomUUID(),
        };

    this.sessionId = randomUUID();
    this.setState('connecting');

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      this.ws = ws;

      let settled = false;

      ws.once('open', () => {
        ws.send(
          encodeDoubaoFrame({
            messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
            eventId: DOUBAO_EVENT.START_CONNECTION,
            payload: {},
          }),
        );
      });

      ws.on('message', (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        let frame;
        try {
          frame = decodeDoubaoFrame(buf);
        } catch (err) {
          this.emit('error', {
            message: `豆包二进制帧解析失败: ${err instanceof Error ? err.message : String(err)}`,
            recoverable: true,
          });
          return;
        }

        if (frame.messageType === DOUBAO_MSG_TYPE.ERROR_RESPONSE) {
          const msg = frame.payload.toString('utf8') || `errorCode=${frame.errorCode}`;
          if (!settled) {
            settled = true;
            reject(new Error(`豆包服务返回错误: ${msg}`));
          } else {
            this.emit('error', { code: String(frame.errorCode), message: msg, recoverable: false });
          }
          return;
        }

        if (frame.eventId === DOUBAO_EVENT.CONNECTION_STARTED) {
          ws.send(
            encodeDoubaoFrame({
              messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
              eventId: DOUBAO_EVENT.START_SESSION,
              sessionId: this.sessionId,
              payload: {
                asr: {
                  extra: {
                    end_smooth_window_ms: 1500,
                  },
                },
                tts: {
                  speaker,
                  audio_config: {
                    channel: 1,
                    format: 'pcm_s16le',
                    sample_rate: this.capabilities.outputSampleRate,
                  },
                },
                dialog: {
                  bot_name: '豆包',
                  system_role: config.systemPrompt || '你是一个自然友好的全双工语音对话助手。',
                  extra: {
                    strict_audit: false,
                  },
                },
              },
            }),
          );
          return;
        }

        if (frame.eventId === DOUBAO_EVENT.SESSION_STARTED) {
          this.connected = true;
          this.setState('listening');
          this.emit('ready', { provider: 'doubao', model: resourceId, voice: speaker });
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }

        this.handleSessionFrame(frame);
      });

      ws.on('error', (err) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!settled) {
          settled = true;
          reject(new Error(`豆包 Realtime 连接失败: ${message}`));
        } else {
          this.emit('error', { message: `豆包 WS 错误: ${message}`, recoverable: false });
        }
      });

      ws.on('close', (code, reason) => {
        const reasonText = reason.toString('utf8') || `code=${code}`;
        this.connected = false;
        this.setState('idle');
        if (!settled) {
          settled = true;
          reject(new Error(`豆包 Realtime 连接已关闭 (${reasonText})`));
        } else {
          this.emit('closed', { reason: reasonText });
        }
      });
    });
  }

  private handleSessionFrame(frame: ReturnType<typeof decodeDoubaoFrame>): void {
    switch (frame.eventId) {
      case DOUBAO_EVENT.ASR_INFO: {
        // User started speaking -> reset turn ASR buffer and trigger client barge-in flush
        this.suppressAudioUntilTtsEnd = false;
        this.latestUserAsrText = '';
        this.emit('interrupted', { reason: 'user_speech' });
        this.setState('listening');
        break;
      }
      case DOUBAO_EVENT.ASR_RESPONSE: {
        // Doubao streams cumulative ASR hypotheses; keep only the latest text and
        // emit once when ASR_ENDED arrives so earlier partial text is never duplicated.
        const results = frame.json?.results as
          | Array<{ text?: string; is_interim?: boolean }>
          | undefined;
        const text = results?.[0]?.text?.trim();
        if (text) {
          this.latestUserAsrText = text;
        }
        break;
      }
      case DOUBAO_EVENT.ASR_ENDED: {
        this.suppressAudioUntilTtsEnd = false;
        if (this.latestUserAsrText) {
          const finalText = this.latestUserAsrText;
          this.latestUserAsrText = '';
          this.emit('transcript', {
            role: 'user',
            text: finalText,
            isFinal: true,
          });
        }
        this.setState('thinking');
        break;
      }
      case DOUBAO_EVENT.CHAT_RESPONSE: {
        if (this.suppressAudioUntilTtsEnd) break;
        const content = typeof frame.json?.content === 'string' ? frame.json.content : '';
        if (content) {
          this.emit('transcript', {
            role: 'assistant',
            text: content,
            isFinal: false,
          });
        }
        break;
      }
      case DOUBAO_EVENT.TTS_RESPONSE: {
        if (this.suppressAudioUntilTtsEnd) break;
        if (frame.payload.length > 0) {
          this.setState('speaking');
          this.emit('audio', {
            pcm16: frame.payload,
            sampleRate: this.capabilities.outputSampleRate,
          });
        }
        break;
      }
      case DOUBAO_EVENT.TTS_SENTENCE_END: {
        if (this.suppressAudioUntilTtsEnd) break;
        const text = typeof frame.json?.text === 'string' ? frame.json.text.trim() : '';
        if (text) {
          this.emit('transcript', {
            role: 'assistant',
            text,
            isFinal: true,
          });
        }
        break;
      }
      case DOUBAO_EVENT.TTS_ENDED: {
        this.suppressAudioUntilTtsEnd = false;
        this.setState('listening');
        break;
      }
      case DOUBAO_EVENT.SESSION_FAILED: {
        const msg =
          typeof frame.json?.error === 'string'
            ? frame.json.error
            : frame.payload.toString('utf8') || '豆包会话异常';
        this.emit('error', { message: msg, recoverable: false });
        break;
      }
      default:
        break;
    }
  }

  sendAudio(pcm16: Buffer): void {
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN || pcm16.length === 0) {
      return;
    }
    this.ws.send(
      encodeDoubaoFrame({
        messageType: DOUBAO_MSG_TYPE.AUDIO_ONLY_REQUEST,
        eventId: DOUBAO_EVENT.TASK_REQUEST,
        sessionId: this.sessionId,
        payload: pcm16,
        serialization: DOUBAO_SERIALIZATION.RAW,
      }),
    );
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN || !trimmed) {
      return;
    }
    this.emit('transcript', { role: 'user', text: trimmed, isFinal: true });
    this.ws.send(
      encodeDoubaoFrame({
        messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
        eventId: DOUBAO_EVENT.CHAT_TEXT_QUERY,
        sessionId: this.sessionId,
        payload: { content: trimmed },
      }),
    );
    this.setState('thinking');
  }

  interrupt(): void {
    if (!this.connected) return;
    if (this.currentState === 'speaking' || this.currentState === 'thinking') {
      this.suppressAudioUntilTtsEnd = true;
    }
    this.emit('interrupted', { reason: 'manual' });
    this.setState('listening');
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
  }

  async disconnect(): Promise<void> {
    const wasConnected = this.connected;
    this.connected = false;
    this.suppressAudioUntilTtsEnd = false;
    this.latestUserAsrText = '';
    const ws = this.ws;
    this.ws = null;

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      if (ws.readyState === WebSocket.OPEN && wasConnected && this.sessionId) {
        try {
          ws.send(
            encodeDoubaoFrame({
              messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
              eventId: DOUBAO_EVENT.FINISH_SESSION,
              sessionId: this.sessionId,
              payload: {},
            }),
          );
          ws.send(
            encodeDoubaoFrame({
              messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
              eventId: DOUBAO_EVENT.FINISH_CONNECTION,
              payload: {},
            }),
          );
        } catch {
          // ignore close-time send error
        }
      }
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
        setTimeout(resolve, 1000);
      });
    }
    this.setState('idle');
  }
}
