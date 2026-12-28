// Direct pi-remote host: registers a room on the signaling server, answers
// WebRTC offers, and carries the existing remote RPC/event protocol over the
// encrypted DataChannel. No data passes through the signaling server.
import { hostname } from 'node:os';
import type { HostEvent } from '@shared/protocol';
import {
  P2P_IPV4_GRACE_MS,
  P2P_PROTOCOL_VERSION,
  P2P_DATA_CHANNEL_LABEL,
  P2PFrameCodec,
  P2PFrameError,
  deriveChannelKeys,
  isIpv6Candidate,
  newPairingCode,
  normalizePairingCode,
  roomIdFromPairingCode,
  type P2PCandidateInit,
  type P2PChannelKeys,
  type P2PSignal,
} from '@shared/remote-p2p';
import { isServedMethod } from '@shared/remote';
import { eventWanted, type RemoteBackend } from './server';

const CONNECT_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 10_000;
const MAX_SUBSCRIPTIONS = 256;
const MAX_CALL_ID = Number.MAX_SAFE_INTEGER;
const MAX_METHOD_LENGTH = 128;
const MAX_ERROR_LENGTH = 4096;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15_000;
// Kept fixed so a host firewall only needs one inbound UDP rule. werift uses
// this range for every host and server-reflexive socket it gathers.
export const P2P_ICE_UDP_PORT_RANGE = [51000, 51099] as const;

export interface P2PRemoteHostLogger {
  debug?: (message: string, fields?: Record<string, unknown>) => void;
  info?: (message: string, fields?: Record<string, unknown>) => void;
  warn?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface P2PRemoteHostState {
  phase: 'stopped' | 'connecting' | 'online' | 'error';
  pairingCode: string;
  roomId: string;
  signalUrl: string;
  clients: number;
  error?: string;
}

export interface P2PRemoteHostOptions {
  backend: RemoteBackend;
  /** PC signaling endpoint, for example `ws://101.201.154.91:7000/`. */
  signalUrl: string;
  pairingCode?: string;
  name?: string;
  platform?: string;
  ipv4GraceMs?: number;
  onState?: (state: P2PRemoteHostState) => void;
  logger?: P2PRemoteHostLogger;
}

interface WeriftCandidate {
  toJSON(): P2PCandidateInit;
}

interface WeriftDataChannel {
  readyState: string;
  onopen?: (() => void) | null;
  onclose?: (() => void) | null;
  onerror?: ((error: unknown) => void) | null;
  onmessage?: ((event: { data: unknown }) => void) | null;
  send(data: Buffer): void;
  close(): void;
  binaryType?: string;
}

interface WeriftPeerConnection {
  connectionState: string;
  onicecandidate?: ((event: { candidate?: WeriftCandidate | null }) => void) | null;
  onconnectionstatechange?: (() => void) | null;
  createDataChannel(label: string, options?: { ordered?: boolean }): WeriftDataChannel;
  createOffer(): Promise<{ type: 'offer'; sdp: string }>;
  setLocalDescription(description: { type: 'offer'; sdp: string }): Promise<unknown>;
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<void>;
  addIceCandidate(candidate: P2PCandidateInit): Promise<void>;
  close(): Promise<void>;
}

interface WeriftModule {
  RTCPeerConnection: new (config: Record<string, unknown>) => WeriftPeerConnection;
}

interface RtcEndpoint {
  pc: WeriftPeerConnection;
  dc: WeriftDataChannel;
  codec?: P2PFrameCodec;
  clientHello: boolean;
  offerSent: boolean;
  remoteDescription: boolean;
  pendingCandidates: P2PCandidateInit[];
  bufferedCandidates: P2PCandidateInit[];
  delayedCandidates: P2PCandidateInit[];
  delayTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  signalChain: Promise<void>;
  closing: boolean;
  watched: Set<string>;
}

let weriftModule: Promise<WeriftModule> | undefined;

function loadWerift(): Promise<WeriftModule> {
  weriftModule ??= import('werift').then((module) => module as unknown as WeriftModule);
  return weriftModule;
}

export function normalizeP2PSignalUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('The signaling URL is not valid.');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('The signaling URL must start with ws:// or wss://.');
  }
  if (url.username || url.password) throw new Error('The signaling URL must not contain credentials.');
  return url.toString();
}

