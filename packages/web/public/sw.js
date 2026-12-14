// Web push only: no fetch handler and no cache, so a deploy is never held back by this worker.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const ACTIONS = [{ action: 'approve', title: 'Approve' }, { action: 'reject', title: 'Reject' }];

function baseData(note) {
  return {
    url: note.url || '',
    ...(note.tag ? { tag: note.tag } : {}),
    ...(note.session ? { session: note.session } : {}),
    ...(note.ask ? { ask: note.ask } : {}),
  };
}

self.addEventListener('push', (e) => {
  let note = {};
  try {
    note = e.data ? e.data.json() : {};
  } catch {
    // A payload that is not JSON still gets a notification, just without words.
  }
  const title = note.title || 'quack';
  const options = {
    body: note.body || '',
    icon: 'icon-192.png',
    data: baseData(note),
    ...(note.tag ? { tag: note.tag } : {}),
    ...(note.ask?.type === 'approval' ? { actions: ACTIONS } : {}),
  };
  e.waitUntil(
    self.registration.showNotification(title, options).catch((err) => {
      if (!options.actions) throw err;
      const { actions: _drop, ...plain } = options;
      return self.registration.showNotification(title, plain);
    }),
  );
});

async function openTarget(target) {
  const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  try {
    if (!open) throw new Error('no window');
    await open.focus();
    await open.navigate(target);
  } catch {
    await self.clients.openWindow(target);
  }
}

async function closeTagged(tag) {
  if (!tag || !self.registration.getNotifications) return;
  const list = await self.registration.getNotifications({ tag }).catch(() => []);
  for (const n of list) n.close();
}

function showFailure(action, body, data) {
  const next = { url: data.url || '', ...(data.tag ? { tag: data.tag } : {}), ...(data.session ? { session: data.session } : {}) };
  return self.registration.showNotification(`Could not ${action}`, {
    body,
    icon: 'icon-192.png',
    ...(data.tag ? { tag: data.tag } : {}),
    data: next,
  });
}

async function decideFromNotification(action, data, target) {
  const apiUrl = new URL(`sessions/${encodeURIComponent(data.session)}/asks/${encodeURIComponent(data.ask.id)}`, self.registration.scope).href;
  let res;
  try {
    res = await fetch(apiUrl, {
      method: 'PATCH',
      credentials: 'same-origin',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolution: { choice: action } }),
    });
  } catch {
    await showFailure(action, 'Connection failed. Tap to open quack.', data);
    return;
  }
  if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) {
    await openTarget(target);
    return;
  }
  if (res.ok || res.status === 409) return;
  const err = await res.json().catch(() => null);
  await showFailure(action, (err && (err.detail || err.error)) || 'Open quack to review this approval.', data);
}

// The payload's url is a hash relative to the app, so it works under any path prefix.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  const target = new URL(data.url || '', self.registration.scope).href;
  const action = e.action;
  e.waitUntil((async () => {
    await closeTagged(data.tag);
    if ((action === 'approve' || action === 'reject') && data.session && data.ask?.id) {
      await decideFromNotification(action, data, target);
      return;
    }
    await openTarget(target);
  })());
});
