import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { OpenAIRealtimeAdapter } from '../src/adapters/openai.js';
import { RealtimeModelResolver } from '../src/adapters/openai-models.js';
import { generateSinePcm16 } from '../src/audio/pcm.js';

describe('RealtimeModelResolver (gateway /v1/model/info discovery)', () => {
  it('picks alive realtime models and ignores blocked or non-realtime rows', () => {
    const picked = RealtimeModelResolver.pickRealtimeModels({
      data: [
        { model_name: 'gpt-4o', model_info: { mode: 'chat', blocked: false } },
        { model_name: 'gpt-realtime-2.1', model_info: { mode: 'realtime', blocked: true } },
        { model_name: 'gpt-realtime-mini', model_info: { mode: 'realtime', blocked: false } },
        { model_name: 'gpt-realtime-1.5', model_info: { mode: 'realtime', blocked: true } },
        { model_name: 'gpt-realtime-1.5', model_info: { mode: 'realtime', blocked: false } },
      ],
    });
    expect(picked).toEqual(['gpt-realtime-mini', 'gpt-realtime-1.5']);
  });

  it('prefers non-mini model and evicts blocked model on markUnavailable', async () => {
    const resolver = new RealtimeModelResolver();
    const fakeFetch = (async () => ({
      ok: true,
      json: async () => ({
        data: [
          { model_name: 'gpt-realtime-mini', model_info: { mode: 'realtime' } },
          { model_name: 'gpt-realtime-1.5', model_info: { mode: 'realtime' } },
        ],
      }),
    })) as unknown as typeof fetch;

    const first = await resolver.resolve({
      preferred: 'gpt-realtime-2.1',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey: 'test-key',
      fetchImpl: fakeFetch,
    });
    expect(first?.model).toBe('gpt-realtime-1.5');
    expect(first?.source).toBe('gateway');

    resolver.noteConnected('https://gateway.example.test/v1', 'test-key', 'gpt-realtime-1.5');
    resolver.markUnavailable('https://gateway.example.test/v1', 'test-key', 'gpt-realtime-1.5');

    // Even if /model/info still lists the rejected model, temporary rejection keeps it excluded
    const second = await resolver.resolve({
      preferred: 'gpt-realtime-1.5',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey: 'test-key',
      fetchImpl: fakeFetch,
    });
    expect(second?.model).toBe('gpt-realtime-mini');

    expect(
      RealtimeModelResolver.isModelUnavailableError({
        code: 'model_blocked',
        message: 'Model is blocked',
      }),
    ).toBe(true);
  });

  it('refuses to send server .env API key to a client-supplied custom endpoint', async () => {
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'server-only-key';
    try {
      const adapter = new OpenAIRealtimeAdapter();
      await expect(
        adapter.connect({
          credentials: { baseUrl: 'https://untrusted.example.test/v1' },
        }),
      ).rejects.toThrow(/自定义 OpenAI Base URL/);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });
});

describe('OpenAIRealtimeAdapter (Devise protocol patterns)', () => {
  it('handles semantic_vad, late-delta dropping, truncate, and manual vs voice barge-in', async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server, path: '/v1/realtime' });

    const clientMessages: Array<Record<string, unknown>> = [];
    let serverSocket: import('ws').WebSocket | null = null;
    let receivedAuthHeader = '';

    wss.on('connection', (ws, req) => {
      serverSocket = ws;
      receivedAuthHeader = String(req.headers.authorization || '');
      ws.on('message', (raw) => {
        clientMessages.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock OpenAI server');

    const resolver = new RealtimeModelResolver();
    const adapter = new OpenAIRealtimeAdapter({ modelResolver: resolver });

    const receivedAudio: Buffer[] = [];
    const interruptedReasons: string[] = [];
    const receivedErrors: string[] = [];
    let closedReason = '';

    adapter.on('audio', (evt) => receivedAudio.push(evt.pcm16));
    adapter.on('interrupted', (evt) => interruptedReasons.push(evt.reason));
    adapter.on('error', (evt) => receivedErrors.push(evt.message));
    adapter.on('closed', (evt) => {
      closedReason = evt.reason || '';
    });

    try {
      await adapter.connect({
        model: 'gpt-realtime-1.5',
        voice: 'marin',
        systemPrompt: 'test prompt',
        endpoint: `ws://127.0.0.1:${addr.port}/v1/realtime`,
        credentials: { apiKey: 'test-secret-token' },
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(receivedAuthHeader).toBe('Bearer test-secret-token');

      const sessionUpdate = clientMessages.find((m) => m.type === 'session.update') as
        | {
            session?: {
              voice?: string;
              turn_detection?: { type?: string };
              input_audio_transcription?: { model?: string };
            };
          }
        | undefined;
      expect(sessionUpdate?.session?.voice).toBe('marin');
      expect(sessionUpdate?.session?.turn_detection?.type).toBe('semantic_vad');
      expect(sessionUpdate?.session?.input_audio_transcription?.model).toBe('whisper-1');

      // Benign cancel / active-response race errors must not emit an error event
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: {
            code: 'response_cancel_not_active',
            message: 'Cancellation failed: no active response found',
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: {
            code: 'conversation_already_has_active_response',
            message: 'Conversation already has an active response in progress',
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(receivedErrors).toEqual([]);

      // 1. Server starts a response and sends 500ms of 24kHz PCM16 audio
      const audio500ms = generateSinePcm16(440, 500, 24000);
      serverSocket!.send(JSON.stringify({ type: 'session.created' }));
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'resp_1',
          item_id: 'item_1',
          content_index: 0,
          delta: audio500ms.toString('base64'),
        }),
      );

      await new Promise((r) => setTimeout(r, 30));
      expect(receivedAudio.length).toBe(1);

      // 2. Manual interrupt -> sends response.cancel, conversation.item.truncate, AND input_audio_buffer.clear
      adapter.interrupt();
      await new Promise((r) => setTimeout(r, 30));

      expect(interruptedReasons).toEqual(['manual']);
      expect(clientMessages.some((m) => m.type === 'response.cancel')).toBe(true);
      expect(clientMessages.some((m) => m.type === 'conversation.item.truncate' && m.item_id === 'item_1')).toBe(true);
      expect(clientMessages.some((m) => m.type === 'input_audio_buffer.clear')).toBe(true);

      // 3. Late audio delta for cancelled resp_1 / item_1 MUST be dropped
      serverSocket!.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'resp_1',
          item_id: 'item_1',
          content_index: 0,
          delta: audio500ms.toString('base64'),
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(receivedAudio.length).toBe(1);

      // 4. Voice barge-in (speech_started) must NOT send input_audio_buffer.clear
      const clearCountBefore = clientMessages.filter(
        (m) => m.type === 'input_audio_buffer.clear',
      ).length;
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_2' } }),
      );
      serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
      await new Promise((r) => setTimeout(r, 30));
      const clearCountAfter = clientMessages.filter(
        (m) => m.type === 'input_audio_buffer.clear',
      ).length;
      expect(clearCountAfter).toBe(clearCountBefore);
      expect(interruptedReasons).toEqual(['manual', 'user_speech']);

      // 5. Upstream error followed by empty close preserves readable error reason
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: { code: 'model_blocked', message: 'Model is blocked' },
        }),
      );
      serverSocket!.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedErrors.some((e) => e.includes('model_blocked'))).toBe(true);
      expect(closedReason).toContain('model_blocked');
    } finally {
      await adapter.disconnect();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
