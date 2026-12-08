import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { nextMessage, open, startWslog, waitFor } from './helpers/ws.js';

// A throwaway self-signed certificate for localhost / 127.0.0.1, made for these tests only.
const fixtures = join(import.meta.dirname, 'fixtures');
const tls = { cert: readFileSync(join(fixtures, 'selfsigned-cert.pem')), key: readFileSync(join(fixtures, 'selfsigned-key.pem')) };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function startWssEcho(): Promise<string> {
  const https = createServer(tls);
  const wss = new WebSocketServer({ server: https });
  wss.on('connection', (ws) => ws.on('message', (data) => ws.send(`echo:${String(data)}`)));
  await new Promise<void>((resolve) => https.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        https.closeAllConnections();
        https.close(() => resolve());
      }),
  );
  return `wss://127.0.0.1:${(https.address() as AddressInfo).port}`;
}

function rejectedStatus(url: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => {});
  });
}

describe('wss:// upstreams', () => {
  it('refuses a self-signed certificate by default, and says how to accept it', async () => {
    const upstream = await startWssEcho();
    const wslog = await startWslog();
    cleanup.push(() => wslog.close());
    const target = wslog.ctx.targets.add(upstream);

    expect(await rejectedStatus(`ws://${wslog.base}${target.proxyPath}`)).toBe(502);
    await waitFor(() => wslog.ctx.connections.list().some((c) => c.status === 'error'));
    const [failed] = wslog.ctx.connections.list();
    expect(failed).toMatchObject({ failure: 'unreachable' });
    expect(failed!.error).toMatch(/self[- ]signed/i);
    expect(failed!.error).toContain('--insecure');
    expect(wslog.ctx.config.insecure).toBe(false);
  });

  it('proxies to it with --insecure', async () => {
    const upstream = await startWssEcho();
    const wslog = await startWslog({ insecure: true });
    cleanup.push(() => wslog.close());
    const target = wslog.ctx.targets.add(upstream);

    const client = await open(`ws://${wslog.base}${target.proxyPath}`);
    const reply = nextMessage(client);
    client.send('over tls');
    expect(String((await reply).data)).toBe('echo:over tls');
    const info = (await (await fetch(`http://${wslog.base}/api/info`)).json()) as { insecureTls: boolean };
    expect(info.insecureTls).toBe(true);
    client.close();
  });
});
