import { act, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCacheableSwResponse, shouldCacheStaticRequest } from '../../src/utils/swPolicy';
import { OfflineBanner } from '../../src/components/common/OfflineBanner';
import { loadReceiverSession, saveReceiverSession } from '../../src/lib/sessionStore';

const APP_ORIGIN = 'https://filedrop.example';

describe('service worker cache-safety policy', () => {
  it('allows only same-origin static app-shell assets', () => {
    const allowed = [
      `${APP_ORIGIN}/`,
      `${APP_ORIGIN}/index.html`,
      `${APP_ORIGIN}/manifest.webmanifest`,
      `${APP_ORIGIN}/offline.html`,
      `${APP_ORIGIN}/offline.css`,
      `${APP_ORIGIN}/assets/index-abc123.js`,
      `${APP_ORIGIN}/fonts/inter-latin-variable.woff2`,
      `${APP_ORIGIN}/icons/icon-192.png`,
    ];

    for (const url of allowed) {
      expect(shouldCacheStaticRequest(new Request(url), APP_ORIGIN)).toBe(true);
    }
  });

  it('never caches API, Authorization, cross-origin, query-string, non-GET, or sensitive route requests', () => {
    expect(
      shouldCacheStaticRequest(
        new Request(`${APP_ORIGIN}/sessions`, { method: 'POST' }),
        APP_ORIGIN,
      ),
    ).toBe(false);
    expect(
      shouldCacheStaticRequest(
        new Request(`${APP_ORIGIN}/assets/app.js`, {
          headers: { Authorization: 'Bearer secret-token' },
        }),
        APP_ORIGIN,
      ),
    ).toBe(false);
    expect(
      shouldCacheStaticRequest(
        new Request('https://abc.supabase.co/storage/v1/object/sign/file-drop-private/x'),
        APP_ORIGIN,
      ),
    ).toBe(false);
    expect(
      shouldCacheStaticRequest(new Request(`${APP_ORIGIN}/functions/v1/sessions/123`), APP_ORIGIN),
    ).toBe(false);
    expect(
      shouldCacheStaticRequest(
        new Request(`${APP_ORIGIN}/send?s=11111111-1111-4111-8111-111111111111`),
        APP_ORIGIN,
      ),
    ).toBe(false);

    for (const route of ['/receive', '/send', '/collect', '/finished', '/error']) {
      expect(shouldCacheStaticRequest(new Request(`${APP_ORIGIN}${route}`), APP_ORIGIN)).toBe(
        false,
      );
    }
  });

  it('refuses responses with no-store, private, non-ok, or opaque types', () => {
    expect(
      isCacheableSwResponse({
        ok: true,
        type: 'basic',
        headers: new Headers({ 'Cache-Control': 'public, max-age=31536000, immutable' }),
      }),
    ).toBe(true);
    expect(
      isCacheableSwResponse({
        ok: true,
        type: 'basic',
        headers: new Headers({ 'Cache-Control': 'no-store, max-age=0' }),
      }),
    ).toBe(false);
    expect(
      isCacheableSwResponse({
        ok: true,
        type: 'basic',
        headers: new Headers({ 'Cache-Control': 'private' }),
      }),
    ).toBe(false);
    expect(
      isCacheableSwResponse({
        ok: false,
        type: 'basic',
        headers: new Headers(),
      }),
    ).toBe(false);
    expect(
      isCacheableSwResponse({
        ok: true,
        type: 'cors',
        headers: new Headers(),
      }),
    ).toBe(false);
  });
});

describe('OfflineBanner and recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });

  it('shows clear offline warning and recovers gracefully when connectivity returns', () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

    render(<OfflineBanner />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => {
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/You are offline/i);

    act(() => {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.getByRole('status')).toHaveTextContent(/Back online/i);

    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('manifest.webmanifest & tab-scoped storage isolation', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('contains valid standalone PWA manifest fields and icons', () => {
    const raw = readFileSync(resolve(process.cwd(), 'public/manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string }>;
    };

    expect(manifest.name).toBe('File Drop');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#0F6B4F');
    expect(manifest.background_color).toBe('#FAFAF7');
    expect(manifest.icons.some((icon) => icon.sizes === '192x192')).toBe(true);
    expect(manifest.icons.some((icon) => icon.sizes === '512x512')).toBe(true);
  });

  it('keeps secrets strictly in sessionStorage (cleared when tab closes, never localStorage)', () => {
    saveReceiverSession({
      id: '11111111-1111-4111-8111-111111111111',
      receiverSecret: 'secret-value-not-persisted-to-localstorage',
      matchNumber: 12,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    expect(window.localStorage.length).toBe(0);
    expect(loadReceiverSession()).not.toBeNull();

    // Simulate tab close wiping sessionStorage; note server-side expiry/cleanup handles backend.
    window.sessionStorage.clear();
    expect(loadReceiverSession()).toBeNull();
  });
});
