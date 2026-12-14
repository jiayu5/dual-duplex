import 'dotenv/config';
import type { ProviderId } from './adapters/types.js';

export interface AppConfig {
  host: string;
  port: number;
  defaultProvider: ProviderId;
  defaultSystemPrompt: string;
}

const VALID_PROVIDERS: Set<string> = new Set([
  'openai',
  'gateway-openai',
  'gemini',
  'qwen',
  'doubao',
  'mock',
]);

export function loadAppConfig(): AppConfig {
  const rawProvider = (process.env.DEFAULT_PROVIDER ?? 'mock').trim().toLowerCase();
  const defaultProvider: ProviderId = VALID_PROVIDERS.has(rawProvider)
    ? (rawProvider as ProviderId)
    : 'mock';

  const port = Number.parseInt(process.env.PORT ?? '3000', 10);
  const host = (process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';

  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    defaultProvider,
    defaultSystemPrompt:
      '你是一个自然、聪明、反应敏捷的全双工语音对话助手。请用口语化、简洁、有温度的方式回答，避免长篇大论和 Markdown 符号，随时准备接受用户的插话与打断。默认请始终使用简体中文回答，除非用户明确要求使用其他语言。',
  };
}

export function getEnvConfiguredProviders(): Record<ProviderId, boolean> {
  return {
    mock: true,
    openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
    'gateway-openai': Boolean(
      process.env.GATEWAY_AUTH_SERVER_URL?.trim() &&
        process.env.GATEWAY_USER_TOKEN?.trim() &&
        process.env.GATEWAY_CLIENT_ID?.trim(),
    ),
    gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
    qwen: Boolean(process.env.DASHSCOPE_API_KEY?.trim()),
    doubao: Boolean(
      process.env.DOUBAO_API_KEY?.trim() ||
        (process.env.DOUBAO_APP_ID?.trim() && process.env.DOUBAO_ACCESS_KEY?.trim()),
    ),
  };
}
