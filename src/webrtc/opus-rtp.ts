import { randomInt } from 'node:crypto';
import OpusScript from 'opusscript';
import { RtpHeader, RtpPacket } from 'werift';
import {
  CLIENT_DOWNLINK_SAMPLE_RATE,
  CLIENT_UPLINK_SAMPLE_RATE,
  resamplePcm16,
} from '../audio/pcm.js';

export const WEBRTC_OPUS_SAMPLE_RATE = 48000;
export const WEBRTC_OPUS_FRAME_MS = 20;
export const WEBRTC_OPUS_FRAME_SAMPLES =
  (WEBRTC_OPUS_SAMPLE_RATE * WEBRTC_OPUS_FRAME_MS) / 1000; // 960 samples
export const WEBRTC_OPUS_FRAME_BYTES = WEBRTC_OPUS_FRAME_SAMPLES * 2; // 1920 bytes (PCM16 mono)

/**
 * Bidirectional Opus <-> PCM16 codec and 20ms RTP pacer for WebRTC audio tracks.
 *
 * - Uplink (Browser -> Gateway): decodes incoming Opus RTP payload (48kHz mono)
 *   and resamples to 16kHz PCM16 for `DuplexSession`.
 * - Downlink (Gateway -> Browser): resamples 24kHz PCM16 to 48kHz, slices into
 *   exact 20ms frames (960 samples), encodes to Opus, and paces RTP packets every 20ms.
 * - `flush()` drops all queued outbound frames immediately on barge-in.
 */
export class OpusRtpBridge {
  private readonly encoder: OpusScript;
  private readonly decoder: OpusScript;
  private readonly ssrc: number;

  private payloadType: number;
  private sequenceNumber: number;
  private timestamp: number;
  private lastPacketSentAt = 0;
  private nextMarker = true;
  private closed = false;

  private remainder: Buffer = Buffer.alloc(0);
  private readonly outboundQueue: Buffer[] = [];
  private pacerTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly onOutboundRtp: (packet: RtpPacket) => void,
    payloadType = 111,
  ) {
    this.encoder = new OpusScript(WEBRTC_OPUS_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
    this.decoder = new OpusScript(WEBRTC_OPUS_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
    this.payloadType = payloadType;
    this.ssrc = randomInt(1, 0x7fffffff);
    this.sequenceNumber = randomInt(0, 0xffff);
    this.timestamp = randomInt(0, 0x7fffffff);
  }

  setPayloadType(pt: number): void {
    if (Number.isInteger(pt) && pt >= 0 && pt <= 127) {
      this.payloadType = pt;
    }
  }

  /**
   * Decodes an incoming Opus RTP payload into 16kHz mono PCM16 for DuplexSession.
   */
  decodeUplinkOpusTo16kPcm(opusPayload: Buffer): Buffer {
    if (this.closed || opusPayload.length === 0) {
      return Buffer.alloc(0);
    }
    try {
      const pcm48k = this.decoder.decode(opusPayload);
      if (!pcm48k || pcm48k.length === 0) return Buffer.alloc(0);
      return resamplePcm16(pcm48k, WEBRTC_OPUS_SAMPLE_RATE, CLIENT_UPLINK_SAMPLE_RATE);
    } catch {
      return Buffer.alloc(0);
    }
  }

  /**
   * Enqueues 24kHz mono PCM16 assistant audio for paced 20ms Opus RTP transmission.
   */
  enqueueDownlink24kPcm(pcm24k: Buffer): void {
    if (this.closed || pcm24k.length === 0) return;

    const pcm48k = resamplePcm16(pcm24k, CLIENT_DOWNLINK_SAMPLE_RATE, WEBRTC_OPUS_SAMPLE_RATE);
    const combined =
      this.remainder.length > 0 ? Buffer.concat([this.remainder, pcm48k]) : pcm48k;

    let offset = 0;
    while (offset + WEBRTC_OPUS_FRAME_BYTES <= combined.length) {
      this.outboundQueue.push(combined.subarray(offset, offset + WEBRTC_OPUS_FRAME_BYTES));
      offset += WEBRTC_OPUS_FRAME_BYTES;
    }
    this.remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);

    this.ensurePacerRunning();
  }

  /**
   * Pads and flushes any partial trailing (<20ms) PCM frame at normal turn end
   * so it plays out cleanly instead of prepending to the next turn.
   */
  flushTrailing(): void {
    if (this.closed || this.remainder.length === 0) return;
    const padded = Buffer.alloc(WEBRTC_OPUS_FRAME_BYTES);
    this.remainder.copy(padded, 0, 0, Math.min(this.remainder.length, WEBRTC_OPUS_FRAME_BYTES));
    this.remainder = Buffer.alloc(0);
    this.outboundQueue.push(padded);
    this.ensurePacerRunning();
  }

  /**
   * Immediately drops all queued outbound frames (called on barge-in / interruption).
   */
  flush(): void {
    this.outboundQueue.length = 0;
    this.remainder = Buffer.alloc(0);
    this.nextMarker = true;
    this.stopPacer();
  }

  get queuedFrameCount(): number {
    return this.outboundQueue.length;
  }

  private ensurePacerRunning(): void {
    if (this.pacerTimer || this.closed) return;
    // Send the first frame immediately for minimum TTFB, then pace every 20ms
    this.tick();
    if (this.outboundQueue.length > 0 && !this.closed) {
      this.pacerTimer = setInterval(() => this.tick(), WEBRTC_OPUS_FRAME_MS);
      this.pacerTimer.unref?.();
    }
  }

  private stopPacer(): void {
    if (this.pacerTimer) {
      clearInterval(this.pacerTimer);
      this.pacerTimer = null;
    }
  }

  private tick(): void {
    if (this.closed) {
      this.stopPacer();
      return;
    }

    const frame = this.outboundQueue.shift();
    if (!frame) {
      this.nextMarker = true;
      this.stopPacer();
      return;
    }

    let opusPayload: Buffer;
    try {
      opusPayload = this.encoder.encode(frame, WEBRTC_OPUS_FRAME_SAMPLES);
    } catch {
      return;
    }

    const now = performance.now();
    if (this.nextMarker && this.lastPacketSentAt > 0) {
      const elapsedMs = Math.max(WEBRTC_OPUS_FRAME_MS, now - this.lastPacketSentAt);
      const elapsedSamples = Math.round((elapsedMs * WEBRTC_OPUS_SAMPLE_RATE) / 1000);
      this.timestamp = (this.timestamp + elapsedSamples) >>> 0;
    }

    const header = new RtpHeader({
      payloadType: this.payloadType,
      sequenceNumber: this.sequenceNumber,
      timestamp: this.timestamp,
      ssrc: this.ssrc,
      marker: this.nextMarker,
    });
    this.nextMarker = false;
    this.lastPacketSentAt = now;
    this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
    this.timestamp = (this.timestamp + WEBRTC_OPUS_FRAME_SAMPLES) >>> 0;

    this.onOutboundRtp(new RtpPacket(header, opusPayload));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    try {
      this.encoder.delete();
    } catch {
      // ignore
    }
    try {
      this.decoder.delete();
    } catch {
      // ignore
    }
  }
}
