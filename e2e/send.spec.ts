import { connectApp, expect, test } from './fixtures.js';

test('the send panel sends to the server and to the app; sent frames are tagged', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  const appGot: string[] = [];
  app.ws.on('message', (data) => appGot.push(String(data)));
  app.send('hello');
  await page.goto(wslog.url);
  await expect(page.locator('.table-row', { hasText: '"data":"hello"' })).toBeVisible();

  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Send a message' });
  await expect(panel.getByRole('button', { name: '↑ To server' })).toHaveAttribute('aria-pressed', 'true');
  await panel.getByLabel('Message to send').fill('{"type":"ping"}');
  await panel.getByLabel('Message to send').press('Control+Enter');

  // The server got it and echoed it; the injected row is tagged, the echo is not.
  const sent = page.locator('.table-row', { hasText: 'sent by wslog' });
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('{"type":"ping"}');
  await expect(page.locator('.table-row', { hasText: '"echo"' })).toHaveCount(2); // hello and ping; the echoes are not tagged
  await expect(page.locator('.table-row', { hasText: '"echo"' }).filter({ hasText: 'sent by wslog' })).toHaveCount(0);
  await expect(page.locator('.table-row', { hasText: '"data":"{\\"type\\":\\"ping\\"}"' })).toBeVisible();
  await expect.poll(() => appGot.some((m) => m.includes('"type":"echo"') && m.includes('ping'))).toBe(true);

  // To the app, as if the server sent it.
  await panel.getByRole('button', { name: '↓ To app' }).click();
  await panel.getByLabel('Message to send').fill('straight to the app');
  await panel.getByRole('button', { name: 'Send to app' }).click();
  await expect.poll(() => appGot.includes('straight to the app')).toBe(true);
  await expect(page.locator('.table-row', { hasText: 'straight to the app' })).toContainText('sent by wslog');

  await sent.first().click();
  await expect(page.locator('.detail')).toContainText('Sent from wslog, not by the app');
  app.ws.close();
});

test('Resend fills the panel from a recorded message, warns about masked values, and sends it again', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send(JSON.stringify({ type: 'login', token: 'abc123' }));
  await page.goto(wslog.url);

  await page.locator('.table-row', { hasText: '"login"' }).first().click();
  await page.locator('.detail').getByRole('button', { name: 'Resend' }).click();
  const panel = page.getByRole('region', { name: 'Send a message' });
  await expect(panel.getByLabel('Message to send')).toHaveValue('{"type":"login","token":"***"}');
  await expect(panel).toContainText('masked values');

  await panel.getByLabel('Message to send').fill('{"type":"login","token":"new-token"}');
  await panel.getByRole('button', { name: 'Send to server' }).click();
  await expect(page.locator('.table-row', { hasText: 'sent by wslog' })).toHaveCount(1);
  // Stored masked like everything else, even though the server got the real value.
  await expect(page.locator('.table')).not.toContainText('new-token');
  // The server answered both the original and the resent login.
  await expect.poll(() => wslog.ctx.store.query({ direction: 'in' }).filter((m) => m.payload.includes('login')).length).toBe(2);
  app.ws.close();
});

test('the send panel moves to another open connection when the one it was filled from closed', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const first = await connectApp(wslog.proxyUrl(target, '/first'));
  first.send('from first');
  await page.goto(wslog.url);
  await page.locator('.table-row', { hasText: 'from first' }).first().click();
  await page.locator('.detail').getByRole('button', { name: 'Resend' }).click();
  const panel = page.getByRole('region', { name: 'Send a message' });

  const second = await connectApp(wslog.proxyUrl(target, '/second'));
  first.ws.close();
  await first.closed;
  await expect(panel).toContainText('is no longer open, so this goes to');
  await expect(panel.getByLabel('Connection')).toContainText('/second');
  second.ws.close();
  await second.closed;
  await expect(panel).toContainText('No connection is open');
  await expect(panel.getByRole('button', { name: 'Send to server' })).toBeDisabled();
});

test('cutting a connection closes it abruptly (the app sees 1006), after a second click', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target, '/cut-me'));
  app.send('still here');
  await page.goto(wslog.url);

  const cut = page.locator('.conn-item').getByRole('button', { name: 'Cut connection' });
  await cut.click();
  await expect(page.locator('.conn-item').getByRole('button', { name: 'Confirm cut connection' })).toBeVisible();
  expect(wslog.ctx.connections.list()[0]!.status).toBe('open'); // one click does nothing
  await page.locator('.conn-item').getByRole('button', { name: 'Confirm cut connection' }).click();

  expect((await app.closed).code).toBe(1006);
  await expect(page.locator('.sidebar')).toContainText('closed 1006');
  await expect(page.locator('.table-row').last()).toContainText('(by proxy)');
});

test('a read-only share link has no send, resend, chaos, or cut controls', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send('viewer sees this');
  await page.goto(`${wslog.url}/?token=${wslog.ctx.config.shareToken}`);
  await expect(page.locator('.brand')).toContainText('read-only');
  await page.locator('.table-row', { hasText: 'viewer sees this' }).first().click();
  await expect(page.locator('.detail')).toBeVisible();

  await expect(page.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resend' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Chaos mode/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cut connection' })).toHaveCount(0);
  // And the API agrees, whatever the page shows.
  const connectionId = wslog.ctx.connections.list()[0]!.id;
  const res = await page.request.post(`${wslog.url}/api/connections/${connectionId}/send`, {
    headers: { 'x-wslog-token': wslog.ctx.config.shareToken },
    data: { direction: 'out', payload: 'x' },
  });
  expect(res.status()).toBe(403);
  app.ws.close();
});

test('closing the send panel keeps what you typed', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send('x');
  await page.goto(wslog.url);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const input = page.getByRole('region', { name: 'Send a message' }).getByLabel('Message to send');
  await input.fill('half-written draft');
  await input.press('Escape');
  await expect(page.getByRole('region', { name: 'Send a message' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(input).toHaveValue('half-written draft');
  app.ws.close();
});
