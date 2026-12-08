import type { ConnectionInfo, ConnectionStatus, MessageRecord, TargetInfo } from '../../../src/shared/protocol.js'; // .js: this file is also unit-tested under the server's module rules

/** A file written by Export, loaded back for viewing. Lives only in this browser tab. */
export interface Capture {
  name: string;
  exportedAt?: string;
  /** wslog version that wrote it. */
  version?: string;
  targets: TargetInfo[];
  connections: ConnectionInfo[];
  messages: MessageRecord[];
  /** Entries left out because they were not valid. */
  skipped: number;
}

export class CaptureError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const STATUSES: readonly ConnectionStatus[] = ['connecting', 'open', 'closed', 'error'];

function toMessage(v: unknown): MessageRecord | undefined {
  if (!isObj(v)) return undefined;
  const { id, connectionId, targetId, direction, time, size, kind, payload } = v;
  if (!num(id) || !str(connectionId) || !str(targetId) || !num(time) || !num(size) || !str(payload)) return undefined;
  if (direction !== 'in' && direction !== 'out') return undefined;
  if (kind !== 'text' && kind !== 'binary') return undefined;
  // `partial` is left out on purpose: it would make the detail pane fetch this id from the live server.
  const message: MessageRecord = { id, connectionId, targetId, direction, time, size, kind, payload, truncated: v.truncated === true };
  if (v.injected === true) message.injected = true;
  if (v.dropped === true) message.dropped = true;
  return message;
}

function toConnection(v: unknown): ConnectionInfo | undefined {
  if (!isObj(v)) return undefined;
  const { id, targetId, status, openedAt } = v;
  if (!str(id) || !str(targetId) || !num(openedAt) || !STATUSES.includes(status as ConnectionStatus)) return undefined;
  const counts = isObj(v.counts) ? v.counts : {};
  const count = (key: string) => (num(counts[key]) ? counts[key] : 0);
  const connection: ConnectionInfo = {
    id,
    targetId,
    path: str(v.path) ? v.path : '',
    upstreamUrl: str(v.upstreamUrl) ? v.upstreamUrl : '',
    clientAddress: str(v.clientAddress) ? v.clientAddress : '',
    status: status as ConnectionStatus,
    openedAt,
    counts: { in: count('in'), out: count('out'), bytesIn: count('bytesIn'), bytesOut: count('bytesOut') },
  };
  if (str(v.userAgent)) connection.userAgent = v.userAgent;
  if (str(v.protocol)) connection.protocol = v.protocol;
  if (num(v.closedAt)) connection.closedAt = v.closedAt;
  if (num(v.closeCode)) connection.closeCode = v.closeCode;
  if (str(v.closeReason)) connection.closeReason = v.closeReason;
  if (v.closedBy === 'client' || v.closedBy === 'server' || v.closedBy === 'proxy') connection.closedBy = v.closedBy;
  if (str(v.error)) connection.error = v.error;
  if (v.failure === 'unreachable' || v.failure === 'rejected' || v.failure === 'no-target') connection.failure = v.failure;
  return connection;
}

function toTarget(v: unknown): TargetInfo | undefined {
  if (!isObj(v)) return undefined;
  const { id, url, proxyPath, createdAt } = v;
  if (!str(id) || !str(url) || !str(proxyPath)) return undefined;
  // Chaos settings are left out: they described the live proxy, not the recording.
  return { id, url, proxyPath, createdAt: num(createdAt) ? createdAt : 0, ...(v.demo === true ? { demo: true } : {}) };
}

/** Keep the valid entries of a list, counting the rest. Later duplicates of an id are dropped. */
function validList<T extends { id: string | number }>(value: unknown, convert: (v: unknown) => T | undefined): { items: T[]; skipped: number } {
  if (value === undefined) return { items: [], skipped: 0 };
  if (!Array.isArray(value)) throw new CaptureError('This file is not a wslog export: a list has the wrong shape.');
  const seen = new Set<string | number>();
  const items: T[] = [];
  for (const raw of value) {
    const item = convert(raw);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items, skipped: value.length - items.length };
}

/** Read a file written by wslog's Export. Throws `CaptureError` with a message for people. */
export function parseCapture(text: string, name: string): Capture {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new CaptureError(`${name} is not valid JSON.`);
  }
  if (!isObj(data) || !Array.isArray(data.messages)) {
    throw new CaptureError(`${name} is not a wslog export (it has no "messages" list). Export one with the Export button.`);
  }
  const messages = validList(data.messages, toMessage);
  if (data.messages.length > 0 && messages.items.length === 0) {
    throw new CaptureError(`${name} has no messages wslog can read.`);
  }
  const connections = validList(data.connections, toConnection);
  const targets = validList(data.targets, toTarget);
  return {
    name,
    exportedAt: str(data.exportedAt) ? data.exportedAt : undefined,
    version: str(data.wslog) ? data.wslog : undefined,
    targets: targets.items,
    connections: connections.items,
    messages: messages.items.sort((a, b) => a.id - b.id),
    skipped: messages.skipped + connections.skipped + targets.skipped,
  };
}
