import { textArg, type Extension } from '../../extension.ts';
import { useLoad } from '../../useLoad.ts';
import { getMessagesStatus } from './api.ts';
import { Messages } from './Messages.tsx';

const ICON = 'M21 12c0 4.4-4 8-9 8a9.8 9.8 0 0 1-4.3-1L3 20l1.3-3.6A7.6 7.6 0 0 1 3 12c0-4.4 4-8 9-8s9 3.6 9 8Z';

function useStatus() {
  const { data } = useLoad(getMessagesStatus, [], undefined);
  if (!data) return undefined;
  if (!data.configured) return { text: 'Needs setup', warn: true };
  if (data.state === 'connected') return { text: `${data.conversationCount ?? 0} threads`, warn: data.phoneResponding === false };
  if (data.state === 'pairing') return { text: 'Waiting for scan', warn: true };
  if (data.state === 'error') return { text: 'Error', warn: true };
  return { text: 'Not paired', warn: false };
}

export const messagesExtension: Extension = {
  nav: { route: 'messages', label: 'Messages', icon: ICON, tint: 'bg-soft text-ink-2', page: Messages, status: useStatus },
  steps: {
    messages_list: (a) => (textArg(a, 'query') ? `Listing texts matching "${textArg(a, 'query')}"` : 'Listing text conversations'),
    messages_read: () => 'Reading text conversation',
    messages_search: (a) => (textArg(a, 'query') ? `Searching texts for "${textArg(a, 'query')}"` : 'Searching texts'),
    messages_unanswered: () => 'Checking unanswered texts',
  },
};
