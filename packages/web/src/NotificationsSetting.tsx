import { useEffect, useState } from 'react';
import { SignInExpired } from './auth.ts';
import { disablePush, enablePush, PushError, pushState, testPush, type PushState } from './push.ts';
import { Alert, Button, Card, Section } from './ui/index.ts';

const NOTE: Record<PushState, string> = {
  install: 'On iPhone and iPad, add quack to your Home Screen, then open it from there to turn on notifications.',
  unsupported: 'This browser cannot send notifications.',
  blocked: 'Notifications are blocked for this site. Allow them in the browser settings, then come back.',
  off: 'Get a notification when something needs you.',
  on: 'This device gets a notification when something needs you.',
};

export function NotificationsSetting() {
  const [state, setState] = useState<PushState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PushError>();
  useEffect(() => {
    pushState().then(setState, () => setState('unsupported'));
  }, []);
  const run = async (job: () => Promise<PushState | void>) => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await job();
      if (next) setState(next);
    } catch (err) {
      // An expired sign-in is the page's to handle: it is already reloading to sign in, or its banner says so.
      if (!(err instanceof SignInExpired)) setError(err instanceof PushError ? err : new PushError('Something went wrong', err instanceof Error ? err.message : String(err), 'Try again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Notifications">
      <Card className="flex flex-col gap-3">
        <p className="m-0 text-[13.5px] text-ink-2">{state ? NOTE[state] : 'Checking this device.'}</p>
        {(state === 'off' || state === 'on') && (
          <div className="flex flex-wrap gap-2">
            {state === 'off' && <Button variant="primary" disabled={busy} onClick={() => run(enablePush)}>Turn on</Button>}
            {state === 'on' && (
              <>
                <Button variant="secondary" disabled={busy} onClick={() => run(testPush)}>Send a test</Button>
                <Button variant="ghost" disabled={busy} onClick={() => run(disablePush)}>Turn off</Button>
              </>
            )}
          </div>
        )}
        {error && (
          <Alert>
            <span title={error.detail} className="block">
              <span aria-hidden="true">{`${error.message}. ${error.remedy}`}</span>
              <span className="sr-only">{`${error.message}. ${error.detail}`}</span>
            </span>
          </Alert>
        )}
      </Card>
    </Section>
  );
}
