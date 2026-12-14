import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createDefaultRegistry, type AdapterRegistry } from './adapters/registry.js';
import { getEnvConfiguredProviders, loadAppConfig } from './config.js';
import { DuplexSession } from './session/duplex-session.js';
import { parseControlMessage, WebRtcSessionPeer } from './webrtc/webrtc-peer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MAX_JSON_BODY_BYTES = 128 * 1024;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export interface DuplexServerInstance {
  server: http.Server;
  wss: WebSocketServer;
  registry: AdapterRegistry;
  close(): Promise<void>;
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // non-browser clients (CLI, tests)
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }

  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON body');
  }
  return parsed as Record<string, unknown>;
}

export function createDuplexServer(customRegistry?: AdapterRegistry): DuplexServerInstance {
  const appConfig = loadAppConfig();
  const registry = customRegistry ?? createDefaultRegistry();
  const peers = new Map<string, WebRtcSessionPeer>();

  const server = http.createServer(async (req, res) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (reqUrl.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, transport: 'webrtc' }));
      return;
    }

    if (reqUrl.pathname === '/api/providers') {
      const envConfigured = getEnvConfiguredProviders();
      const providers = registry.listCapabilities().map((cap) => ({
        ...cap,
        envConfigured: envConfigured[cap.id] ?? false,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          defaultProvider: appConfig.defaultProvider,
          defaultSystemPrompt: appConfig.defaultSystemPrompt,
          transport: 'webrtc',
          providers,
        }),
      );
      return;
    }

    // WebRTC SDP Offer/Answer signaling endpoint
    if (req.method === 'POST' && reqUrl.pathname === '/api/webrtc/offer') {
      if (!isAllowedOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Forbidden origin' }));
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Bad Request' }));
        return;
      }

      const sdp = typeof body.sdp === 'string' ? body.sdp : '';
      if (!sdp) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Missing offer SDP' }));
        return;
      }

      const peer = new WebRtcSessionPeer(registry, appConfig.defaultSystemPrompt, (peerId) => {
        peers.delete(peerId);
      });
      peers.set(peer.id, peer);

      try {
        const answer = await peer.acceptOffer(sdp);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(answer));
      } catch (err) {
        await peer.close().catch(() => {});
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'WebRTC negotiation failed',
          }),
        );
      }
      return;
    }

    // Explicit WebRTC peer hangup endpoint
    if (req.method === 'DELETE' && reqUrl.pathname.startsWith('/api/webrtc/peer/')) {
      if (!isAllowedOrigin(req.headers.origin)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let peerId: string;
      try {
        peerId = decodeURIComponent(reqUrl.pathname.slice('/api/webrtc/peer/'.length));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid peer ID encoding' }));
        return;
      }
      const peer = peers.get(peerId);
      if (peer) {
        await peer.close().catch(() => {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Serve static files from public/
    const relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, relPath);

    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      const content = await readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not Found');
    }
  });

  // Optional raw WebSocket endpoint retained for headless/CLI tooling
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info: { origin: string }) => isAllowedOrigin(info.origin),
  });

  wss.on('connection', (ws) => {
    const session = new DuplexSession(
      registry,
      {
        sendJson(payload) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(payload));
          }
        },
        sendBinary(data) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(data, { binary: true });
          }
        },
      },
      appConfig.defaultSystemPrompt,
    );

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        session.handleClientAudio(buf);
        return;
      }

      const parsed = parseControlMessage(data.toString('utf8'));
      if (!parsed) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: '无效的控制指令格式' }));
        }
        return;
      }

      session.handleControlMessage(parsed).catch((err) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
              recoverable: true,
            }),
          );
        }
      });
    });

    ws.on('error', () => {
      void session.destroy();
    });

    ws.on('close', () => {
      void session.destroy();
    });
  });

  return {
    server,
    wss,
    registry,
    async close() {
      await Promise.all([...peers.values()].map((p) => p.close().catch(() => {})));
      peers.clear();
      for (const client of wss.clients) {
        client.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const appConfig = loadAppConfig();
  const instance = createDuplexServer();
  instance.server.listen(appConfig.port, appConfig.host, () => {
    console.log(
      `\n[Dual-Duplex Agent] Running at http://${appConfig.host}:${appConfig.port} (WebRTC Opus/UDP)\n` +
        `[Dual-Duplex Agent] Default provider: ${appConfig.defaultProvider}\n`,
    );
  });
}
