import { Suspense, useEffect, useState } from 'react';
import { Shell, type Route } from './Shell.tsx';
import { SessionList } from './SessionList.tsx';
import { SignInBanner } from './SignInBanner.tsx';
import { lazyPick, parseArtifactRoute, SessionNamingContext, type SessionNaming } from './extension.ts';
import { EXTENSIONS } from './extensions/index.ts';
import { sessionTitle, titleOf } from './kinds.ts';
import { syncNotifications } from './notifications.ts';
import { ExtensionProviders } from './slots.tsx';
import { useDesktop } from './useDesktop.ts';
import { useUpdates } from './useUpdates.ts';
import { useWorkspaceData, Workspace } from './Workspace.tsx';

const AgentsRoute = lazyPick(() => import('./Agents.tsx'), 'AgentsRoute');
const ArtifactPage = lazyPick(() => import('./ArtifactPage.tsx'), 'ArtifactPage');
const ArtifactList = lazyPick(() => import('./ArtifactList.tsx'), 'ArtifactList');
const Design = lazyPick(() => import('./Design.tsx'), 'Design');
const More = lazyPick(() => import('./More.tsx'), 'More');
const Settings = lazyPick(() => import('./Settings.tsx'), 'Settings');

// shortcut: hash routing keeps the build static, so any file server can host it; move to a router with auth.
function safeDecode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

function parseHash(hash: string): { key: string; agent?: string } | undefined {
  const m = /^#\/s\/([^?]+)(?:\?agent=(.*))?$/.exec(hash);
  const key = m && safeDecode(m[1]);
  return m && key ? { key, agent: m[2] ? safeDecode(m[2]) : undefined } : undefined;
}

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}

const NAVS = EXTENSIONS.flatMap((e) => e.nav ?? []);
const ROUTES = new Set<Route>([...(import.meta.env.DEV ? ['design'] : []), 'more', 'artifacts', 'agents', 'settings', ...NAVS.map((n) => n.route)]);

function navRoute(hash: string): Route {
  if (hash === '#/' || hash === '') return 'home';
  const name = /^#\/(\w+)(?:\/[^/?]+)?(?:\?[^?#]*)?\/?$/.exec(hash)?.[1];
  return name && ROUTES.has(name) ? name : 'sessions';
}

// A session's page sits under Home when it is Home's chat, else under Sessions.
const sessionRoute = (key?: string): Route | undefined => (key === undefined ? undefined : key.startsWith('home:') ? 'home' : 'sessions');

const trimSlash = (h: string) => (h !== '#/' && h.endsWith('/') ? h.slice(0, -1) : h);

// On desktop the list lives in the sidebar, except on #/sessions itself, where it is the page.
const listInSidebar = (desktop: boolean, nav: Route, open: boolean) => desktop && (open || nav !== 'sessions');

const NAMING: SessionNaming = { titleOf, iconOf: (s) => sessionTitle(s).icon };

export function App() {
  const raw = useHash();
  const hash = trimSlash(raw);
  const full = parseArtifactRoute(hash);
  const session = full ?? parseHash(hash);
  const nav = full ? 'artifacts' : sessionRoute(session?.key) ?? navRoute(hash);
  const Page = session ? undefined : NAVS.find((n) => n.route === nav)?.page;
  const data = useWorkspaceData();
  useUpdates(data.served);
  const openKey = session?.key;
  useEffect(() => { if (openKey) void syncNotifications({ openSession: openKey }); }, [openKey]);
  useEffect(() => { void syncNotifications({ rows: data.rows }); }, [data.rows]);
  const desktop = useDesktop();
  const list = <SessionList rows={data.rows} selected={session?.key} error={data.error} now={data.now} />;
  const inSidebar = listInSidebar(desktop, nav, Boolean(session));
  return (
    <SessionNamingContext.Provider value={NAMING}>
      <ExtensionProviders rows={data.rows}>
        <Shell route={nav} bare={Boolean(session)} sidebar={inSidebar ? list : undefined} banner={<SignInBanner />}>
          {full ? <Suspense fallback={null}><ArtifactPage sessionKey={full.key} kind={full.kind} version={full.version} rows={data.rows} /></Suspense>
            : Page ? <Suspense fallback={null}><Page rows={data.rows} /></Suspense>
            : nav === 'more' ? <Suspense fallback={null}><More /></Suspense>
            : nav === 'design' && import.meta.env.DEV ? <Suspense fallback={null}><Design /></Suspense>
            : nav === 'settings' ? <Suspense fallback={null}><Settings /></Suspense>
            : nav === 'agents' ? <Suspense fallback={null}><AgentsRoute hash={hash} /></Suspense>
            : nav === 'artifacts' ? <Suspense fallback={null}><ArtifactList rows={data.rows} now={data.now} /></Suspense>
            : <Workspace data={data} selected={session} home={nav === 'home'} list={inSidebar ? undefined : list} />}
        </Shell>
      </ExtensionProviders>
    </SessionNamingContext.Provider>
  );
}
