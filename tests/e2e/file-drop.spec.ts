/// <reference lib="dom" />
import { expect, test, type Page } from '@playwright/test';

const ERROR_TYPES = [
  'expired',
  'invalid-file-type',
  'file-too-large',
  'network',
  'upload-failed',
  'download-failed',
  'occupied',
  'cancelled',
];

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth - document.documentElement.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(1);
}

test.describe('File Drop E2E & responsive verification', () => {
  test('renders home, privacy, states, and all 8 error states with zero overflow', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: /Move a file to a shared computer without signing in/i }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Receive', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Send', exact: true })).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await page.goto('/privacy');
    await expect(page.getByRole('heading', { name: /Privacy/i }).first()).toBeVisible();
    await assertNoHorizontalOverflow(page);

    for (const type of ERROR_TYPES) {
      await page.goto(`/error?type=${type}`);
      await expect(page.getByRole('alert')).toBeVisible();
      await assertNoHorizontalOverflow(page);
    }
  });

  test('verifies responsive layout at 360px mobile width', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    for (const route of ['/', '/collect', '/send/code', '/privacy', '/error?type=expired']) {
      await page.goto(route);
      await assertNoHorizontalOverflow(page);
    }
  });

  test('serves valid PWA manifest, icons, and service worker script', async ({ page, request }) => {
    await page.goto('/');
    const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(manifestHref).toBe('/manifest.webmanifest');

    const manifestRes = await request.get('/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      name: string;
      display: string;
      theme_color: string;
      icons: { src: string }[];
    };
    expect(manifest.name).toBe('File Drop');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#0F6B4F');

    for (const icon of manifest.icons) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status(), `Icon ${icon.src} should return 200`).toBe(200);
    }

    const swRes = await request.get('/sw.js');
    expect(swRes.status()).toBe(200);
    const swText = await swRes.text();
    expect(swText).toContain("const CACHE_NAME = 'file-drop-shell-v2'");
  });

  test('supports keyboard navigation and Escape closing ConfirmationDialog', async ({ page }) => {
    await page.route(/\/sessions(\/|$|\?)/, async (route) => {
      const req = route.request();
      if (['document', 'script', 'stylesheet', 'font', 'image'].includes(req.resourceType())) {
        await route.continue();
        return;
      }
      if (req.method() === 'POST') {
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: '11111111-1111-4111-8111-111111111111',
            receiver_secret: 'E2E_RECEIVER_SECRET_abcdefghijklmnopqrstuvwxyz12',
            join_token: 'E2E_JOIN_TOKEN_abcdefghijklmnopqrstuvwxyz123456',
            match_number: 47,
            status: 'waiting',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          role: 'receiver',
          status: 'waiting',
          match_number: 47,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          phone_connected: false,
          can_download: false,
          file: null,
          text_body: null,
          text_kind: null,
        }),
      });
    });

    await page.goto('/receive');
    await expect(page.getByText('47')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel session' })).toBeVisible();

    await page.getByRole('button', { name: 'Cancel session' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });

  test('renders QR on /receive, strips #token fragment on /send, and keeps localStorage empty', async ({
    page,
  }) => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const joinToken = 'E2E_JOIN_TOKEN_abcdefghijklmnopqrstuvwxyz123456';

    await page.route(/\/sessions(\/|$|\?)/, async (route) => {
      const req = route.request();
      if (['document', 'script', 'stylesheet', 'font', 'image'].includes(req.resourceType())) {
        await route.continue();
        return;
      }
      const url = req.url();
      if (req.method() === 'POST' && url.endsWith('/join')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: sessionId,
            sender_secret: 'E2E_SENDER_SECRET_abcdefghijklmnopqrstuvwxyz123',
            match_number: 47,
            status: 'joined',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
        });
        return;
      }
      if (req.method() === 'POST') {
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: sessionId,
            receiver_secret: 'E2E_RECEIVER_SECRET_abcdefghijklmnopqrstuvwxyz12',
            join_token: joinToken,
            match_number: 47,
            status: 'waiting',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: sessionId,
          role: 'receiver',
          status: 'waiting',
          match_number: 47,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          phone_connected: false,
          can_download: false,
          file: null,
          text_body: null,
          text_kind: null,
        }),
      });
    });

    await page.goto('/receive');
    await expect(page.locator('img[src^="data:image/png"]').first()).toBeVisible();
    await expect(page.getByText('47')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    const lsLenReceive = await page.evaluate(() => window.localStorage.length);
    expect(lsLenReceive).toBe(0);

    await page.goto(`/send?s=${sessionId}#${encodeURIComponent(joinToken)}`);
    await page.waitForFunction(() => window.location.hash === '' && window.location.search === '');
    const urlInfo = await page.evaluate(() => ({
      hash: window.location.hash,
      search: window.location.search,
      localStorageLength: window.localStorage.length,
    }));
    expect(urlInfo.hash).toBe('');
    expect(urlInfo.search).toBe('');
    expect(urlInfo.localStorageLength).toBe(0);
    await expect(page.getByLabel('Match number 4 7')).toBeVisible();
    await assertNoHorizontalOverflow(page);
  });

  test('renders C++ and script-injection text safely without executing HTML', async ({ page }) => {
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const maliciousSnippet =
      '#include <iostream>\n<script>window.__xss=1</script>\n<img src=x onerror="window.__xss=2">';

    await page.route(/\/sessions(\/|$|\?)/, async (route) => {
      const req = route.request();
      if (['document', 'script', 'stylesheet', 'font', 'image'].includes(req.resourceType())) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: sessionId,
          role: 'receiver',
          status: 'ready',
          match_number: 19,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          phone_connected: true,
          can_download: false,
          file: null,
          text_body: maliciousSnippet,
          text_kind: 'code',
        }),
      });
    });

    await page.addInitScript((id) => {
      window.sessionStorage.setItem(
        'filedrop:receiver',
        JSON.stringify({
          id,
          receiverSecret: 'E2E_RECEIVER_SECRET_abcdefghijklmnopqrstuvwxyz12',
          matchNumber: 19,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      );
    }, sessionId);

    await page.goto('/receive/received');
    await expect(page.getByText('#include <iostream>')).toBeVisible();
    await expect(page.getByText('<script>window.__xss=1</script>')).toBeVisible();
    const xssValue = await page.evaluate(() => (window as unknown as { __xss?: number }).__xss);
    expect(xssValue).toBeUndefined();
    await assertNoHorizontalOverflow(page);
  });

  test('executes Upload First, Collect Later claim and hides file before approval', async ({
    page,
  }) => {
    const sessionId = '33333333-3333-4333-8333-333333333333';
    let polls = 0;

    await page.route(/\/sessions(\/|$|\?)/, async (route) => {
      const req = route.request();
      if (['document', 'script', 'stylesheet', 'font', 'image'].includes(req.resourceType())) {
        await route.continue();
        return;
      }
      if (req.url().endsWith('/sessions/claim')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: sessionId,
            receiver_secret: 'E2E_CLAIM_RECEIVER_SECRET_abcdefghijklmnopqrstuv',
            match_number: 64,
            status: 'awaiting_approval',
            claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
        });
        return;
      }
      polls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          polls < 2
            ? {
                id: sessionId,
                role: 'receiver',
                status: 'awaiting_approval',
                match_number: 64,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
                claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
                phone_connected: true,
                can_download: false,
                file: null,
                text_body: null,
                text_kind: null,
              }
            : {
                id: sessionId,
                role: 'receiver',
                status: 'ready',
                match_number: 64,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
                phone_connected: true,
                can_download: true,
                file: {
                  name: 'approved-lab.pdf',
                  size: 2048,
                  mime_type: 'application/pdf',
                },
                text_body: null,
                text_kind: null,
              },
        ),
      });
    });

    await page.goto('/collect');
    await page.getByRole('textbox', { name: 'Collection code' }).fill('654321');
    await page.getByRole('button', { name: 'Request approval' }).click();

    await expect(
      page.getByRole('heading', { name: 'Approve this computer on your phone' }),
    ).toBeVisible();
    await expect(page.getByText('approved-lab.pdf')).toHaveCount(0);
    await expect(page.getByText('64')).toBeVisible();

    await expect(page).toHaveURL(/\/receive\/received/);
    await expect(page.getByText('approved-lab.pdf')).toBeVisible();
  });

  test('shows offline banner when disconnected and clears on reconnect', async ({
    page,
    context,
  }) => {
    await page.goto('/');
    await expect(page.getByText(/You are offline/i)).toHaveCount(0);

    await context.setOffline(true);
    await expect(page.getByRole('alert').filter({ hasText: /offline/i })).toBeVisible();

    await context.setOffline(false);
    await expect(page.getByRole('alert').filter({ hasText: /offline/i })).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /Back online/i })).toBeVisible();
  });
});
