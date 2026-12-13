import { appEndpoint, evalNowMs } from '@quack/sdk';
import { createSleeperClient } from './client.ts';
import { exaNews } from './lineup/news.ts';
import type { LineupDeps } from './lineup/workflow.ts';
import type { MarketFetch, NewsSearch, SleeperClient, SleeperPlayers } from './ports.ts';
import { fantasyCalcMarket } from './signals.ts';

type Env = Record<string, string | undefined>;

/** Captures the primed Sleeper app endpoint when present, deferring the error until a call needs it so offline pinned-facts evals can load. */
export function tryAppEndpoint() {
  try {
    return appEndpoint('sleeper');
  } catch {
    return undefined;
  }
}

/** A GET on the Sleeper app through the session's primed endpoint, captured when built or resolved lazily when called. */
export function appGet() {
  const primed = tryAppEndpoint();
  return async <T = unknown>(path: string): Promise<T> => {
    const { url, token } = primed ?? appEndpoint('sleeper');
    const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`sleeper service: ${path} returned ${res.status}`);
    return (await res.json()) as T;
  };
}

const clients = new Map<string, SleeperClient>();

/** One client per session process, whose players dump is the app's day-long copy: Sleeper asks for that fetch at most daily. */
export function sessionClient(env: Env = process.env): SleeperClient {
  const primed = tryAppEndpoint();
  const baseUrl = env.QUACK_SLEEPER_API_URL || undefined;
  const key = `${primed ? `${primed.url}\n${primed.token}` : ''}\n${baseUrl ?? ''}`;
  const get = appGet();
  if (!clients.has(key)) clients.set(key, createSleeperClient({ ...(baseUrl && { baseUrl }), now: () => evalNowMs(env), players: () => get<SleeperPlayers>('/players') }));
  return clients.get(key)!;
}

const news = new Map<string, NewsSearch>();

/** One Exa adapter per key, so its concurrency bound and run cache span every job in the process; absent without QUACK_EXA_API_KEY. */
export function sessionNews(env: Env = process.env): NewsSearch | undefined {
  const apiKey = env.QUACK_EXA_API_KEY;
  if (!apiKey) return undefined;
  const key = `${env.QUACK_EXA_URL ?? ''}\n${apiKey}`;
  if (!news.has(key)) news.set(key, exaNews({ apiKey, url: env.QUACK_EXA_URL }));
  return news.get(key);
}

const markets = new Map<string, MarketFetch>();

/** One FantasyCalc consensus value adapter per base URL; fails open to `{}` when unreachable. */
export function sessionMarket(env: Env = process.env): MarketFetch {
  const url = env.QUACK_FANTASYCALC_URL || '';
  if (!markets.has(url)) markets.set(url, fantasyCalcMarket({ ...(url && { url }), now: () => evalNowMs(env) }));
  return markets.get(url)!;
}

/** A job's wiring from the environment: the Sleeper API, consensus market values, and, when QUACK_EXA_API_KEY is set, news. */
export function depsFromEnv(env: Env = process.env): LineupDeps {
  // Without the Exa key the news checks are simply not scored, and the verdict says so.
  return { client: sessionClient(env), market: sessionMarket(env), news: sessionNews(env), now: () => evalNowMs(env), ...(env.QUACK_SLEEPER_FACTS_FILE && { pinnedFactsFile: env.QUACK_SLEEPER_FACTS_FILE }) };
}
