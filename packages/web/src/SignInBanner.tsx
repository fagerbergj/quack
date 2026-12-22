import { useSyncExternalStore } from 'react';
import { reloadForSignIn, signInStuck } from './auth.ts';
import { Button } from './ui/index.ts';

/** Shown when the page cannot reload to sign in by itself (text being typed, or a sign-in that came straight back), so the reload is the person's. */
export function SignInBanner() {
  const stuck = useSyncExternalStore(signInStuck.subscribe, signInStuck.get);
  if (!stuck) return null;
  return (
    <div
      role="alert"
      className="z-40 flex flex-none flex-wrap items-center justify-center gap-x-3 gap-y-1.5 border-b border-line bg-warning-bg px-4 pt-[calc(0.5rem+env(safe-area-inset-top,0px))] pb-2 text-[13px] text-warning lg:pl-72"
    >
      <span className="font-medium">Sign in again — session expired. Save any draft before reloading.</span>
      <Button size="sm" onClick={reloadForSignIn}>Reload</Button>
    </div>
  );
}
