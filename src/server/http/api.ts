import { filterFromSearchParams } from '../../shared/filter.js';
import {
  LIVE_PAYLOAD_LIMIT,
  type CloseRequest,
  type MessageRecord,
  type SendRequest,
  type SendResult,
  type TargetInfo,
} from '../../shared/protocol.js';
import { appInfo, publicTarget, publicTargets, shareUrl, type WslogContext } from '../context.js';
import { isWildcardHost } from '../config.js';
import { ChaosError, parseChaos } from '../proxy/chaos.js';
import { ProxyError } from '../proxy/proxy.js';
import { probeTarget, TargetError } from '../targets.js';
import { HttpError } from './auth.js';
import type { Router } from './router.js';

const DEFAULT_PAGE = 500;
const MAX_PAGE = 5000;
/** Body limit for sending a frame: room for a large payload, base64-encoded. */
const SEND_MAX_BODY_BYTES = 16 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Shorten payloads for list/live transport. Full records come from `GET /api/messages/:id`. */
export function toPartial(record: MessageRecord): MessageRecord {
  if (record.payload.length <= LIVE_PAYLOAD_LIMIT) return record;
  return { ...record, payload: record.payload.slice(0, LIVE_PAYLOAD_LIMIT), partial: true };
}

export function registerApiRoutes(router: Router, ctx: WslogContext): void {
  const { store, targets, connections, bus } = ctx;

  router.get('/api/health', () => ({ ok: true }));

  router.get('/api/info', ({ role, req }) => appInfo(ctx, role, req));

  router.get('/api/targets', () => publicTargets(ctx));

  router.post(
    '/api/targets',
    async ({ body }) => {
      const { url } = await body<{ url?: unknown }>();
      if (typeof url !== 'string') throw new HttpError(400, 'Body must be {"url": "ws://..."}');
      let target: TargetInfo;
      try {
        target = targets.add(url);
      } catch (err) {
        if (err instanceof TargetError) throw new HttpError(400, err.message);
        throw err;
      }
      // Say so now, not when the app first fails to connect.
      const unreachable = await probeTarget(target.url);
      return publicTarget(ctx, unreachable ? { ...target, unreachable } : target);
    },
    { role: 'admin' },
  );

  router.delete(
    '/api/targets/:id',
    ({ params }) => {
      if (!targets.remove(params.id!)) throw new HttpError(404, 'Unknown target');
    },
    { role: 'admin' },
  );

  router.post(
    '/api/targets/:id/chaos',
    async ({ params, body }) => {
      let chaos;
      try {
        chaos = parseChaos(await body());
      } catch (err) {
        if (err instanceof ChaosError) throw new HttpError(400, err.message);
        throw err;
      }
      if (!targets.setChaos(params.id!, chaos)) throw new HttpError(404, 'Unknown target');
      return publicTarget(ctx, targets.get(params.id!)!);
    },
    { role: 'admin' },
  );

  router.delete(
    '/api/targets/:id/chaos',
    ({ params }) => {
      if (!targets.setChaos(params.id!, undefined)) throw new HttpError(404, 'Unknown target');
    },
    { role: 'admin' },
  );

  router.get('/api/connections', () => connections.list());

  router.post(
    '/api/connections/:id/send',
    async ({ params, body }): Promise<SendResult> => {
      const { direction, payload, kind = 'text' } = await body<Partial<SendRequest>>();
      if (direction !== 'in' && direction !== 'out') throw new HttpError(400, 'direction must be "out" (to the server) or "in" (to the app)');
      if (typeof payload !== 'string') throw new HttpError(400, 'payload must be a string');
      if (kind !== 'text' && kind !== 'binary') throw new HttpError(400, 'kind must be "text" or "binary"');
      if (kind === 'binary' && !BASE64.test(payload.replace(/\s/g, ''))) throw new HttpError(400, 'A binary payload must be base64');
      const data = kind === 'binary' ? Buffer.from(payload, 'base64') : Buffer.from(payload, 'utf8');
      try {
        const { outcome, id } = ctx.proxy.inject(params.id!, direction, data, kind === 'binary');
        return { id, queued: outcome === 'queued' };
      } catch (err) {
        if (err instanceof ProxyError) throw new HttpError(err.status, err.message);
        throw err;
      }
    },
    { role: 'admin', maxBodyBytes: SEND_MAX_BODY_BYTES },
  );

  router.post(
    '/api/connections/:id/close',
    async ({ params, body }) => {
      const { mode = 'close' } = await body<CloseRequest>();
      if (mode !== 'close' && mode !== 'drop') throw new HttpError(400, 'mode must be "close" or "drop"');
      try {
        ctx.proxy.disconnect(params.id!, mode);
      } catch (err) {
        if (err instanceof ProxyError) throw new HttpError(err.status, err.message);
        throw err;
      }
    },
    { role: 'admin' },
  );

  router.get('/api/messages', ({ url }) => {
    const limit = clamp(Number(url.searchParams.get('limit') ?? DEFAULT_PAGE), 1, MAX_PAGE);
    const before = url.searchParams.get('beforeId');
    return store
      .query({ ...filterFromSearchParams(url.searchParams), limit, beforeId: before ? Number(before) : undefined })
      .map(toPartial);
  });

  router.get('/api/messages/:id', ({ params }) => {
    const record = store.get(Number(params.id));
    if (!record) throw new HttpError(404, 'Message not found (it may have been dropped by the storage limit)');
    return record;
  });

  router.delete(
    '/api/messages',
    () => {
      store.clear();
      connections.reset();
      bus.emit('cleared');
    },
    { role: 'admin' },
  );

  router.get('/api/export', ({ url, res }) => {
    const filter = filterFromSearchParams(url.searchParams);
    const body = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        wslog: ctx.version,
        filter,
        targets: publicTargets(ctx),
        connections: connections.list(),
        messages: store.query(filter),
      },
      null,
      2,
    );
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="wslog-${stamp}.json"`,
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });

  router.get('/api/share', () => ({ url: shareUrl(ctx), networkReachable: isWildcardHost(ctx.config.host) }), { role: 'admin' });

  router.post(
    '/api/demo',
    async () => {
      const target = await ctx.demo.start();
      bus.emit('info');
      return publicTarget(ctx, target);
    },
    { role: 'admin' },
  );
}

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : min;
}
