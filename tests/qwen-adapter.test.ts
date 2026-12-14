import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  normalizeQwenRealtimeUrl,
  QwenOmniRealtimeAdapter,
  resolveQwenConnectionTarget,
} from '../src/adapters/qwen.js';
import { generateSinePcm16 } from '../src/audio/pcm.js';

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startMockQwenServer(
  onConnection: (ws: WsSocket, req: http.IncomingMessage) => void,
  path = '/api-ws/v1/realtime',
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path });
  wss.on('connection', onConnection);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock Qwen server');
  }

  return {
    port: addr.port,
    async close() {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('normalizeQwenRealtimeUrl & resolveQwenConnectionTarget', () => {
  it('normalizes bare apiHost, DashScope HTTP URL, and loopback URLs', () => {
    expect(normalizeQwenRealtimeUrl('')).toBe(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
    );
    expect(
      normalizeQwenRealtimeUrl('ws-demo123.cn-beijing.maas.aliyuncs.com'),
    ).toBe('wss://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime');
    expect(
      normalizeQwenRealtimeUrl(
        'https://ws-demo123.cn-beijing.maas.aliyuncs.com/api/v1',
      ),
    ).toBe('wss://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime');
    expect(
      normalizeQwenRealtimeUrl(
        'https://ws-demo123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/',
      ),
    ).toBe('wss://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime');
    expect(
      normalizeQwenRealtimeUrl(
        'wss://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
      ),
    ).toBe('wss://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime');
    expect(normalizeQwenRealtimeUrl('http://127.0.0.1:8080/api/v1')).toBe(
      'ws://127.0.0.1:8080/api-ws/v1/realtime',
    );
    expect(normalizeQwenRealtimeUrl('ws://127.0.0.1:8080/custom-realtime')).toBe(
      'ws://127.0.0.1:8080/custom-realtime',
    );
  });

  it('rejects plaintext ws/http for non-loopback hosts and unsupported schemes', () => {
    expect(() =>
      normalizeQwenRealtimeUrl('http://ws-demo123.cn-beijing.maas.aliyuncs.com/api/v1'),
    ).toThrow(/加密连接/);
    expect(() =>
      normalizeQwenRealtimeUrl('ws://ws-demo123.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'),
    ).toThrow(/加密连接/);
    expect(() => normalizeQwenRealtimeUrl('ftp://example.com/realtime')).toThrow(
      /不支持的 Qwen Endpoint 协议/,
    );
  });

  it('resolves a single effective model across explicit selection, existing query param, and fallback', () => {
    expect(
      resolveQwenConnectionTarget(
        'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=old-model',
        'qwen3.8-omni-flash-realtime',
        'qwen3-omni-flash-realtime',
      ),
    ).toEqual({
      url: 'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime',
      model: 'qwen3.8-omni-flash-realtime',
      hostname: 'ws-demo.cn-beijing.maas.aliyuncs.com',
    });

    expect(
      resolveQwenConnectionTarget(
        'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=pinned-model',
        undefined,
        'qwen3-omni-flash-realtime',
      ),
    ).toEqual({
      url: 'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=pinned-model',
      model: 'pinned-model',
      hostname: 'ws-demo.cn-beijing.maas.aliyuncs.com',
    });

    expect(
      resolveQwenConnectionTarget(
        'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=',
        undefined,
        'qwen3-omni-flash-realtime',
      ),
    ).toEqual({
      url: 'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-omni-flash-realtime',
      model: 'qwen3-omni-flash-realtime',
      hostname: 'ws-demo.cn-beijing.maas.aliyuncs.com',
    });
  });
});

describe('QwenOmniRealtimeAdapter security & preflight validation', () => {
  it('refuses to send server .env API key to either client endpoint field', async () => {
    const prevKey = process.env.DASHSCOPE_API_KEY;
    process.env.DASHSCOPE_API_KEY = 'server-only-dashscope-key';
    try {
      const adapter = new QwenOmniRealtimeAdapter();
      await expect(
        adapter.connect({
          credentials: { endpoint: 'ws-untrusted.example.test' },
        }),
      ).rejects.toThrow(/自定义 Qwen Endpoint/);

      await expect(
        adapter.connect({
          endpoint: 'wss://ws-untrusted.example.test/api-ws/v1/realtime',
        }),
      ).rejects.toThrow(/自定义 Qwen Endpoint/);
    } finally {
      if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
      else process.env.DASHSCOPE_API_KEY = prevKey;
    }
  });

  it('rejects qwen3.8 model against both public DashScope hosts before dialing', async () => {
    const adapter = new QwenOmniRealtimeAdapter();
    await expect(
      adapter.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        credentials: { apiKey: 'test-key' },
      }),
    ).rejects.toThrow(/专属工作空间 Endpoint/);

    await expect(
      adapter.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
        credentials: { apiKey: 'test-key' },
      }),
    ).rejects.toThrow(/专属工作空间 Endpoint/);
  });
});

