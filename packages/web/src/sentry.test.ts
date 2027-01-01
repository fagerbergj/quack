import { afterEach, expect, test, vi } from 'vitest';

const initMock = vi.fn();
const captureExceptionMock = vi.fn();

vi.mock('@sentry/browser', () => ({
  init: initMock,
  captureException: captureExceptionMock,
}));

import { captureWebError, initWebSentry } from './sentry.ts';

afterEach(async () => {
  initMock.mockReset();
  captureExceptionMock.mockReset();
  vi.unstubAllGlobals();
  // Reset active module state via a disabled config init.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: false }), { status: 200 })));
  await initWebSentry();
  vi.unstubAllGlobals();
});

test('initWebSentry stays disabled when /sentry/config returns enabled: false', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ enabled: false }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);

  await initWebSentry();

  expect(fetchMock).toHaveBeenCalledWith('./sentry/config', { cache: 'no-store', redirect: 'manual' });
  expect(initMock).not.toHaveBeenCalled();
  captureWebError(new Error('ignored'), { artifactKind: 'plan' });
  expect(captureExceptionMock).not.toHaveBeenCalled();
});

test('initWebSentry swallows fetch failures and non-OK responses cleanly', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
  await expect(initWebSentry()).resolves.toBe(false);
  expect(initMock).not.toHaveBeenCalled();

  vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
  await expect(initWebSentry()).resolves.toBe(false);
  expect(initMock).not.toHaveBeenCalled();

  vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>login</html>', { status: 200 })));
  await expect(initWebSentry()).resolves.toBe(false);
  expect(initMock).not.toHaveBeenCalled();
});

test('initWebSentry initializes @sentry/browser with tunnel and forwards captureWebError', async () => {
  const cfg = {
    enabled: true,
    dsn: 'https://pub123@glitchtip.hs.internal/7',
    tunnel: './sentry/tunnel',
    release: 'abc123',
    environment: 'production',
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(cfg), { status: 200 })));

  await expect(initWebSentry()).resolves.toBe(true);
  expect(initMock).toHaveBeenCalledOnce();
  expect(initMock).toHaveBeenCalledWith({
    dsn: cfg.dsn,
    tunnel: './sentry/tunnel',
    release: 'abc123',
    environment: 'production',
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
  });

  const err = new Error('render crashed');
  captureWebError(err, { artifactKind: 'review', componentStack: '\n at Card' });
  expect(captureExceptionMock).toHaveBeenCalledWith(err, {
    extra: { artifactKind: 'review', componentStack: '\n at Card' },
  });

  captureExceptionMock.mockClear();
  captureWebError(err);
  expect(captureExceptionMock).toHaveBeenCalledWith(err, undefined);
});