function asSignal(value: unknown): P2PSignal | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.type === 'offer' || record.type === 'answer') {
    return typeof record.sdp === 'string' && record.sdp.length > 0 ? { type: record.type, sdp: record.sdp } : undefined;
  }
  if (record.type === 'candidate') {
    const candidate = candidateFromJson(record);
    if (!candidate) return undefined;
    return { type: 'candidate', ...candidate };
  }
  return undefined;
}

function candidateFromJson(value: unknown): P2PCandidateInit | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.candidate !== 'string' || record.candidate.length === 0) return undefined;
  return {
    candidate: record.candidate,
    sdpMid: typeof record.sdpMid === 'string' || record.sdpMid === null ? (record.sdpMid as string | null) : undefined,
    sdpMLineIndex: typeof record.sdpMLineIndex === 'number' ? record.sdpMLineIndex : undefined,
    usernameFragment: typeof record.usernameFragment === 'string' ? record.usernameFragment : undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Host side of pi-remote. Call `publish` for every host event. */
export class P2PRemoteHost {
  readonly pairingCode: string;
  readonly roomId: string;
  readonly signalUrl: string;
  private readonly keys: P2PChannelKeys;
  private readonly name: string;
  private readonly platform: string;
  private readonly ipv4GraceMs: number;
  private readonly connections = new Map<string, RtcEndpoint>();
  private websocket?: WebSocket;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectDelay = RECONNECT_MIN_MS;
  private stopped = true;
  private phase: P2PRemoteHostState['phase'] = 'stopped';
  private lastError?: string;
  private onlineWaiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(private readonly options: P2PRemoteHostOptions) {
    this.pairingCode = normalizePairingCode(options.pairingCode ?? newPairingCode());
    this.keys = deriveChannelKeys(this.pairingCode);
    this.roomId = roomIdFromPairingCode(this.pairingCode);
    this.signalUrl = normalizeP2PSignalUrl(options.signalUrl);
    this.name = options.name ?? hostname();
    this.platform = options.platform ?? process.platform;
    this.ipv4GraceMs = options.ipv4GraceMs ?? P2P_IPV4_GRACE_MS;
  }

  state(): P2PRemoteHostState {
    const state: P2PRemoteHostState = {
      phase: this.phase,
      pairingCode: this.pairingCode,
      roomId: this.roomId,
      signalUrl: this.signalUrl,
      clients: [...this.connections.values()].filter(
        (connection) => connection.clientHello && connection.codec !== undefined,
      ).length,
    };
    if (this.lastError !== undefined) state.error = this.lastError;
    return state;
  }

  /** Resolves once the signaling server has accepted this host. */
  waitUntilOnline(timeoutMs = 15_000): Promise<void> {
    if (this.phase === 'online') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.onlineWaiters = this.onlineWaiters.filter((item) => item !== waiter);
          reject(new Error('The signaling server was not reached in time.'));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.onlineWaiters.push(waiter);
    });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.openSignaling();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const websocket = this.websocket;
    this.websocket = undefined;
    websocket?.close(1000, 'stopped');
    while (this.connections.size > 0) {
      const next = this.connections.keys().next();
      if (next.done) break;
      this.closeConnection(next.value, 'stopped');
    }
    this.phase = 'stopped';
    this.lastError = undefined;
    this.rejectWaiters(new Error('The host stopped.'));
    this.emitState();
  }

  /** Feed one host event. Session-scoped events go only to subscribed channels. */
  publish(event: HostEvent): void {
    for (const [connId, connection] of this.connections) {
      if (!connection.clientHello || !connection.codec || connection.closing) continue;
      if (!eventWanted(event, connection.watched)) continue;
      try {
        this.sendEncrypted(connection, { type: 'event', event });
      } catch (error) {
        this.noteError('Could not send an event to a phone.', error);
        this.closeConnection(connId, 'send failed');
      }
    }
  }

  private openSignaling(): void {
    if (this.stopped) return;
    this.phase = 'connecting';
    this.emitState();
    let websocket: WebSocket;
    try {
      websocket = new WebSocket(this.signalUrl);
    } catch (error) {
      this.noteError('Could not open the signaling connection.', error);
      this.scheduleReconnect();
      return;
    }
    this.websocket = websocket;
    websocket.addEventListener('open', () => {
      if (this.websocket !== websocket) return;
      this.sendSignalServer({
        type: 'host.register',
        v: P2P_PROTOCOL_VERSION,
        roomId: this.roomId,
        name: this.name,
        platform: this.platform,
      });
    });
    websocket.addEventListener('message', (event) => {
      if (this.websocket !== websocket || typeof event.data !== 'string') return;
      this.handleServerMessage(event.data);
    });
    websocket.addEventListener('close', (event) => {
      if (this.websocket !== websocket) return;
      this.websocket = undefined;
      if (this.stopped) return;
      if (event.code === 4001) {
        this.fail('This pairing code is already used by another Pi-studio.');
        return;
      }
      if (event.code === 1008) {
        this.fail(this.lastError ?? 'The signaling server closed the connection.');
        return;
      }
      this.phase = 'connecting';
      this.emitState();
      this.scheduleReconnect();
    });
    websocket.addEventListener('error', () => {
      // The close event schedules the retry.
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openSignaling();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleServerMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      const record = asRecord(parsed);
      if (!record) return;
      message = record;
    } catch {
      return;
    }
    const type = message.type;
    if (type === 'host.registered') {
      this.phase = 'online';
      this.lastError = undefined;
      this.reconnectDelay = RECONNECT_MIN_MS;
      this.iceServers = this.readIceServers(message.iceServers);
      this.resolveWaiters();
      this.emitState();
      this.log('info', 'Signaling online.');
      return;
    }
    if (type === 'request') {
      const connId = message.connId;
      if (typeof connId !== 'string' || connId.length === 0) return;
      void this.handleRequest(connId).catch((error) => {
        this.noteError('Could not answer a phone request.', error);
        this.closeConnection(connId, 'request failed');
      });
      return;
    }
    if (type === 'signal') {
      const connId = message.connId;
      const data = asSignal(message.data);
      if (typeof connId !== 'string' || !data) return;
      const connection = this.connections.get(connId);
      if (!connection) return;
      connection.signalChain = connection.signalChain
        .then(() => this.handlePeerSignal(connection, data))
        .catch((error) => {
          this.noteError('Could not apply a phone signal.', error);
          this.closeConnection(connId, 'signal failed');
        });
      return;
    }
    if (type === 'peer.left') {
      const connId = message.connId;
      if (typeof connId === 'string') this.closeConnection(connId, 'phone left');
      return;
    }
    if (type === 'error') {
      this.lastError =
        typeof message.message === 'string' ? message.message.slice(0, MAX_ERROR_LENGTH) : 'Signaling error.';
      return;
    }
  }

  private iceServers: Array<{ urls: string | string[] }> = [];

  private readIceServers(value: unknown): Array<{ urls: string | string[] }> {
    if (!Array.isArray(value)) return [];
    const servers: Array<{ urls: string | string[] }> = [];
    for (const item of value.slice(0, 8)) {
      const record = asRecord(item);
      if (!record) continue;
      const urls = record.urls;
      if (typeof urls === 'string' && urls.length > 0) servers.push({ urls });
      else if (Array.isArray(urls) && urls.every((entry) => typeof entry === 'string') && urls.length > 0) {
        servers.push({ urls: urls as string[] });
      }
    }
    return servers;
  }

  private async handleRequest(connId: string): Promise<void> {
    if (this.connections.has(connId)) this.closeConnection(connId, 'replaced');
    const { RTCPeerConnection } = await loadWerift();
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceUseDefaultStunServer: false,
      iceUseIpv4: true,
      iceUseIpv6: true,
      icePortRange: [...P2P_ICE_UDP_PORT_RANGE],
      iceGatheringCompletion: 'standard',
    });
    const dc = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true });
    const connection: RtcEndpoint = {
      pc,
      dc,
      clientHello: false,
      offerSent: false,
      remoteDescription: false,
      pendingCandidates: [],
      bufferedCandidates: [],
      delayedCandidates: [],
      signalChain: Promise.resolve(),
      closing: false,
      watched: new Set(),
    };
    this.connections.set(connId, connection);
    connection.cleanupTimer = setTimeout(() => this.closeConnection(connId, 'connect timeout'), CONNECT_TIMEOUT_MS);
    connection.cleanupTimer.unref?.();
    pc.onicecandidate = (event) => {
      if (connection.closing || !event.candidate) return;
      const candidate = candidateFromJson(event.candidate.toJSON());
      if (!candidate) return;
      connection.bufferedCandidates.push(candidate);
      this.flushCandidates(connId, connection);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.closeConnection(connId, `webrtc ${pc.connectionState}`);
      }
    };
    dc.onopen = () => {
      if (connection.closing) return;
      this.resetCleanup(connection, HELLO_TIMEOUT_MS, () => this.closeConnection(connId, 'hello timeout'));
      connection.codec = new P2PFrameCodec(this.keys.hostToPhone, this.keys.phoneToHost);
      try {
        this.sendEncrypted(connection, {
          type: 'hello',
          v: P2P_PROTOCOL_VERSION,
          role: 'host',
          name: this.name,
          platform: this.platform,
        });
      } catch (error) {
        this.noteError('Could not send the host hello.', error);
        this.closeConnection(connId, 'hello failed');
      }
    };
    dc.onmessage = (event) => {
      if (connection.closing) return;
      const frame = this.toBuffer(event.data);
      if (!frame) {
        this.closeConnection(connId, 'non-binary frame');
        return;
      }
      try {
        const value = connection.codec?.receive(frame);
        if (value !== undefined) this.handleClientMessage(connId, connection, value);
      } catch (error) {
        if (error instanceof P2PFrameError) this.noteError('Rejected a phone frame.', error);
        this.closeConnection(connId, 'bad frame');
      }
    };
    dc.onclose = () => this.closeConnection(connId, 'channel closed');
    dc.onerror = () => this.closeConnection(connId, 'channel error');
    const offer = await pc.createOffer();
    if (connection.closing || !this.connections.has(connId)) return;
    await pc.setLocalDescription(offer);
    if (connection.closing || !this.connections.has(connId)) return;
    connection.offerSent = true;
    this.sendPeerSignal(connId, connection, { type: 'offer', sdp: offer.sdp });
    this.flushCandidates(connId, connection);
    this.emitState();
  }

  private async handlePeerSignal(connection: RtcEndpoint, signal: P2PSignal): Promise<void> {
    if (connection.closing) return;
    if (signal.type === 'answer') {
      if (connection.remoteDescription) return;
      await connection.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
      connection.remoteDescription = true;
      const pending = connection.pendingCandidates.splice(0);
      for (const candidate of pending) await connection.pc.addIceCandidate(candidate);
      return;
    }
    if (signal.type === 'candidate') {
      const candidate: P2PCandidateInit = {
        candidate: signal.candidate,
        sdpMid: signal.sdpMid,
        sdpMLineIndex: signal.sdpMLineIndex,
        usernameFragment: signal.usernameFragment,
      };
      if (!connection.remoteDescription) {
        connection.pendingCandidates.push(candidate);
        return;
      }
      await connection.pc.addIceCandidate(candidate);
    }
  }

  private flushCandidates(connId: string, connection: RtcEndpoint): void {
    if (!connection.offerSent || connection.closing) return;
    while (connection.bufferedCandidates.length) {
      const candidate = connection.bufferedCandidates.shift()!;
      if (isIpv6Candidate(candidate)) this.sendPeerSignal(connId, connection, { type: 'candidate', ...candidate });
      else connection.delayedCandidates.push(candidate);
    }
    if (connection.delayedCandidates.length === 0 || connection.delayTimer) return;
    connection.delayTimer = setTimeout(() => {
      connection.delayTimer = undefined;
      if (connection.closing) return;
      const delayed = connection.delayedCandidates.splice(0);
      for (const candidate of delayed) this.sendPeerSignal(connId, connection, { type: 'candidate', ...candidate });
      this.flushCandidates(connId, connection);
    }, this.ipv4GraceMs);
    connection.delayTimer.unref?.();
  }

  private sendPeerSignal(connId: string, connection: RtcEndpoint, data: P2PSignal): void {
    if (connection.closing) return;
    this.sendSignalServer({ type: 'signal', connId, data });
  }

  private handleClientMessage(connId: string, connection: RtcEndpoint, value: unknown): void {
    const message = asRecord(value);
    if (!message || typeof message.type !== 'string') {
      this.closeConnection(connId, 'unknown message');
      return;
    }
    if (message.type === 'hello') {
      if (message.v !== P2P_PROTOCOL_VERSION || message.role !== 'client') {
        this.closeConnection(connId, 'bad hello');
        return;
      }
      connection.clientHello = true;
      if (connection.cleanupTimer) clearTimeout(connection.cleanupTimer);
      connection.cleanupTimer = undefined;
      this.emitState();
      return;
    }
    if (!connection.clientHello) {
      this.closeConnection(connId, 'hello required');
      return;
    }
    if (message.type === 'subscribe') {
      const sessions = Array.isArray(message.sessions)
        ? message.sessions
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
            .slice(0, MAX_SUBSCRIPTIONS)
        : [];
      connection.watched = new Set(sessions);
      return;
    }
    if (message.type === 'call') {
      const id = message.id;
      const method = message.method;
      const args = message.args;
      if (
        typeof id !== 'number' ||
        !Number.isSafeInteger(id) ||
        id < 0 ||
        id > MAX_CALL_ID ||
        typeof method !== 'string' ||
        method.length > MAX_METHOD_LENGTH ||
        !Array.isArray(args)
      ) {
        this.closeConnection(connId, 'bad call');
        return;
      }
      void this.dispatchCall(connId, connection, id, method, args);
      return;
    }
    this.closeConnection(connId, 'unknown message');
  }

  private async dispatchCall(
    connId: string,
    connection: RtcEndpoint,
    id: number,
    method: string,
    args: unknown[],
  ): Promise<void> {
    if (!isServedMethod(method)) {
      this.sendResult(connId, connection, { id, ok: false, error: `Unknown or unavailable method: ${method}` });
      return;
    }
    try {
      const value = await this.options.backend.call(method, args);
      this.sendResult(connId, connection, { id, ok: true, value: value ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sendResult(connId, connection, { id, ok: false, error: message });
    }
  }

  private sendResult(connId: string, connection: RtcEndpoint, result: Record<string, unknown>): void {
    if (connection.closing || !this.connections.has(connId)) return;
    try {
      this.sendEncrypted(connection, { type: 'result', ...result });
    } catch (error) {
      this.noteError('Could not send an RPC result.', error);
      this.closeConnection(connId, 'send failed');
    }
  }

  private sendEncrypted(connection: RtcEndpoint, value: unknown): void {
    if (!connection.codec || connection.dc.readyState !== 'open' || connection.closing) return;
    for (const frame of connection.codec.encode(value)) connection.dc.send(frame);
  }

  private sendSignalServer(message: Record<string, unknown>): void {
    const websocket = this.websocket;
    if (!websocket || websocket.readyState !== 1) return;
    websocket.send(JSON.stringify(message));
  }

  private closeConnection(connId: string, reason: string): void {
    const connection = this.connections.get(connId);
    if (!connection) return;
    this.connections.delete(connId);
    if (connection.closing) return;
    connection.closing = true;
    if (connection.cleanupTimer) clearTimeout(connection.cleanupTimer);
    if (connection.delayTimer) clearTimeout(connection.delayTimer);
    connection.cleanupTimer = undefined;
    connection.delayTimer = undefined;
    this.log('debug', 'Closing phone connection.', { reason });
    try {
      connection.dc.close();
    } catch {
      /* already closed */
    }
    void connection.pc.close().catch(() => undefined);
    this.emitState();
  }

  private resetCleanup(connection: RtcEndpoint, ms: number, action: () => void): void {
    if (connection.cleanupTimer) clearTimeout(connection.cleanupTimer);
    connection.cleanupTimer = setTimeout(action, ms);
    connection.cleanupTimer.unref?.();
  }

  private toBuffer(data: unknown): Buffer | undefined {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return undefined;
  }

  private fail(message: string): void {
    this.lastError = message;
    this.phase = 'error';
    this.rejectWaiters(new Error(message));
    this.emitState();
  }

  private resolveWaiters(): void {
    const waiters = this.onlineWaiters;
    this.onlineWaiters = [];
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private rejectWaiters(error: Error): void {
    const waiters = this.onlineWaiters;
    this.onlineWaiters = [];
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private emitState(): void {
    this.options.onState?.(this.state());
  }

  private noteError(message: string, error: unknown): void {
    this.lastError = message;
    this.options.logger?.warn?.(message, { error: error instanceof Error ? error.message : String(error) });
  }

  private log(level: 'debug' | 'info' | 'warn', message: string, fields?: Record<string, unknown>): void {
    this.options.logger?.[level]?.(message, fields);
  }
}

export { P2PRemoteHost as RemoteP2PHost };
