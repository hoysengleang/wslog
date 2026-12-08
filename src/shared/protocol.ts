/**
 * Wire types shared by the server and the dashboard.
 * Anything that crosses the HTTP / live-stream boundary is defined here.
 */

/** `out` = client → server (sent by your app), `in` = server → client. */
export type Direction = 'in' | 'out';

export type PayloadKind = 'text' | 'binary';

export interface MessageRecord {
  /** Monotonic id, unique per wslog data store. */
  id: number;
  connectionId: string;
  targetId: string;
  direction: Direction;
  /** Epoch milliseconds. */
  time: number;
  /** Size of the original frame in bytes (before masking or truncation). */
  size: number;
  kind: PayloadKind;
  /** UTF-8 text for text frames, base64 for binary frames. Already masked. */
  payload: string;
  /** The stored payload was cut at the configured `maxPayloadBytes`. */
  truncated: boolean;
  /**
   * Only on records sent to the dashboard: the payload was shortened for
   * transport; fetch `GET /api/messages/:id` for the stored version.
   */
  partial?: boolean;
  /** Sent from the wslog dashboard (or API), not by the app or the server. */
  injected?: boolean;
  /** Chaos mode dropped it: recorded, but never delivered. */
  dropped?: boolean;
}

/**
 * Chaos mode for one target: make the network worse on purpose, to see how
 * the app copes. Applies to new and already-open connections.
 */
export interface ChaosSettings {
  /** Added delay per frame, in ms. Frames stay in order. */
  latencyMs: number;
  /** Extra random delay, 0 to this many ms, per frame. */
  jitterMs: number;
  /** Share of frames dropped, 0 to 100. */
  dropPercent: number;
  /** Queue frames instead of delivering them, until hold is turned off. */
  hold: boolean;
  /** Which frames are affected: `out` (app → server), `in` (server → app), or both. */
  direction: Direction | 'both';
}

export const CHAOS_LIMITS = { maxDelayMs: 60_000 } as const;

/** `POST /api/connections/:id/send` body. */
export interface SendRequest {
  /** `out` sends to the server as if the app sent it; `in` sends to the app as if the server did. */
  direction: Direction;
  /** Text, or base64 when `kind` is `binary`. */
  payload: string;
  kind?: PayloadKind;
}

/** `POST /api/connections/:id/send` answer. */
export interface SendResult {
  /** The recorded message, unless a plugin dropped the record. */
  id?: number;
  /** Chaos mode is delaying or holding this direction, so it was queued rather than sent. */
  queued: boolean;
}

/** `POST /api/connections/:id/close` body. */
export interface CloseRequest {
  /** `close`: a clean close (1001) to both sides. `drop`: cut both sockets abruptly with no close frame; the app sees 1006. A missing body means `close`. */
  mode?: 'close' | 'drop';
}

export type ConnectionStatus = 'connecting' | 'open' | 'closed' | 'error';

/**
 * Why a connection never opened: the server could not be reached, it refused
 * the handshake, or the app used a proxy URL that has no target (removed, or
 * a wslog that does not remember it).
 */
export type ConnectionFailure = 'unreachable' | 'rejected' | 'no-target';

export interface ConnectionInfo {
  id: string;
  targetId: string;
  /** Path + query the client requested on the proxy (masked). */
  path: string;
  /** Upstream URL the proxy dialed (masked). */
  upstreamUrl: string;
  clientAddress: string;
  userAgent?: string;
  protocol?: string;
  status: ConnectionStatus;
  openedAt: number;
  closedAt?: number;
  closeCode?: number;
  closeReason?: string;
  /** Which side closed first. */
  closedBy?: 'client' | 'server' | 'proxy';
  error?: string;
  /** Set when `status` is `error` because the connection never opened. */
  failure?: ConnectionFailure;
  counts: { in: number; out: number; bytesIn: number; bytesOut: number };
}

export interface TargetInfo {
  /** Stable id derived from the URL, so the proxy URL survives restarts. */
  id: string;
  url: string;
  createdAt: number;
  /** e.g. `/p/3f9a1c2b` — combine with `AppInfo.proxyBaseUrl`. */
  proxyPath: string;
  demo?: boolean;
  /** Set while chaos mode is on for this target. Never saved: a restart turns it off. */
  chaos?: ChaosSettings;
}

/** `POST /api/targets` answer. */
export interface AddedTarget extends TargetInfo {
  /** Why wslog could not reach the target when it was added, if it could not. */
  unreachable?: string;
}

export type Role = 'admin' | 'viewer';

export interface AppInfo {
  name: 'wslog';
  version: string;
  role: Role;
  /** e.g. `ws://127.0.0.1:4000` */
  proxyBaseUrl: string;
  maskFields: string[];
  maxMessages: number;
  storage: string;
  demoRunning: boolean;
  /** Started with `--insecure`: certificates of wss:// servers are not checked. */
  insecureTls: boolean;
}

/** Events pushed to dashboards over `/api/live`. */
export type LiveEvent =
  | {
      type: 'hello';
      info: AppInfo;
      targets: TargetInfo[];
      connections: ConnectionInfo[];
      messages: MessageRecord[];
    }
  | { type: 'messages'; items: MessageRecord[] }
  | { type: 'connection'; connection: ConnectionInfo }
  | { type: 'targets'; targets: TargetInfo[] }
  | { type: 'rates'; time: number; rates: Record<string, number> }
  /** Messages were deleted; `connections` is what remains (open ones, counters reset). */
  | { type: 'cleared'; connections: ConnectionInfo[] }
  | { type: 'info'; info: Omit<AppInfo, 'role'> };

export interface ApiError {
  error: string;
}

/** Max characters of payload sent to the dashboard per message in lists/live. */
export const LIVE_PAYLOAD_LIMIT = 4096;

export const PROXY_PREFIX = '/p/';
export const LIVE_PATH = '/api/live';
