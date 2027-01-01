import { createContext, lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import type { Approval, Artifact, Question, SealedArtifact } from './api.ts';
import type { Row } from './sessions.ts';
import type { VersionItem } from './VersionMenu.tsx';

/** The page navigation, a seam so tests can see a chunk reload without leaving the page. */
export const chunkNavigation = { reload: () => location.reload() };

const CHUNK_RELOAD_KEY = 'quack.chunkReloadAt';
const CHUNK_RELOAD_WINDOW_MS = 30_000;

/** Whether an error is a dynamically imported chunk the current build no longer serves, as a deploy renamed it. */
export const isChunkLoadError = (err: unknown): boolean =>
  err instanceof Error && /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(err.message);

/** Reloads once into the current build when a lazy chunk is gone; returns false, leaving the error to surface, when a reload just happened. */
export function recoverStaleChunk(err: unknown): boolean {
  if (!isChunkLoadError(err)) return false;
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
    if (Date.now() - last < CHUNK_RELOAD_WINDOW_MS) return false;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  chunkNavigation.reload();
  return true;
}

/** Lazily loads a named React component export from a dynamic module chunk, reloading into the current build when a deploy renamed the chunk. */
export function lazyPick<M, K extends keyof M>(
  load: () => Promise<M>,
  key: K,
): LazyExoticComponent<M[K] extends ComponentType<infer P> ? ComponentType<P> : never> {
  return lazy(() => load().then((m) => ({ default: m[key] as M[K] extends ComponentType<infer P> ? ComponentType<P> : never })).catch((err) => {
    // Stay suspended while the reload navigates away; a reload that just happened leaves the error to surface instead of looping.
    if (recoverStaleChunk(err)) return new Promise<never>(() => {});
    throw err;
  }));
}

/** A version's mark and its words. */
export type Marking = Pick<VersionItem, 'mark' | 'status'>;
/** Where one version stands with the person, in its extension's own word (`state`, "proposed"), and how version lists mark it. */
export type Stand = Marking & { state: string };
/** Each version's stand from one read, given the open approvals, which the socket can carry before that read has them. */
export type StandOf = (a: SealedArtifact, approvals: Approval[]) => Stand | undefined;

/** The session an artifact is shown from, for links that open it on its own page. */
export const SessionKeyContext = createContext<string | undefined>(undefined);

/** Session naming injected by the shell so extension pages never import the core registry back. */
export type SessionNaming = { titleOf: (s: Nameable) => string; iconOf: (s: Nameable) => string };
export const SessionNamingContext = createContext<SessionNaming>({
  titleOf: (s) => s.title ?? s.key,
  iconOf: () => 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6',
});

/** An artifact's own page: one kind of one session, at a version or else its newest. */
export const artifactHref = (sessionKey: string, kind: string, version?: number) =>
  `#/s/${encodeURIComponent(sessionKey)}/a/${encodeURIComponent(kind)}${version === undefined ? '' : `?v=${version}`}`;

/** `#/s/<key>/a/<kind>`, with `?v=<version>` to pick one; undefined for any other route. */
export function parseArtifactRoute(hash: string): { key: string; kind: string; version?: number } | undefined {
  const m = /^#\/s\/([^/?]+)\/a\/([^/?]+)(?:\?v=(\d+))?$/.exec(hash);
  try {
    return m ? { key: decodeURIComponent(m[1]!), kind: decodeURIComponent(m[2]!), version: m[3] ? Number(m[3]) : undefined } : undefined;
  } catch {
    return undefined;
  }
}

/** A row's line while a run works, once its last run succeeded, and before any run ended. */
export type Words = { run: string; done: string; none: string };
export type Named = { title: string; full: string; num?: string; repo?: string };
/** What naming a session reads: a header names one before its row has loaded. */
export type Nameable = Pick<Row, 'key' | 'agent' | 'title'> & { multiRepo?: boolean };

/** How one family of sessions reads in lists and headers; the first kind whose `match` hits names the row. */
export type SessionKind = {
  label: string;
  match: (r: Nameable) => boolean;
  icon: string;
  tint: string;
  name: (r: Nameable) => Named;
  words: (r: Row) => Words | undefined;
};

/** A session's row on the Artifacts page: the kind it opens, the line under its title (null for none, else its summary), its right edge,
 * and `fold`, which collapses a day's rows sharing a `label` into one that lists their `group`s and counts the `ok` ones. */
export type ListRow = { open?: string; line?: ReactNode; end?: ReactNode; fold?: { label: string; group: string; ok: boolean } };

/** What a studio pane is given: the session's live artifacts, pending approvals and questions, its opening message, what the run is doing now,
 * `decided` to drop an approval it settled, and `stand`, the one standing read the rail and transcript mark by (undefined until it answers). */
export type StudioProps = { sessionKey: string; artifacts: SealedArtifact[]; approvals: Approval[]; running: boolean; decided: (id: string) => void; questions: Question[]; brief?: string; activity: string; stand: (a: SealedArtifact) => Stand | undefined };

/** What an extension's web module hands the shell; every field is optional. */
export type Extension = {
  session?: SessionKind;
  /** Session-key prefix and the label the "started by" filter shows for it. */
  start?: { prefix: string; label: string };
  /** What one of this extension's artifacts is called on the transcript line ("Review"), with a posted state when `posted`; undefined when it is not its artifact. */
  artifact?: (a: SealedArtifact, running: boolean) => { name: string; posted?: string; /** Posted for an earlier request: no verdict icon while a new one runs. */ previous?: boolean; /** How the context rail says a posted version went out ("Posted to GitHub as Approve"); "Posted" when absent. */ postedTo?: string } | undefined;
  /** A sealed artifact drawn as a card instead of a line; undefined when it is not this extension's or cannot be read as one. */
  card?: (a: SealedArtifact, now?: { running: boolean; meta: readonly Record<string, unknown>[] }) => ReactNode | undefined;
  /** The version a kind's content calls itself, when sealed versions repeat it (a revised draft); undefined otherwise. */
  versionOf?: (a: SealedArtifact) => number | undefined;
  /** Reads rows that came without their `outcome` (the Sessions API has none), so a kind's own data can label them; rows it cannot label come back as they were. */
  label?: (sessionKey: string, kind: string, rows: SealedArtifact[]) => Promise<SealedArtifact[]>;
  /** A session's Artifacts row, given its newest artifact of each kind, newest first; undefined when it is not this extension's session. */
  listRow?: (latest: Artifact[]) => ListRow | undefined;
  /** Artifacts rows that need the extension's own records (a contract's version and mark), read once per list by session key; they override `listRow`. */
  listRows?: (rows: Row[]) => Promise<ReadonlyMap<string, ListRow>>;
  /** Reads where each sealed version of `kind` stands with the person, drawn in place of its verdict wherever versions are listed; read once per
   * session view and handed to its studio. Undefined for a kind it does not own; it resolves undefined when there is no answer. */
  standing?: (sessionKey: string, kind: string) => Promise<StandOf | undefined> | undefined;
  /** Plain words for a tool this extension owns while it runs, by tool name, given the call's args. */
  steps?: Record<string, (args: Record<string, unknown>) => string>;
  /** Extra UI beneath a tool call row in the transcript (a subagent's child conversation). */
  toolCall?: (name: string, details: unknown) => ReactNode;
  /** A user message drawn as a card (a review's opening), given the session's meta records; undefined for any other text. */
  opening?: (text: string, meta: readonly Record<string, unknown>[]) => ReactNode | undefined;
  /** A badge beside a session's name in the list and its header (a pull request's state); it draws nothing for a session that is not its own. */
  chip?: ComponentType<{ sessionKey: string }>;
  /** Wraps the shell to share what its chips read across the listed sessions, such as one lookup for every row. */
  provider?: ComponentType<{ rows: Row[] | undefined; children: ReactNode }>;
  /** A line above the session list when the extension has something to say about it (its lookups failed). */
  notice?: ComponentType;
  /** A live pane beside the transcript of the sessions it matches (by key prefix or sealed artifact kind; a phone tabs between them, named `label`). The approvals it `owns` are decided
   * there, not as transcript cards, and a message sent while one waits is steered into the run, which withdraws it, so the agent reads it at once. */
  studio?: { match: (key: string) => boolean; kinds?: readonly string[]; label: string; owns: (a: Approval) => boolean; Pane: ComponentType<StudioProps> };
  /** A section at the top of a session's context rail; it draws nothing for a session that is not its own. */
  rail?: ComponentType<{ sessionKey: string; title: string; opening?: string; meta: readonly Record<string, unknown>[] }>;
  /** An outside page for a session, shown as a header link. */
  link?: (key: string) => { url: string; label: string } | undefined;
  /** Groups sessions (a repo, say); the group shows in titles only when sessions span more than one. */
  scope?: (key: string) => string | undefined;
  /** A nav entry under Apps and the page it opens. */
  nav?: {
    route: string; label: string; icon: string; tint?: string; page: ComponentType<{ rows: Row[] | undefined }>;
    /** In the bottom bar until the person picks their own pages. */
    pinned?: boolean;
    /** A hook for the plain line under its tile on the More page; `warn` marks something waiting. */
    status?: () => { text: string; warn?: boolean } | undefined;
  };
};

export const BLUE = 'bg-link-bg text-link';
const MAX = 40;

// Cuts at a word boundary within MAX characters; short text passes through.
export function cut(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= MAX) return t;
  const head = t.slice(0, MAX);
  const at = head.lastIndexOf(' ');
  return `${(at > MAX / 2 ? head.slice(0, at) : head).replace(/[\s,.;:(-]+$/, '')}…`;
}

export const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const plain = (full: string, text = cut(full)): Named => ({ title: text, full });
export const textArg = (args: Record<string, unknown>, key: string): string =>
  typeof args[key] === 'string' ? args[key].trim() : '';

const TARGET_BRANDS: Record<string, string> = { remarkable: 'reMarkable', github: 'GitHub' };

/** Formats a dotted workflow or target ID (e.g. `sleeper.waivers`) into plain English (`Sleeper waivers`). */
export function formatTargetName(raw: string): string {
  if (!raw.includes('.')) return raw;
  const [ns, ...rest] = raw.split('.');
  const head = TARGET_BRANDS[ns!] ?? sentence(ns!);
  return `${head} ${rest.join(' ').replace(/[-_]+/g, ' ')}`;
}
