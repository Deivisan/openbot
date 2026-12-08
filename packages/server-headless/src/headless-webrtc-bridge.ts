// headless-webrtc-bridge — a Bun implementation of the host half of the team
// WebRTC bridge.
//
// The packaged app runs this half inside a hidden BrowserWindow: a renderer owns the
// RTCPeerConnection and the main process talks to it over a MessagePort
// (`src/main/team-webrtc-bridge.ts` + `src/renderer/src/features/team/team-webrtc.ts`).
// A headless host has no window and no Chromium, so this module owns the connection
// directly with werift (a pure-TypeScript WebRTC stack) and exposes the SAME surface the
// rest of the repository already consumes: `TeamWebRtcHostGateway` and
// `TeamWebRtcHostPeer` are reused unchanged (they import no Electron).
//
// Host role only: the phone is always the offerer. The host answers offers, binds the
// four data channels (rpc, events, files, desktop), decodes the v2 framing and emits
// "data"; `send()` frames outgoing payloads the same way.
//
// The signal handshake, channel labels, framing limits and event names mirror the
// renderer implementation, so a phone that works against the Electron host works here.
//
// Events the windowed bridge emits but no host-role consumer reads are deliberately
// NOT emitted here: `signalOpen`, `signalHeld`, `progress` and `path` are subscribed
// only by the client transport (this bridge is host-only), and neither the gateway
// nor the host peer nor the headless remote host subscribes to them. Emitting them
// would be dead API. `pathLost`/`pathRestored` ARE emitted — the host peer consumes
// them, with the renderer semantics (lost on a failed peer connection, restored on
// the next connected one).

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { decodeSignalServerMessage } from "@openbot/contracts/signal-protocol/decode";
import {
  type IceServer,
  SIGNAL_CLIENT_RECONNECT_GRACE_MS,
  SIGNAL_HOME_WATCH_CAPABILITY,
  SIGNAL_NO_READY_CLOSE_CODE,
  SIGNAL_PROTOCOL_VERSION,
  SIGNAL_TURN_REFRESH_INTERVAL_MS,
  type SignalClientMessage,
  type SignalServerMessage,
} from "@openbot/contracts/signal-protocol/messages";
import type { RemoteMemberRole } from "@openbot/contracts/signal-protocol/ticket";
import { BROWSER_EGRESS_CHANNEL } from "@openbot/contracts/team-protocol/browser-egress-v1";
import { TEAM_PROTOCOL_V2_CHANNELS } from "@openbot/contracts/team-protocol/webrtc-framing";
import { encodeTeamWebRtcPayload, TeamWebRtcPayloadDecoder } from "@openbot/team-client/webrtc-framing";
import { Effect } from "effect";
import { type RTCDataChannel, type RTCIceCandidateInit, RTCPeerConnection } from "werift";

export type TeamWebRtcChannel = "rpc" | "events" | "files" | "desktop";

const DESKTOP_CHANNEL_LABEL = "openbot.remote-desktop.signal.v1";
const CHANNEL_KINDS: TeamWebRtcChannel[] = ["rpc", "events", "files", "desktop"];
/** Fallback frame ceiling when the connection exposes no SCTP message limit. */
const MAXIMUM_FRAME_BYTES = 64 * 1024;
/**
 * How long (in Signal-online time) a peer may go without being re-announced
 * after a reconnect before the host drops it as a ghost. Mirrors the
 * renderer's CLIENT_RECONFIRM_MS: the client reconnect grace plus one minute.
 */
export const CLIENT_RECONFIRM_MS = SIGNAL_CLIENT_RECONNECT_GRACE_MS + 60_000;

/**
 * The largest frame this peer may send, from the negotiated SCTP limit.
 *
 * Chromium's `RTCSctpTransport.maxMessageSize` is the REMOTE peer's advertised
 * limit; werift stores that same value in `remoteMaxMessageSize` (its own
 * `maxMessageSize` is the local advertised limit). Prefer the remote value,
 * then the local one a werift version exposes under the spec name, then the
 * 64 KiB ceiling the bridge used before. The framing encoder caps the result
 * at the protocol maximum either way.
 */
export function negotiatedMaximumFrameBytes(
  sctp: { remoteMaxMessageSize?: unknown; maxMessageSize?: unknown } | null | undefined,
): number {
  const remote = sctp?.remoteMaxMessageSize;
  if (typeof remote === "number" && Number.isFinite(remote) && remote > 0) return Math.floor(remote);
  const local = sctp?.maxMessageSize;
  if (typeof local === "number" && Number.isFinite(local) && local > 0) return Math.floor(local);
  return MAXIMUM_FRAME_BYTES;
}
const SIGNAL_RECONNECT_MIN_MS = 1_000;
const SIGNAL_RECONNECT_MAX_MS = 30_000;
const SIGNAL_HANDLER_TIMEOUT_MS = 30_000;
const SIGNAL_RATE_LIMIT_HOLD_MS = 60_000;
const SIGNAL_HOLD_SPREAD_MS = 5_000;
const SIGNAL_READY_DEADLINE_MS = 30_000;
const TERMINAL_SIGNAL_CODES = new Set(["session_revoked", "authentication_required", "host_busy"]);
const TERMINAL_CLOSE_CODES = new Set([4000]);
const DATA_CHANNEL_BUFFERED_AMOUNT_LOW_BYTES = 1024 * 1024;
const SEND_DRAIN_TIMEOUT_MS = 60_000;
const SEND_DRAIN_POLL_MS = 50;

