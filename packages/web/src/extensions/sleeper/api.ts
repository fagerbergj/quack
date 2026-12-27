import { createClient } from '../../api.ts';

const api = createClient('apps/sleeper');

// The page never holds the Sleeper service token: the distributor adds it (apps/sleeper/*).
export const sleeperLeague = () => api.get<{ league: string }>('').then((d) => d.league);
// The week is the service's current one; a past week is never re-run from the page.
export const runJob = (job: string) => api.post<{ sessionKey: string }>(`/jobs/${job}/runs`);
// The live week and upcoming runs are decoration over the sessions: without them the page falls back to the newest session's week and drops the times.
export type Run = { job: string; at: string };
export type Live = { week?: number; runs: Run[] };
export const upcoming = (): Promise<Live> => api.raw('/schedule').then((r) => (r.ok ? r.json() : { runs: [] }), () => ({ runs: [] }));
