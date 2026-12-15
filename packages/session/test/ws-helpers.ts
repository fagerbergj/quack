export type WsItem = { kind?: string; entry?: { model: Array<{ content: string }> }; id: string; text: string; failed?: string };
export type WsFrame = {
  type: string;
  items: WsItem[];
  live: { run?: unknown };
  questions: Array<{ id: string; question: string; options: string[] }>;
  approvals: Array<{ id: string; [k: string]: unknown }>;
  autoApproved?: Array<{ id: string; callId?: string; tool: string; reason: string | null; at: number }>;
  artifacts: Array<Record<string, unknown>>;
  usage: { models: Record<string, unknown> };
  waiting: unknown;
  error: string;
  submissionId?: string;
  requestId?: string;
};

// Resolves with the first frame matching the predicate; the deadline only matters when the code is broken.
export function nextFrame(ws: WebSocket, match: (frame: WsFrame) => unknown, ms = 15_000): Promise<WsFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no matching frame')), ms);
    ws.addEventListener('message', function onMessage(ev) {
      const frame = JSON.parse(String(ev.data)) as WsFrame;
      if (!match(frame)) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(frame);
    });
  });
}

// Matches the view that shows a run over: no run, after a run was seen or an answer arrived. Items are sent only when
// they change, so the matching frame carries the latest as `items`.
export function runEnded() {
  let items: WsItem[] = [];
  let ran = false;
  return (frame: WsFrame) => {
    if (frame.type !== 'view') return false;
    if (frame.items) items = frame.items;
    ran ||= frame.live.run !== undefined;
    if (frame.live.run !== undefined || !(ran || JSON.stringify(items).includes('"role":"assistant"'))) return false;
    frame.items = items;
    return true;
  };
}
