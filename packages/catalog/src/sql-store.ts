import { compileWhere, ftsText, type Ast, type Param, type QueryDialect, type Table } from './compile.ts';
import { keyset } from './keyset.ts';
import type {
  ActionWrite, ArtifactRow, AskRow, EventWrite, ListOptions, ListPage, Principal, RunOutcome, SessionCatalogStore,
  SessionDeliverable, SessionLabel, SessionLabelSuggestion, SessionMetadataPatch, SessionRow, SessionState, Write,
} from './port.ts';

type Row = Record<string, unknown>;
export type Sql = { all(sql: string, params?: Param[]): Promise<Row[]>; run(sql: string, params?: Param[]): Promise<void> };

/** One database behind the catalog: the only part that differs between SQLite and PostgreSQL. */
export type Driver = QueryDialect & {
  /** One transaction that holds the session's write lock for its whole length. */
  tx<T>(key: string, fn: (sql: Sql) => Promise<T>): Promise<T>;
  read<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
  migrate(): Promise<void>;
  close(): Promise<void>;
};

const SESSION_COLS = 's.key, s.incarnation, s.agent, s.title, s.default_title, s.custom_title, s.state, s.created_at, s.last_activity, s.currency, cast(s.cost_micros as text) as cost_text, '
  + 's.tokens_input, s.tokens_output, s.tokens_cache_read, s.tokens_cache_write, s.pending_asks, s.checking_asks, s.oldest_ask_at, s.last_outcome, s.last_ended_at, s.failed_steps, s.last_message, s.watermark, '
  + 's.group_name, s.pinned, s.snoozed_until, s.ticket_ref, s.ticket_url, s.expected_deliverables, s.labels, s.label_suggestions, s.dismissed_labels';
const ASK_COLS = 'a.session, a.id, a.type, a.state, a.created_at, a.resolved_at, a.resolution, a.tool, a.args, a.prompt';
const ARTIFACT_COLS = 'r.session, r.kind, r.version, r.hash, r.content, r.sealed_at, r.summary, r.deliveries';

const num = (v: unknown) => Number(v);
// The ask states an answer may still land in.
const OPEN = ['pending', 'checking'];
const opt = (v: unknown) => (v === null || v === undefined ? undefined : v);
const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : undefined);

function sessionRow(r: Row): SessionRow {
  const deliverables = json(r.expected_deliverables) as SessionDeliverable[] | undefined;
  const labels = json(r.labels) as SessionLabel[] | undefined;
  const labelSuggestions = json(r.label_suggestions) as SessionLabelSuggestion[] | undefined;
  const dismissedLabels = json(r.dismissed_labels) as string[] | undefined;
  return {
    key: String(r.key), agent: String(r.agent), ...(opt(r.title) !== undefined && { title: String(r.title) }), state: r.state as SessionState,
    createdAt: num(r.created_at), lastActivity: num(r.last_activity), cost: { currencyCode: String(r.currency), amountMicros: BigInt(String(r.cost_text)) },
    tokens: { input: num(r.tokens_input), output: num(r.tokens_output), cacheRead: num(r.tokens_cache_read), cacheWrite: num(r.tokens_cache_write) },
    pendingAsks: num(r.pending_asks), checkingAsks: num(r.checking_asks), ...(opt(r.oldest_ask_at) !== undefined && { oldestAskAt: num(r.oldest_ask_at) }),
    ...(opt(r.last_outcome) !== undefined && { lastRun: { outcome: r.last_outcome as RunOutcome, endedAt: num(r.last_ended_at), failedSteps: json(r.failed_steps) ?? [] } }),
    ...(opt(r.last_message) !== undefined && { lastMessage: String(r.last_message) }),
    ...(opt(r.group_name) !== undefined && { group: String(r.group_name) }),
    pinned: num(r.pinned) !== 0,
    ...(opt(r.snoozed_until) !== undefined && { snoozedUntil: num(r.snoozed_until) }),
    ...(opt(r.ticket_ref) !== undefined && { ticket: { ref: String(r.ticket_ref), ...(opt(r.ticket_url) !== undefined && { url: String(r.ticket_url) }) } }),
    ...(deliverables?.length && { expectedDeliverables: deliverables }),
    ...(labels?.length && { labels }),
    ...(labelSuggestions?.length && { labelSuggestions }),
    ...(dismissedLabels?.length && { dismissedLabels }),
  };
}

