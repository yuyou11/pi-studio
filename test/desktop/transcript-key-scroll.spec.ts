import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

let app: ElectronApplication;
let page: Page;
let temporary: string;

test.beforeEach(async () => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-key-scroll-'));
  const electronProfile = path.join(temporary, 'electron-profile');
  fs.mkdirSync(electronProfile, { recursive: true });
  app = await electron.launch({
    executablePath: createRequire(path.resolve('package.json'))('electron') as string,
    args: [path.resolve('.'), '--demo', '--lang=en-US', `--user-data-dir=${electronProfile}`],
    env: {
      ...process.env,
      PI_DESKTOP_HOME: path.join(temporary, 'data'),
      PI_CODING_AGENT_DIR: path.join(temporary, 'agent'),
      PI_OFFLINE: '1',
    },
  });
  page = await app.firstWindow();
  await expect(page.getByPlaceholder('Describe a task or ask a question')).toBeVisible();
});

test.afterEach(async () => {
  await app?.close();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('ArrowUp scrolls the transcript after clicking its text', async () => {
  const start = page.getByPlaceholder('Describe a task or ask a question');
  const composer = page.locator('textarea[data-composer-input]');
  const rewind = () => page.getByRole('button', { name: 'Rewind to here', exact: true }).last();

  async function finishTurn(text: string) {
    await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
    await expect(rewind()).toBeEnabled({ timeout: 60_000 });
    await page.waitForTimeout(250);
  }

  const texts = Array.from({ length: 6 }, (_, i) => `keyboard scroll message ${i + 1}`);
  await start.fill(texts[0]);
  await start.press('Enter');
  await finishTurn(texts[0]);
  for (const text of texts.slice(1)) {
    await composer.fill(text);
    await composer.press('Enter');
    await finishTurn(text);
  }

  const scroller = page.locator('.transcript-scroller');
  const scrollTop = () => scroller.evaluate((el) => Math.round(el.scrollTop));
  const toBottom = async () => {
    await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(200);
  };

  // Click message text: focus leaves the composer, but the selection stays in the transcript.
  await page.getByText(texts[3], { exact: true }).first().click();
  await toBottom();
  await expect(composer).not.toBeFocused();
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);

  // The browser's native key scrolling must count as user scrolling; otherwise follow-bottom
  // immediately pulls the view back to the newest message and the transcript bounces.
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(400);
  const after = await scrollTop();
  expect(after).toBeLessThan(before - 20);
  expect(await composer.inputValue()).toBe('');

  // Held/repeated presses keep scrolling up rather than snapping back between them.
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(400);
  expect(await scrollTop()).toBeLessThan(after - 20);
});
