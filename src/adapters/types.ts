export type ProviderId = 'openai' | 'gateway-openai' | 'gemini' | 'qwen' | 'doubao' | 'mock';

export type AgentState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

export interface ProviderCredentialField {
  key: string;
  label: string;
  secret?: boolean;
  placeholder?: string;
  required?: boolean;
}

export interface AdapterCapabilities {
  id: ProviderId;
  displayName: string;
  description: string;
  inputSampleRate: number;
  outputSampleRate: number;
  supportsTextInput: boolean;
  supportsBargeIn: boolean;
  defaultModel: string;
  defaultVoice: string;
  availableModels: string[];
  availableVoices: string[];
  credentialFields: ProviderCredentialField[];
}

export interface AdapterSessionConfig {
  model?: string;
  voice?: string;
  systemPrompt?: string;
  endpoint?: string;
  credentials?: Record<string, string>;
}

export interface AudioChunkEvent {
  pcm16: Buffer;
  sampleRate: number;
}

export interface TranscriptEvent {
  role: 'user' | 'assistant';
  text: string;
  isFinal: boolean;
  itemId?: string;
}

export interface InterruptionEvent {
  reason: 'user_speech' | 'manual';
}

export interface AdapterErrorEvent {
  code?: string;
  message: string;
  recoverable?: boolean;
}

export interface AdapterEventMap {
  ready: { provider: ProviderId; model: string; voice: string };
  audio: AudioChunkEvent;
  transcript: TranscriptEvent;
  interrupted: InterruptionEvent;
  state: { state: AgentState };
  error: AdapterErrorEvent;
  closed: { reason?: string };
}

export type AdapterEventName = keyof AdapterEventMap;
export type AdapterEventListener<K extends AdapterEventName> = (
  payload: AdapterEventMap[K],
) => void;

export interface RealtimeModelAdapter {
  readonly capabilities: AdapterCapabilities;
  readonly isConnected: boolean;

  on<K extends AdapterEventName>(event: K, listener: AdapterEventListener<K>): this;
  off<K extends AdapterEventName>(event: K, listener: AdapterEventListener<K>): this;

  connect(config: AdapterSessionConfig): Promise<void>;
  sendAudio(pcm16: Buffer): void;
  sendText(text: string): void;
  interrupt(): void;
  updateConfig(patch: Partial<AdapterSessionConfig>): void;
  disconnect(): Promise<void>;
}

export type AdapterFactory = () => RealtimeModelAdapter;
