// Direct pi-remote transport shared by the PC host and the tests. The phone has
// an independent Dart implementation; `pi-remote/PROTOCOL.md` is the contract
// and `pi-remote/test-vectors.json` checks both codecs against each other.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

export const P2P_PROTOCOL_VERSION = 1;
export const P2P_DEFAULT_HOST_PORT = 7000;
export const P2P_DEFAULT_CLIENT_PORT = 6000;
export const P2P_PAIRING_BYTES = 16;
export const P2P_PAIRING_CODE_LENGTH = 22;
export const P2P_ROOM_ID_LENGTH = 43;
export const P2P_DATA_CHANNEL_LABEL = 'pi-remote';
export const P2P_IPV4_GRACE_MS = 800;
export const P2P_FRAME_VERSION = 1;
export const P2P_CHUNK_BYTES = 16_000;
export const P2P_MAX_CHUNKS = 4096;
export const P2P_MAX_CIPHERTEXT_BYTES = 32 * 1024 * 1024;
export const P2P_FRAME_HEADER_BYTES = 9;
const P2P_AAD = Buffer.from('pi-remote/v1', 'utf8');
const P2P_ROOM_PREFIX = 'pi-remote/v1/room:';
const P2P_KEY_INFO = {
  phoneToHost: 'pi-remote/v1/phone->host',
  hostToPhone: 'pi-remote/v1/host->phone',
} as const;

export class P2PFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'P2PFrameError';
  }
}

export function normalizePairingCode(input: string): string {
  const code = input.replace(/[\s-]+/g, '');
  if (code.length !== P2P_PAIRING_CODE_LENGTH || !/^[A-Za-z0-9_-]+$/.test(code)) {
    throw new Error('The pairing code is not valid.');
  }
  return code;
}

export function newPairingCode(): string {
  // Normalization strips '-' (so grouped input works), so generate from an
  // alphabet that never emits it. 62 characters keep >128 bits of entropy.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';
  let code = '';
  while (code.length < P2P_PAIRING_CODE_LENGTH) {
    for (const byte of randomBytes(P2P_PAIRING_BYTES)) {
      if (byte >= 248) continue;
      code += alphabet[byte % alphabet.length];
      if (code.length === P2P_PAIRING_CODE_LENGTH) break;
    }
  }
  return code;
}

function roomHash(code: string): Buffer {
  return createHash('sha256')
    .update(P2P_ROOM_PREFIX + code, 'utf8')
    .digest();
}

export function roomIdFromPairingCode(input: string): string {
  return roomHash(normalizePairingCode(input)).toString('base64url');
}

export interface P2PChannelKeys {
  roomId: string;
  phoneToHost: Buffer;
  hostToPhone: Buffer;
}

export function deriveChannelKeys(input: string): P2PChannelKeys {
  const code = normalizePairingCode(input);
  const salt = roomHash(code);
  const derive = (info: string) =>
    Buffer.from(hkdfSync('sha256', Buffer.from(code, 'utf8'), salt, Buffer.from(info, 'utf8'), 32));
  return {
    roomId: salt.toString('base64url'),
    phoneToHost: derive(P2P_KEY_INFO.phoneToHost),
    hostToPhone: derive(P2P_KEY_INFO.hostToPhone),
  };
}

export type P2PDirection = 'phoneToHost' | 'hostToPhone';

export interface P2PPeerConnection {
  readonly connId: string;
  readonly pc: {
    readonly connectionState: string;
    close(): Promise<void>;
  };
  readonly dc: {
    readonly readyState: string;
    send(data: Buffer): void;
    close(): void;
  };
  codec?: P2PFrameCodec;
  watched: Set<string>;
  clientHello: boolean;
  offerSent: boolean;
  remoteDescription: boolean;
  pendingCandidates: P2PCandidateInit[];
  bufferedCandidates: P2PCandidateInit[];
  delayedCandidates: P2PCandidateInit[];
  delayTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  closing: boolean;
}

export interface P2PSignalData {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface P2PCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface P2PSignalCandidate extends P2PCandidateInit {
  type: 'candidate';
}

export type P2PSignal = P2PSignalData | P2PSignalCandidate;

export function isIpv6Candidate(candidate: { candidate?: string | null }): boolean {
  const match = /^candidate:\S+ \d+ \S+ \d+ (\S+) /.exec(candidate.candidate ?? '');
  return match !== null && match[1].includes(':');
}

/**
 * Encrypted, chunked JSON codec for one direction pair. `send` increments the
 * outgoing sequence; `receive` requires the exact next sequence. Construct one
 * pair per DataChannel and use separate instances for each direction.
 */
export class P2PFrameCodec {
  private sendSequence = 0;
  private receiveSequence = 0;
  private assembling?: {
    sequence: number;
    count: number;
    chunks: Buffer[];
    bytes: number;
  };