describe('QwenOmniRealtimeAdapter handshake & lifecycle', () => {
  it('ignores premature session.updated, derives Tina voice for pinned qwen3.8 model, and preserves pcm schema on live updateConfig', async () => {
    const prevUrl = process.env.QWEN_REALTIME_URL;
    const prevModel = process.env.QWEN_REALTIME_MODEL;
    const prevVoice = process.env.QWEN_REALTIME_VOICE;
    delete process.env.QWEN_REALTIME_URL;
    delete process.env.QWEN_REALTIME_MODEL;
    delete process.env.QWEN_REALTIME_VOICE;

    const clientMessages: Array<Record<string, unknown>> = [];
    let receivedReqUrl = '';
    let receivedAuth = '';

    const mock = await startMockQwenServer((ws, req) => {
      receivedReqUrl = String(req.url || '');
      receivedAuth = String(req.headers.authorization || '');
      // Send a premature session.updated BEFORE session.created -> must NOT trigger ready!
      ws.send(JSON.stringify({ type: 'session.updated', session: {} }));
      setTimeout(() => {
        ws.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_1' } }));
      }, 20);
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        clientMessages.push(parsed);
        if (parsed.type === 'session.update') {
          ws.send(
            JSON.stringify({ type: 'session.updated', session: parsed.session }),
          );
        }
      });
    });

    const adapter = new QwenOmniRealtimeAdapter();
    const readyEvents: Array<{ provider: string; model: string; voice: string }> = [];
    adapter.on('ready', (evt) => readyEvents.push(evt));

    try {
      expect(adapter.capabilities.defaultModel).toBe('qwen3-omni-flash-realtime');
      expect(adapter.capabilities.defaultVoice).toBe('Cherry');

      await adapter.connect({
        endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime`,
        credentials: { apiKey: 'test-dashscope-key' },
      });

      expect(receivedAuth).toBe('Bearer test-dashscope-key');
      expect(receivedReqUrl).toBe(
        '/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime',
      );
      expect(clientMessages.filter((m) => m.type === 'session.update').length).toBe(1);
      expect(readyEvents).toEqual([
        {
          provider: 'qwen',
          model: 'qwen3.8-omni-flash-realtime',
          voice: 'Tina',
        },
      ]);

      const firstUpdate = clientMessages[0] as { session?: Record<string, unknown> };
      expect(firstUpdate.session?.voice).toBe('Tina');
      expect(firstUpdate.session?.input_audio_format).toBe('pcm');
      expect(firstUpdate.session?.output_audio_format).toBe('pcm');
      expect(firstUpdate.session?.smooth_output).toBeUndefined();

      adapter.updateConfig({ model: 'qwen-omni-turbo-realtime', voice: 'Serena' });
      await waitFor(
        () => clientMessages.filter((m) => m.type === 'session.update').length === 2,
        1000,
        'second session.update',
      );
      const secondUpdate = clientMessages[1] as { session?: Record<string, unknown> };
      expect(secondUpdate.session?.voice).toBe('Serena');
      expect(secondUpdate.session?.input_audio_format).toBe('pcm');
      expect(secondUpdate.session?.output_audio_format).toBe('pcm');
      expect(secondUpdate.session?.smooth_output).toBeUndefined();
    } finally {
      await adapter.disconnect();
      await mock.close();
      if (prevUrl === undefined) delete process.env.QWEN_REALTIME_URL;
      else process.env.QWEN_REALTIME_URL = prevUrl;
      if (prevModel === undefined) delete process.env.QWEN_REALTIME_MODEL;
      else process.env.QWEN_REALTIME_MODEL = prevModel;
      if (prevVoice === undefined) delete process.env.QWEN_REALTIME_VOICE;
      else process.env.QWEN_REALTIME_VOICE = prevVoice;
    }
  });

  it('rejects connect immediately on runtime-benign error codes during init and redacts server env hostname case-insensitively', async () => {
    const prevKey = process.env.DASHSCOPE_API_KEY;
    const prevUrl = process.env.QWEN_REALTIME_URL;

    const mock = await startMockQwenServer((ws) => {
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.type === 'session.update') {
          ws.send(
            JSON.stringify({
              type: 'error',
              error: {
                code: 'response_cancel_not_active',
                message: 'Failed on LOCALHOST upstream',
              },
            }),
          );
        }
      });
    });

    process.env.DASHSCOPE_API_KEY = 'env-test-key';
    process.env.QWEN_REALTIME_URL = `ws://localhost:${mock.port}/api-ws/v1/realtime`;

    const adapter = new QwenOmniRealtimeAdapter({ initTimeoutMs: 2000 });
    let readyFired = false;
    adapter.on('ready', () => {
      readyFired = true;
    });

    try {
      await expect(
        adapter.connect({ model: 'qwen3.8-omni-flash-realtime' }),
      ).rejects.toThrow(/response_cancel_not_active.*<configured-qwen-host>/);
      expect(readyFired).toBe(false);
      expect(adapter.isConnected).toBe(false);
    } finally {
      await adapter.disconnect();
      await mock.close();
      if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
      else process.env.DASHSCOPE_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.QWEN_REALTIME_URL;
      else process.env.QWEN_REALTIME_URL = prevUrl;
    }
  });

  it('times out connect, closes socket on disconnect during connect, and prevents older disconnect from clobbering a newer connect state', async () => {
    let connectedSockets = 0;
    let closedSockets = 0;

    const mock = await startMockQwenServer((ws) => {
      connectedSockets += 1;
      const idx = connectedSockets;
      ws.on('close', () => {
        closedSockets += 1;
      });
      // Socket 3 completes handshake; sockets 1 and 2 intentionally stall
      if (idx === 3) {
        ws.send(JSON.stringify({ type: 'session.created' }));
        ws.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          if (parsed.type === 'session.update') {
            ws.send(JSON.stringify({ type: 'session.updated', session: parsed.session }));
          }
        });
      }
    });

    try {
      const timeoutAdapter = new QwenOmniRealtimeAdapter({ initTimeoutMs: 80 });
      await expect(
        timeoutAdapter.connect({
          model: 'qwen3.8-omni-flash-realtime',
          endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime`,
          credentials: { apiKey: 'test-key' },
        }),
      ).rejects.toThrow(/会话初始化超时/);
      await waitFor(() => closedSockets === 1, 1000, 'timeout socket close');

      const adapter = new QwenOmniRealtimeAdapter({ initTimeoutMs: 5000 });
      const states: string[] = [];
      adapter.on('state', (evt) => states.push(evt.state));

      const pendingConnect = adapter.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime`,
        credentials: { apiKey: 'test-key' },
      });
      await waitFor(() => connectedSockets === 2, 1000, 'second socket connected');

      // Start disconnect and immediately start a new connect concurrently
      const discPromise = adapter.disconnect();
      const reconnectPromise = adapter.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime`,
        credentials: { apiKey: 'test-key' },
      });

      await expect(pendingConnect).rejects.toThrow(/连接已取消/);
      await Promise.all([discPromise, reconnectPromise]);
      await waitFor(() => closedSockets === 2, 1000, 'cancelled socket closed');

      // Older disconnect MUST NOT have overwritten newer connection's listening state
      expect(adapter.isConnected).toBe(true);
      expect(states[states.length - 1]).toBe('listening');
      await adapter.disconnect();
    } finally {
      await mock.close();
    }
  });
});

describe('QwenOmniRealtimeAdapter full-duplex barge-in, cancellation, and diagnostics', () => {
  it('defers follow-up sendText(B) across interrupted A, retries on active-response collision, and blocks interrupted VAD turn before sendText(B)', async () => {
    const clientMessages: Array<Record<string, unknown>> = [];
    let serverSocket: WsSocket | null = null;

    const mock = await startMockQwenServer((ws) => {
      serverSocket = ws;
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        clientMessages.push(parsed);
        if (parsed.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated', session: parsed.session }));
        }
      });
    });

    const adapter = new QwenOmniRealtimeAdapter();
    const receivedAudio: Buffer[] = [];
    const receivedTranscripts: Array<{ role: string; text: string; isFinal: boolean }> = [];
    const interruptedReasons: string[] = [];
    const receivedErrors: string[] = [];
    const stateHistory: string[] = [];
    let closedReason = '';

    adapter.on('audio', (evt) => receivedAudio.push(evt.pcm16));
    adapter.on('transcript', (evt) =>
      receivedTranscripts.push({ role: evt.role, text: evt.text, isFinal: evt.isFinal }),
    );
    adapter.on('interrupted', (evt) => interruptedReasons.push(evt.reason));
    adapter.on('error', (evt) => receivedErrors.push(evt.message));
    adapter.on('state', (evt) => stateHistory.push(evt.state));
    adapter.on('closed', (evt) => {
      closedReason = evt.reason || '';
    });

    try {
      await adapter.connect({
        model: 'qwen3.8-omni-flash-realtime',
        voice: 'Tina',
        systemPrompt: '你是个人助理小云',
        endpoint: `http://127.0.0.1:${mock.port}/api/v1`,
        credentials: { apiKey: 'test-dashscope-key' },
      });

      const audioA = generateSinePcm16(440, 50, 24000);
      const audioB = generateSinePcm16(880, 50, 24000);

      // 1. sendText(A) -> interrupt() -> sendText(B):
      // B's response.create is deferred until resp_A finishes cancelling!
      adapter.sendText('旧问题A');
      adapter.interrupt();
      adapter.sendText('新问题B');

      await waitFor(
        () => clientMessages.filter((m) => m.type === 'conversation.item.create').length === 2,
        1000,
        'two user items created',
      );
      // Only A's response.create has been sent so far (B is deferred)
      expect(clientMessages.filter((m) => m.type === 'response.create').length).toBe(1);

      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_A' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_A',
          delta: audioA.toString('base64'),
        }),
      );
      await waitFor(
        () => clientMessages.filter((m) => m.type === 'response.cancel').length === 1,
        1000,
        'cancel sent for resp_A',
      );

      // Once resp_A terminates, B's deferred response.create is automatically dispatched!
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_A', status: 'cancelled' },
        }),
      );
      await waitFor(
        () => clientMessages.filter((m) => m.type === 'response.create').length === 2,
        1000,
        'deferred response.create dispatched for B',
      );

      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_B' } }),
      );
      // Stale resp_A audio after resp_B started is still dropped
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_A',
          delta: audioA.toString('base64'),
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_B',
          delta: audioB.toString('base64'),
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio_transcript.done',
          response_id: 'resp_B',
          transcript: '这是新回复B',
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_B', status: 'completed' },
        }),
      );
      await waitFor(
        () =>
          receivedAudio.length === 1 &&
          receivedTranscripts.some((t) => t.text === '这是新回复B') &&
          stateHistory[stateHistory.length - 1] === 'listening',
        1000,
        'resp_B completed cleanly',
      );
      expect(receivedAudio[0]!.equals(audioB)).toBe(true);

      // 2. speech_stopped -> interrupt() -> sendText(C):
      // Even if an OLDER user text acknowledgement arrives before interrupted VAD turn V,
      // V is still cancelled & dropped; and if C's collision error arrives AFTER V's response.done,
      // C retries immediately without stalling!
      const respCreatesBeforeVad = clientMessages.filter(
        (m) => m.type === 'response.create',
      ).length;
      serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'thinking',
        1000,
        'speech_stopped thinking',
      );
      adapter.interrupt();
      adapter.sendText('新问题C');
      await waitFor(
        () =>
          clientMessages.filter((m) => m.type === 'response.create').length ===
          respCreatesBeforeVad + 1,
        1000,
        'initial response.create for C',
      );

      // Older user text item ack (for A, seq=1) arrives BEFORE resp_VAD -> must NOT clear VAD cancel guard!
      serverSocket!.send(
        JSON.stringify({
          type: 'conversation.item.created',
          item: {
            id: 'item_user_A',
            role: 'user',
            content: [{ type: 'input_text', text: '旧问题A' }],
          },
        }),
      );
      // Interrupted VAD response arrives BEFORE C's ack (seq=3) -> cancelled & dropped
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_VAD' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_VAD',
          delta: audioA.toString('base64'),
        }),
      );
      // resp_VAD finishes BEFORE C's collision error arrives
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_VAD', status: 'cancelled' },
        }),
      );
      // Provider acks B (seq=2) and C (seq=3), then delivers delayed collision error for C
      serverSocket!.send(
        JSON.stringify({
          type: 'conversation.item.created',
          item: {
            id: 'item_user_B',
            role: 'user',
            content: [{ type: 'input_text', text: '新问题B' }],
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'conversation.item.created',
          item: {
            id: 'item_user_C',
            role: 'user',
            content: [{ type: 'input_text', text: '新问题C' }],
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: {
            code: 'conversation_already_has_active_response',
            message: 'Active response in progress',
          },
        }),
      );
      // Even though response.done(resp_VAD) already happened earlier, collision handler flushes retry!
      await waitFor(
        () =>
          clientMessages.filter((m) => m.type === 'response.create').length ===
          respCreatesBeforeVad + 2,
        1000,
        'automatic retry of response.create for C after late collision error',
      );
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_C' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_C',
          delta: audioB.toString('base64'),
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_C', status: 'completed' },
        }),
      );
      await waitFor(() => receivedAudio.length === 2, 1000, 'resp_C audio played');
      expect(receivedAudio[1]!.equals(audioB)).toBe(true);
      expect(receivedErrors).toEqual([]);

      // 2b. Two rapid text sends after a VAD interrupt (no VAD response):
      // the VAD cancel guard stays anchored to the first post-interrupt text item
      // so A is NOT falsely cancelled and B flushes after A completes.
      const respCreatesBeforeDouble = clientMessages.filter(
        (m) => m.type === 'response.create',
      ).length;
      serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'thinking',
        1000,
        'second speech_stopped thinking',
      );
      adapter.interrupt();
      adapter.sendText('快速消息1');
      adapter.sendText('快速消息2');
      await waitFor(
        () =>
          clientMessages.filter((m) => m.type === 'response.create').length ===
          respCreatesBeforeDouble + 1,
        1000,
        'first rapid text response.create',
      );
      // Ack message 1 and start its response BEFORE message 2 is acknowledged
      serverSocket!.send(
        JSON.stringify({
          type: 'conversation.item.created',
          item: {
            id: 'item_rapid_1',
            role: 'user',
            content: [{ type: 'input_text', text: '快速消息1' }],
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_rapid_1' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_rapid_1',
          delta: audioB.toString('base64'),
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_rapid_1', status: 'completed' },
        }),
      );
      await waitFor(
        () =>
          receivedAudio.length === 3 &&
          clientMessages.filter((m) => m.type === 'response.create').length ===
            respCreatesBeforeDouble + 2,
        1000,
        'rapid message 1 played and message 2 flushed',
      );
      // Complete message 2 cleanly
      serverSocket!.send(
        JSON.stringify({
          type: 'conversation.item.created',
          item: {
            id: 'item_rapid_2',
            role: 'user',
            content: [{ type: 'input_text', text: '快速消息2' }],
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_rapid_2' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_rapid_2', status: 'completed' },
        }),
      );
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'listening',
        1000,
        'rapid message 2 completed',
      );

      // 3. Voice barge-in does NOT send response.cancel or input_audio_buffer.clear
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_D' } }),
      );
      const cancelCountBeforeVoice = clientMessages.filter(
        (m) => m.type === 'response.cancel',
      ).length;
      const clearCountBeforeVoice = clientMessages.filter(
        (m) => m.type === 'input_audio_buffer.clear',
      ).length;
      serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
      serverSocket!.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_D', status: 'cancelled' },
        }),
      );
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'thinking',
        1000,
        'thinking state preserved after late cancelled response.done',
      );
      expect(clientMessages.filter((m) => m.type === 'response.cancel').length).toBe(
        cancelCountBeforeVoice,
      );
      expect(clientMessages.filter((m) => m.type === 'input_audio_buffer.clear').length).toBe(
        clearCountBeforeVoice,
      );
      expect(interruptedReasons).toEqual(['manual', 'manual', 'manual', 'user_speech']);

      // 4. Provider-only cancellation restores listening state and blocks late deltas
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_E' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_E',
          delta: audioA.toString('base64'),
        }),
      );
      await waitFor(() => receivedAudio.length === 4, 1000, 'resp_E audio');
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_E', status: 'cancelled' },
        }),
      );
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'listening',
        1000,
        'provider cancellation restores listening',
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.audio.delta',
          response_id: 'resp_E',
          delta: audioA.toString('base64'),
        }),
      );

      // 5. Error cleared after a later successful turn so empty close is clean
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: { code: 'rate_limit', message: 'Transient error' },
        }),
      );
      await waitFor(() => receivedErrors.length === 1, 1000, 'transient error');
      serverSocket!.send(
        JSON.stringify({ type: 'response.created', response: { id: 'resp_F' } }),
      );
      serverSocket!.send(
        JSON.stringify({
          type: 'response.done',
          response: { id: 'resp_F', status: 'completed' },
        }),
      );
      await waitFor(
        () => stateHistory[stateHistory.length - 1] === 'listening',
        1000,
        'resp_F completed',
      );
      expect(receivedAudio.length).toBe(4);

      serverSocket!.close(1000);
      await waitFor(() => closedReason.length > 0, 1000, 'empty close event');
      expect(closedReason).toBe('code=1000');
    } finally {
      await adapter.disconnect();
      await mock.close();
    }
  });

  it('preserves explicit close code+reason and empty-close upstream error context', async () => {
    let serverSocket: WsSocket | null = null;
    const mock = await startMockQwenServer((ws) => {
      serverSocket = ws;
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated', session: parsed.session }));
        }
      });
    });

    const adapter1 = new QwenOmniRealtimeAdapter();
    let closed1 = '';
    adapter1.on('closed', (evt) => {
      closed1 = evt.reason || '';
    });

    const adapter2 = new QwenOmniRealtimeAdapter();
    let closed2 = '';
    adapter2.on('error', () => {});
    adapter2.on('closed', (evt) => {
      closed2 = evt.reason || '';
    });

    try {
      await adapter1.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime`,
        credentials: { apiKey: 'test-key' },
      });
      serverSocket!.close(1008, 'policy violation');
      await waitFor(() => closed1.length > 0, 1000, 'explicit close reason');
      expect(closed1).toBe('code=1008 (policy violation)');

      await adapter2.connect({
        model: 'qwen3.8-omni-flash-realtime',
        endpoint: `ws://127.0.0.1:${mock.port}/api-ws/v1/realtime`,
        credentials: { apiKey: 'test-key' },
      });
      serverSocket!.send(
        JSON.stringify({
          type: 'error',
          error: { code: 'invalid_api_key', message: 'Key expired' },
        }),
      );
      serverSocket!.close();
      await waitFor(() => closed2.length > 0, 1000, 'empty close with error');
      expect(closed2).toContain('[invalid_api_key] Key expired');
    } finally {
      await adapter1.disconnect();
      await adapter2.disconnect();
      await mock.close();
    }
  });
});
