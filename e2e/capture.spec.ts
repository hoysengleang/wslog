import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectApp, expect, startTestWslog, test } from './fixtures.js';

test('export, then open the file: a frozen view of it, with the way back to live', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target, '/room'));
  app.send(JSON.stringify({ hello: 'capture', token: 'abc123' }));
  await page.goto(wslog.url);
  await expect(page.locator('.table-row', { hasText: 'capture' })).toHaveCount(2);

  const exported = await (await page.request.get(`${wslog.url}/api/export`)).text();
  const dir = mkdtempSync(join(tmpdir(), 'wslog-capture-'));
  const file = join(dir, 'bug-report.json');
  writeFileSync(file, exported);

  await page.getByTestId('capture-input').setInputFiles(file);
  const banner = page.locator('.banner-capture');
  await expect(banner).toContainText('Viewing bug-report.json');
  await expect(banner).toContainText('2 messages. Not live.');
  await expect(page.locator('.toolbar-count')).toHaveText('2 messages');
  // Nothing in a capture can be changed, and the live proxy URL does not apply to it.
  for (const name of ['Send', 'Clear', 'Pause', 'Share', 'Export']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: /Chaos mode|Cut connection|Remove target/ })).toHaveCount(0);
  await expect(page.locator('.proxy-pill')).toHaveCount(0);

  // The capture keeps working like live traffic: details, connections, search.
  await page.locator('.table-row', { hasText: '"echo"' }).first().click();
  await expect(page.locator('.detail')).toContainText('server → client');
  await expect(page.locator('.sidebar')).toContainText('/room');
  await page.getByLabel('Search payloads').fill('echo');
  await expect(page.locator('.toolbar-count')).toHaveText('1 of 2');

  // Live traffic does not leak in while viewing it.
  app.send('sent while viewing');
  await page.waitForTimeout(300);
  await expect(page.locator('.traffic')).not.toContainText('sent while viewing');

  await banner.getByRole('button', { name: 'Back to live' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('.table-row', { hasText: '"data":"sent while viewing"' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  app.ws.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a capture can be dropped onto the page, and opened from the first screen', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send('dropped in');
  await expect.poll(() => wslog.ctx.store.count()).toBe(2);
  const exported = await (await page.request.get(`${wslog.url}/api/export`)).text();

  // A second wslog with nothing in it: the first screen offers to open a capture.
  const empty = await startTestWslog({ targetsFile: '' });
  try {
    await page.goto(empty.url);
    await expect(page.getByRole('heading', { name: 'Watch every WebSocket message' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open a saved capture' })).toBeVisible();

    // A string, because this tsconfig has no DOM types (it also covers the server).
    const dataTransfer = await page.evaluateHandle(
      `(() => { const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(exported)}], 'dropped.json', { type: 'application/json' })); return dt; })()`,
    );
    await page.locator('.app').dispatchEvent('drop', { dataTransfer });
    await expect(page.locator('.banner-capture')).toContainText('Viewing dropped.json');
    await expect(page.locator('.table-row', { hasText: '"data":"dropped in"' })).toBeVisible();

    await page.getByRole('button', { name: 'Back to live' }).click();
    await expect(page.getByRole('heading', { name: 'Watch every WebSocket message' })).toBeVisible();
  } finally {
    await empty.close();
  }
  app.ws.close();
});

test('a file that is not a wslog export is explained, and the live view stays', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send('still live');
  await page.goto(wslog.url);
  await expect(page.locator('.table-row', { hasText: 'still live' }).first()).toBeVisible();

  const input = page.getByTestId('capture-input');
  await input.setInputFiles({ name: 'notes.json', mimeType: 'application/json', buffer: Buffer.from('{"hello":"world"}') });
  await expect(page.locator('.toast-error')).toContainText('notes.json is not a wslog export');
  await input.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{not json') });
  await expect(page.locator('.toast-error', { hasText: 'broken.json is not valid JSON' })).toBeVisible();
  await expect(page.locator('.banner-capture')).toHaveCount(0);

  app.send('after the bad files');
  await expect(page.locator('.table-row', { hasText: 'after the bad files' }).first()).toBeVisible();
  app.ws.close();
});

test('--insecure is shown in the top bar', async ({ page }) => {
  const wslog = await startTestWslog({ insecure: true, targetsFile: '' });
  try {
    await page.goto(wslog.url);
    await expect(page.locator('.brand')).toContainText('TLS unchecked');
  } finally {
    await wslog.close();
  }
});