  constructor(
    private readonly sendKey: Buffer,
    private readonly receiveKey: Buffer,
  ) {}

  /** Encode one JSON value into DataChannel binary frames. */
  encode(value: unknown): Buffer[] {
    if (this.sendSequence > 0xffffffff) throw new P2PFrameError('Message sequence overflow.');
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    const sequence = this.sendSequence;
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(BigInt(sequence), 4);
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce);
    cipher.setAAD(P2P_AAD);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    if (ciphertext.length > P2P_MAX_CIPHERTEXT_BYTES) throw new P2PFrameError('Message is too large.');
    const count = Math.ceil(ciphertext.length / P2P_CHUNK_BYTES);
    if (count < 1 || count > P2P_MAX_CHUNKS) throw new P2PFrameError('Message is too large.');
    const frames: Buffer[] = [];
    for (let index = 0; index < count; index += 1) {
      const chunk = ciphertext.subarray(index * P2P_CHUNK_BYTES, (index + 1) * P2P_CHUNK_BYTES);
      const frame = Buffer.alloc(P2P_FRAME_HEADER_BYTES + chunk.length);
      frame.writeUInt8(P2P_FRAME_VERSION, 0);
      frame.writeUInt32BE(sequence, 1);
      frame.writeUInt16BE(index, 5);
      frame.writeUInt16BE(count, 7);
      chunk.copy(frame, P2P_FRAME_HEADER_BYTES);
      frames.push(frame);
    }
    this.sendSequence += 1;
    return frames;
  }

  /** Feed one DataChannel binary frame. Returns a decoded value on the final chunk, else undefined. */
  receive(frame: Buffer): unknown {
    if (frame.length < P2P_FRAME_HEADER_BYTES) throw new P2PFrameError('Short frame.');
    if (frame.readUInt8(0) !== P2P_FRAME_VERSION) throw new P2PFrameError('Unsupported frame version.');
    const sequence = frame.readUInt32BE(1);
    const index = frame.readUInt16BE(5);
    const count = frame.readUInt16BE(7);
    if (count < 1 || count > P2P_MAX_CHUNKS || index >= count) throw new P2PFrameError('Invalid chunk header.');
    const chunk = frame.subarray(P2P_FRAME_HEADER_BYTES);
    if (chunk.length > P2P_CHUNK_BYTES) throw new P2PFrameError('Chunk is too large.');
    if (this.assembling === undefined) {
      if (sequence !== this.receiveSequence) throw new P2PFrameError('Unexpected message sequence.');
      if (count === 1) return this.decrypt(sequence, chunk);
      this.assembling = { sequence, count, chunks: [chunk], bytes: chunk.length };
      return undefined;
    }
    const current = this.assembling;
    if (sequence !== current.sequence || count !== current.count || index !== current.chunks.length) {
      throw new P2PFrameError('Interleaved or out-of-order chunks.');
    }
    current.bytes += chunk.length;
    if (current.bytes > P2P_MAX_CIPHERTEXT_BYTES) throw new P2PFrameError('Message is too large.');
    current.chunks.push(chunk);
    if (current.chunks.length < current.count) return undefined;
    this.assembling = undefined;
    return this.decrypt(sequence, Buffer.concat(current.chunks, current.bytes));
  }

  private decrypt(sequence: number, ciphertext: Buffer): unknown {
    if (sequence !== this.receiveSequence) throw new P2PFrameError('Unexpected message sequence.');
    if (ciphertext.length < 16) throw new P2PFrameError('Short ciphertext.');
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(BigInt(sequence), 4);
    const decipher = createDecipheriv('aes-256-gcm', this.receiveKey, nonce);
    decipher.setAAD(P2P_AAD);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
    } catch {
      throw new P2PFrameError('Authentication failed.');
    }
    this.receiveSequence += 1;
    try {
      return JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw new P2PFrameError('Message is not valid JSON.');
    }
  }
}

export const P2P_HOST_SIGNAL = {
  register: 'host.register',
  registered: 'host.registered',
  request: 'request',
  signal: 'signal',
  left: 'peer.left',
  error: 'error',
} as const;

export const P2P_CLIENT_SIGNAL = {
  connect: 'client.connect',
  accepted: 'client.accepted',
  signal: 'signal',
  left: 'peer.left',
  error: 'error',
} as const;
