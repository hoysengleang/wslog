import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import type { ConnectionFailure, Direction, TargetInfo } from '../../shared/protocol.js';
import type { ConnectionRegistry } from '../connections.js';
import type { Masker } from '../masking.js';
import type { Recorder } from '../recorder.js';
import { buildUpstreamUrl, type TargetRegistry } from '../targets.js';
import type { Logger } from '../util/logger.js';
import { rejectUpgrade } from '../http/upgrade.js';
import { chaosFor, FramePipe, QueueBudget, type PipeOutcome } from './chaos.js';
import { forwardHeaders, parseProtocols } from './headers.js';

export interface ProxyDeps {
  connections: ConnectionRegistry;
  recorder: Recorder;
  masker: Masker;
  logger: Logger;
  /** Chaos settings are read from here on every frame, so changes apply to open connections. */
  targets: TargetRegistry;
  /** Accept wss:// servers whose certificate cannot be verified (self-signed, expired, wrong host). */
  insecure?: boolean;
  handshakeTimeoutMs?: number;
}

export class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Bridge {
  targetId: string;
  close(reason: string): void;
  /** Cut both sockets abruptly, without a close frame (the other ends see 1006). */
  drop(): void;
  /** Throws `ProxyError` 409 when the receiving side is already closing. */
  inject(direction: Direction, data: Buffer, isBinary: boolean): PipeOutcome;
  /** Chaos settings changed: pause or resume reading for hold, and release frames that are now due. */
  kick(): void;
}

/**
 * Hold stops reading from a socket, as a stalled network would: frames and
 * pings wait unread in TCP, so nothing answers the pings. wslog's own pong
 * handling (and ws's protection in it) is never bypassed.
 */
function setReading(ws: WebSocket, reading: boolean): void {
  if (!reading && !ws.isPaused) ws.pause();
  else if (reading && ws.isPaused) ws.resume();
}

/** TLS errors that `--insecure` would get past. */
const CERT_ERRORS = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Bridges a client WebSocket to its target server and records every frame.
 *
 * The upstream connection is opened first; the client handshake is only
 * completed once the server accepted, so the negotiated subprotocol and
 * any rejection status (401, 404, ...) are passed through to the client.
 */
export class WebSocketProxy {
  private readonly wss: WebSocketServer;
  private readonly selectedProtocol = new WeakMap<IncomingMessage, string>();
  private readonly sockets = new Set<WebSocket>();
  /** Open bridges by connection id, so removing a target can disconnect its apps. */
  private readonly bridges = new Map<string, Bridge>();
  /** Queue space shared by all connections. */
  private readonly budget = new QueueBudget();

