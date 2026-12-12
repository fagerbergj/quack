import type { Conversation, Extension, Harness, JsonObject } from '@earendil-works/pi-durable';
import type { Schema, Static } from '@earendil-works/pi-schema';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SealedArtifact } from './artifacts.ts';
import type { DeploymentFile } from './extensions.ts';

/** Isolated session profile declared under an agent bundle's `profiles` map. */
export type AgentProfileSpec = {
  extensions: Record<string, Record<string, unknown>>;
  /** When true, inherits the parent agent's `prompt` file; otherwise runs with only its own extension/preloaded-skill sections. */
  inheritPrompt?: boolean;
  retention?: { idleDays: number };
  description?: string;
  /** Legacy agent bundle names (e.g. 'reviewer') that resolve to this profile. */
  aliases?: readonly string[];
};

/** Self-contained bundle metadata for a contributed workflow so it runs without a stub directory under agents/. */
export type WorkflowSpec = {
  /** System prompt text for LLM steps in this workflow. */
  prompt?: string;
  /** Default extensions merged into the synthesized session definition (judge, memory, subagent, workflows options). */
  extensions?: Record<string, Record<string, unknown>>;
  retention?: { idleDays: number };
  description?: string;
  /** Legacy agent bundle names (e.g. 'sleeper-lineup') that resolve to this workflow. */
  aliases?: readonly string[];
};

/** Synthesized session definition and prompt built from a contributed workflow's spec. */
export type WorkflowBundle = {
  name: string;
  description?: string;
  retention?: { idleDays: number };
  aliases?: readonly string[];
  definition: Record<string, unknown>;
  prompt: string;
};

/** A workflow an extension contributes: how to build it from an agent's binding, and the variables it reads from the session process. */
export type ContributedWorkflow = { build: (config: unknown) => unknown; env: readonly string[]; spec?: WorkflowSpec };
export type ContributedWorkflows = Record<string, ContributedWorkflow>;

/** A submission's result: queued behind the run in hand, placed to start one, answered (the submitter waited), or unanswered with the reason. */
export type SubmitResult =
  | { submissionId: string; status: 'queued' | 'placed' }
  | { submissionId: string; status: 'done'; answer: string }
  | { submissionId: string; status: 'unanswered'; reason: string; detail?: string };

/** Takes a text submission over in place of the agent loop, as a bound workflow does; undefined leaves it to the loop. The session's submit calls the first extension naming one. */
export type Dispatch = (session: { harness: Harness; root: Conversation }, input: string, requestId: string | undefined, wait: boolean) => Promise<SubmitResult | undefined>;
/** Reruns the session's failed run from where it stopped; null when nothing failed. The session's resume calls the first extension naming one. */
export type Resume = (session: { harness: Harness; root: Conversation }) => Promise<SubmitResult | null>;
/** A session extension that takes submissions over (the workflows extension's bound workflow); the session finds it among the agent's extensions. */
export type DispatchingExtension = Extension & { dispatch?: Dispatch; resume?: Resume };

/** What an action's `start` is given: the distributor to submit to, and the variables the action declared, read before the session process drops them. */
export type ActionContext = { distributorUrl: string; fetch: typeof fetch; env: Record<string, string | undefined> };

/** Work an extension can start on a person's behalf. The home agent offers `summary` to the model and to the person who confirms; `start` calls the owner's own service or the distributor. */
export type Action<P extends Schema = Schema> = {
  name: string;
  /** One line: what starting it does. */
  summary: string;
  params: P;
  /** Variables `start` reads from `ctx.env`. */
  env?: readonly string[];
  start(params: Static<P>, ctx: ActionContext): Promise<{ session: string; title: string }>;
};

/** The slice of a deployment's config an extension may check its own config against. */
export type DeploymentView = { providers: Record<string, { models?: Record<string, { images?: boolean }> }> };

/** Metadata describing one domain event type an extension emits onto the shared event bus. */
export type EventCatalogEntry = { type: string; description: string; fields?: readonly string[] };

