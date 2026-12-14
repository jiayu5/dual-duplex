import { randomUUID } from 'node:crypto';
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCDataChannel,
} from 'werift';
import type { AdapterRegistry } from '../adapters/registry.js';
import {
  DuplexSession,
  type ClientControlMessage,
} from '../session/duplex-session.js';
import { OpusRtpBridge } from './opus-rtp.js';

const ICE_GATHER_TIMEOUT_MS = 2500;

const ALLOWED_CONTROL_TYPES = new Set([
  'session.start',
  'session.switch',
  'session.stop',
  'session.update',
  'input.text',
  'input.interrupt',
]);

export function parseControlMessage(raw: string): ClientControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.type !== 'string' || !ALLOWED_CONTROL_TYPES.has(obj.type)) {
    return null;
  }
  if (
    obj.config !== undefined &&
    (!obj.config || typeof obj.config !== 'object' || Array.isArray(obj.config))
  ) {
    return null;
  }
  if (
    obj.config &&
    typeof (obj.config as Record<string, unknown>).systemPrompt !== 'undefined' &&
    typeof (obj.config as Record<string, unknown>).systemPrompt !== 'string'
  ) {
    return null;
  }
  return obj as unknown as ClientControlMessage;
}

export interface WebRtcAnswerResult {
  peerId: string;
  sdp: string;
  type: 'answer';
}

/**
 * Wraps a single browser WebRTC RTCPeerConnection + DataChannel ("control") +
 * bidirectional Opus RTP audio track, bridging directly into `DuplexSession`.
 */
export class WebRtcSessionPeer {
  readonly id = randomUUID();
  private readonly pc: RTCPeerConnection;
  private readonly outboundTrack: MediaStreamTrack;
  private readonly opusBridge: OpusRtpBridge;
  private readonly session: DuplexSession;

  private controlChannel: RTCDataChannel | null = null;
  private closed = false;

  constructor(
    registry: AdapterRegistry,
    defaultSystemPrompt: string,
    private readonly onClosed?: (peerId: string) => void,
  ) {
    const iceServers = process.env.WEBRTC_ICE_SERVERS?.trim()
      ? process.env.WEBRTC_ICE_SERVERS.split(',')
          .map((u) => u.trim())
          .filter(Boolean)
          .map((urls) => ({ urls }))
      : [];

    this.pc = new RTCPeerConnection({
      iceServers,
      iceUseDefaultStunServer: false,
      iceUseIpv6: iceServers.length > 0,
      codecs: {
        audio: [
          new RTCRtpCodecParameters({
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: 2,
            payloadType: 111,
          }),
        ],
      },
    });

    this.outboundTrack = new MediaStreamTrack({ kind: 'audio' });
    this.opusBridge = new OpusRtpBridge((rtp) => {
      if (!this.closed) {
        this.outboundTrack.writeRtp(rtp);
      }
    }, 111);

    this.session = new DuplexSession(
      registry,
      {
        sendJson: (payload) => {
          if (payload.type === 'agent.interrupted' || payload.type === 'session.stopped') {
            this.opusBridge.flush();
          } else if (payload.type === 'agent.state' && payload.state === 'listening') {
            this.opusBridge.flushTrailing();
          }
          this.sendControlJson(payload);
        },
        sendBinary: (pcm24k) => {
          this.opusBridge.enqueueDownlink24kPcm(pcm24k);
        },
      },
      defaultSystemPrompt,
    );

    this.wirePeerEvents();
  }

  private wirePeerEvents(): void {
    this.pc.onDataChannel.subscribe((dc) => {
      if (dc.label !== 'control') return;
      this.controlChannel = dc;

      dc.onMessage.subscribe((data) => {
        const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
        const parsed = parseControlMessage(text);
        if (!parsed) {
          this.sendControlJson({ type: 'error', message: '无效的控制指令格式' });
          return;
        }
        this.session.handleControlMessage(parsed).catch((err) => {
          this.sendControlJson({
            type: 'error',
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
          });
        });
      });

      dc.stateChanged.subscribe((state) => {
        if (state === 'closed') {
          void this.close();
        }
      });
    });

    this.pc.onTrack.subscribe((track) => {
      if (track.kind !== 'audio') return;
      track.onReceiveRtp.subscribe((rtp) => {
        if (this.closed || !rtp.payload || rtp.payload.length === 0) return;
        const pcm16k = this.opusBridge.decodeUplinkOpusTo16kPcm(rtp.payload);
        if (pcm16k.length > 0) {
          this.session.handleClientAudio(pcm16k);
        }
      });
    });

    this.pc.connectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed') {
        void this.close();
      }
    });
  }

  async acceptOffer(offerSdp: string): Promise<WebRtcAnswerResult> {
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });

    // Attach our outbound Opus track to the negotiated audio transceiver (sendrecv)
    const audioTransceiver = this.pc
      .getTransceivers()
      .find((t) => t.kind === 'audio');

    if (audioTransceiver) {
      audioTransceiver.direction = 'sendrecv';
      await audioTransceiver.sender.replaceTrack(this.outboundTrack);
      const negotiatedOpus = audioTransceiver.codecs.find((c) =>
        c.mimeType.toLowerCase().includes('opus'),
      );
      if (negotiatedOpus?.payloadType !== undefined) {
        this.opusBridge.setPayloadType(negotiatedOpus.payloadType);
      }
    } else {
      this.pc.addTrack(this.outboundTrack);
    }

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await this.waitForIceGatheringComplete();

    const localSdp = this.pc.localDescription?.sdp;
    if (!localSdp) {
      throw new Error('WebRTC Answer SDP 生成失败');
    }

    return {
      peerId: this.id,
      sdp: localSdp,
      type: 'answer',
    };
  }

  private async waitForIceGatheringComplete(): Promise<void> {
    if (
      this.pc.iceGatheringState === 'complete' ||
      this.pc.localDescription?.sdp?.includes('a=candidate:')
    ) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        unsub?.();
        resolve();
      }, ICE_GATHER_TIMEOUT_MS);
      timer.unref?.();

      const { unSubscribe: unsub } = this.pc.iceGatheringStateChange.subscribe((state) => {
        if (state === 'complete') {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });
  }

  private sendControlJson(payload: Record<string, unknown>): void {
    if (this.closed) return;
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      try {
        this.controlChannel.send(JSON.stringify(payload));
      } catch {
        // ignore send errors during teardown
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.opusBridge.close();
    await this.session.destroy();
    try {
      await this.pc.close();
    } catch {
      // ignore close errors
    }
    this.onClosed?.(this.id);
  }
}
