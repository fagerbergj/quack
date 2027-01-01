type SentryBrowserModule = typeof import('@sentry/browser');

type SentryConfigResponse = {
  enabled?: boolean;
  dsn?: string;
  tunnel?: string;
  release?: string | null;
  environment?: string;
};

let activeSentry: SentryBrowserModule | undefined;

/** Loads browser Sentry configuration from the same-origin distributor and lazily initializes @sentry/browser if enabled. */
export async function initWebSentry(): Promise<boolean> {
  activeSentry = undefined;
  try {
    // Plain fetch avoids triggering apiFetch's sign-in reload when telemetry config is unreachable or unauthenticated.
    const res = await fetch('./sentry/config', { cache: 'no-store', redirect: 'manual' });
    if (!res.ok) return false;
    const cfg = (await res.json()) as SentryConfigResponse | null;
    if (!cfg || cfg.enabled !== true || typeof cfg.dsn !== 'string' || !cfg.dsn) return false;
    const sentry = await import('@sentry/browser');
    sentry.init({
      dsn: cfg.dsn,
      tunnel: typeof cfg.tunnel === 'string' ? cfg.tunnel : undefined,
      release: cfg.release ?? undefined,
      environment: typeof cfg.environment === 'string' ? cfg.environment : undefined,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
      },
    });
    activeSentry = sentry;
    return true;
  } catch {
    return false;
  }
}

/** Captures a frontend error if browser Sentry has been initialized; no-op otherwise. */
export function captureWebError(err: unknown, context?: Record<string, unknown>): void {
  activeSentry?.captureException(err, context ? { extra: context } : undefined);
}
