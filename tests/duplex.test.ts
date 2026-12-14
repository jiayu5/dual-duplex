import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BaseRealtimeAdapter } from '../src/adapters/base.js';
import {
  DOUBAO_EVENT,
  DOUBAO_MSG_TYPE,
  DOUBAO_SERIALIZATION,
  decodeDoubaoFrame,
  encodeDoubaoFrame,
} from '../src/adapters/doubao-protocol.js';
import { AdapterRegistry, createDefaultRegistry } from '../src/adapters/registry.js';
import type { AdapterCapabilities, AdapterSessionConfig } from '../src/adapters/types.js';
import { computePcm16Rms, generateSinePcm16, resamplePcm16 } from '../src/audio/pcm.js';
import { createDuplexServer } from '../src/server.js';
import { DuplexSession } from '../src/session/duplex-session.js';

class StubAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities;
  receivedAudioSizes: number[] = [];
  receivedTexts: string[] = [];
  disconnectedCount = 0;

  constructor(
    id: 'openai' | 'gemini',
    inputSampleRate: number,
    private readonly connectDelayMs = 0,
  ) {
    super();
    this.capabilities = {
      id,
      displayName: `Stub ${id}`,
      description: 'test stub',
      inputSampleRate,
      outputSampleRate: 24000,
      supportsTextInput: true,
      supportsBargeIn: true,
      defaultModel: `${id}-model`,
      defaultVoice: 'default',
      availableModels: [`${id}-model`],
      availableVoices: ['default'],
      credentialFields: [],
    };
  }

  async connect(config: AdapterSessionConfig): Promise<void> {
    if (this.connectDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.connectDelayMs));
    }
    this.sessionConfig = config;
    this.connected = true;
    this.setState('listening');
    this.emit('ready', {
      provider: this.capabilities.id,
      model: config.model || this.capabilities.defaultModel,
      voice: config.voice || this.capabilities.defaultVoice,
    });
  }

  sendAudio(pcm16: Buffer): void {
    this.receivedAudioSizes.push(pcm16.length);
  }

  sendText(text: string): void {
    this.receivedTexts.push(text);
    this.emit('transcript', { role: 'assistant', text: `echo:${text}`, isFinal: true });
  }

  interrupt(): void {
    this.emit('interrupted', { reason: 'manual' });
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.disconnectedCount += 1;
    this.setState('idle');
  }
}

describe('PCM audio utilities', () => {
  it('resamples 16kHz PCM16 to 24kHz and back cleanly', () => {
    const tone16k = generateSinePcm16(440, 100, 16000, 0.5);
    expect(tone16k.length).toBe(1600 * 2);

    const tone24k = resamplePcm16(tone16k, 16000, 24000);
    expect(tone24k.length).toBe(2400 * 2);

    const back16k = resamplePcm16(tone24k, 24000, 16000);
    expect(back16k.length).toBe(1600 * 2);

    expect(computePcm16Rms(tone16k)).toBeGreaterThan(0.2);
    expect(computePcm16Rms(tone24k)).toBeGreaterThan(0.2);
  });

  it('returns original buffer when sample rates match', () => {
    const pcm = generateSinePcm16(440, 20, 16000);
    expect(resamplePcm16(pcm, 16000, 16000)).toBe(pcm);
  });
});

describe('Doubao binary framing protocol', () => {
  it('round-trips connection-level JSON frame', () => {
    const encoded = encodeDoubaoFrame({
      messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
      eventId: DOUBAO_EVENT.START_CONNECTION,
      payload: {},
    });
    const decoded = decodeDoubaoFrame(encoded);
    expect(decoded.messageType).toBe(DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST);
    expect(decoded.eventId).toBe(DOUBAO_EVENT.START_CONNECTION);
    expect(decoded.sessionId).toBeUndefined();
    expect(decoded.json).toEqual({});
  });

  it('round-trips session-scoped JSON and compressed frames', () => {
    const encoded = encodeDoubaoFrame({
      messageType: DOUBAO_MSG_TYPE.FULL_CLIENT_REQUEST,
      eventId: DOUBAO_EVENT.START_SESSION,
      sessionId: 'sess-123',
      payload: { dialog: { bot_name: '豆包' } },
      compress: true,
    });
    const decoded = decodeDoubaoFrame(encoded);
    expect(decoded.eventId).toBe(DOUBAO_EVENT.START_SESSION);
    expect(decoded.sessionId).toBe('sess-123');
    expect(decoded.json).toEqual({ dialog: { bot_name: '豆包' } });
  });

  it('round-trips raw PCM audio frame', () => {
    const audio = generateSinePcm16(440, 20, 16000);
    const encoded = encodeDoubaoFrame({
      messageType: DOUBAO_MSG_TYPE.AUDIO_ONLY_REQUEST,
      eventId: DOUBAO_EVENT.TASK_REQUEST,
      sessionId: 'sess-456',
      payload: audio,
      serialization: DOUBAO_SERIALIZATION.RAW,
    });
    const decoded = decodeDoubaoFrame(encoded);
    expect(decoded.eventId).toBe(DOUBAO_EVENT.TASK_REQUEST);
    expect(decoded.sessionId).toBe('sess-456');
    expect(decoded.payload.equals(audio)).toBe(true);
  });
});

