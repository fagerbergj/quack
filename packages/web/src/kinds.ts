import type { ModelWait } from './api.ts';
import { BLUE, plain, type Nameable, type SessionKind, type Words } from './extension.ts';
import { EXTENSIONS } from './extensions/index.ts';
import { failedLine, type Row } from './sessions.ts';
import { deliverableLine } from './sessionTree.ts';

export type Tone = 'muted' | 'warn' | 'bad';

/** `why` is the line's longer reading, for its tooltip and screen readers. */
export type Look = { wait?: ModelWait; why?: string; label: string; icon: string; tint: string; repo?: string; num?: string; title: string; full: string; line: string; tone: Tone };

const CHAT = 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 10h8M8 13h5';
const DOC = 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6';

const ENDED: Record<string, string> = { aborted: 'Stopped', denied: 'Stopped at a rejected approval', failed: 'Run failed' };

// A running session says what it does, an idle one how its last run ended.
function state(r: Row, w: Words): Pick<Look, 'line' | 'tone'> {
  if (r.state === 'running') return { line: w.run, tone: 'muted' };
  const ended = r.lastRun?.outcome;
  return { line: !ended ? w.none : ended === 'succeeded' ? w.done : ENDED[ended]!, tone: 'muted' };
}

const FALLBACK: SessionKind = { label: '', match: () => true, icon: DOC, tint: BLUE, name: (r) => plain(r.title ?? r.key), words: () => undefined };
// Conversations started from Home; the row says Chat or Working, never the agent's name. A standing conversation has no title: a stored one (from before titling stopped) is ignored.
const HOME: SessionKind = { label: 'Chat', match: (r) => r.key.startsWith('home:'), icon: CHAT, tint: BLUE, name: () => plain('Home'), words: () => ({ run: 'Working', done: 'Chat', none: 'Chat' }) };
// Built on first use: an extension page that names sessions imports this module while EXTENSIONS is still loading.
let kinds: SessionKind[] | undefined;
const kindOf = (r: Nameable) => (kinds ??= [...EXTENSIONS.flatMap((e) => e.session ?? []), HOME, FALLBACK]).find((x) => x.match(r))!;

const waiting = (n: number) => (n > 1 ? `${n} waiting on you` : 'Waiting on you');

export function look(r: Row): Look {
  const kind = kindOf(r);
  const { num, repo, title, full } = kind.name(r);
  const w = kind.words(r);
  return { label: kind.label, icon: kind.icon, tint: kind.tint, num, repo, title, full, ...shown(r, w) };
}

/** How a session reads while a person's approve is being checked: terse on screen, the why in its tooltip. */
export const APPROVING = { line: 'Approving…', tone: 'muted' as const, why: "Making sure it does what it says before it's approved; nothing needs you" };
const INTERRUPTED = { line: 'Interrupted', tone: 'muted' as const, why: 'The last run stopped before it finished; it resumes on the next message' };
// No outcome after activity: the newest run started (which clears lastRun) and its process stopped before it ended.
const interrupted = (r: Row) => r.state !== 'running' && !r.lastRun && Date.parse(r.lastActivity) > Date.parse(r.createdAt);

function shown(r: Row, w: Words | undefined): Pick<Look, 'line' | 'tone' | 'wait' | 'why'> {
  const failure = r.failures[0];
  if (failure) return { line: failedLine(failure), tone: 'bad' };
  if (r.pendingAsks) return { line: waiting(r.pendingAsks), tone: 'warn' };
  if (r.checkingAsks) return APPROVING;
  if (r.waiting && (r.state === 'running' || r.waiting.error)) return { line: 'Waiting…', tone: 'muted', wait: r.waiting };
  if (interrupted(r)) return INTERRUPTED;
  if (r.state !== 'running') {
    const progress = deliverableLine(r);
    if (progress) return { line: progress, tone: 'muted' };
  }
  return w ? state(r, w) : { line: r.agent === 'quack' ? '' : r.agent, tone: 'muted' };
}

// `scope` is where the session lives (a review's repo) whether or not the list prefixes it as `repo`.
export type SessionTitle = { repo?: string; number?: string; text: string; full: string; icon: string; tint: string; kind: string; scope?: string };

// The one place a session is named: list rows, the session header, Home and Artifacts all read this.
export function sessionTitle(s: Nameable): SessionTitle {
  const kind = kindOf(s);
  const n = kind.name(s);
  const scope = EXTENSIONS.map((e) => e.scope?.(s.key)).find(Boolean);
  return { repo: n.repo, number: n.num, text: n.title, full: n.full, icon: kind.icon, tint: kind.tint, kind: kind.label, scope };
}

// The display title as one string, e.g. "#1927 Add retries"; the full key stays in the row's tooltip.
export function titleOf(s: Nameable): string {
  const t = sessionTitle(s);
  return [t.repo, t.number, t.text].filter(Boolean).join(' ');
}
