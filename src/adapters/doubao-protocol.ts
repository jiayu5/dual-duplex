import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * Volcengine Doubao Realtime Dialogue binary WebSocket framing protocol (v1).
 *
 * Frame layout:
 *  Byte 0: [version (4b)=1][header_size (4b)=1 (x4 bytes)]
 *  Byte 1: [message_type (4b)][flags (4b)]
 *  Byte 2: [serialization (4b)][compression (4b)]
 *  Byte 3: [reserved (8b)=0]
 *  Optional (when flags & 0x4): [event_id (uint32 BE)]
 *  Optional (session-scoped events): [session_id_len (uint32 BE)][session_id UTF-8]
 *  Payload: [payload_size (uint32 BE)][payload bytes]
 */

export const DOUBAO_MSG_TYPE = {
  FULL_CLIENT_REQUEST: 0x1,
  AUDIO_ONLY_REQUEST: 0x2,
  FULL_SERVER_RESPONSE: 0x9,
  AUDIO_ONLY_RESPONSE: 0xb,
  ERROR_RESPONSE: 0xf,
} as const;

export const DOUBAO_FLAG = {
  NO_SEQUENCE: 0x0,
  WITH_EVENT: 0x4,
} as const;

export const DOUBAO_SERIALIZATION = {
  RAW: 0x0,
  JSON: 0x1,
} as const;

export const DOUBAO_COMPRESSION = {
  NONE: 0x0,
  GZIP: 0x1,
} as const;

export const DOUBAO_EVENT = {
  // Client -> Server
  START_CONNECTION: 1,
  FINISH_CONNECTION: 2,
  START_SESSION: 100,
  FINISH_SESSION: 102,
  TASK_REQUEST: 200,
  CHAT_TEXT_QUERY: 501,

  // Server -> Client
  CONNECTION_STARTED: 50,
  CONNECTION_FAILED: 51,
  CONNECTION_FINISHED: 52,
  SESSION_STARTED: 150,
  SESSION_FINISHED: 152,
  SESSION_FAILED: 153,
  TTS_SENTENCE_START: 350,
  TTS_SENTENCE_END: 351,
  TTS_RESPONSE: 352,
  TTS_ENDED: 359,
  ASR_INFO: 450,
  ASR_RESPONSE: 451,
  ASR_ENDED: 459,
  CHAT_RESPONSE: 550,
  CHAT_ENDED: 559,
} as const;

export interface EncodeDoubaoFrameOptions {
  messageType: number;
  eventId: number;
  sessionId?: string;
  payload: Buffer | Record<string, unknown>;
  serialization?: number;
  compress?: boolean;
}

export interface DecodedDoubaoFrame {
  messageType: number;
  flags: number;
  serialization: number;
  compression: number;
  eventId?: number;
  sessionId?: string;
  errorCode?: number;
  payload: Buffer;
  json?: Record<string, unknown>;
}

export function encodeDoubaoFrame(opts: EncodeDoubaoFrameOptions): Buffer {
  const isBuffer = Buffer.isBuffer(opts.payload);
  const serialization =
    opts.serialization ?? (isBuffer ? DOUBAO_SERIALIZATION.RAW : DOUBAO_SERIALIZATION.JSON);
  const compression = opts.compress ? DOUBAO_COMPRESSION.GZIP : DOUBAO_COMPRESSION.NONE;

  let rawPayload: Buffer = Buffer.isBuffer(opts.payload)
    ? opts.payload
    : Buffer.from(JSON.stringify(opts.payload), 'utf8');
  if (opts.compress && rawPayload.length > 0) {
    rawPayload = gzipSync(rawPayload);
  }

  const header = Buffer.alloc(4);
  header[0] = (0x1 << 4) | 0x1; // version=1, header_size=1 (4 bytes)
  header[1] = ((opts.messageType & 0x0f) << 4) | (DOUBAO_FLAG.WITH_EVENT & 0x0f);
  header[2] = ((serialization & 0x0f) << 4) | (compression & 0x0f);
  header[3] = 0x00;

  const chunks: Buffer[] = [header];

  const eventBuf = Buffer.alloc(4);
  eventBuf.writeUInt32BE(opts.eventId, 0);
  chunks.push(eventBuf);

  if (opts.sessionId !== undefined) {
    const sidBytes = Buffer.from(opts.sessionId, 'utf8');
    const sidLen = Buffer.alloc(4);
    sidLen.writeUInt32BE(sidBytes.length, 0);
    chunks.push(sidLen, sidBytes);
  }

  const payloadLen = Buffer.alloc(4);
  payloadLen.writeUInt32BE(rawPayload.length, 0);
  chunks.push(payloadLen, rawPayload);

  return Buffer.concat(chunks);
}