const jsonArrayParam = (arr: unknown[] | null): string | null => (arr && arr.length > 0 ? JSON.stringify(arr) : null);

function metadataUpdateClause(c: SessionMetadataPatch): { sets: string[]; params: Param[] } {
  const sets: string[] = [];
  const params: Param[] = [];
  if (c.group !== undefined) { sets.push('group_name = ?'); params.push(c.group); }
  if (c.pinned !== undefined) { sets.push('pinned = ?'); params.push(c.pinned ? 1 : 0); }
  if (c.snoozedUntil !== undefined) { sets.push('snoozed_until = ?'); params.push(c.snoozedUntil); }
  if (c.ticket !== undefined) {
    sets.push('ticket_ref = ?', 'ticket_url = ?');
    params.push(c.ticket ? c.ticket.ref : null, c.ticket?.url ?? null);
  }
  if (c.expectedDeliverables !== undefined) { sets.push('expected_deliverables = ?'); params.push(jsonArrayParam(c.expectedDeliverables)); }
  if (c.labels !== undefined) { sets.push('labels = ?'); params.push(jsonArrayParam(c.labels)); }
  if (c.labelSuggestions !== undefined) { sets.push('label_suggestions = ?'); params.push(jsonArrayParam(c.labelSuggestions)); }
  if (c.dismissedLabels !== undefined) { sets.push('dismissed_labels = ?'); params.push(jsonArrayParam(c.dismissedLabels)); }
  return { sets, params };
}

function askRow(r: Row): AskRow {
  return {
    session: String(r.session), id: String(r.id), type: r.type as AskRow['type'], state: r.state as AskRow['state'], createdAt: num(r.created_at),
    ...(opt(r.resolved_at) !== undefined && { resolvedAt: num(r.resolved_at) }), ...(opt(r.resolution) !== undefined && { resolution: json(r.resolution) }),
    ...(opt(r.tool) !== undefined && { toolCall: { tool: String(r.tool), args: json(r.args) ?? null } }), ...(opt(r.prompt) !== undefined && { prompt: json(r.prompt) }),
  };
}

// The one place a stored artifact becomes the port's row.
function artifactRow(r: Row): ArtifactRow {
  const deliveries = json(r.deliveries) as ArtifactRow['deliveries'];
  return {
    session: String(r.session), kind: String(r.kind), version: num(r.version), hash: String(r.hash), content: String(r.content), sealedAt: num(r.sealed_at),
    ...(opt(r.summary) !== undefined && { summary: String(r.summary) }), ...(deliveries?.length && { deliveries }),
  };
}

// The lifecycle table: target state, or what the move is when it does not apply.
function nextState(from: SessionState, to: SessionState): SessionState | 'noop' | 'refused' {
  if (from === to) return 'noop';
  // idle is a run ending or a process coming up without one; only invocation or unarchive leaves archived.
  if (to === 'idle' || to === 'stopped') return from === 'archived' ? 'refused' : to;
  if (to === 'archived') return from === 'running' ? 'refused' : 'archived';
  return 'running';
}

