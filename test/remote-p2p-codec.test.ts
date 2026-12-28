import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  P2PFrameCodec,
  P2PFrameError,
  deriveChannelKeys,
  newPairingCode,
  normalizePairingCode,
} from '@shared/remote-p2p';

interface Vector {
  version: number;
  code: string;
  roomId: string;
  keys: { phoneToHost: string; hostToPhone: string };
  messages: { direction: 'hostToPhone' | 'phoneToHost'; value: unknown; frames: string[] }[];
}

const vectors = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../pi-remote/test-vectors.json'), 'utf8'),
) as Vector;

describe('pi-remote frame codec', () => {
  it('matches the shared cross-language vectors', () => {
    const keys = deriveChannelKeys(vectors.code);
    expect(keys.roomId).toBe(vectors.roomId);
    expect(keys.phoneToHost.toString('hex')).toBe(vectors.keys.phoneToHost);
    expect(keys.hostToPhone.toString('hex')).toBe(vectors.keys.hostToPhone);
    const hostSender = new P2PFrameCodec(keys.hostToPhone, keys.phoneToHost);
    const phoneReceiver = new P2PFrameCodec(keys.phoneToHost, keys.hostToPhone);
    for (const message of vectors.messages.filter((item) => item.direction === 'hostToPhone')) {
      expect(hostSender.encode(message.value).map((frame) => frame.toString('hex'))).toEqual(message.frames);
      let value: unknown;
      for (const frame of message.frames) value = phoneReceiver.receive(Buffer.from(frame, 'hex'));
      expect(value).toEqual(message.value);
    }
    const phoneSender = new P2PFrameCodec(keys.phoneToHost, keys.hostToPhone);
    const hostReceiver = new P2PFrameCodec(keys.hostToPhone, keys.phoneToHost);
    for (const message of vectors.messages.filter((item) => item.direction === 'phoneToHost')) {
      expect(phoneSender.encode(message.value).map((frame) => frame.toString('hex'))).toEqual(message.frames);
      let value: unknown;
      for (const frame of message.frames) value = hostReceiver.receive(Buffer.from(frame, 'hex'));
      expect(value).toEqual(message.value);
    }
  });

  it('reassembles large messages and rejects tampering, replay and wrong keys', () => {
    const keys = deriveChannelKeys('MDEyMzQ1Njc4OWFiY2RlZg');
    const sender = new P2PFrameCodec(keys.hostToPhone, keys.phoneToHost);
    const receiver = new P2PFrameCodec(keys.phoneToHost, keys.hostToPhone);
    const value = { type: 'result', id: 7, ok: true, value: '长'.repeat(20_000) };
    const frames = sender.encode(value);
    expect(frames.length).toBeGreaterThan(1);
    let decoded: unknown;
    for (const frame of frames) decoded = receiver.receive(frame);
    expect(decoded).toEqual(value);
    expect(() => receiver.receive(frames[0])).toThrow(P2PFrameError);

    const other = new P2PFrameCodec(keys.phoneToHost, keys.hostToPhone);
    const tampered = Buffer.from(frames[0]);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => {
      for (const frame of [tampered, ...frames.slice(1)]) other.receive(frame);
    }).toThrow(P2PFrameError);

    const wrong = new P2PFrameCodec(deriveChannelKeys('zzzzzzzzzzzzzzzzzzzzzz').hostToPhone, keys.phoneToHost);
    const stranger = new P2PFrameCodec(keys.phoneToHost, keys.hostToPhone);
    const frame = wrong.encode({ type: 'hello' })[0];
    expect(() => stranger.receive(frame)).toThrow(P2PFrameError);
  });

  it('normalizes a pairing code before deriving keys', () => {
    expect(normalizePairingCode(' MDEy- MzQ1 Njc4 OWFi Y2Rl Zg ')).toBe('MDEyMzQ1Njc4OWFiY2RlZg');
    expect(() => normalizePairingCode('short')).toThrow('The pairing code is not valid.');
    expect(() => normalizePairingCode('MDEyMzQ1Njc4OWFiY2RlZg!')).toThrow('The pairing code is not valid.');
  });

  it('generates 22-character pairing codes that survive normalization', () => {
    for (let i = 0; i < 256; i++) {
      const code = newPairingCode();
      expect(code).toHaveLength(22);
      expect(code).not.toContain('-');
      expect(normalizePairingCode(code)).toBe(code);
    }
  });
});
