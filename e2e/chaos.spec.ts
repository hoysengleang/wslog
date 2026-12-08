import { connectApp, expect, test } from './fixtures.js';

test('chaos mode from the sidebar: drop frames, see them marked, turn it off from the banner', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  const appGot: string[] = [];
  app.ws.on('message', (data) => appGot.push(String(data)));
  app.send('before chaos');
  await page.goto(wslog.url);
  await expect(page.locator('.table-row', { hasText: '"data":"before chaos"' })).toBeVisible();

  await page.getByRole('button', { name: 'Chaos mode' }).click();
  const form = page.getByRole('form', { name: /Chaos mode for/ });
  await form.getByLabel('Drop (%)').fill('100');
  await form.getByLabel('Applies to').selectOption('out');
  await form.getByRole('button', { name: 'Apply' }).click();

  const banner = page.locator('.banner-chaos');
  await expect(banner).toContainText('100% dropped (app → server)');
  await expect(page.getByRole('button', { name: 'Chaos mode (on)' })).toBeVisible();
  expect(wslog.ctx.targets.get(target.id)!.chaos).toMatchObject({ dropPercent: 100, direction: 'out' });

  app.send('into the void');
  const dropped = page.locator('.table-row', { hasText: 'into the void' });
  await expect(dropped).toContainText('dropped');
  await page.waitForTimeout(200);
  expect(appGot.some((m) => m.includes('into the void'))).toBe(false); // the server never got it to echo
  await dropped.click();
  await expect(page.locator('.detail')).toContainText('Dropped by chaos mode: never delivered');

  await banner.getByRole('button', { name: 'Turn off' }).click();
  await expect(banner).toHaveCount(0);
  app.send('after chaos');
  await expect.poll(() => appGot.some((m) => m.includes('after chaos'))).toBe(true);
  app.ws.close();
});

test('hold stalls frames in the network until released, then they arrive in order', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  const appGot: string[] = [];
  app.ws.on('message', (data) => appGot.push(String(data)));
  await page.goto(wslog.url);

  await page.getByRole('button', { name: 'Chaos mode' }).click();
  const form = page.getByRole('form', { name: /Chaos mode for/ });
  await form.getByLabel('Applies to').selectOption('in');
  await form.getByLabel(/^Hold/).check();
  await form.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.banner-chaos')).toContainText('holding (server → app)');

  for (const word of ['one', 'two', 'three']) app.send(word);
  // The app's frames pass; the server's echoes wait in the network, so neither the app nor the table has them.
  await expect(page.locator('.table-row', { hasText: '↑ out' }).filter({ hasText: 'three' })).toHaveCount(1);
  await page.waitForTimeout(200);
  expect(appGot).toEqual([]);
  await expect(page.locator('.table-row', { hasText: '"echo"' })).toHaveCount(0);

  // Turning it off from the panel releases them.
  await page.getByRole('button', { name: 'Chaos mode (on)' }).click();
  await page.getByRole('form', { name: /Chaos mode for/ }).getByRole('button', { name: 'Turn off' }).click();
  await expect.poll(() => appGot.length).toBe(3);
  expect(appGot.map((m) => (JSON.parse(m) as { data: string }).data)).toEqual(['one', 'two', 'three']);
  await expect(page.locator('.table-row', { hasText: '"echo"' })).toHaveCount(3); // recorded once released
  app.ws.close();
});

test('the panel does not send a fractional delay, and Cancel changes nothing', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  await connectApp(wslog.proxyUrl(target)).then((app) => app.send('x'));
  await page.goto(wslog.url);
  await page.getByRole('button', { name: 'Chaos mode' }).click();
  const form = page.getByRole('form', { name: /Chaos mode for/ });

  await form.getByLabel('Delay (ms)').fill('1.5');
  // The browser's own validation stops a fractional delay before it is sent.
  await form.getByRole('button', { name: 'Apply' }).click();
  expect(wslog.ctx.targets.get(target.id)!.chaos).toBeUndefined();

  await form.getByLabel('Delay (ms)').fill('250');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
  expect(wslog.ctx.targets.get(target.id)!.chaos).toBeUndefined();
  await expect(page.locator('.banner-chaos')).toHaveCount(0);
});

test('the toolbar Chaos button opens the panel for the target in view; the banner says what hold is doing', async ({ page, wslog, upstream }) => {
  const target = wslog.ctx.targets.add(`${upstream.url}/quiet`);
  const app = await connectApp(wslog.proxyUrl(target));
  app.send('x');
  await page.goto(wslog.url);

  const toolbarChaos = page.locator('.toolbar').getByRole('button', { name: 'Chaos' });
  await toolbarChaos.click();
  const form = page.getByRole('form', { name: `Chaos mode for ${target.url}` });
  await expect(form).toBeVisible();
  await expect(toolbarChaos).toHaveAttribute('aria-expanded', 'true');
  await form.getByLabel(/^Hold/).check();
  await form.getByRole('button', { name: 'Apply' }).click();

  await expect(page.locator('.banner-chaos')).toContainText('1 open connection stalled. Held messages appear here when released.');
  await expect(page.locator('.toolbar').getByRole('button', { name: 'Chaos on' })).toBeVisible();
  // While the row's buttons are hidden, the target still shows that chaos is on.
  await expect(page.locator('.target-item .target-chaos')).toBeVisible();
  // A held connection does not even see the app close (nothing is read), so cut it to end it.
  await page.locator('.conn-item').getByRole('button', { name: 'Cut connection' }).click();
  await page.locator('.conn-item').getByRole('button', { name: 'Confirm cut connection' }).click();
  await expect(page.locator('.banner-chaos')).toContainText('No open connections.');
  expect((await app.closed).code).toBe(1006);
});