export interface HeadlessIncomingConnection {
  hostId: string;
  connectionId: string;
  sessionId: string;
  userId: string;
  membershipId: string;
  role: RemoteMemberRole;
  sessionExpiresAt: number;
}

interface Connection {
  peerId: string;
  connectionId: string;
  sessionId: string | null;
  connection: RTCPeerConnection | null;
  channels: Map<TeamWebRtcChannel, RTCDataChannel>;
  decoders: Map<TeamWebRtcChannel, TeamWebRtcPayloadDecoder>;
  pendingCandidates: RTCIceCandidateInit[];
  /** Our own candidates heard before the answer went out; Chromium refuses them first. */
  pendingLocalCandidates: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }[];
  answerSent: boolean;
  connected: boolean;
  pathLost: boolean;
  closed: boolean;
}

interface HostState {
  peerId: string;
  signalUrl: string;
  token: string;
  socket: WebSocket | null;
  resumeToken: string | null;
  iceServers: IceServer[];
  connections: Map<string, Connection>;
  closed: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  readyTimer: ReturnType<typeof setTimeout> | null;
  turnRefreshTimer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  retryAt: number;
  signalChain: Promise<void>;
  /** Sessions still owed a peer-ready after the last hello, with the online ms left. */
  unconfirmedSessions: Map<string, number>;
  reconfirmClockStartedAt: number | null;
  reconfirmTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Set while the gateway moves this host to another Signal home: the close of the old
   * socket must not schedule a reconnect, and the caller waits for the next `ready`.
   */
  move: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null;
}

function channelKind(label: string): TeamWebRtcChannel | null {
  if (label === TEAM_PROTOCOL_V2_CHANNELS.rpc) return "rpc";
  if (label === TEAM_PROTOCOL_V2_CHANNELS.events) return "events";
  if (label === TEAM_PROTOCOL_V2_CHANNELS.files) return "files";
  if (label === DESKTOP_CHANNEL_LABEL) return "desktop";
  return null;
}