const CONNECTION_LEVEL_EVENTS = new Set<number>([
  DOUBAO_EVENT.START_CONNECTION,
  DOUBAO_EVENT.FINISH_CONNECTION,
  DOUBAO_EVENT.CONNECTION_STARTED,
  DOUBAO_EVENT.CONNECTION_FAILED,
  DOUBAO_EVENT.CONNECTION_FINISHED,
]);

export function decodeDoubaoFrame(buf: Buffer): DecodedDoubaoFrame {
  if (buf.length < 4) {
    throw new Error(`Doubao frame too short (${buf.length} bytes)`);
  }

  const headerSize = (buf[0] & 0x0f) * 4;
  const messageType = (buf[1] >> 4) & 0x0f;
  const flags = buf[1] & 0x0f;
  const serialization = (buf[2] >> 4) & 0x0f;
  const compression = buf[2] & 0x0f;

  let offset = headerSize;

  if (messageType === DOUBAO_MSG_TYPE.ERROR_RESPONSE) {
    const errorCode = buf.length >= offset + 4 ? buf.readUInt32BE(offset) : 0;
    offset += 4;
    const payloadSize = buf.length >= offset + 4 ? buf.readUInt32BE(offset) : 0;
    offset += 4;
    let payload = buf.subarray(offset, offset + payloadSize);
    if (compression === DOUBAO_COMPRESSION.GZIP && payload.length > 0) {
      payload = gunzipSync(payload);
    }
    return {
      messageType,
      flags,
      serialization,
      compression,
      errorCode,
      payload,
    };
  }

  let eventId: number | undefined;
  if ((flags & DOUBAO_FLAG.WITH_EVENT) !== 0 && buf.length >= offset + 4) {
    eventId = buf.readUInt32BE(offset);
    offset += 4;
  }

  let sessionId: string | undefined;
  const hasSessionId =
    eventId !== undefined && !CONNECTION_LEVEL_EVENTS.has(eventId) && buf.length >= offset + 4;
  if (hasSessionId) {
    const sidLen = buf.readUInt32BE(offset);
    offset += 4;
    if (sidLen > 0 && buf.length >= offset + sidLen) {
      sessionId = buf.subarray(offset, offset + sidLen).toString('utf8');
      offset += sidLen;
    }
  }

  let payload: Buffer = Buffer.alloc(0);
  if (buf.length >= offset + 4) {
    const payloadSize = buf.readUInt32BE(offset);
    offset += 4;
    payload = buf.subarray(offset, offset + payloadSize);
    if (compression === DOUBAO_COMPRESSION.GZIP && payload.length > 0) {
      payload = gunzipSync(payload);
    }
  }

  let json: Record<string, unknown> | undefined;
  if (serialization === DOUBAO_SERIALIZATION.JSON && payload.length > 0) {
    try {
      json = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
    } catch {
      json = undefined;
    }
  }

  return {
    messageType,
    flags,
    serialization,
    compression,
    eventId,
    sessionId,
    payload,
    json,
  };
}
