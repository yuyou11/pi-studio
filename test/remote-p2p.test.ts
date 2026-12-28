// End-to-end test of the direct path: real signaling+STUN server process, the
// host transport, and a second WebRTC peer standing in for the phone.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  P2P_DATA_CHANNEL_LABEL,
  P2P_IPV4_GRACE_MS,
  P2PFrameCodec,
  deriveChannelKeys,
  isIpv6Candidate,
  roomIdFromPairingCode,
  type P2PCandidateInit,
  type P2PChannelKeys,
} from '@shared/remote-p2p';
import type { HostEvent } from '@shared/protocol';
import type { RemoteBackend } from '../src/agent/remote/server';
import { P2P_ICE_UDP_PORT_RANGE, P2PRemoteHost } from '../src/agent/remote/p2p-host';

const CODE = 'MDEyMzQ1Njc4OWFiY2RlZg';
const SERVER = path.resolve(__dirname, '../../pi-remote/server/src/index.js');

interface WeriftCandidate {
  toJSON(): P2PCandidateInit;
}

interface WeriftDataChannel {
  readyState: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  send(data: Buffer): void;
  close(): void;
}

interface WeriftPeer {
  connectionState: string;
  onicecandidate: ((event: { candidate?: WeriftCandidate | null }) => void) | null;
  ondatachannel: ((event: { channel: WeriftDataChannel }) => void) | null;
  setRemoteDescription(description: { type: string; sdp: string }): Promise<void>;
  createAnswer(): Promise<{ type: 'answer'; sdp: string }>;
  setLocalDescription(description: { type: 'answer'; sdp: string }): Promise<unknown>;
  addIceCandidate(candidate: P2PCandidateInit): Promise<void>;
  close(): Promise<void>;
  createDataChannel(label: string, options?: { ordered?: boolean }): WeriftDataChannel;
}

interface WeriftModule {
  RTCPeerConnection: new (config: Record<string, unknown>) => WeriftPeer;
}

interface ServerHandle {
  child: ChildProcess;
  hostPort: number;
  clientPort: number;
}