/** The catalog store over one SQL driver: every write is one transaction holding the session's lock. */
export function sqlStore(driver: Driver, opts: { currency: string }): SessionCatalogStore {
  const load = async (sql: Sql, key: string) => (await sql.all(`select ${SESSION_COLS} from catalog_sessions s where s.key = ?`, [key]))[0];
  const loadAsk = async (sql: Sql, key: string, id: string) => (await sql.all(`select ${ASK_COLS} from catalog_asks a where a.session = ? and a.id = ?`, [key, id]))[0];
  const loadArtifact = async (sql: Sql, key: string, kind: string, version: number) =>
    (await sql.all(`select ${ARTIFACT_COLS} from catalog_artifacts r where r.session = ? and r.kind = ? and r.version = ?`, [key, kind, version]))[0];

  /** Applies an event above the watermark and moves the watermark to it, unless `holds` says the write was refused. */
  function onEvent<T>(key: string, w: EventWrite, skip: T, apply: (sql: Sql, row: Row) => Promise<T>, holds: (out: T) => boolean = () => false): Promise<T> {
    return driver.tx(key, async (sql) => {
      const row = await load(sql, key);
      if (!row || w.seq <= num(row.watermark)) return skip;
      const out = await apply(sql, row);
      if (!holds(out)) await sql.run('update catalog_sessions set watermark = ? where key = ?', [w.seq, key]);
      return out;
    });
  }

  /** Applies an action once per id; a missing (absent or tombstoned) session refuses it. */
  function onAction<T>(key: string, w: ActionWrite, refused: T, apply: (sql: Sql, row: Row, repeat: boolean) => Promise<T>): Promise<T> {
    return driver.tx(key, async (sql) => {
      const row = await load(sql, key);
      if (!row) return refused;
      const repeat = (await sql.all('select 1 as x from catalog_actions where session = ? and id = ?', [key, w.id])).length > 0;
      const out = await apply(sql, row, repeat);
      if (!repeat) await sql.run('insert into catalog_actions (session, id) values (?, ?)', [key, w.id]);
      return out;
    });
  }

  const onWrite = <T>(key: string, w: Write, skip: T, apply: (sql: Sql, row: Row, repeat: boolean) => Promise<T>) =>
    w.kind === 'event' ? onEvent(key, w, skip, (sql, row) => apply(sql, row, false)) : onAction(key, w, skip, apply);

  const setState = (sql: Sql, key: string, state: SessionState) => sql.run('update catalog_sessions set state = ? where key = ?', [state, key]);
  const refreshText = (sql: Sql, key: string) => sql.all('select title, last_message from catalog_sessions where key = ?', [key])
    .then(([r]) => sql.run('update catalog_sessions set fts_text = ? where key = ?', [ftsText(opt(r!.title) as string, key, opt(r!.last_message) as string), key]));
  const recount = (sql: Sql, key: string) => sql.all(
    `select count(case when state = 'pending' then 1 end) as p, count(case when state = 'checking' then 1 end) as c,
       min(case when state = 'pending' then created_at end) as o from catalog_asks where session = ?`, [key],
  ).then(([r]) => sql.run(
    'update catalog_sessions set pending_asks = ?, checking_asks = ?, oldest_ask_at = ? where key = ?',
    [Number(r?.p ?? 0), Number(r?.c ?? 0), r?.o != null ? Number(r.o) : null, key],
  ));

  async function move(sql: Sql, row: Row, to: SessionState, repeat: boolean, rule = nextState) {
    const from = row.state as SessionState;
    const next = repeat ? 'noop' : rule(from, to);
    if (next === 'noop' || next === 'refused') return { applied: false, state: from };
    await setState(sql, String(row.key), next);
    return { applied: true, state: next };
  }

  async function removeRows(sql: Sql, key: string) {
    for (const table of ['catalog_asks', 'catalog_artifacts', 'catalog_actions', 'catalog_deliveries', 'catalog_session_labels']) await sql.run(`delete from ${table} where session = ?`, [key]);
    await sql.run('delete from catalog_sessions where key = ?', [key]);
  }

  async function syncSessionLabels(sql: Sql, key: string, labels: SessionLabel[] | null) {
    await sql.run('delete from catalog_session_labels where session = ?', [key]);
    const unique = new Set((labels ?? []).map((l) => l.path));
    for (const path of unique) await sql.run('insert into catalog_session_labels (session, path) values (?, ?)', [key, path]);
  }

  async function list<T>(table: Table, alias: string, cols: string, options: ListOptions<string, { field: string; direction: 'newest' | 'oldest' }>, map: (r: Row) => T): Promise<ListPage<T>> {
    const ks = keyset(table, alias, options.where, options.orderBy);
    const where = compileWhere(driver, table, alias, options.where as Ast);
    const after = ks.after(options.cursor);
    const rows = await driver.read((sql) => sql.all(
      `select ${cols}, ${ks.select} from catalog_${table} ${alias} where ${where.sql} and ${after.sql} order by ${ks.orderBy} limit ?`,
      [...where.params, ...after.params, options.pageSize + 1]));
    const page = rows.slice(0, options.pageSize);
    return { rows: page.map(map), ...(rows.length > options.pageSize && { cursor: ks.next(page.at(-1)!) }) };
  }

  return {
    migrate: () => driver.migrate(),
    close: () => driver.close(),

    createSession(w, { key, agent, createdAt }) {
      return driver.tx(key, async (sql) => {
        const row = await load(sql, key);
        const [tomb] = await sql.all('select incarnation from catalog_tombstones where session = ?', [key]);
        if (tomb?.incarnation === w.id || (row && (w.seq <= num(row.watermark) || row.incarnation === w.id))) {
          if (row && w.seq > num(row.watermark)) await sql.run('update catalog_sessions set agent = ?, created_at = ?, watermark = ? where key = ?', [agent, createdAt, w.seq, key]);
          return;
        }
        // Another incarnation's create: a reused key starts fresh.
        await removeRows(sql, key);
        await sql.run('delete from catalog_tombstones where session = ?', [key]);
        await sql.run(
          `insert into catalog_sessions (key, incarnation, agent, state, created_at, last_activity, currency, cost_micros, tokens_input, tokens_output, tokens_cache_read,
             tokens_cache_write, pending_asks, watermark, fts_text, pinned) values (?, ?, ?, 'idle', ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, ?, ?)`,
          [key, w.id, agent, createdAt, createdAt, opts.currency, w.seq, ftsText(key), key.startsWith('home:') ? 1 : 0]);
      });
    },

    async watermark(key) {
      const [row] = await driver.read((sql) => sql.all('select watermark from catalog_sessions where key = ?', [key]));
      return row ? num(row.watermark) : undefined;
    },

    transitionSession(w: Write, { key, to }: { key: string; to: SessionState }) {
      return onWrite(key, w, { applied: false } as { applied: boolean; state?: SessionState }, async (sql, row, repeat) => {
        // A run going (started or resumed) is newer than the last one's end, and wakes any active snooze.
        if (to === 'running') await sql.run('update catalog_sessions set last_outcome = null, last_ended_at = null, failed_steps = null, snoozed_until = null where key = ?', [key]);
        return move(sql, row, to, repeat);
      });
    },

    setTitle(w, { key, title }) {
      return onWrite(key, w, undefined, async (sql, row, repeat) => {
        if (repeat) return;
        const [def, custom] = w.kind === 'event' ? [title, opt(row.custom_title) ?? null] : [opt(row.default_title) ?? null, title];
        await sql.run('update catalog_sessions set default_title = ?, custom_title = ?, title = ? where key = ?', [def as string | null, custom as string | null, (custom ?? def) as string | null, key]);
        await refreshText(sql, key);
      });
    },

    updateMetadata(w, change) {
      return onAction<{ applied: boolean }>(change.key, w, { applied: false }, async (sql, _row, repeat) => {
        if (repeat) return { applied: false };
        const { sets, params } = metadataUpdateClause(change);
        if (!sets.length) return { applied: false };
        await sql.run(`update catalog_sessions set ${sets.join(', ')} where key = ?`, [...params, change.key]);
        if (change.labels !== undefined) await syncSessionLabels(sql, change.key, change.labels);
        return { applied: true };
      });
    },

    archiveSession(w, { key }) {
      return onAction<{ applied: boolean; state?: SessionState }>(key, w, { applied: false }, (sql, row, repeat) => move(sql, row, 'archived', repeat));
    },

    unarchiveSession(w, { key }) {
      return onAction<{ applied: boolean; state?: SessionState }>(key, w, { applied: false }, (sql, row, repeat) => move(sql, row, 'stopped', repeat, (from) => (from === 'archived' ? 'stopped' : 'noop')));
    },

    recordRunOutcome(w, o) {
      return onEvent(o.key, w, undefined, async (sql, row) => {
        const wake = o.outcome === 'failed' ? ', snoozed_until = null' : '';
        await sql.run(`update catalog_sessions set last_outcome = ?, last_ended_at = ?, failed_steps = ?, last_activity = ?, last_message = ?${wake} where key = ?`,
          [o.outcome, o.endedAt, JSON.stringify(o.failedSteps), o.endedAt, (o.lastMessage ?? opt(row.last_message) ?? null) as string | null, o.key]);
        await refreshText(sql, o.key);
      });
    },

    recordTurn(w, { key, at }) {
      return onEvent(key, w, undefined, (sql) => sql.run('update catalog_sessions set last_activity = ? where key = ?', [at, key]));
    },

    recordSpend(w, { key, cost, tokens }) {
      type Out = { applied: boolean; refused?: 'currency' | 'regressed' };
      return onEvent<Out>(key, w, { applied: false }, async (sql, row) => {
        if (cost.currencyCode !== row.currency) return { applied: false, refused: 'currency' };
        if (cost.amountMicros < BigInt(String(row.cost_text))) return { applied: false, refused: 'regressed' };
        await sql.run('update catalog_sessions set cost_micros = ?, tokens_input = ?, tokens_output = ?, tokens_cache_read = ?, tokens_cache_write = ? where key = ?',
          [cost.amountMicros, tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, key]);
        return { applied: true };
      }, (out) => out.refused !== undefined);
    },

    deleteSession(w, { key }) {
      return driver.tx(key, async (sql) => {
        const row = await load(sql, key);
        if (!row) return false;
        await removeRows(sql, key);
        await sql.run('insert into catalog_tombstones (session, incarnation) values (?, ?) on conflict (session) do update set incarnation = excluded.incarnation', [key, String(row.incarnation)]);
        return true;
      });
    },

    resetSession({ key }) {
      return driver.tx(key, async (sql) => {
        await removeRows(sql, key);
        await sql.run('delete from catalog_tombstones where session = ?', [key]);
      });
    },

    async getSession(key) {
      const row = await driver.read((sql) => load(sql, key));
      return row && sessionRow(row);
    },

    listSessions: (options) => list('sessions', 's', SESSION_COLS, options, sessionRow),

    openAsk(w, ask) {
      return onEvent(ask.key, w, undefined, async (sql, row) => {
        const old = await loadAsk(sql, ask.key, ask.id);
        if (old && !OPEN.includes(String(old.state))) return;
        const values = [ask.type, ask.createdAt, ask.toolCall?.tool ?? null, ask.toolCall ? JSON.stringify(ask.toolCall.args) : null, ask.prompt ? JSON.stringify(ask.prompt) : null, ftsText(ask.prompt?.question, ask.toolCall?.tool)];
        await sql.run(`insert into catalog_asks (session, id, state, type, created_at, tool, args, prompt, fts_text) values (?, ?, 'pending', ?, ?, ?, ?, ?, ?)
          on conflict (session, id) do update set type = excluded.type, created_at = excluded.created_at, tool = excluded.tool, args = excluded.args, prompt = excluded.prompt, fts_text = excluded.fts_text`,
        [ask.key, ask.id, ...values]);
        await recount(sql, ask.key);
        // Waiting on a person is running, and wakes any active snooze.
        if (row.state !== 'running') await sql.run("update catalog_sessions set state = 'running', snoozed_until = null where key = ?", [ask.key]);
        else if (opt(row.snoozed_until) !== undefined) await sql.run('update catalog_sessions set snoozed_until = null where key = ?', [ask.key]);
      });
    },

    resolveAsk(w, c) {
      return onWrite(c.key, w, { applied: false } as { applied: boolean; ask?: AskRow }, async (sql, _row, repeat) => {
        const ask = await loadAsk(sql, c.key, c.id);
        if (!ask || repeat || !OPEN.includes(String(ask.state))) return { applied: false, ...(ask && { ask: askRow(ask) }) };
        const resolution: { by: Principal; choice: string; text?: string; reason?: string } = { by: c.by, choice: c.choice, ...(c.text !== undefined && { text: c.text }), ...(c.reason !== undefined && { reason: c.reason }) };
        await sql.run("update catalog_asks set state = 'resolved', resolved_at = ?, resolution = ? where session = ? and id = ?", [c.resolvedAt, JSON.stringify(resolution), c.key, c.id]);
        await recount(sql, c.key);
        return { applied: true, ask: askRow((await loadAsk(sql, c.key, c.id))!) };
      });
    },

    cancelAsk(w, { key, id }) {
      return onEvent(key, w, undefined, async (sql) => {
        await sql.run("update catalog_asks set state = 'cancelled' where session = ? and id = ? and state in ('pending', 'checking')", [key, id]);
        await recount(sql, key);
      });
    },

    holdAsk(w, { key, id, held }) {
      return onEvent(key, w, undefined, async (sql) => {
        await sql.run('update catalog_asks set state = ? where session = ? and id = ? and state = ?', [held ? 'checking' : 'pending', key, id, held ? 'pending' : 'checking']);
        await recount(sql, key);
      });
    },

    async getAsk(key, id) {
      const row = await driver.read((sql) => loadAsk(sql, key, id));
      return row && askRow(row);
    },

    listAsks: (options) => list('asks', 'a', ASK_COLS, options, askRow),

    sealArtifact(w, a) {
      return onEvent(a.key, w, undefined, async (sql) => {
        await sql.run(`insert into catalog_artifacts (session, kind, version, hash, content, sealed_at, summary, deliveries, fts_text) values (?, ?, ?, ?, ?, ?, ?, '[]', ?)
          on conflict (session, kind, version) do update set hash = excluded.hash, content = excluded.content, sealed_at = excluded.sealed_at, summary = excluded.summary, fts_text = excluded.fts_text`,
        [a.key, a.kind, a.version, a.hash, a.content, a.sealedAt, a.summary ?? null, ftsText(a.summary)]);
      });
    },

    advanceWatermark(w, { key }) {
      return onEvent(key, w, undefined, async () => {});
    },

    recordArtifactDelivery(w, d) {
      return onEvent(d.key, w, undefined, async (sql, row) => {
        const old = await loadArtifact(sql, d.key, d.kind, d.version);
        if (!old) return;
        // Once per event id, whatever its seq: a superseding revision of the same delivery never appends again.
        const seen = await sql.all('select 1 as x from catalog_deliveries where session = ? and event_id = ?', [d.key, w.id]);
        if (seen.length) return;
        await sql.run('insert into catalog_deliveries (session, event_id) values (?, ?)', [d.key, w.id]);
        const deliveries = [...((json(old.deliveries) as unknown[]) ?? []), { where: d.where, link: d.link, at: d.at }];
        await sql.run('update catalog_artifacts set deliveries = ? where session = ? and kind = ? and version = ?', [JSON.stringify(deliveries), d.key, d.kind, d.version]);
        const expected = json(row.expected_deliverables) as SessionDeliverable[] | undefined;
        const canStamp = (item: SessionDeliverable) =>
          item.kind === d.kind && item.deliveredAt === undefined && (item.status === undefined || item.status === 'open');
        if (expected?.some(canStamp)) {
          const stamped = expected.map((item) => (canStamp(item)
            ? { ...item, status: 'delivered' as const, ...(item.url === undefined && d.link && { url: d.link }), deliveredAt: d.at }
            : item));
          await sql.run('update catalog_sessions set expected_deliverables = ? where key = ?', [JSON.stringify(stamped), d.key]);
        }
      });
    },

    async getArtifact(key, kind, version) {
      const row = await driver.read((sql) => (version === undefined
        ? sql.all(`select ${ARTIFACT_COLS} from catalog_artifacts r where r.session = ? and r.kind = ? order by r.version desc limit 1`, [key, kind]).then((rows) => rows[0])
        : loadArtifact(sql, key, kind, version)));
      return row && artifactRow(row);
    },

    listArtifacts: (options) => list('artifacts', 'r', ARTIFACT_COLS, options, artifactRow),
  } as SessionCatalogStore;
}