/** Metadata describing one deterministic trigger action an app exposes to `@quack/schedules`. */
export type TriggerActionDescriptor = { name: string; description: string; params?: readonly string[] };

/** Context passed to an app's deterministic trigger action handler. */
export type TriggerActionContext = { trust: TrustLevel; event?: LoopEvent };

/** Outcome of invoking a deterministic trigger action. */
export type TriggerActionResult = { ok: boolean; status?: number; detail?: string; data?: Record<string, unknown> };

/** An extension's in-process half: it answers /apps/<name>/* with the path relative to its mount, and runs its background loops between start and stop. */
export type App = {
  handle(req: IncomingMessage, res: ServerResponse): Promise<unknown>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  /** Invokes a deterministic trigger action declared in `manifest.triggerActions`. */
  invokeAction?(name: string, params: Record<string, unknown>, ctx: TriggerActionContext): Promise<TriggerActionResult>;
  /** Set from the manifest when the distributor mounts the app. */
  pages?: PageRoute[];
};

/** A route a credential-free request may reach: the app's UI routes and its public ingress (a webhook that signs its own payload). `path` is relative to the mount. */
export type PageRoute = { method: string; path: string | RegExp };

/** Trust boundary correlating public vs private events/triggers with which MCPs/extensions a session may access (fail-closed default: `'private'`). */
export type TrustLevel = 'public' | 'private';

/** Monotonic trust clamp: `'public'` never escalates back to `'private'`. */
export const minTrust = (a?: TrustLevel, b?: TrustLevel): TrustLevel => (a === 'public' || b === 'public' ? 'public' : 'private');

/** Matches an event type against `*`, an exact event name, or a `prefix.*` wildcard. */
export const matchesEventPattern = (pattern: string, type: string): boolean =>
  pattern === '*' || pattern === type || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1)));

/** Domain event emitted by a mounted app (e.g. a GitHub webhook or approval decision) onto the shared distributor event stream. */
export type DomainEvent = { id: string; type: string; at?: number; session?: string; trust?: TrustLevel; data: Record<string, unknown> };

/** A session's `run.ended` as the lifecycle channel carries it. */
export type RunEnded = { seq: number; id: string; at: number; type: 'run.ended'; trust?: TrustLevel; data: { run: number; outcome: 'succeeded' | 'denied' | 'failed' | 'aborted'; failedSteps: ReadonlyArray<{ step: string; error: string }>; lastMessage?: string } };
// shortcut: only run.ended is typed; type the rest as the contract's CoreEvent when a listener reads one.
export type LoopEvent = RunEnded | { seq: number; id: string; at: number; type: string; trust?: TrustLevel; data: unknown };

/** What the distributor gives an app: its deployment entry, database file, the process environment (secrets are read from it by name), and in-process access to the rest: `fetch` calls the distributor's own routes and `peerFetch(name)` another mounted app, neither over a socket or with a credential. `distributorUrl` is only the base those URLs resolve against.
 * `subscribe` hears the session leg of the stream: core event types the manifest's `listen` names from every session, namespaced events (this extension's own when `listen` is absent) only from sessions that have this extension. The callback runs before the batch is acknowledged, so an app that records the event synchronously gets each at least once, keyed by its `id`. */
export type AppContext = {
  settings: unknown;
  dbPath: string;
  distributorUrl: string;
  fetch: typeof fetch;
  peerFetch(name: string): typeof fetch;
  deployment: DeploymentFile;
  env: NodeJS.ProcessEnv;
  subscribe(on: (session: string, event: LoopEvent) => void): () => void;
  emit?(event: DomainEvent): void;
  invokeAction?(action: string, params: Record<string, unknown>, ctx: TriggerActionContext): Promise<TriggerActionResult>;
  manifests?: readonly ExtensionManifest[];
};