async function startServer(): Promise<ServerHandle> {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PI_REMOTE_HOST_PORT: '0',
      PI_REMOTE_CLIENT_PORT: '0',
      PI_REMOTE_PUBLIC_HOST: '127.0.0.1',
      PI_REMOTE_LOG_LEVEL: 'silent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Signal server did not start: ${stdout}\n${stderr}`)), 10_000);
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      const match = /host :(\d+), client :(\d+)/.exec(stdout);
      if (!match) return;
      clearTimeout(timer);
      resolve({ child, hostPort: Number(match[1]), clientPort: Number(match[2]) });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Signal server exited early (${code}): ${stdout}\n${stderr}`));
    });
  });
}

async function stopServer(handle: ServerHandle): Promise<void> {
  if (handle.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    handle.child.once('exit', () => resolve());
    handle.child.kill('SIGTERM');
    setTimeout(() => {
      handle.child.kill('SIGKILL');
      resolve();
    }, 2000).unref();
  });
}

function roomId(code: string): string {
  return createHash('sha256').update(`pi-remote/v1/room:${code}`).digest('base64url');
}

/** The stand-in phone: connects to the signaling server and answers the host's offer. */
class TestPhone {
  readonly events: HostEvent[] = [];
  readonly results = new Map<number, { ok: boolean; value?: unknown; error?: string }>();
  readonly remoteCandidates: P2PCandidateInit[] = [];
  private readonly messages: Record<string, unknown>[] = [];
  private readonly socket: WebSocket;
  private peer?: WeriftPeer;
  private channel?: WeriftDataChannel;
  private codec?: P2PFrameCodec;
  private nextId = 0;
  private signalChain = Promise.resolve();
  private readonly pendingCandidates: P2PCandidateInit[] = [];
  private remoteReady = false;
  readonly keys: P2PChannelKeys;

  private constructor(
    socketUrl: string,
    keysIn: P2PChannelKeys,
    private readonly werift: WeriftModule,
    private readonly onOpen: () => void,
  ) {
    this.keys = keysIn;
    this.socket = new WebSocket(socketUrl);
    this.socket.addEventListener('message', (event) => this.onSocketMessage(String(event.data)));
  }

  static async connect(clientPort: number, code: string, werift: WeriftModule): Promise<TestPhone> {
    const keys = deriveChannelKeys(code);
    const phone = new TestPhone(`ws://127.0.0.1:${clientPort}/`, keys, werift, () => undefined);
    await phone.open();
    return phone;
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.addEventListener('open', () => {
        this.socket.send(
          JSON.stringify({
            type: 'client.connect',
            v: 1,
            roomId: roomIdFromPairingCode(CODE),
            name: 'test phone',
            platform: 'test',
          }),
        );
        resolve();
      });
      this.socket.addEventListener('error', () => reject(new Error('phone signaling failed')));
    });
  }

  private sendSignal(data: unknown): void {
    const connId = this.connId;
    if (!connId) return;
    this.socket.send(JSON.stringify({ type: 'signal', connId, data }));
  }

  connId?: string;
  accepted?: Record<string, unknown>;

  private onSocketMessage(raw: string): void {
    const message = JSON.parse(raw) as Record<string, unknown>;
    this.messages.push(message);
    if (message.type === 'error') throw new Error(`Signal server error: ${String(message.message)}`);
    if (message.type === 'peer.left') {
      void this.peer?.close();
      return;
    }
    if (message.type === 'client.accepted') {
      this.connId = String(message.connId);
      this.accepted = message;
      void this.startPeer(message);
      return;
    }
    if (message.type === 'signal') {
      const data = message.data as Record<string, unknown> | undefined;
      if (data?.type === 'candidate' && typeof data.candidate === 'string') {
        this.remoteCandidates.push({
          candidate: data.candidate,
          sdpMid: typeof data.sdpMid === 'string' ? data.sdpMid : null,
          sdpMLineIndex: typeof data.sdpMLineIndex === 'number' ? data.sdpMLineIndex : undefined,
        });
      }
      this.signalChain = this.signalChain
        .then(() => this.handleSignal(message.data))
        .catch((error) => {
          throw error;
        });
    }
  }

  private async startPeer(accepted: Record<string, unknown>): Promise<void> {
    const iceServers = Array.isArray(accepted.iceServers) ? accepted.iceServers : [];
    const peer = new this.werift.RTCPeerConnection({
      iceServers,
      iceUseDefaultStunServer: false,
      iceGatheringCompletion: 'standard',
    });
    this.peer = peer;
    let delayed: P2PCandidateInit[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    peer.onicecandidate = (event) => {
      if (!event.candidate) return;
      const candidate = event.candidate.toJSON();
      if (isIpv6Candidate(candidate)) this.sendSignal({ type: 'candidate', ...candidate });
      else {
        delayed.push(candidate);
        timer ??= setTimeout(() => {
          timer = undefined;
          for (const item of delayed.splice(0)) this.sendSignal({ type: 'candidate', ...item });
        }, P2P_IPV4_GRACE_MS);
      }
    };
    peer.ondatachannel = (event) => {
      const channel = event.channel;
      this.channel = channel;
      channel.onopen = () => {
        this.codec = new P2PFrameCodec(this.keys.phoneToHost, this.keys.hostToPhone);
        this.send({ type: 'hello', v: 1, role: 'client', name: 'test phone', platform: 'test' });
        this.onOpen();
      };
      channel.onmessage = (event) => {
        if (!this.codec) return;
        const value = this.codec.receive(Buffer.from(event.data as Uint8Array));
        if (value !== undefined) this.handleHostMessage(value);
      };
      channel.onclose = () => {
        /* tests inspect state below */
      };
    };
  }

  private async handleSignal(data: unknown): Promise<void> {
    const signal = data as Record<string, unknown>;
    const peer = this.peer;
    if (!peer) return;
    if (signal.type === 'offer') {
      await peer.setRemoteDescription({ type: 'offer', sdp: String(signal.sdp) });
      this.remoteReady = true;
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      this.sendSignal({ type: 'answer', sdp: answer.sdp });
      for (const candidate of this.pendingCandidates.splice(0)) await peer.addIceCandidate(candidate);
      return;
    }
    if (signal.type === 'candidate') {
      const candidate: P2PCandidateInit = {
        candidate: String(signal.candidate),
        sdpMid: typeof signal.sdpMid === 'string' ? signal.sdpMid : null,
        sdpMLineIndex: typeof signal.sdpMLineIndex === 'number' ? signal.sdpMLineIndex : undefined,
        usernameFragment: typeof signal.usernameFragment === 'string' ? signal.usernameFragment : undefined,
      };
      if (!this.remoteReady) this.pendingCandidates.push(candidate);
      else await peer.addIceCandidate(candidate);
    }
  }

  private send(value: Record<string, unknown>): void {
    if (!this.codec || !this.channel || this.channel.readyState !== 'open') throw new Error('channel is not open');
    for (const frame of this.codec.encode(value)) this.channel.send(frame);
  }

  private handleHostMessage(value: unknown): void {
    const message = value as Record<string, unknown>;
    if (message.type === 'hello') return;
    if (message.type === 'result') {
      this.results.set(Number(message.id), {
        ok: message.ok === true,
        ...(message.ok === true ? { value: message.value } : { error: String(message.error) }),
      });
      return;
    }
    if (message.type === 'event') this.events.push(message.event as HostEvent);
  }

  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('phone channel did not open')), 10_000);
      const check = () => {
        if (this.channel?.readyState === 'open' && this.codec) {
          clearTimeout(timer);
          resolve();
        } else setTimeout(check, 10);
      };
      check();
    });
  }

  call(method: string, args: unknown[]): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const id = ++this.nextId;
    this.send({ type: 'call', id, method, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`call ${method} timed out`)), 10_000);
      const check = () => {
        const result = this.results.get(id);
        if (result) {
          clearTimeout(timer);
          this.results.delete(id);
          resolve(result);
        } else setTimeout(check, 10);
      };
      check();
    });
  }

  subscribe(sessions: string[]): void {
    this.send({ type: 'subscribe', sessions });
  }

  async waitForEvent(check: (event: HostEvent) => boolean, ms = 3000): Promise<HostEvent> {
    const end = Date.now() + ms;
    for (;;) {
      const event = this.events.find(check);
      if (event) return event;
      if (Date.now() > end) throw new Error(`event did not arrive; got ${JSON.stringify(this.events)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async close(): Promise<void> {
    this.channel?.close();
    await this.peer?.close();
    this.socket.close();
  }
}

describe('pi-remote direct transport', () => {
  let server: ServerHandle;
  let werift: WeriftModule;
  let host: P2PRemoteHost;
  let phone: TestPhone;
  const published: HostEvent[] = [];
  const states: ReturnType<P2PRemoteHost['state']>[] = [];
  const backend: RemoteBackend = {
    kind: 'desktop',
    call: async (method, args) => {
      if (method === 'sessions:list') return [{ id: 'sess-1', title: 'One' }];
      if (method === 'sessions:open') return { meta: { id: String(args[0]) }, messages: [], big: 'x'.repeat(100_000) };
      if (method === 'sessions:abort') throw new Error('nothing to abort');
      return { method, args };
    },
  };

  beforeAll(async () => {
    werift = (await import('werift')) as unknown as WeriftModule;
    server = await startServer();
    host = new P2PRemoteHost({
      backend,
      signalUrl: `ws://127.0.0.1:${server.hostPort}/`,
      pairingCode: CODE,
      name: 'test host',
      platform: 'linux',
      onState: (state) => states.push(state),
    });
    host.start();
    await host.waitUntilOnline();
    phone = await TestPhone.connect(server.clientPort, CODE, werift);
    await phone.ready();
    await new Promise((resolve) => setTimeout(resolve, P2P_IPV4_GRACE_MS + 150));
  });

  afterAll(async () => {
    await phone?.close();
    await host?.stop();
    await stopServer(server);
  });

  it('exchanges calls and returns allowlist errors', async () => {
    const listed = await phone.call('sessions:list', []);
    expect(listed).toEqual({ ok: true, value: [{ id: 'sess-1', title: 'One' }] });
    const opened = await phone.call('sessions:open', ['sess-1']);
    expect(opened.ok).toBe(true);
    expect((opened.value as { big: string }).big).toHaveLength(100_000);
    const denied = await phone.call('models:login', ['x', 'oauth']);
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('Unknown or unavailable method');
    const failed = await phone.call('sessions:abort', ['sess-1']);
    expect(failed).toEqual({ ok: false, error: 'nothing to abort' });
  });

  it('delivers live events only after a session subscription', async () => {
    const families = phone.remoteCandidates.map((candidate) => (isIpv6Candidate(candidate) ? 6 : 4));
    const firstIpv4 = families.indexOf(4);
    const lastIpv6 = families.lastIndexOf(6);
    expect(firstIpv4 < 0 || lastIpv6 < firstIpv4).toBe(true);
    const hostCandidates = phone.remoteCandidates.filter((candidate) => /\btyp host\b/.test(candidate.candidate));
    expect(hostCandidates.length).toBeGreaterThan(0);
    for (const candidate of hostCandidates) {
      const port = Number(/\bcandidate:\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+(\d+)\b/.exec(candidate.candidate)?.[1]);
      expect(port).toBeGreaterThanOrEqual(P2P_ICE_UDP_PORT_RANGE[0]);
      expect(port).toBeLessThanOrEqual(P2P_ICE_UDP_PORT_RANGE[1]);
    }
    const piEvent: HostEvent = { type: 'pi', sessionId: 'sess-1', event: { type: 'agent_start' } };
    const metaEvent: HostEvent = {
      type: 'meta',
      sessionId: 'sess-1',
      meta: { id: 'sess-1', title: 'Renamed' } as never,
    };
    host.publish(piEvent);
    host.publish(metaEvent);
    await phone.waitForEvent((event) => event.type === 'meta');
    expect(phone.events.some((event) => event.type === 'pi')).toBe(false);
    phone.subscribe(['sess-1']);
    await new Promise((resolve) => setTimeout(resolve, 100));
    host.publish(piEvent);
    await phone.waitForEvent((event) => event.type === 'pi');
    expect(phone.events.filter((event) => event.type === 'pi')).toHaveLength(1);
    phone.subscribe([]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    host.publish({ type: 'pi', sessionId: 'sess-1', event: { type: 'agent_end' } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(phone.events.filter((event) => event.type === 'pi')).toHaveLength(1);
    published.push(...phone.events);
  });

  it('reports the connected client and closes it when the phone leaves', async () => {
    expect(host.state().clients).toBe(1);
    await phone.close();
    const end = Date.now() + 3000;
    while (host.state().clients !== 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.state().clients).toBe(0);
    expect(states.some((state) => state.phase === 'online')).toBe(true);
    expect(published.length).toBeGreaterThan(0);
  });
});

describe('pi-remote pairing primitives', () => {
  it('derives the room id and message keys deterministically', () => {
    const keys = deriveChannelKeys(CODE);
    expect(keys.roomId).toBe(roomId(CODE));
    expect(roomIdFromPairingCode(CODE)).toBe(keys.roomId);
    expect(keys.phoneToHost.equals(keys.hostToPhone)).toBe(false);
    expect(() => deriveChannelKeys('too short')).toThrow('The pairing code is not valid.');
    expect(P2P_DATA_CHANNEL_LABEL).toBe('pi-remote');
  });
});