/** The schema both adapters create, with each dialect's column types substituted. */
export function tablesDdl(types: { text: string; int: string }): string {
  const { text: t, int: i } = types;
  return `
    create table catalog_sessions (
      key ${t} primary key, incarnation ${t} not null, agent ${t} not null, title ${t}, default_title ${t}, custom_title ${t}, state ${t} not null,
      created_at ${i} not null, last_activity ${i} not null, currency ${t} not null, cost_micros ${i} not null, tokens_input ${i} not null, tokens_output ${i} not null,
      tokens_cache_read ${i} not null, tokens_cache_write ${i} not null, pending_asks ${i} not null, oldest_ask_at ${i}, last_outcome ${t}, last_ended_at ${i},
      failed_steps ${t}, last_message ${t}, watermark ${i} not null, fts_text ${t} not null
    );
    create index catalog_sessions_activity on catalog_sessions (last_activity desc, key);
    create index catalog_sessions_created on catalog_sessions (created_at desc, key);
    create table catalog_asks (
      session ${t} not null, id ${t} not null, type ${t} not null, state ${t} not null, created_at ${i} not null, resolved_at ${i}, resolution ${t},
      tool ${t}, args ${t}, prompt ${t}, fts_text ${t} not null, primary key (session, id)
    );
    create index catalog_asks_state on catalog_asks (state, created_at, session, id);
    create table catalog_artifacts (
      session ${t} not null, kind ${t} not null, version ${i} not null, hash ${t} not null, content ${t} not null, sealed_at ${i} not null, summary ${t},
      deliveries ${t} not null, fts_text ${t} not null, primary key (session, kind, version)
    );
    create index catalog_artifacts_sealed on catalog_artifacts (sealed_at desc, session, kind, version);
    create table catalog_deliveries (session ${t} not null, event_id ${t} not null, primary key (session, event_id));
    create table catalog_actions (session ${t} not null, id ${t} not null, primary key (session, id));
    create table catalog_tombstones (session ${t} primary key, incarnation ${t} not null)`;
}