/** What an extension package exports as `manifest`. `session` installs it for agents selecting `name` (every session if `deployment`); `env` is what it reads from the process. */
export type ExtensionManifest = {
  name: string;
  session?: (config: unknown, workflows: ContributedWorkflows, actions: Action<any>[]) => Extension[] | Promise<Extension[]>;
  env?: readonly string[] | ((config: unknown, workflows: ContributedWorkflows, actions: Action<any>[]) => readonly string[]);
  /** Where a reopened session reads this extension's config: `'pinned'` (default) keeps the session's snapshot; `'current'` follows its agent's current bundle. */
  configSource?: 'pinned' | 'current';
  /** Problems with an agent's config for this extension, given the deployment; empty when it is fine. */
  validate?: (config: unknown, deployment: DeploymentView) => string[];
  deployment?: boolean;
  /** Problems with `extensions.<name>.settings` of the deployment file, where name is this manifest's; the app checks the same settings at boot. Absent means it takes none. */
  settings?: (settings: unknown) => string[];
  /** Mounts the extension's app when the deployment file lists it under `extensions`. */
  app?: (ctx: AppContext) => App | Promise<App>;
  /** The routes of the app a credential-free request reaches; every other route needs a launch credential. */
  pages?: PageRoute[];
  /** Other apps this app calls through `peerFetch`; mounting refuses a deployment that lists it without them. */
  peers?: string[];
  /** Extensions this one cannot work without; an agent selecting it gets them too, loaded first. */
  requires?: string[];
  /** Extensions it uses when the agent also enables them (judge: results are checked); loaded before it, never added. */
  optional?: string[];
  workflows?: ContributedWorkflows;
  actions?: Action<any>[];
  /** The event types the app's `subscribe` receives; absent means this extension's own namespace only. */
  listen?: readonly string[];
  /** Whether agents selecting this extension get cross-session access and grants for every actionable app. */
  crossSession?: boolean;
  /** Trust tier of this extension's tools/MCPs: `'public'` may run in public-triggered sessions; `'private'` (default) is withheld from public sessions. */
  trust?: TrustLevel;
  /** Third-party keyed services whose secrets stay on the distributor while container sessions reach them via `/proxy/<name>`. */
  proxiedServices?: readonly ProxiedService[];
  evalAdapters?: EvalAdapter[];
  /** Push-notification labels for artifact kinds this extension owns, so the distributor names no extension. */
  artifactNotifications?: readonly ArtifactNotification[];
  /** Domain events this extension emits onto the shared event stream (surfaced by `@quack/schedules` catalog). */
  emits?: readonly EventCatalogEntry[];
  /** Deterministic server-side actions this extension's app exposes to event/time triggers. */
  triggerActions?: readonly TriggerActionDescriptor[];
};

/** Push-notification phrasing for one artifact kind when a run finishes with a sealed version. */
export type ArtifactNotification = {
  kind: string;
  label: string | ((artifact: { session: string; kind: string; version: number; summary?: string; content?: string }) => string);
};

/** A third-party keyed service whose secret stays on the distributor while a container session reaches it through `/proxy/<name>`. */
export type ProxiedService =
  | { name: string; urlEnv: string; defaultUrl?: string; secretEnv: string; header: string }
  | { name: string; urlEnv: string; defaultUrl?: string; secretEnv: string; userEnv: string; userPlaceholder: string; auth: 'basic' };

/** A replay's stand-in for an extension's service half: it serves the pinned world and captures deliveries. */
export type EvalService = { env: Record<string, string>; captured: unknown[]; close(): Promise<void> };

/** What a recorded session holds that an adapter may build evidence from. */
export type RecordedSession = {
  docs: Record<string, JsonObject>;
  artifacts: Record<string, SealedArtifact[]>;
  /** The person's messages, in order. */
  inputs?: string[];
  /** The step results of the workflow run that sealed the judged version, by step name. */
  results?: JsonObject;
  /** A file of the session's workspace by its workspace-relative path; undefined when the recording kept none there. */
  readFile?: (path: string) => Promise<string | undefined>;
};

