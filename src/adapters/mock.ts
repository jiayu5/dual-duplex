import { computePcm16Rms, generateSinePcm16 } from '../audio/pcm.js';
import { BaseRealtimeAdapter } from './base.js';
import type { AdapterCapabilities, AdapterSessionConfig } from './types.js';

/**
 * Local zero-API-key full-duplex mock adapter.
 * Lets developers immediately test microphone streaming, VAD barge-in,
 * audio playback, transcript streaming, and live adapter hot-switching
 * without configuring any cloud API keys.
 */
export class MockEchoAdapter extends BaseRealtimeAdapter {
  readonly capabilities: AdapterCapabilities = {
    id: 'mock',
    displayName: '本地 Mock 全双工模拟器（免 Key）',
    description: '无需 API Key，本地模拟 VAD 语音检测、打断（Barge-in）与流式音频回放，适合先验证链路',
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    supportsTextInput: true,
    supportsBargeIn: true,
    defaultModel: 'local-duplex-sim-v1',
    defaultVoice: 'warm-chime',
    availableModels: ['local-duplex-sim-v1'],
    availableVoices: ['warm-chime', 'bright-chime'],
    credentialFields: [],
  };

  private speechFrames = 0;
  private silenceFrames = 0;
  private userSpeaking = false;
  private replyTimer: ReturnType<typeof setInterval> | null = null;
  private pendingChunks: Buffer[] = [];
  private isSpeakingReply = false;

  async connect(config: AdapterSessionConfig): Promise<void> {
    this.sessionConfig = { ...config };
    this.connected = true;
    this.setState('listening');
    this.emit('ready', {
      provider: 'mock',
      model: config.model || this.capabilities.defaultModel,
      voice: config.voice || this.capabilities.defaultVoice,
    });
  }

  sendAudio(pcm16: Buffer): void {
    if (!this.connected || pcm16.length === 0) return;

    const rms = computePcm16Rms(pcm16);
    const speechThreshold = 0.025;

    if (rms > speechThreshold) {
      this.speechFrames += 1;
      this.silenceFrames = 0;

      // Trigger barge-in if user starts talking while assistant is speaking
      if (this.isSpeakingReply && this.speechFrames >= 2) {
        this.cancelReply('user_speech');
      }

      if (!this.userSpeaking && this.speechFrames >= 2) {
        this.userSpeaking = true;
        this.setState('listening');
      }
    } else if (this.userSpeaking) {
      this.silenceFrames += 1;
      // ~480ms of silence at 40ms/frame triggers end-of-turn
      if (this.silenceFrames >= 12) {
        this.userSpeaking = false;
        this.speechFrames = 0;
        this.silenceFrames = 0;
        this.emit('transcript', {
          role: 'user',
          text: '（已检测到你的语音输入）',
          isFinal: true,
        });
        this.startSimulatedReply(
          '收到！当前运行在本地全双工模拟器中。你可以随时说话打断我，或在顶部直接切换到 OpenAI / Gemini / Qwen / 豆包。',
        );
      }
    }
  }

  sendText(text: string): void {
    const trimmed = text.trim();
    if (!this.connected || !trimmed) return;
    if (this.isSpeakingReply) {
      this.cancelReply('manual');
    }
    this.emit('transcript', { role: 'user', text: trimmed, isFinal: true });
    this.startSimulatedReply(`本地模拟器已收到：「${trimmed}」。全双工链路工作正常！`);
  }

  interrupt(): void {
    if (!this.connected) return;
    this.cancelReply('manual');
  }

  updateConfig(patch: Partial<AdapterSessionConfig>): void {
    this.sessionConfig = { ...this.sessionConfig, ...patch };
  }

  async disconnect(): Promise<void> {
    this.clearReplyTimer();
    this.connected = false;
    this.isSpeakingReply = false;
    this.userSpeaking = false;
    this.setState('idle');
  }

  private cancelReply(reason: 'user_speech' | 'manual'): void {
    this.clearReplyTimer();
    this.pendingChunks = [];
    this.isSpeakingReply = false;
    this.emit('interrupted', { reason });
    this.setState('listening');
  }

  private startSimulatedReply(replyText: string): void {
    this.clearReplyTimer();
    this.setState('thinking');

    const baseFreq = this.sessionConfig.voice === 'bright-chime' ? 587.33 : 440;
    const notes = [baseFreq, baseFreq * 1.25, baseFreq * 1.5, baseFreq * 1.25];
    const fullAudio = Buffer.concat(
      notes.map((hz) => generateSinePcm16(hz, 240, this.capabilities.outputSampleRate, 0.14)),
    );

    // Slice into 80ms chunks (24000 * 2 bytes * 0.08 = 3840 bytes)
    const chunkBytes = 3840;
    this.pendingChunks = [];
    for (let offset = 0; offset < fullAudio.length; offset += chunkBytes) {
      this.pendingChunks.push(fullAudio.subarray(offset, offset + chunkBytes));
    }

    this.isSpeakingReply = true;
    this.setState('speaking');
    this.emit('transcript', { role: 'assistant', text: replyText, isFinal: true });

    this.replyTimer = setInterval(() => {
      if (!this.connected || this.pendingChunks.length === 0) {
        this.clearReplyTimer();
        this.isSpeakingReply = false;
        if (this.connected) {
          this.setState('listening');
        }
        return;
      }
      const chunk = this.pendingChunks.shift()!;
      this.emit('audio', {
        pcm16: chunk,
        sampleRate: this.capabilities.outputSampleRate,
      });
    }, 80);
  }

  private clearReplyTimer(): void {
    if (this.replyTimer) {
      clearInterval(this.replyTimer);
      this.replyTimer = null;
    }
  }
}