export const FTS_TABLES = ['sessions', 'asks', 'artifacts'] as const;

/** Migration 2: the count of asks whose answer is being checked. */
export const CHECKING_ASKS = (int: string) => `alter table catalog_sessions add column checking_asks ${int} not null default 0`;

/** Migration 3: composite indexes for filtered session lists by state or agent. */
export const SESSION_FILTER_INDEXES = `
  create index if not exists catalog_sessions_state_activity on catalog_sessions (state, last_activity desc, key);
  create index if not exists catalog_sessions_agent_activity on catalog_sessions (agent, last_activity desc, key)
`;

/** Migration 4: thread organization metadata, ticket linkage, snooze, and goal-driven deliverables. */
export function sessionMetadataDdl(types: { text: string; int: string }): string {
  const { text: t, int: i } = types;
  return `
    alter table catalog_sessions add column group_name ${t};
    alter table catalog_sessions add column pinned ${i} not null default 0;
    alter table catalog_sessions add column snoozed_until ${i};
    alter table catalog_sessions add column ticket_ref ${t};
    alter table catalog_sessions add column ticket_url ${t};
    alter table catalog_sessions add column expected_deliverables ${t};
    create index if not exists catalog_sessions_pinned_group on catalog_sessions (pinned, group_name);
    create index if not exists catalog_sessions_ticket_ref on catalog_sessions (ticket_ref)
  `;
}

/** Migration 5: multi-label paths, label suggestions, dismissed labels, and label hierarchy query index. */
export function sessionLabelsDdl(types: { text: string; int: string }): string {
  const { text: t } = types;
  return `
    alter table catalog_sessions add column labels ${t};
    alter table catalog_sessions add column label_suggestions ${t};
    alter table catalog_sessions add column dismissed_labels ${t};
    create table if not exists catalog_session_labels (
      session ${t} not null,
      path ${t} not null,
      primary key (session, path)
    );
    create index if not exists catalog_session_labels_path on catalog_session_labels (path, session)
  `;
}