/** How eval replays and scores one artifact kind; the extension that owns the kind contributes it, so eval names no extension. */
export type EvalAdapter = {
  kind: string;
  /** Stubs by the document kind they stand in for; a pinned document of that kind is served by one during replay. */
  services?: Record<string, (pin: JsonObject) => Promise<EvalService>>;
  /** Whether the final artifact blocks what it judged; undefined when it holds no verdict. */
  blocks?: (content: string) => boolean | undefined;
  /** The kind's rubric (a @quack/judge Rubric, untyped here so sdk stays below judge), its declaration, and the inputs rebuilt
   * from a recording; `inputs` throws when the recording lacks what it needs. */
  judge?: { rubric: unknown; declaration: unknown; inputs: (session: RecordedSession, content: string) => Promise<Record<string, string>> };
};

/** Synthesizes session definitions for every contributed workflow declaring `spec`. */
export function workflowBundles(manifests: readonly ExtensionManifest[]): WorkflowBundle[] {
  const out: WorkflowBundle[] = [];
  for (const m of manifests) {
    for (const [name, wf] of Object.entries(m.workflows ?? {})) {
      if (!wf.spec) continue;
      const { prompt = '', extensions = {}, retention, description, aliases } = wf.spec;
      const definition: Record<string, unknown> = {
        name,
        version: 1,
        status: 'promoted',
        prompt: 'prompt.md',
        extensions: { ...extensions, workflows: { ...extensions.workflows, workflow: name } },
        ...(retention && { retention }),
        ...(description && { description }),
        ...(aliases?.length && { aliases: [...aliases] }),
      };
      out.push({ name, prompt, definition, ...(description && { description }), ...(retention && { retention }), ...(aliases?.length && { aliases: [...aliases] }) });
    }
  }
  return out;
}

/** Resolves a contributed workflow bundle by canonical workflow id or legacy alias. */
export function resolveWorkflowBundle(bundles: readonly WorkflowBundle[], name: string): WorkflowBundle | undefined {
  return bundles.find((b) => b.name === name) ?? bundles.find((b) => b.aliases?.includes(name));
}

function inheritedParentFields(parent: Record<string, unknown>, inheritPrompt?: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (inheritPrompt && typeof parent.prompt === 'string') out.prompt = parent.prompt;
  if (typeof parent.model === 'string') out.model = parent.model;
  if (typeof parent.reasoningEffort === 'string') out.reasoningEffort = parent.reasoningEffort;
  if (parent.exec !== undefined) out.exec = parent.exec;
  if (parent.compaction !== undefined) out.compaction = parent.compaction;
  return out;
}

function buildProfileBundle(parent: Record<string, unknown>, profileName: string, spec: AgentProfileSpec, basePrompt: string): WorkflowBundle {
  const canonical = `${String(parent.name)}.${profileName}`;
  const inherited = inheritedParentFields(parent, spec.inheritPrompt);
  const meta = {
    ...(spec.retention && { retention: spec.retention }),
    ...(spec.description && { description: spec.description }),
    ...(spec.aliases?.length && { aliases: [...spec.aliases] }),
  };
  const definition: Record<string, unknown> = {
    name: canonical,
    version: typeof parent.version === 'number' ? parent.version : 1,
    status: parent.status === 'promoted' ? 'promoted' : 'draft',
    ...inherited,
    extensions: structuredClone(spec.extensions),
    ...meta,
  };
  return { name: canonical, prompt: inherited.prompt ? basePrompt : '', definition, ...meta };
}

/** Expands `profiles` declared inside an agent bundle into isolated synthesized bundles keyed as `<agent>.<profile>`. */
export function expandProfiles(def: Record<string, unknown>, basePrompt = ''): WorkflowBundle[] {
  if (typeof def.name !== 'string' || !def.profiles || typeof def.profiles !== 'object' || Array.isArray(def.profiles)) return [];
  return Object.entries(def.profiles as Record<string, unknown>)
    .filter((entry): entry is [string, AgentProfileSpec] => Boolean(entry[1]) && typeof entry[1] === 'object' && !Array.isArray(entry[1]))
    .map(([profileName, spec]) => buildProfileBundle(def, profileName, spec, basePrompt));
}