  constructor(private readonly deps: ProxyDeps) {
    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (_offered, req) => this.selectedProtocol.get(req) ?? false,
    });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, target: TargetInfo): void {
    const { connections, masker, logger } = this.deps;
    const requestPath = req.url ?? target.proxyPath;
    const upstreamUrl = buildUpstreamUrl(target, requestPath);

    const connection = connections.create({
      targetId: target.id,
      path: masker.url(requestPath),
      upstreamUrl: masker.url(upstreamUrl),
      clientAddress: req.socket.remoteAddress ?? 'unknown',
      userAgent: req.headers['user-agent'],
    });

    const upstream = new WebSocket(upstreamUrl, parseProtocols(req.headers['sec-websocket-protocol']), {
      headers: forwardHeaders(req),
      handshakeTimeout: this.deps.handshakeTimeoutMs ?? 10_000,
      followRedirects: false,
      rejectUnauthorized: !this.deps.insecure,
    });
    upstream.binaryType = 'nodebuffer';
    let settled = false;

    const fail = (status: number, message: string, failure: ConnectionFailure) => {
      if (settled) return;
      settled = true;
      logger.debug(`proxy ${connection.id}: ${message}`);
      connections.update(connection.id, { status: 'error', error: message, failure, closedBy: 'proxy' });
      rejectUpgrade(socket, status, message);
    };

    // Client gave up while we were still dialing the server.
    const onEarlyClose = () => {
      if (settled) return;
      settled = true;
      upstream.terminate();
      connections.update(connection.id, { status: 'closed', closedBy: 'client' });
    };
    socket.once('close', onEarlyClose);

    upstream.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 502;
      res.resume();
      fail(status, `Server rejected the handshake: ${status} ${res.statusMessage ?? ''}`.trim(), 'rejected');
      upstream.terminate();
    });

    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      const hint = !this.deps.insecure && err.code && CERT_ERRORS.has(err.code) ? ' (start wslog with --insecure to accept it)' : '';
      fail(502, `Could not reach ${masker.url(upstreamUrl)}: ${err.message}${hint}`, 'unreachable');
    });

    upstream.once('open', () => {
      if (settled) return upstream.terminate();
      settled = true;
      socket.off('close', onEarlyClose);
      if (upstream.protocol) this.selectedProtocol.set(req, upstream.protocol);
      this.wss.handleUpgrade(req, socket, head, (client) => this.bridge(client, upstream, connection.id, target.id));
    });
  }

  /**
   * An app used a proxy URL with no target behind it. Record the attempt so the
   * dashboard can say so, instead of the app failing with a 404 nobody sees.
   */
  rejectUnknownTarget(req: IncomingMessage, socket: Duplex, targetId: string): void {
    const { connections, masker } = this.deps;
    const message = 'No target for this proxy URL. Paste the server URL in the dashboard again; the proxy URL will be the same.';
    const connection = connections.create({
      targetId,
      path: masker.url(req.url ?? ''),
      upstreamUrl: '',
      clientAddress: req.socket.remoteAddress ?? 'unknown',
      userAgent: req.headers['user-agent'],
    });
    connections.update(connection.id, { status: 'error', error: message, failure: 'no-target', closedBy: 'proxy' });
    rejectUpgrade(socket, 404, message);
  }

  private bridge(client: WebSocket, upstream: WebSocket, connectionId: string, targetId: string): void {
    const { connections, recorder, logger } = this.deps;
    client.binaryType = 'nodebuffer';
    this.sockets.add(client);
    this.sockets.add(upstream);
    connections.update(connectionId, { status: 'open', protocol: upstream.protocol || undefined });

    const sendTo = (ws: WebSocket) => (data: Buffer, isBinary: boolean) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: isBinary });
    };
    // One pipe per direction. Without chaos it sends at once; with chaos it may drop, delay, or hold.
    const chaos = (direction: Direction) => () => chaosFor(this.deps.targets.get(targetId)?.chaos, direction);
    const toServer = new FramePipe(sendTo(upstream), chaos('out'), Math.random, this.budget);
    const toClient = new FramePipe(sendTo(client), chaos('in'), Math.random, this.budget);

    // Hold on `out` stalls what the app sends; hold on `in` stalls what the server sends.
    const applyHold = () => {
      setReading(client, !chaos('out')()?.hold);
      setReading(upstream, !chaos('in')()?.hold);
    };
    /** A closing connection is no longer stalled, so close handshakes can complete. */
    const releaseHold = () => {
      setReading(client, true);
      setReading(upstream, true);
    };
    applyHold();

    // Forward first, then record: recording (masking, storage) must never delay traffic.
    client.on('message', (data, isBinary) => {
      const buffer = toBuffer(data);
      const outcome = toServer.push(buffer, isBinary);
      recorder.record({ connectionId, targetId, direction: 'out', data: buffer, isBinary, dropped: outcome === 'dropped' });
    });
    upstream.on('message', (data, isBinary) => {
      const buffer = toBuffer(data);
      const outcome = toClient.push(buffer, isBinary);
      recorder.record({ connectionId, targetId, direction: 'in', data: buffer, isBinary, dropped: outcome === 'dropped' });
    });

    let closed = false;
    let closedByProxy = false;
    this.bridges.set(connectionId, {
      targetId,
      close: (why) => {
        closedByProxy = true;
        releaseHold();
        client.close(1001, why);
        upstream.close(1001, why);
      },
      drop: () => {
        closedByProxy = true;
        client.terminate();
        upstream.terminate();
      },
      inject: (direction, data, isBinary) => {
        if ((direction === 'out' ? upstream : client).readyState !== WebSocket.OPEN) {
          throw new ProxyError(409, 'This connection is closing');
        }
        return (direction === 'out' ? toServer : toClient).push(data, isBinary, true);
      },
      kick: () => {
        applyHold();
        toServer.kick();
        toClient.kick();
      },
    });
    // When one side closes, frames still queued toward the other are delivered before the close is mirrored.
    const onClose = (side: 'client' | 'server', other: WebSocket) => (code: number, reason: Buffer) => {
      this.sockets.delete(side === 'client' ? client : upstream);
      this.bridges.delete(connectionId);
      releaseHold();
      const [toClosed, toOther] = side === 'client' ? [toClient, toServer] : [toServer, toClient];
      toClosed.dispose();
      toOther.close(() => {
        this.sockets.delete(other);
        closeWith(other, code, reason);
      });
      if (closed) return;
      closed = true;
      connections.update(connectionId, {
        status: 'closed',
        closedBy: closedByProxy ? 'proxy' : side,
        closeCode: code,
        closeReason: reason.toString('utf8') || undefined,
      });
    };
    client.on('close', onClose('client', upstream));
    upstream.on('close', onClose('server', client));

    client.on('error', (err) => {
      logger.debug(`proxy ${connectionId}: client error: ${err.message}`);
      upstream.terminate();
    });
    upstream.on('error', (err) => {
      logger.debug(`proxy ${connectionId}: server error: ${err.message}`);
      connections.update(connectionId, { error: err.message });
      client.terminate();
    });
  }

  /**
   * Send a frame into an open connection: `out` to the server as if the app
   * sent it, `in` to the app as if the server did. Recorded as injected.
   * Chaos delays and holds apply; random drops do not.
   */
  inject(connectionId: string, direction: Direction, data: Buffer, isBinary: boolean): { outcome: PipeOutcome; id?: number } {
    const bridge = this.bridges.get(connectionId);
    if (!bridge) {
      const known = this.deps.connections.get(connectionId);
      throw known ? new ProxyError(409, 'This connection is not open') : new ProxyError(404, 'Unknown connection');
    }
    const outcome = bridge.inject(direction, data, isBinary);
    const dropped = outcome === 'dropped';
    const record = this.deps.recorder.record({ connectionId, targetId: bridge.targetId, direction, data, isBinary, injected: true, dropped });
    return { outcome, id: record?.id };
  }

  /** Close an open connection on purpose: cleanly (1001), or by cutting it without a close frame (1006). */
  disconnect(connectionId: string, mode: 'close' | 'drop'): void {
    const bridge = this.bridges.get(connectionId);
    if (!bridge) {
      const known = this.deps.connections.get(connectionId);
      throw known ? new ProxyError(409, 'This connection is not open') : new ProxyError(404, 'Unknown connection');
    }
    if (mode === 'drop') bridge.drop();
    else bridge.close('Closed from wslog');
  }

  /** Chaos settings changed: let open connections release frames that are now due. */
  applyChaos(): void {
    for (const bridge of this.bridges.values()) bridge.kick();
  }

  /** Disconnect apps whose target is no longer in `targets`, so nothing keeps recording unseen. */
  closeRemovedTargets(targets: readonly TargetInfo[]): void {
    const ids = new Set(targets.map((t) => t.id));
    for (const bridge of this.bridges.values()) {
      if (!ids.has(bridge.targetId)) bridge.close('Target removed in wslog');
    }
  }

  /** Close every proxied connection (server shutdown). */
  closeAll(): void {
    for (const ws of this.sockets) setReading(ws, true); // a held socket would otherwise wait 30 s for the close reply
    for (const ws of this.sockets) ws.close(1001, 'wslog shutting down');
    this.sockets.clear();
  }
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Mirror a close to the other side, mapping codes that may not be sent on the wire. */
function closeWith(ws: WebSocket, code: number, reason: Buffer): void {
  if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
  if (code === 1006 || code === 1015) return ws.terminate(); // abnormal: no close frame was received
  const sendable = (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005) || (code >= 3000 && code <= 4999);
  if (sendable) ws.close(code, reason.subarray(0, 123));
  else ws.close(1000);
}
