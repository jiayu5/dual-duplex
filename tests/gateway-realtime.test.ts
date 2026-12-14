import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { GatewayRealtimeAdapter } from '../src/adapters/gateway-realtime.js';
import { RealtimeModelResolver } from '../src/adapters/openai-models.js';
import { LlmKeyExchanger } from '../src/auth/llm-key-exchanger.js';
import { generateSinePcm16 } from '../src/audio/pcm.js';

describe('LlmKeyExchanger (standalone POST /llm/key module)', () => {
  it('exchanges, caches in memory, coalesces concurrent requests, and invalidates cleanly', async () => {
    const exchanger = new LlmKeyExchanger();
    let calls = 0;

    const fakeFetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        json: async () => ({
          data: {
            key: `vkey_${calls}`,
            expires_in: 600,
            renew_after: 300,
            base_urls: { openai: 'https://gw.example.test/v1/' },
          },
        }),
      };
    }) as unknown as typeof fetch;

    const req = {
      authServerUrl: 'https://auth.example.test',
      userToken: 'jwt-abc',
      clientId: 'cli-1',
      fetchImpl: fakeFetch,
    };

    // Concurrent calls coalesce into a single HTTP request
    const [g1, g2] = await Promise.all([exchanger.getGrant(req), exchanger.getGrant(req)]);
    expect(calls).toBe(1);
    expect(g1.key).toBe('vkey_1');
    expect(g2.key).toBe('vkey_1');
    expect(g1.openaiBaseUrl).toBe('https://gw.example.test/v1');

    // Cached call does not re-fetch
    const g3 = await exchanger.getGrant(req);
    expect(calls).toBe(1);
    expect(g3.key).toBe('vkey_1');

    // Invalidation forces fresh exchange
    exchanger.invalidate(req);
    const g4 = await exchanger.getGrant(req);
    expect(calls).toBe(2);
    expect(g4.key).toBe('vkey_2');
  });

  it('refuses to send server .env token to a client-supplied authServerUrl', async () => {
    const prevToken = process.env.GATEWAY_USER_TOKEN;
    const prevClientId = process.env.GATEWAY_CLIENT_ID;
    process.env.GATEWAY_USER_TOKEN = 'server-jwt-secret';
    process.env.GATEWAY_CLIENT_ID = 'server-client-id';

    try {
      const adapter = new GatewayRealtimeAdapter();
      await expect(
        adapter.connect({
          credentials: { authServerUrl: 'https://untrusted-auth.example.test' },
        }),
      ).rejects.toThrow(/自定义 Auth Server URL/);
    } finally {
      if (prevToken === undefined) delete process.env.GATEWAY_USER_TOKEN;
      else process.env.GATEWAY_USER_TOKEN = prevToken;
      if (prevClientId === undefined) delete process.env.GATEWAY_CLIENT_ID;
      else process.env.GATEWAY_CLIENT_ID = prevClientId;
    }
  });
});

describe('GatewayRealtimeAdapter end-to-end (POST /llm/key -> /v1/model/info -> WS /v1/realtime)', () => {
  it('exchanges short-lived key, discovers realtime model, and streams audio without touching other adapters', async () => {
    let gatewayPort = 0;

    // Combined mock HTTP server acting as both Auth Server (/llm/key) and LiteLLM Gateway (/v1/model/info + WS /v1/realtime)
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/llm/key') {
        expect(req.headers.authorization).toBe('Bearer user-jwt-token');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              key: 'ephemeral-virtual-key',
              expires_in: 300,
              renew_after: 150,
              base_urls: {
                openai: `http://127.0.0.1:${gatewayPort}/v1`,
              },
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/model/info') {
        expect(req.headers.authorization).toBe('Bearer ephemeral-virtual-key');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { model_name: 'gpt-realtime-2.1', model_info: { mode: 'realtime', blocked: true } },
              { model_name: 'gpt-realtime-1.5', model_info: { mode: 'realtime', blocked: false } },
            ],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({ server, path: '/v1/realtime' });
    let wsAuth = '';
    let wsUrl = '';

    wss.on('connection', (ws, req) => {
      wsAuth = String(req.headers.authorization || '');
      wsUrl = String(req.url || '');
      const sample = generateSinePcm16(440, 100, 24000);
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_gw_1' } }));
      ws.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          response_id: 'resp_gw_1',
          item_id: 'item_gw_1',
          content_index: 0,
          delta: sample.toString('base64'),
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    gatewayPort = addr.port;

    const adapter = new GatewayRealtimeAdapter({
      keyExchanger: new LlmKeyExchanger(),
      modelResolver: new RealtimeModelResolver(),
    });

    let readyProvider = '';
    let readyModel = '';
    let receivedAudioBytes = 0;

    adapter.on('ready', (evt) => {
      readyProvider = evt.provider;
      readyModel = evt.model;
    });
    adapter.on('audio', (evt) => {
      receivedAudioBytes += evt.pcm16.length;
    });

    try {
      await adapter.connect({
        credentials: {
          authServerUrl: `http://127.0.0.1:${gatewayPort}`,
          userToken: 'user-jwt-token',
          clientId: 'test-client-1',
        },
      });

      await new Promise((r) => setTimeout(r, 50));

      expect(readyProvider).toBe('gateway-openai');
      expect(readyModel).toBe('gpt-realtime-1.5');
      expect(wsAuth).toBe('Bearer ephemeral-virtual-key');
      expect(wsUrl).toContain('model=gpt-realtime-1.5');
      expect(receivedAudioBytes).toBeGreaterThan(0);
    } finally {
      await adapter.disconnect();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
