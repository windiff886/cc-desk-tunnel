import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { screenshots } from './helpers.ts';

const folder = resolve(screenshots, '运行方式');
mkdirSync(folder, { recursive: true });
const shot = (page: Page, name: string) =>
  page.screenshot({ path: resolve(folder, `${name}.png`) });

// A service that answers what the window asks, with the given adapter and runtime, and tells every
// window when the runtime changes.
async function service(page: Page, adapter: 'claude-code' | 'simulation', runtime: 'sdk' | 'tui') {
  const asked: unknown[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18899/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth')
        return send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter,
          runtime,
          projects: [],
          sessions: [],
        });
      if (message.type === 'runtime.set') {
        asked.push(message.runtime);
        runtime = message.runtime;
        send({ type: 'response', requestId: message.requestId, ok: true });
        return send({ type: 'runtime.state', runtime });
      }
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18899/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-runtime-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  return asked;
}

test('the brand shows where new turns go and switches between Claude Code and the Agent SDK', async ({
  page,
}) => {
  const asked = await service(page, 'claude-code', 'tui');
  const brand = page.getByRole('button', { name: /CC Desk Tunnel/ });
  await expect(brand).toContainText('Claude Code 终端');
  await shot(page, '01-默认终端');

  await brand.click();
  const menu = page.getByRole('menu', { name: '选择运行方式', exact: true });
  await expect(menu).toContainText('新的一轮交给');
  await expect(menu.getByRole('menuitemradio', { name: 'Claude Code 终端' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await shot(page, '02-菜单');
  await menu.getByRole('menuitemradio', { name: 'Agent SDK' }).click();
  await expect(brand).toContainText('Agent SDK');
  expect(asked).toEqual(['sdk']);

  // Choosing what is already chosen asks nothing.
  await brand.click();
  await page.getByRole('menuitemradio', { name: 'Agent SDK' }).click();
  expect(asked).toEqual(['sdk']);
  await brand.click();
  await page.getByRole('menuitemradio', { name: 'Claude Code 终端' }).click();
  await expect(brand).toContainText('Claude Code 终端');
  expect(asked).toEqual(['sdk', 'tui']);
});

test('the offline simulation offers only the Agent SDK', async ({ page }) => {
  const asked = await service(page, 'simulation', 'sdk');
  const brand = page.getByRole('button', { name: /CC Desk Tunnel/ });
  await expect(brand).toContainText('Agent SDK');
  await brand.click();
  const tui = page.getByRole('menuitemradio', { name: 'Claude Code 终端' });
  await expect(tui).toBeDisabled();
  await expect(page.getByRole('menu')).toContainText('离线模拟没有 Claude Code');
  await shot(page, '03-离线模拟');
  expect(asked).toEqual([]);
});