describe('AdapterRegistry & DuplexSession hot-switching', () => {
  it('registers all 6 built-in providers', () => {
    const registry = createDefaultRegistry();
    const ids = registry.listCapabilities().map((c) => c.id);
    expect(ids).toEqual(['mock', 'openai', 'gateway-openai', 'gemini', 'qwen', 'doubao']);
  });

  it('hot-switches adapters and automatically resamples uplink audio', async () => {
    const openaiStub = new StubAdapter('openai', 24000);
    const geminiStub = new StubAdapter('gemini', 16000);

    const registry = new AdapterRegistry()
      .register(() => openaiStub)
      .register(() => geminiStub);

    const sentEvents: Array<Record<string, unknown>> = [];
    const session = new DuplexSession(
      registry,
      {
        sendJson(payload) {
          sentEvents.push(payload);
        },
        sendBinary() {},
      },
      'default prompt',
    );

    // 1. Start on Gemini (16kHz input)
    await session.handleControlMessage({ type: 'session.start', provider: 'gemini' });
    expect(session.currentProvider).toBe('gemini');

    const chunk16k = Buffer.alloc(640 * 2); // 40ms @ 16kHz = 1280 bytes
    session.handleClientAudio(chunk16k);
    expect(geminiStub.receivedAudioSizes).toEqual([1280]);

    // 2. Hot-switch to OpenAI (24kHz input)
    await session.handleControlMessage({ type: 'session.switch', provider: 'openai' });
    expect(session.currentProvider).toBe('openai');
    expect(geminiStub.disconnectedCount).toBe(1);

    session.handleClientAudio(chunk16k);
    // 40ms @ 24kHz = 960 samples = 1920 bytes
    expect(openaiStub.receivedAudioSizes).toEqual([1920]);

    const readyProviders = sentEvents
      .filter((e) => e.type === 'session.ready')
      .map((e) => e.provider);
    expect(readyProviders).toEqual(['gemini', 'openai']);

    await session.destroy();
    expect(openaiStub.disconnectedCount).toBe(1);
  });

  it('discards stale adapter when rapid consecutive switches occur', async () => {
    const slowGemini = new StubAdapter('gemini', 16000, 60);
    const fastOpenAI = new StubAdapter('openai', 24000, 5);

    const registry = new AdapterRegistry()
      .register(() => slowGemini)
      .register(() => fastOpenAI);

    const session = new DuplexSession(
      registry,
      { sendJson() {}, sendBinary() {} },
      'prompt',
    );

    const p1 = session.handleControlMessage({ type: 'session.start', provider: 'gemini' });
    const p2 = session.handleControlMessage({ type: 'session.switch', provider: 'openai' });
    await Promise.all([p1, p2]);

    expect(session.currentProvider).toBe('openai');
    expect(slowGemini.isConnected).toBe(false);
    expect(fastOpenAI.isConnected).toBe(true);

    await session.destroy();
  });
});

describe('Gateway HTTP & WebSocket integration', () => {
  it('serves /api/providers and streams full-duplex mock session over /ws', async () => {
    const instance = createDuplexServer();
    await new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
    const address = instance.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/providers`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { providers: Array<{ id: string }> };
      expect(body.providers.map((p) => p.id)).toContain('mock');

      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
      const receivedJson: Array<Record<string, unknown>> = [];
      let receivedAudioBytes = 0;

      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'session.start', provider: 'mock' }));
        });
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            receivedAudioBytes += (data as Buffer).length;
            if (receivedAudioBytes > 0) {
              resolve();
            }
            return;
          }
          const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          receivedJson.push(msg);
          if (msg.type === 'session.ready') {
            ws.send(JSON.stringify({ type: 'input.text', text: '你好全双工' }));
          }
        });
        ws.once('error', reject);
        setTimeout(() => reject(new Error('Timed out waiting for mock audio')), 4000);
      });

      expect(receivedJson.some((m) => m.type === 'session.ready' && m.provider === 'mock')).toBe(
        true,
      );
      expect(receivedAudioBytes).toBeGreaterThan(0);

      ws.close();
    } finally {
      await instance.close();
    }
  });
});
