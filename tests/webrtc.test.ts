import { describe, expect, it } from 'vitest';
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RtpPacket,
} from 'werift';
import { generateSinePcm16 } from '../src/audio/pcm.js';
import { createDuplexServer } from '../src/server.js';
import { OpusRtpBridge } from '../src/webrtc/opus-rtp.js';

describe('OpusRtpBridge', () => {
  it('encodes 24kHz PCM16 into paced Opus RTP packets, decodes back to 16kHz, and flushes on barge-in', () => {
    const packets: RtpPacket[] = [];
    const bridge = new OpusRtpBridge((pkt) => packets.push(pkt), 111);

    try {
      // 100ms of 24kHz PCM16 -> 5 frames of 20ms @ 48kHz
      const pcm24k = generateSinePcm16(440, 100, 24000, 0.3);
      bridge.enqueueDownlink24kPcm(pcm24k);

      // First frame is sent immediately; 4 remain queued
      expect(packets.length).toBe(1);
      expect(packets[0].header.payloadType).toBe(111);
      expect(packets[0].header.marker).toBe(true);
      expect(bridge.queuedFrameCount).toBe(4);

      // Decode the emitted Opus packet back to 16kHz PCM16 (20ms @ 16kHz = 320 samples = 640 bytes)
      const decoded16k = bridge.decodeUplinkOpusTo16kPcm(packets[0].payload);
      expect(decoded16k.length).toBe(640);

      // Flush drops all queued frames immediately
      bridge.flush();
      expect(bridge.queuedFrameCount).toBe(0);
    } finally {
      bridge.close();
    }
  });
});

describe('WebRTC SDP signaling & full-duplex media integration', () => {
  it('negotiates SDP via POST /api/webrtc/offer and streams Opus RTP + DataChannel control', async () => {
    const instance = createDuplexServer();
    await new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
    const addr = instance.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const clientPc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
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

    let peerId = '';
    try {
      const micTrack = new MediaStreamTrack({ kind: 'audio' });
      clientPc.addTrack(micTrack);

      const dc = clientPc.createDataChannel('control', { ordered: true });
      const receivedEvents: Array<Record<string, unknown>> = [];
      let receivedRtpPackets = 0;

      let resolveMedia!: () => void;
      const mediaDone = new Promise<void>((resolve) => {
        resolveMedia = resolve;
      });

      clientPc.onTrack.subscribe((remoteTrack) => {
        remoteTrack.onReceiveRtp.subscribe((rtp) => {
          if (rtp.payload.length > 0) {
            receivedRtpPackets += 1;
            if (receivedRtpPackets >= 2) {
              resolveMedia();
            }
          }
        });
      });

      dc.stateChanged.subscribe((state) => {
        if (state === 'open') {
          dc.send(JSON.stringify({ type: 'session.start', provider: 'mock' }));
        }
      });

      dc.onMessage.subscribe((data) => {
        const msg = JSON.parse(
          typeof data === 'string' ? data : Buffer.from(data).toString('utf8'),
        ) as Record<string, unknown>;
        receivedEvents.push(msg);
        if (msg.type === 'session.ready') {
          dc.send(JSON.stringify({ type: 'input.text', text: '测试 WebRTC 语音流' }));
        }
      });

      const offer = await clientPc.createOffer();
      await clientPc.setLocalDescription(offer);

      const offerRes = await fetch(`${baseUrl}/api/webrtc/offer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sdp: clientPc.localDescription!.sdp,
          type: 'offer',
        }),
      });
      expect(offerRes.status).toBe(200);
      const answer = (await offerRes.json()) as { peerId: string; sdp: string; type: 'answer' };
      peerId = answer.peerId;
      expect(answer.type).toBe('answer');
      expect(answer.sdp).toContain('opus/48000');

      await clientPc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      await Promise.race([
        mediaDone,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `WebRTC timeout (events=${receivedEvents.length}, rtp=${receivedRtpPackets})`,
                ),
              ),
            6000,
          ),
        ),
      ]);

      expect(receivedEvents.some((e) => e.type === 'session.ready' && e.provider === 'mock')).toBe(
        true,
      );
      expect(receivedRtpPackets).toBeGreaterThanOrEqual(2);

      // Explicit DELETE hangup
      const delRes = await fetch(`${baseUrl}/api/webrtc/peer/${encodeURIComponent(peerId)}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
    } finally {
      await clientPc.close().catch(() => {});
      await instance.close();
    }
  }, 15_000);
});
