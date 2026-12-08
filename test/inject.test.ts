import { afterEach, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { MAX_QUEUED_BYTES } from '../src/server/proxy/chaos.js';
import type { SendResult, TargetInfo } from '../src/shared/protocol.js';
import { nextMessage, open, startEchoServer, startWslog, waitFor } from './helpers/ws.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup() {
  const upstream = await startEchoServer();
  const wslog = await startWslog({ shareToken: 'share-tok', adminToken: 'admin-tok', mask: ['token'] });
  cleanup.push(() => upstream.close(), () => wslog.close());
  const target = wslog.ctx.targets.add(upstream.url);
  const proxyUrl = `ws://${wslog.base}${target.proxyPath}`;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(`http://${wslog.base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-wslog-token': token } : {}) },
      body: JSON.stringify(body),
    });
  /** Open an app connection and wait until wslog has it as open. */
  const connect = async (): Promise<{ ws: WebSocket; id: string }> => {
    const before = new Set(wslog.ctx.connections.list().map((c) => c.id));
    const ws = await open(proxyUrl);
    cleanup.push(async () => ws.terminate());
    let id = '';
    await waitFor(() => {
      id = wslog.ctx.connections.list().find((c) => !before.has(c.id) && c.status === 'open')?.id ?? '';
      return Boolean(id);
    });
    return { ws, id };
  };
  return { upstream, wslog, target, post, connect };
}

/** Ping and report whether a pong came back in time. */
function pongWithin(ws: WebSocket, ping: () => void, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onPong = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      ws.off('pong', onPong);
      resolve(false);
    }, ms);
    ws.once('pong', onPong);
    ping();
  });
}

/** Collect frames an app receives. */
function inbox(ws: WebSocket): string[] {
  const got: string[] = [];
  ws.on('message', (data) => got.push(String(data)));
  return got;
}

describe('sending from wslog', () => {
  it('sends to the server as if the app did, and records it as injected (masked)', async () => {
    const { wslog, post, connect } = await setup();
    const { ws, id } = await connect();
    const reply = nextMessage(ws);
    const res = await post(`/api/connections/${id}/send`, { direction: 'out', payload: '{"token":"s3cret","n":1}' });
    expect(res.status).toBe(200);
    const result = (await res.json()) as SendResult;
    expect(result.queued).toBe(false);
    // The server got the real payload (unmasked) and echoed it to the app.
    expect(String((await reply).data)).toBe('echo:{"token":"s3cret","n":1}');

    await waitFor(() => wslog.ctx.store.count() === 2);
    const [sent, echo] = wslog.ctx.store.query({});
    expect(sent).toMatchObject({ id: result.id, direction: 'out', injected: true, payload: '{"token":"***","n":1}' });
    expect(echo!.injected).toBeUndefined();
    expect(JSON.stringify(wslog.ctx.store.query({}))).not.toContain('s3cret');
  });

  it('sends to the app as if the server did, text or binary', async () => {
    const { wslog, post, connect } = await setup();
    const { ws, id } = await connect();
    const text = nextMessage(ws);
    expect((await post(`/api/connections/${id}/send`, { direction: 'in', payload: 'from server' })).status).toBe(200);
    expect(String((await text).data)).toBe('from server');

    const binary = nextMessage(ws);
    const bytes = Buffer.from([0, 1, 254, 255]);
    expect((await post(`/api/connections/${id}/send`, { direction: 'in', payload: bytes.toString('base64'), kind: 'binary' })).status).toBe(200);
    const got = await binary;
    expect(got.isBinary).toBe(true);
    expect(Buffer.compare(got.data, bytes)).toBe(0);
    await waitFor(() => wslog.ctx.store.count() === 2);
    expect(wslog.ctx.store.query({}).every((m) => m.injected && m.direction === 'in')).toBe(true);
  });

  it('refuses bad requests, read-only links, unknown and closed connections', async () => {
    const { wslog, post, connect } = await setup();
    const { ws, id } = await connect();
    const send = (body: unknown, token?: string) => post(`/api/connections/${id}/send`, body, token);

    expect((await send({ direction: 'sideways', payload: 'x' })).status).toBe(400);
    expect((await send({ direction: 'out', payload: 42 })).status).toBe(400);
    expect((await send({ direction: 'out', payload: 'x', kind: 'json' })).status).toBe(400);
    expect((await send({ direction: 'out', payload: 'not base64!', kind: 'binary' })).status).toBe(400);
    expect((await send({ direction: 'out', payload: 'x' }, 'share-tok')).status).toBe(403);
    expect((await send({ direction: 'out', payload: 'x' }, 'admin-tok')).status).toBe(200);
    expect((await post('/api/connections/nope/send', { direction: 'out', payload: 'x' })).status).toBe(404);

    ws.close();
    await waitFor(() => wslog.ctx.connections.get(id)?.status === 'closed');
    const closed = await send({ direction: 'out', payload: 'x' });
    expect(closed.status).toBe(409);
    expect(((await closed.json()) as { error: string }).error).toMatch(/not open/);
  });

  it('refuses to send to an app that is already closing, instead of claiming it was sent', async () => {
    const { wslog, post, connect } = await setup();
    const { ws, id } = await connect();
    let appGot = false;
    ws.on('message', () => (appGot = true));
    ws.close();
    const res = await post(`/api/connections/${id}/send`, { direction: 'in', payload: 'too late' });
    expect(res.status).toBe(409);
    await new Promise((r) => setTimeout(r, 100));
    expect(appGot).toBe(false);
    expect(wslog.ctx.store.count()).toBe(0);
  });

  it('answers 400, not 500, to any JSON body that is not an object, and checks base64 strictly', async () => {
    const { post, connect } = await setup();
    const { id } = await connect();
    for (const body of [null, [], 'text', 0, true]) {
      expect((await post(`/api/connections/${id}/send`, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const payload of ['Q', 'QQ=', '====', 'QQ==QQ==', 'not base64!']) {
      expect((await post(`/api/connections/${id}/send`, { direction: 'in', payload, kind: 'binary' })).status, payload).toBe(400);
    }
    for (const payload of ['QQ==', 'QQ', 'AAEC/w==', '', 'AA EC\n/w==']) {
      expect((await post(`/api/connections/${id}/send`, { direction: 'in', payload, kind: 'binary' })).status, payload).toBe(200);
    }
  });

  it('accepts payloads larger than the default 64 KiB body limit', async () => {
    const { post, connect } = await setup();
    const { ws, id } = await connect();
    const big = 'x'.repeat(512 * 1024);
    const reply = nextMessage(ws);
    expect((await post(`/api/connections/${id}/send`, { direction: 'in', payload: big })).status).toBe(200);
    expect((await reply).data.length).toBe(big.length);
  });
});

describe('disconnecting from wslog', () => {
  it('"drop" cuts the app off without a close frame (1006); "close" sends 1001', async () => {
    const { wslog, post, connect } = await setup();
    const a = await connect();
    const aClosed = new Promise<number>((resolve) => a.ws.once('close', (code) => resolve(code)));
    expect((await post(`/api/connections/${a.id}/close`, { mode: 'drop' })).status).toBe(204);
    expect(await aClosed).toBe(1006);
    await waitFor(() => wslog.ctx.connections.get(a.id)?.status === 'closed');
    expect(wslog.ctx.connections.get(a.id)).toMatchObject({ closedBy: 'proxy' });

    const b = await connect();
    const bClosed = new Promise<number>((resolve) => b.ws.once('close', (code) => resolve(code)));
    expect((await post(`/api/connections/${b.id}/close`, {})).status).toBe(204);
    expect(await bClosed).toBe(1001);

    expect((await post(`/api/connections/${b.id}/close`, {})).status).toBe(409);
    // No body at all means a clean close, as documented.
    const c = await connect();
    const cClosed = new Promise<number>((resolve) => c.ws.once('close', (code) => resolve(code)));
    expect((await fetch(`http://${wslog.base}/api/connections/${c.id}/close`, { method: 'POST' })).status).toBe(204);
    expect(await cClosed).toBe(1001);
    expect((await post(`/api/connections/${c.id}/close`, null)).status).toBe(400);
    expect((await post('/api/connections/nope/close', {})).status).toBe(404);
    expect((await post(`/api/connections/${b.id}/close`, { mode: 'explode' })).status).toBe(400);
  });

  it('is admin-only', async () => {
    const { post, connect } = await setup();
    const { id } = await connect();
    expect((await post(`/api/connections/${id}/close`, { mode: 'drop' }, 'share-tok')).status).toBe(403);
  });
});

