import WebSocket from 'ws';
import { BaseRealtimeAdapter } from './base.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

export class GeminiLiveAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities = {
    id: 'gemini',
    displayName: 'Gemini Live API',
    description: 'Google Gemini 原生多模态实时双向语音流（BidiGenerateContent）',
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    supportsTextInput: true,
    supportsBargeIn: true,
    defaultModel:
      process.env.GEMINI_LIVE_MODEL || 'models/gemini-2.5-flash-native-audio-preview-09-2025',
    defaultVoice: process.env.GEMINI_LIVE_VOICE || 'Aoede',
    availableModels: [
      'models/gemini-2.5-flash-native-audio-preview-09-2025',
      'models/gemini-2.0-flash-live-001',
      'models/gemini-2.0-flash-exp',
    ],
    availableVoices: ['Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir'],
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Gemini API Key',
        secret: true,
        placeholder: 'AIza...',
        required: true,
      },
      {
        key: 'endpoint',
        label: 'Custom WS Endpoint (可选)',
        placeholder:
          'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
      },
    ],
  };

  private ws: WebSocket | null = null;
  private suppressAudioUntilTurnComplete = false;

  async connect(config: AdapterSessionConfig): Promise<void> {
    this.sessionConfig = { ...config };
    this.suppressAudioUntilTurnComplete = false;
    const allowEnvKey = !this.hasCustomClientEndpoint(config);
    const apiKey = this.resolveCredential(config, 'apiKey', 'GEMINI_API_KEY', allowEnvKey);
    if (!apiKey) {
      throw new Error(
        allowEnvKey
          ? '缺少 Gemini API Key，请在 .env 中配置 GEMINI_API_KEY 或在页面设置中填写。'
          : '使用自定义 Gemini Endpoint 时必须同时提供客户端 API Key（禁止将服务端 .env 密钥发送到自定义地址）。',
      );
    }

    const rawModel = config.model || this.capabilities.defaultModel;
    const model = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
    const voice = config.voice || this.capabilities.defaultVoice;
    const baseUrl =
      config.endpoint?.trim() ||
      config.credentials?.endpoint?.trim() ||
      process.env.GEMINI_LIVE_URL ||
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

    const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`;

    this.setState('connecting');

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      let settled = false;

      ws.once('open', () => {
        const setupPayload: Record<string, unknown> = {
          setup: {
            model,
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: voice,
                  },
                },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            ...(config.systemPrompt
              ? {
                  systemInstruction: {
                    parts: [{ text: config.systemPrompt }],
                  },
                }
              : {}),
          },
        };
        ws.send(JSON.stringify(setupPayload));
      });

      ws.on('message', (raw) => {
        const parsed = this.parseMessage(raw);
        if (!parsed) return;

        if ('setupComplete' in parsed && !settled) {
          this.connected = true;
          this.setState('listening');
          this.emit('ready', { provider: 'gemini', model, voice });
          settled = true;
          resolve();
          return;
        }

        this.handleServerMessage(parsed);
      });

      ws.on('error', (err) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!settled) {
          settled = true;
          reject(new Error(`Gemini Live 连接失败: ${message}`));
        } else {
          this.emit('error', { message: `Gemini WS 错误: ${message}`, recoverable: false });
        }
      });

      ws.on('close', (code, reason) => {
        const reasonText = reason.toString('utf8') || `code=${code}`;
        this.connected = false;
        this.setState('idle');
        if (!settled) {
          settled = true;
          reject(new Error(`Gemini Live 连接已关闭 (${reasonText})`));
        } else {
          this.emit('closed', { reason: reasonText });
        }
      });
    });
  }

  private parseMessage(raw: WebSocket.RawData): Record<string, unknown> | null {
    try {
      const str = typeof raw === 'string' ? raw : raw.toString('utf8');
      return JSON.parse(str) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private handleServerMessage(msg: Record<string, unknown>): void {
    const serverContent = msg.serverContent as Record<string, unknown> | undefined;
    if (!serverContent) return;

    if (serverContent.interrupted === true) {
      this.emit('interrupted', { reason: 'user_speech' });
      this.setState('listening');
      return;
    }

    const inputTranscription = serverContent.inputTranscription as { text?: string } | undefined;
    if (inputTranscription?.text) {
      this.emit('transcript', {
        role: 'user',
        text: inputTranscription.text,
        isFinal: true,
      });
    }

    const outputTranscription = serverContent.outputTranscription as { text?: string } | undefined;
    if (outputTranscription?.text) {
      this.emit('transcript', {
        role: 'assistant',
        text: outputTranscription.text,
        isFinal: false,
      });
    }

    const modelTurn = serverContent.modelTurn as
      | { parts?: Array<{ text?: string; inlineData?: { mimeType?: string; data?: string } }> }
      | undefined;

    if (modelTurn?.parts) {
      for (const part of modelTurn.parts) {
        if (part.inlineData?.data) {
          if (this.suppressAudioUntilTurnComplete) continue;
          this.setState('speaking');
          this.emit('audio', {
            pcm16: Buffer.from(part.inlineData.data, 'base64'),
            sampleRate: this.capabilities.outputSampleRate,
          });
        } else if (part.text) {
          if (this.suppressAudioUntilTurnComplete) continue;
          this.emit('transcript', {
            role: 'assistant',
            text: part.text,
            isFinal: false,
          });
        }
      }
    }

    if (serverContent.turnComplete === true) {
      this.suppressAudioUntilTurnComplete = false;
      this.setState('listening');
    }
  }

  sendAudio(pcm16: Buffer): void {
    if (!this.connected || pcm16.length === 0) return;
    this.sendJson({
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: 'audio/pcm;rate=16000',
            data: pcm16.toString('base64'),
          },
        ],
      },
    });
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.connected || !trimmed) return;

    this.emit('transcript', { role: 'user', text: trimmed, isFinal: true });
    this.sendJson({
      clientContent: {
        turns: [
          {
            role: 'user',
            parts: [{ text: trimmed }],
          },
        ],
        turnComplete: true,
      },
    });
    this.setState('thinking');
  }

  interrupt(): void {
    if (!this.connected) return;
    // Only suppress remaining turn audio if a response is actually active
    if (this.currentState === 'speaking' || this.currentState === 'thinking') {
      this.suppressAudioUntilTurnComplete = true;
    }
    this.emit('interrupted', { reason: 'manual' });
    this.setState('listening');
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
    // Gemini Live applies setup parameters at connection time; reconnect is triggered by session manager if needed.
  }

  async disconnect(): Promise<void> {
    this.connected = false;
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