function sdpFingerprint(sdp: string | undefined): string | undefined {
  return sdp
    ?.match(/^a=fingerprint:sha-256\s+([^\r\n]+)$/imu)?.[1]
    ?.trim()
    .toUpperCase();
}

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class HeadlessTeamWebRtcBridge extends EventEmitter {
  readonly #hosts = new Map<string, HostState>();
  readonly #clientReconfirmMs: number;
  #disposed = false;

  constructor(options: { clientReconfirmMs?: number } = {}) {
    super();
    const requested = options.clientReconfirmMs;
    this.#clientReconfirmMs =
      typeof requested === "number" && Number.isFinite(requested) && requested > 0
        ? Math.floor(requested)
        : CLIENT_RECONFIRM_MS;
    // Each connected peer adds "disconnected"/"closed" handlers per connection and
    // removes them on teardown; with more than 10 peers the Node default cap would
    // log a spurious MaxListenersExceededWarning. The listeners are bounded by the
    // number of live peers, so lift the cap instead of hugging the default.
    this.setMaxListeners(0);
  }

  // --- lifecycle ---------------------------------------------------------------------

  readonly start = Effect.fn("HeadlessTeamWebRtcBridge.start")(function* (this: HeadlessTeamWebRtcBridge) {
    // There is no hidden window to spin up: the stack is already in this process.
    this.#disposed = false;
  }).bind(this);

  readonly stop = Effect.fn("HeadlessTeamWebRtcBridge.stop")(function* (this: HeadlessTeamWebRtcBridge) {
    this.#disposed = true;
    for (const host of [...this.#hosts.values()]) this.#closeHost(host, "The bridge stopped.");
  }).bind(this);

  readonly dispose = this.stop;

  // --- signal connections ------------------------------------------------------------

  readonly prepareSignal = Effect.fn("HeadlessTeamWebRtcBridge.prepareSignal")(function* (
    this: HeadlessTeamWebRtcBridge,
    _peerId: string,
    _signalUrl: string,
  ) {
    // Pre-connecting the socket only saved a few milliseconds for the windowed host;
    // here there is nothing to warm up.
  }).bind(this);

  readonly connect = Effect.fn("HeadlessTeamWebRtcBridge.connect")(function* (
    this: HeadlessTeamWebRtcBridge,
    input: {
      peerId: string;
      signalUrl: string;
      token: string;
      peer: "host" | "client";
      privateNetwork?: boolean;
      waitForHost?: boolean;
    },
  ) {
    if (input.peer !== "host") throw new Error("The headless bridge only publishes a host connection.");
    this.#closePeer(input.peerId);
    const host: HostState = {
      peerId: input.peerId,
      signalUrl: input.signalUrl,
      token: input.token,
      socket: null,
      resumeToken: null,
      iceServers: [],
      connections: new Map(),
      closed: false,
      reconnectTimer: null,
      readyTimer: null,
      turnRefreshTimer: null,
      attempts: 0,
      retryAt: 0,
      signalChain: Promise.resolve(),
      unconfirmedSessions: new Map(),
      reconfirmClockStartedAt: null,
      reconfirmTimer: null,
      move: null,
    };
    this.#hosts.set(input.peerId, host);
    this.#openSignal(host);
  }).bind(this);

  /**
   * Move the host Signal socket to another home (a drain notice, a home change, or a
   * stale ticket). The peers and their data channels stay up: only the Signal socket is
   * replaced, exactly like the renderer's `move-signal` command.
   */
  readonly moveSignal = Effect.fn("HeadlessTeamWebRtcBridge.moveSignal")(function* (
    this: HeadlessTeamWebRtcBridge,
    input: { peerId: string; signalUrl: string; token: string },
  ) {
    const host = this.#hosts.get(input.peerId);
    if (!host || host.closed) throw new Error("The host connection is not open.");
    if (host.move) throw new Error("The host is already moving to another Signal home.");
    yield* Effect.promise(() => this.#move(host, input.signalUrl, input.token));
  }).bind(this);

  #move(host: HostState, signalUrl: string, token: string): Promise<void> {
    // Mirror the renderer: a client whose rpc channel is not open cannot survive
    // the move, so drop it now instead of carrying a half-open peer to the new home.
    for (const connection of [...host.connections.values()]) {
      if (connection.channels.get("rpc")?.readyState !== "open") this.#closeConnection(host, connection, true);
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (host.move?.timer !== timer) return;
        host.move = null;
        reject(new Error("The host Signal did not answer after the move."));
      }, 30_000);
      host.move = { resolve, reject, timer };
      host.signalUrl = signalUrl;
      host.token = token;
      host.resumeToken = null;
      host.attempts = 0;
      const socket = host.socket;
      host.socket = null;
      try {
        socket?.close(1000, "The host moves to another Signal home");
      } catch {
        // The socket was already closed; the open below still runs.
      }
      this.#openSignal(host);
    });
  }

  #settleMove(host: HostState, error?: Error): void {
    const move = host.move;
    if (!move) return;
    host.move = null;
    clearTimeout(move.timer);
    if (error) move.reject(error);
    else move.resolve();
  }

  readonly disconnect = Effect.fn("HeadlessTeamWebRtcBridge.disconnect")(function* (
    this: HeadlessTeamWebRtcBridge,
    peerId: string,
  ) {
    this.#closePeer(peerId);
  }).bind(this);

  readonly disconnectPeer = Effect.fn("HeadlessTeamWebRtcBridge.disconnectPeer")(function* (
    this: HeadlessTeamWebRtcBridge,
    peerId: string,
  ) {
    for (const host of this.#hosts.values()) {
      for (const connection of host.connections.values()) {
        if (connection.peerId === peerId) this.#closeConnection(host, connection, true);
      }
    }
  }).bind(this);

  readonly setPrivateNetwork = Effect.fn("HeadlessTeamWebRtcBridge.setPrivateNetwork")(function* (
    this: HeadlessTeamWebRtcBridge,
    _peerId: string,
    _privateNetwork: boolean,
  ) {
    // The private-network SDP rewrite is a desktop convenience (LAN-adjacent peers) and
    // the headless host publishes over the account gateway; nothing to toggle here.
  }).bind(this);

  readonly restartIce = Effect.fn("HeadlessTeamWebRtcBridge.restartIce")(function* (
    this: HeadlessTeamWebRtcBridge,
    peerId: string,
  ) {
    for (const host of this.#hosts.values()) {
      for (const connection of host.connections.values()) {
        if (connection.peerId === peerId) connection.connection?.restartIce();
      }
    }
  }).bind(this);

  readonly renewHostSignal = Effect.fn("HeadlessTeamWebRtcBridge.renewHostSignal")(function* (
    this: HeadlessTeamWebRtcBridge,
  ) {
    // The gateway owns renewal (it asks the account for a new ticket); a socket-level
    // renewal here would race with it.
  }).bind(this);

  getIceServers(peerId: string): IceServer[] {
    const host = this.#hosts.get(peerId);
    return host ? structuredClone(host.iceServers) : [];
  }

  // --- sending -----------------------------------------------------------------------

  readonly send = Effect.fn("HeadlessTeamWebRtcBridge.send")(function* (
    this: HeadlessTeamWebRtcBridge,
    peerId: string,
    channel: TeamWebRtcChannel,
    data: string | ArrayBuffer,
  ) {
    const target = this.#target(peerId, channel);
    if (!target || target.channel.readyState !== "open") throw new Error("The WebRTC channel is not open.");
    const sctp = (target.connection as unknown as { sctp?: { remoteMaxMessageSize?: unknown; maxMessageSize?: unknown } | null })
      .sctp;
    const frames = encodeTeamWebRtcPayload(data, negotiatedMaximumFrameBytes(sctp));
    if (process.env.DEBUG_SIGNAL)
      console.log(
        `[bridge] send ${channel} frames=${frames.length} kind=${frames.map((f) => (typeof f === "string" ? "t" : "b")).join("")}`,
      );
    for (const frame of frames) {
      yield* Effect.promise(() => this.#waitForDrain(target.channel));
      target.channel.send(typeof frame === "string" ? frame : Buffer.from(frame));
    }
  }).bind(this);

  #waitForDrain(channel: RTCDataChannel): Promise<void> {
    if (channel.bufferedAmount <= DATA_CHANNEL_BUFFERED_AMOUNT_LOW_BYTES) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + SEND_DRAIN_TIMEOUT_MS;
      const check = (): void => {
        if (channel.readyState !== "open") {
          reject(new Error("The WebRTC channel closed while waiting for it to drain."));
          return;
        }
        if (channel.bufferedAmount <= DATA_CHANNEL_BUFFERED_AMOUNT_LOW_BYTES) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error("The WebRTC channel did not drain within 60 s."));
          return;
        }
        const timer = setTimeout(check, SEND_DRAIN_POLL_MS);
        timer.unref?.();
      };
      check();
    });
  }

  #target(
    peerId: string,
    kind: TeamWebRtcChannel,
  ): { connection: RTCPeerConnection; channel: RTCDataChannel } | null {
    for (const host of this.#hosts.values()) {
      for (const connection of host.connections.values()) {
        if (connection.peerId !== peerId) continue;
        const channel = connection.channels.get(kind);
        if (!channel || !connection.connection) return null;
        return { connection: connection.connection, channel };
      }
    }
    return null;
  }

  // --- signal socket -----------------------------------------------------------------

  #openSignal(host: HostState): void {
    if (host.closed || this.#disposed) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(host.signalUrl);
    } catch (error) {
      this.emit("error", host.peerId, "signal_unavailable", errorText(error), true);
      this.#scheduleReconnect(host);
      return;
    }
    host.socket = socket;
    let refusal: string | null = null;

    socket.addEventListener("open", () => {
      if (host.closed || host.socket !== socket) return;
      const hello: SignalClientMessage = {
        type: "hello",
        version: SIGNAL_PROTOCOL_VERSION,
        peer: "host",
        token: host.resumeToken ?? host.token,
        multiplex: true,
        goAway: true,
      };
      socket.send(JSON.stringify(hello));
      this.#markClientsUnconfirmed(host);
      this.#armReadyDeadline(host, socket);
    });

    socket.addEventListener("message", (event) => {
      if (host.closed || host.socket !== socket) return;
      if (typeof event.data !== "string") return;
      let message: SignalServerMessage | null = null;
      try {
        message = decodeSignalServerMessage(JSON.parse(event.data));
      } catch {
        this.#failSignal(host, "protocol_error", "The Signal server sent an unreadable message.");
        return;
      }
      if (!message) return;
      host.signalChain = host.signalChain.then(() => this.#handleSignalTimed(host, message)).catch((error) => {
        refusal = errorText(error);
        if (process.env.DEBUG_SIGNAL)
          log(`[signal!] ${message.type} threw: ${errorText(error)}\n${error instanceof Error ? error.stack : ""}`);
        const target = "connectionId" in message ? this.#connectionFor(host, message.connectionId ?? null) : null;
        if (target) this.#failPeer(host, target, errorText(error));
        else this.#failSignal(host, "protocol_error", errorText(error));
      });
    });

    socket.addEventListener("close", (event) => {
      if (host.socket !== socket) return;
      host.socket = null;
      this.#clearReadyDeadline(host);
      this.#clearTurnRefresh(host);
      this.#pauseClientReconfirm(host);
      if (event.code === 1008 && (refusal === null || refusal === "rate_limited"))
        host.retryAt = Date.now() + SIGNAL_RATE_LIMIT_HOLD_MS;
      const terminal = TERMINAL_CLOSE_CODES.has(event.code);
      this.emit("signalClosed", host.peerId, String(event.code ?? 1006), terminal);
      if (host.closed) return;
      if (terminal) {
        this.#closeHost(host, refusal ?? "The Signal server closed the connection.");
        return;
      }
      this.#scheduleReconnect(host);
    });

    socket.addEventListener("error", () => {
      try {
        socket.close();
      } catch {
        // The close handler schedules the reconnect.
      }
    });
  }

  #scheduleReconnect(host: HostState): void {
    if (host.closed || this.#disposed || host.reconnectTimer) return;
    const holdMs = host.retryAt - Date.now();
    const backoff =
      Math.min(SIGNAL_RECONNECT_MAX_MS, SIGNAL_RECONNECT_MIN_MS * 2 ** host.attempts) * (0.5 + Math.random() / 2);
    const delay = Math.max(holdMs > 0 ? holdMs + Math.random() * SIGNAL_HOLD_SPREAD_MS : 0, backoff);
    host.attempts += 1;
    host.reconnectTimer = setTimeout(() => {
      host.reconnectTimer = null;
      this.#openSignal(host);
    }, delay);
    host.reconnectTimer.unref?.();
  }

  #handleSignalTimed(host: HostState, message: SignalServerMessage): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The Signal message did not finish within 30 s.")), SIGNAL_HANDLER_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([this.#handleSignal(host, message), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  #failPeer(host: HostState, connection: Connection, message: string): void {
    this.emit("error", host.peerId, "protocol_error", message, false);
    this.#closeConnection(host, connection, true);
  }

  #clearReadyDeadline(host: HostState): void {
    if (host.readyTimer) clearTimeout(host.readyTimer);
    host.readyTimer = null;
  }

  #armReadyDeadline(host: HostState, socket: WebSocket): void {
    this.#clearReadyDeadline(host);
    host.readyTimer = setTimeout(() => {
      host.readyTimer = null;
      if (host.closed || host.socket !== socket) return;
      host.socket = null;
      try {
        socket.close(1000, "No ready");
      } catch (error) {
        if (process.env.DEBUG_SIGNAL) log(`[ready!] ${errorText(error)}`);
      }
      this.emit("signalClosed", host.peerId, SIGNAL_NO_READY_CLOSE_CODE, false);
      this.#scheduleReconnect(host);
    }, SIGNAL_READY_DEADLINE_MS);
    host.readyTimer.unref?.();
  }

  #armTurnRefresh(host: HostState, delay: number): void {
    if (host.turnRefreshTimer) clearTimeout(host.turnRefreshTimer);
    host.turnRefreshTimer = setTimeout(() => {
      host.turnRefreshTimer = null;
      if (host.closed) return;
      const socket = host.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        this.#armTurnRefresh(host, SIGNAL_TURN_REFRESH_INTERVAL_MS);
        return;
      }
      this.#sendSignal(host, { type: "turn-refresh", version: SIGNAL_PROTOCOL_VERSION, connectionId: null });
      this.#armReadyDeadline(host, socket);
      this.#armTurnRefresh(host, SIGNAL_TURN_REFRESH_INTERVAL_MS);
    }, delay);
    host.turnRefreshTimer.unref?.();
  }

  #clearTurnRefresh(host: HostState): void {
    if (host.turnRefreshTimer) clearTimeout(host.turnRefreshTimer);
    host.turnRefreshTimer = null;
  }

  // --- client re-confirmation (renderer parity) -------------------------------------
  //
  // Every hello marks the live sessions unconfirmed; a peer-ready for the session
  // confirms it again. The clock only runs while the Signal socket is ready
  // (online time): it pauses on socket close, so an outage does not burn the
  // grace. A session still unconfirmed when its online budget runs out is a
  // ghost (the server no longer knows it, yet its peer connection lingers) and
  // is dropped. Healthy sessions are confirmed by the resumed peer-ready that
  // follows every reconnect, so they never expire.

  #markClientsUnconfirmed(host: HostState): void {
    this.#pauseClientReconfirm(host);
    for (const connection of host.connections.values()) {
      if (connection.sessionId && !host.unconfirmedSessions.has(connection.sessionId))
        host.unconfirmedSessions.set(connection.sessionId, this.#clientReconfirmMs);
    }
  }

  #armClientReconfirm(host: HostState): void {
    host.reconfirmClockStartedAt ??= Date.now();
    this.#scheduleClientReconfirm(host);
  }

  #pauseClientReconfirm(host: HostState): void {
    const startedAt = host.reconfirmClockStartedAt;
    if (startedAt === null) {
      this.#scheduleClientReconfirm(host);
      return;
    }
    host.reconfirmClockStartedAt = null;
    const onlineMs = Date.now() - startedAt;
    for (const [sessionId, remainingMs] of host.unconfirmedSessions)
      host.unconfirmedSessions.set(sessionId, Math.max(0, remainingMs - onlineMs));
    this.#scheduleClientReconfirm(host);
  }

  #scheduleClientReconfirm(host: HostState): void {
    if (host.reconfirmTimer) clearTimeout(host.reconfirmTimer);
    host.reconfirmTimer = null;
    const startedAt = host.reconfirmClockStartedAt;
    if (startedAt === null || host.unconfirmedSessions.size === 0) return;
    const dueAt = startedAt + Math.min(...host.unconfirmedSessions.values());
    host.reconfirmTimer = setTimeout(() => {
      host.reconfirmTimer = null;
      this.#endUnconfirmedSessions(host);
    }, Math.max(0, dueAt - Date.now()));
    host.reconfirmTimer.unref?.();
  }

  #endUnconfirmedSessions(host: HostState): void {
    const startedAt = host.reconfirmClockStartedAt;
    if (host.closed || startedAt === null) return;
    const onlineMs = Date.now() - startedAt;
    const expired = [...host.unconfirmedSessions]
      .filter(([, remainingMs]) => remainingMs <= onlineMs)
      .map(([sessionId]) => sessionId);
    this.#endSessions(host, expired);
    this.#scheduleClientReconfirm(host);
  }

  #endSessions(host: HostState, sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      host.unconfirmedSessions.delete(sessionId);
      const connection = this.#connectionForSession(host, sessionId);
      if (connection) this.#closeConnection(host, connection, true);
    }
  }

  #failSignal(host: HostState, code: string, message: string): void {
    this.emit("error", host.peerId, code, message, false);
    try {
      host.socket?.close();
    } catch {
      // The close handler schedules the reconnect.
    }
  }

  async #handleSignal(host: HostState, message: SignalServerMessage): Promise<void> {
    if (host.closed) return;
    if (process.env.DEBUG_SIGNAL) log(`[signal<-] ${message.type} ${"connectionId" in message ? String(message.connectionId) : ""}`);
    switch (message.type) {
      case "ready": {
        host.resumeToken = message.resumeToken;
        host.attempts = 0;
        this.#clearReadyDeadline(host);
        this.#settleMove(host);
        host.iceServers = message.iceServers ?? [];
        if (message.connectionId === null) {
          for (const connection of host.connections.values()) {
            try {
              if (connection.connection) {
                connection.connection.setConfiguration(this.#iceConfiguration(host));
                await this.#flushCandidates(connection);
              }
            } catch (error) {
              if (process.env.DEBUG_SIGNAL) log(`[ready!] ${connection.connectionId} ${errorText(error)}`);
              this.#failPeer(host, connection, errorText(error));
            }
          }
          this.emit("signalReady", host.peerId);
          this.#armClientReconfirm(host);
          this.#armTurnRefresh(host, SIGNAL_TURN_REFRESH_INTERVAL_MS);
          return;
        }
        const connection = host.connections.get(message.connectionId);
        if (connection?.connection) {
          connection.connection.setConfiguration(this.#iceConfiguration(host));
          await this.#flushCandidates(connection);
        }
        // Any ready on the live socket means the Signal clock is online again.
        this.#armClientReconfirm(host);
        return;
      }
      case "host-waiting": {
        host.resumeToken = message.resumeToken;
        this.#clearReadyDeadline(host);
        this.emit("hostWaiting", host.peerId, message.capabilities?.includes(SIGNAL_HOME_WATCH_CAPABILITY) === true);
        return;
      }
      case "go-away": {
        // The account is draining this Signal home; the gateway picks the move time.
        this.emit("signalGoAway", host.peerId, message.withinMs);
        return;
      }
      case "sessions-ended": {
        for (const connection of [...host.connections.values()]) {
          if (connection.sessionId && message.sessionIds.includes(connection.sessionId))
            this.#closeConnection(host, connection, true);
        }
        return;
      }
      case "account-profile-changed": {
        this.emit("accountProfileChanged", host.peerId);
        return;
      }
      case "account-servers-changed": {
        this.emit("accountServersChanged", host.peerId);
        return;
      }
      case "peer-ready": {
        // The server re-announcing the session is the re-confirmation, resumed or not.
        if (message.sessionId) host.unconfirmedSessions.delete(message.sessionId);
        if (message.connectionId === null) return;
        const bySession = this.#connectionForSession(host, message.sessionId);
        if (message.resumed && bySession && !bySession.closed) {
          if (bySession.connectionId !== message.connectionId) {
            host.connections.delete(bySession.connectionId);
            bySession.connectionId = message.connectionId;
            host.connections.set(bySession.connectionId, bySession);
          }
          return;
        }
        const existing = host.connections.get(message.connectionId);
        if (existing) this.#closeConnection(host, existing, true);
        if (bySession && bySession !== existing) this.#closeConnection(host, bySession, true);
        const connection: Connection = {
          peerId: randomUUID(),
          connectionId: message.connectionId,
          sessionId: message.sessionId,
          connection: null,
          channels: new Map(),
          decoders: new Map(),
          pendingCandidates: [],
          pendingLocalCandidates: [],
          answerSent: false,
          connected: false,
          pathLost: false,
          closed: false,
        };
        host.connections.set(connection.connectionId, connection);
        connection.connection = this.#createConnection(host, connection);
        const incoming: HeadlessIncomingConnection = {
          hostId: host.peerId,
          connectionId: message.connectionId,
          sessionId: message.sessionId,
          userId: message.userId,
          membershipId: message.membershipId,
          role: message.role,
          sessionExpiresAt: message.sessionExpiresAt,
        };
        this.emit("incoming", connection.peerId, incoming);
        return;
      }
      case "offer": {
        const target = this.#connectionFor(host, message.connectionId);
        if (!target) {
          log(`[signal?] offer for unknown connection ${String(message.connectionId)}; ignored`);
          return;
        }
        const connection = target.connection ?? this.#createConnection(host, target);
        target.connection = connection;
        await connection.setRemoteDescription({ type: "offer", sdp: message.sdp });
        await this.#flushCandidates(target);
        const answer = await connection.createAnswer();
        // werift's setLocalDescription applies the description first and only then
        // waits for ICE gathering to finish before calling connect(). A STUN/TURN URL
        // this network cannot reach keeps that wait alive for minutes, so the peer
        // never receives an answer. Send the applied answer immediately (trickle) and
        // start the transports ourselves; gathering keeps running in the background.
        void connection.setLocalDescription(answer).catch((error) => {
          if (process.env.DEBUG_SIGNAL) log(`[answer!] ${target.connectionId} ${errorText(error)}`);
        });
        const sdp = await this.#appliedLocalSdp(connection, answer.sdp);
        if (process.env.DEBUG_SIGNAL) {
          const setup = sdp.match(/a=setup:(\w+)/)?.[1];
          const ufrag = sdp.match(/a=ice-ufrag:(\S+)/)?.[1];
          log(`[answer] ${target.connectionId} bytes=${sdp.length} setup=${setup} ufrag=${ufrag}`);
        }
        this.#sendSignal(host, {
          type: "answer",
          version: SIGNAL_PROTOCOL_VERSION,
          connectionId: target.connectionId,
          channel: "team",
          sdp,
        });
        target.answerSent = true;
        for (const held of target.pendingLocalCandidates.splice(0)) {
          this.#sendSignal(host, {
            type: "ice-candidate",
            version: SIGNAL_PROTOCOL_VERSION,
            connectionId: target.connectionId,
            channel: "team",
            candidate: held.candidate,
            sdpMid: held.sdpMid,
            sdpMLineIndex: held.sdpMLineIndex,
          });
        }
        // Even when gathering is still waiting on an unreachable ICE server, the
        // transports have to start: the peer is already sending its checks.
        this.#startTransports(connection);
        return;
      }
      case "answer": {
        const target = this.#connectionFor(host, message.connectionId);
        if (!target?.connection) return;
        await target.connection.setRemoteDescription({ type: "answer", sdp: message.sdp });
        await this.#flushCandidates(target);
        return;
      }
      case "ice-candidate": {
        const target = this.#connectionFor(host, message.connectionId);
        if (!target) return;
        const candidate: RTCIceCandidateInit = {
          candidate: message.candidate,
          sdpMid: message.sdpMid,
          sdpMLineIndex: message.sdpMLineIndex,
        };
        if (process.env.DEBUG_SIGNAL) log(`[ice<-] ${target.connectionId} ${message.candidate}`);
        if (!target.connection?.remoteDescription) target.pendingCandidates.push(candidate);
        else {
          try {
            await target.connection.addIceCandidate(candidate);
          } catch (error) {
            if (process.env.DEBUG_SIGNAL) log(`[ice!] ${target.connectionId} ${errorText(error)}`);
          }
        }
        return;
      }
      case "ice-restart": {
        const target = this.#connectionFor(host, message.connectionId);
        target?.connection?.restartIce();
        return;
      }
      case "disconnect": {
        const target = this.#connectionFor(host, message.connectionId);
        if (target) this.#closeConnection(host, target, true);
        return;
      }
      case "error": {
        if (message.code === "rate_limited") host.retryAt = Date.now() + SIGNAL_RATE_LIMIT_HOLD_MS;
        const terminal = TERMINAL_SIGNAL_CODES.has(message.code);
        this.emit("error", host.peerId, message.code, message.message, terminal);
        if (terminal) this.#settleMove(host, new Error(message.message));
        if (terminal) this.#closeHost(host, message.message);
        return;
      }
      default:
        return;
    }
  }

  #connectionFor(host: HostState, connectionId: string | null): Connection | null {
    if (!connectionId) return null;
    return host.connections.get(connectionId) ?? null;
  }

  #connectionForSession(host: HostState, sessionId: string | null): Connection | null {
    if (!sessionId) return null;
    for (const connection of host.connections.values()) {
      if (connection.sessionId === sessionId) return connection;
    }
    return null;
  }

  #sendSignal(host: HostState, message: unknown): void {
    const socket = host.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  }

  // --- peer connection ---------------------------------------------------------------

  #iceConfiguration(host: HostState): {
    iceServers: { urls: string | string[]; username?: string; credential?: string }[];
  } {
    return {
      iceServers: host.iceServers.map((server) => ({
        urls: server.urls,
        ...(server.username === undefined ? {} : { username: server.username }),
        ...(server.credential === undefined ? {} : { credential: server.credential }),
      })),
    };
  }

  #createConnection(host: HostState, state: Connection): RTCPeerConnection {
    const connection = new RTCPeerConnection(this.#iceConfiguration(host) as never);
    connection.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate?.candidate) return;
      if (!state.answerSent) {
        // The peer cannot take a candidate before it applied the answer: Chromium throws
        // "remote description was null" and some clients drop the channel. Hold them and
        // send right after the answer, in order.
        state.pendingLocalCandidates.push({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        });
        if (process.env.DEBUG_SIGNAL) log(`[ice~] ${state.connectionId} held until answer`);
        return;
      }
      if (process.env.DEBUG_SIGNAL) log(`[ice->] ${state.connectionId} ${candidate.candidate}`);
      this.#sendSignal(host, {
        type: "ice-candidate",
        version: SIGNAL_PROTOCOL_VERSION,
        connectionId: state.connectionId,
        channel: "team",
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? null,
        sdpMLineIndex: candidate.sdpMLineIndex ?? null,
      });
    };
    connection.ondatachannel = (event: { channel: RTCDataChannel }) => {
      this.#bindChannel(host, state, event.channel);
    };
    connection.oniceconnectionstatechange = () => {
      if (process.env.DEBUG_SIGNAL) log(`[ice-state] ${state.connectionId} -> ${connection.iceConnectionState}`);
    };
    connection.onicecandidateerror = (event) => {
      if (process.env.DEBUG_SIGNAL)
        console.log(`[ice-error] ${state.connectionId} ${event.url ?? ""} ${event.address ?? ""}:${event.port ?? ""} ${event.errorText ?? ""}`);
    };
    connection.onsignalingstatechange = () => {
      if (process.env.DEBUG_SIGNAL) log(`[sig-state] ${state.connectionId} -> ${connection.signalingState}`);
    };
    connection.onconnectionstatechange = () => {
      if (state.closed) return;
      const phase = connection.connectionState;
      if (process.env.DEBUG_SIGNAL) log(`[pc] ${state.connectionId} -> ${phase} ice=${connection.iceConnectionState} gather=${connection.iceGatheringState}`);
      if (phase === "connected") {
        // The peer subscribes to pathRestored to clear its own path state; without it a
        // transient loss stayed "lost" forever inside TeamWebRtcHostPeer.
        const restored = state.pathLost;
        state.pathLost = false;
        this.#reportConnected(state);
        if (restored) this.emit("pathRestored", state.peerId);
      } else if (phase === "failed") {
        // Renderer parity: a transient `disconnected` runs path recovery there and
        // only a `failed` connection reports the path lost. Recovery itself is an
        // ICE-restart concern (driven here by the Signal `ice-restart` message).
        if (state.connected && !state.pathLost) {
          state.pathLost = true;
          this.emit("pathLost", state.peerId);
        }
      } else if (phase === "closed") {
        this.#closeConnection(host, state, true);
      }
    };
    return connection;
  }


  /** The SDP of the answer once werift applied it; `answer.sdp` when it never did. */
  async #appliedLocalSdp(connection: RTCPeerConnection, fallback: string | undefined): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const applied = connection.localDescription?.sdp;
      if (applied) return applied;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return fallback ?? "";
  }

  /** Starts ICE/DTLS as soon as the answer is applied, without waiting for gathering. */
  #startTransports(connection: RTCPeerConnection): void {
    const starter = (connection as unknown as { connect?: () => Promise<void> }).connect;
    if (typeof starter !== "function") return;
    try {
      void starter.call(connection).catch((error) => {
        if (process.env.DEBUG_SIGNAL) log(`[connect!] ${errorText(error)}`);
      });
    } catch (error) {
      if (process.env.DEBUG_SIGNAL) log(`[connect!] ${errorText(error)}`);
    }
  }

  async #flushCandidates(state: Connection): Promise<void> {
    const pending = state.pendingCandidates.splice(0);
    for (const candidate of pending) {
      await state.connection?.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  #bindChannel(host: HostState, state: Connection, channel: RTCDataChannel): void {
    if (channel.label === BROWSER_EGRESS_CHANNEL) {
      // The headless host has no browser: refuse the egress channel instead of pretending.
      channel.close();
      return;
    }
    const kind = channelKind(channel.label);
    if (!kind) {
      channel.close();
      return;
    }
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = DATA_CHANNEL_BUFFERED_AMOUNT_LOW_BYTES;
    state.channels.set(kind, channel);
    const decoder = new TeamWebRtcPayloadDecoder();
    state.decoders.set(kind, decoder);

    channel.onopen = () => {
      if (state.closed) return;
      if (CHANNEL_KINDS.every((name) => state.channels.get(name)?.readyState === "open")) this.#reportConnected(state);
    };
    channel.onmessage = (event) => {
      if (state.closed || state.channels.get(kind) !== channel) return;
      if (event.data instanceof Blob) return;
      try {
        const payload = normalizePayload(event.data);
        const data = decoder.push(payload);
        if (data !== undefined) this.emit("data", state.peerId, kind, data);
      } catch (error) {
        this.emit("error", state.peerId, "protocol_error", errorText(error), true);
        this.#closeConnection(host, state, true);
      }
    };
    channel.onerror = () => {
      if (state.closed) return;
      this.emit("error", state.peerId, "data_channel_error", `The ${kind} channel failed.`, false);
    };
    channel.onclose = () => {
      if (state.closed || state.channels.get(kind) !== channel) return;
      // Renderer parity: any channel close drops the whole peer (its
      // dropConnection), the desktop channel included. Carving desktop out is
      // remote-desktop work, not a bridge tweak — see issue Server #15.
      this.#closeConnection(host, state, true);
    };
  }

  #reportConnected(state: Connection): void {
    if (state.connected || state.closed) return;
    const localFingerprint = sdpFingerprint(state.connection?.localDescription?.sdp);
    const remoteFingerprint = sdpFingerprint(state.connection?.remoteDescription?.sdp);
    if (!localFingerprint || !remoteFingerprint) return;
    state.connected = true;
    this.emit("connected", state.peerId, { localFingerprint, remoteFingerprint });
  }

  // --- teardown ----------------------------------------------------------------------

  #closeConnection(host: HostState, state: Connection, notify: boolean): void {
    if (state.closed) return;
    state.closed = true;
    for (const channel of state.channels.values()) {
      try {
        channel.close();
      } catch {
        // Already closed.
      }
    }
    state.channels.clear();
    state.decoders.clear();
    try {
      state.connection?.close();
    } catch {
      // Already closed.
    }
    state.connection = null;
    host.connections.delete(state.connectionId);
    if (state.sessionId && host.unconfirmedSessions.delete(state.sessionId)) this.#scheduleClientReconfirm(host);
    if (notify) this.emit("disconnected", state.peerId);
  }

  #closeHost(host: HostState, reason: string): void {
    if (host.closed) return;
    host.closed = true;
    this.#settleMove(host, new Error(reason));
    if (host.reconnectTimer) clearTimeout(host.reconnectTimer);
    host.reconnectTimer = null;
    this.#clearReadyDeadline(host);
    this.#clearTurnRefresh(host);
    if (host.reconfirmTimer) clearTimeout(host.reconfirmTimer);
    host.reconfirmTimer = null;
    host.reconfirmClockStartedAt = null;
    host.unconfirmedSessions.clear();
    for (const state of [...host.connections.values()]) this.#closeConnection(host, state, true);
    this.emit("disconnected", host.peerId);
    const socket = host.socket;
    host.socket = null;
    try {
      socket?.close(1000, "The host stopped");
    } catch {
      // Already closed.
    }
    this.#hosts.delete(host.peerId);
  }

  #closePeer(peerId: string): void {
    const host = this.#hosts.get(peerId);
    if (host) this.#closeHost(host, "The host was disconnected.");
  }
}

function normalizePayload(data: string | ArrayBuffer | Uint8Array): string | ArrayBuffer {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy.buffer;
  }
  return data;
}