describe('chaos mode', () => {
  it('is set, shown, and cleared through the API; admin-only; validated', async () => {
    const { wslog, target, post } = await setup();
    const res = await post(`/api/targets/${target.id}/chaos`, { latencyMs: 250, dropPercent: 5 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as TargetInfo).chaos).toEqual({ latencyMs: 250, jitterMs: 0, dropPercent: 5, hold: false, direction: 'both' });
    const listed = (await (await fetch(`http://${wslog.base}/api/targets`)).json()) as TargetInfo[];
    expect(listed[0]!.chaos?.latencyMs).toBe(250);

    expect((await post(`/api/targets/${target.id}/chaos`, { latencyMs: -5 })).status).toBe(400);
    expect((await post(`/api/targets/${target.id}/chaos`, [])).status).toBe(400);
    expect((await post(`/api/targets/${target.id}/chaos`, { latencyMs: 1 }, 'share-tok')).status).toBe(403);
    expect((await post('/api/targets/nope/chaos', { latencyMs: 1 })).status).toBe(404);

    const off = await fetch(`http://${wslog.base}/api/targets/${target.id}/chaos`, { method: 'DELETE' });
    expect(off.status).toBe(204);
    expect(wslog.ctx.targets.get(target.id)!.chaos).toBeUndefined();
    // All-zero settings also mean off.
    await post(`/api/targets/${target.id}/chaos`, { latencyMs: 100 });
    await post(`/api/targets/${target.id}/chaos`, { latencyMs: 0 });
    expect(wslog.ctx.targets.get(target.id)!.chaos).toBeUndefined();
  });

  it('adds latency to an already-open connection, in both directions', async () => {
    const { target, post, connect } = await setup();
    const { ws } = await connect();
    await post(`/api/targets/${target.id}/chaos`, { latencyMs: 150 });
    const start = Date.now();
    const reply = nextMessage(ws);
    ws.send('slow');
    expect(String((await reply).data)).toBe('echo:slow');
    // 150 ms to the server, 150 ms back. Timers may fire a millisecond early, never much.
    expect(Date.now() - start).toBeGreaterThanOrEqual(295);
  });

  it('drops frames: recorded as dropped, never delivered', async () => {
    const { wslog, target, post, connect } = await setup();
    const { ws } = await connect();
    const got = inbox(ws);
    await post(`/api/targets/${target.id}/chaos`, { dropPercent: 100, direction: 'out' });
    ws.send('lost 1');
    ws.send('lost 2');
    await waitFor(() => wslog.ctx.store.count() === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(got).toEqual([]); // the server never saw them, so it never echoed
    expect(wslog.ctx.store.query({}).map((m) => [m.payload, m.dropped])).toEqual([
      ['lost 1', true],
      ['lost 2', true],
    ]);
  });

  it('holds frames in the network until released, then delivers them in order', async () => {
    const { wslog, target, post, connect } = await setup();
    const { ws } = await connect();
    const got = inbox(ws);
    await post(`/api/targets/${target.id}/chaos`, { hold: true, direction: 'in' });
    for (const n of [1, 2, 3]) ws.send(`m${n}`);
    // The app's frames reach the server; its echoes wait unread, so they are not recorded yet.
    await waitFor(() => wslog.ctx.store.count() === 3);
    await new Promise((r) => setTimeout(r, 150));
    expect(got).toEqual([]);
    expect(wslog.ctx.store.query({ direction: 'in' })).toEqual([]);

    // Sending to a held direction queues in wslog rather than sends.
    const res = (await (await post(`/api/connections/${wslog.ctx.connections.list()[0]!.id}/send`, { direction: 'in', payload: 'm4' })).json()) as SendResult;
    expect(res.queued).toBe(true);

    await fetch(`http://${wslog.base}/api/targets/${target.id}/chaos`, { method: 'DELETE' });
    await waitFor(() => got.length === 4);
    // Frames queued in wslog go first, then those that waited in the network (documented).
    expect(got).toEqual(['m4', 'echo:m1', 'echo:m2', 'echo:m3']);
    await waitFor(() => wslog.ctx.store.count() === 7);
  });

  it('says so, and records it as dropped, when a send does not fit in a full hold queue', async () => {
    const { wslog, target, post, connect } = await setup();
    const { id } = await connect();
    await post(`/api/targets/${target.id}/chaos`, { hold: true, direction: 'out' });
    // Hold keeps the app's frames in the network, so fill wslog's own queue with sends.
    const third = Math.floor(MAX_QUEUED_BYTES / 3) + 1;
    for (let i = 0; i < 2; i++) expect((await post(`/api/connections/${id}/send`, { direction: 'out', payload: 'x'.repeat(third) })).status).toBe(200);
    const res = await post(`/api/connections/${id}/send`, { direction: 'out', payload: `no room${'y'.repeat(third - 7)}` });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/not sent/i);
    const last = wslog.ctx.store.query({}).at(-1)!;
    expect(last).toMatchObject({ injected: true, dropped: true });
    expect(last.payload.startsWith('no room')).toBe(true);
  });

  it("delivers delayed frames before mirroring the app's close to the server", async () => {
    const { upstream, target, post, connect } = await setup();
    const serverGot: string[] = [];
    let serverClose = 0;
    upstream.wss.once('connection', (socket) => {
      socket.on('message', (d) => serverGot.push(String(d)));
      socket.on('close', (code) => (serverClose = code));
    });
    const { ws } = await connect();
    await post(`/api/targets/${target.id}/chaos`, { latencyMs: 200, direction: 'out' });
    ws.send('before close');
    ws.close(4001, 'done');
    await waitFor(() => serverClose !== 0, 3000);
    expect(serverGot).toEqual(['before close']);
    expect(serverClose).toBe(4001);
  });

  it("hold (both ways) stalls pings too: the app's heartbeat gets no pong until release", async () => {
    const { wslog, target, post, connect } = await setup();
    const { ws } = await connect();
    await post(`/api/targets/${target.id}/chaos`, { hold: true });
    expect(await pongWithin(ws, () => ws.ping(), 500)).toBe(false);
    await fetch(`http://${wslog.base}/api/targets/${target.id}/chaos`, { method: 'DELETE' });
    expect(await pongWithin(ws, () => ws.ping(), 1000)).toBe(true);
  });

  it("hold toward the app stalls the server's heartbeat: its pings go unanswered", async () => {
    const { upstream, target, post, connect } = await setup();
    await connect();
    const serverSide = [...upstream.wss.clients][0]!;
    expect(await pongWithin(serverSide, () => serverSide.ping(), 1000)).toBe(true); // answered before the hold
    await post(`/api/targets/${target.id}/chaos`, { hold: true, direction: 'in' });
    expect(await pongWithin(serverSide, () => serverSide.ping(), 500)).toBe(false);
  });

  it("hold toward the server stalls the app's heartbeat, not the server's", async () => {
    const { upstream, target, post, connect } = await setup();
    const { ws } = await connect();
    const serverSide = [...upstream.wss.clients][0]!;
    await post(`/api/targets/${target.id}/chaos`, { hold: true, direction: 'out' });
    expect(await pongWithin(ws, () => ws.ping(), 500)).toBe(false);
    // One-way hold: pings the other way are still answered by wslog (documented limitation).
    expect(await pongWithin(serverSide, () => serverSide.ping(), 1000)).toBe(true);
  });

  it('a held connection can still be cut, and closes promptly with wslog', async () => {
    const { wslog, target, post, connect } = await setup();
    const a = await connect();
    await post(`/api/targets/${target.id}/chaos`, { hold: true });
    const aClosed = new Promise<number>((resolve) => a.ws.once('close', (code) => resolve(code)));
    expect((await post(`/api/connections/${a.id}/close`, { mode: 'drop' })).status).toBe(204);
    expect(await aClosed).toBe(1006);

    const b = await connect();
    const bClosed = new Promise<number>((resolve) => b.ws.once('close', (code) => resolve(code)));
    const start = Date.now();
    await wslog.close();
    expect(await bClosed).toBe(1001);
    expect(Date.now() - start).toBeLessThan(2000); // not ws's 30 s close timeout
  });

  it('close() leaves no chaos timer behind, even with a frame delayed by a minute', async () => {
    const upstream = await startEchoServer();
    cleanup.push(() => upstream.close());
    const wslog = await startWslog();
    const target = wslog.ctx.targets.add(upstream.url);
    const ws = await open(`ws://${wslog.base}${target.proxyPath}`);
    wslog.ctx.targets.setChaos(target.id, { latencyMs: 60_000, jitterMs: 0, dropPercent: 0, hold: false, direction: 'out' });
    const timersBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    ws.send('stuck for a minute');
    await waitFor(() => wslog.ctx.store.count() === 1);
    await wslog.close();
    ws.terminate();
    // ws keeps short close-handshake timers for a moment; the 60 s chaos delay must not be among what remains.
    await new Promise((r) => setTimeout(r, 300));
    expect(process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length).toBeLessThanOrEqual(timersBefore);
  });

  it('belongs to the target entry: removing and re-adding the target starts without chaos', async () => {
    const { wslog, target } = await setup();
    wslog.ctx.targets.setChaos(target.id, { latencyMs: 1, jitterMs: 0, dropPercent: 0, hold: false, direction: 'both' });
    wslog.ctx.targets.remove(target.id);
    expect(wslog.ctx.targets.add(target.url).chaos).toBeUndefined();
  });
});
