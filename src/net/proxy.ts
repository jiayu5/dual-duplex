import { HttpsProxyAgent } from 'https-proxy-agent';

/**
 * Resolves an outbound HTTP/HTTPS proxy agent for WebSocket (`ws`) connections.
 * Node's `ws` library ignores HTTP(S)_PROXY env vars by default, so we pass an
 * explicit HttpsProxyAgent when a proxy URL is configured.
 */
export function resolveWsProxyAgent(explicitProxyUrl?: string): HttpsProxyAgent<string> | undefined {
  const proxyUrl = (
    explicitProxyUrl ||
    process.env.OPENAI_PROXY_URL ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  ).trim();

  if (!proxyUrl) return undefined;

  try {
    new URL(proxyUrl);
    return new HttpsProxyAgent(proxyUrl);
  } catch {
    return undefined;
  }
}
