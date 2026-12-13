import type { NewsItem, PlayerFact } from './lineup/facts.ts';

export type SleeperState = {
  season: string;
  week: number;
  season_type?: string;
  display_week?: number;
};

export type SleeperLeagueSettings = {
  type?: number;
  waiver_type?: number;
  waiver_budget?: number;
  waiver_day_of_week?: number;
  daily_waivers?: number;
  playoff_teams?: number;
  playoff_week_start?: number;
  trade_deadline?: number;
};

export type SleeperLeague = {
  league_id?: string;
  name?: string;
  season?: string;
  status?: string;
  previous_league_id?: string | null;
  draft_id?: string | null;
  total_rosters?: number;
  roster_positions?: string[];
  scoring_settings?: Record<string, number | undefined>;
  settings?: SleeperLeagueSettings;
};

export type SleeperUser = {
  user_id: string;
  display_name: string;
  username?: string;
  metadata?: { team_name?: string };
};

export type SleeperRosterSettings = {
  wins?: number;
  losses?: number;
  ties?: number;
  fpts?: number;
  fpts_decimal?: number;
  fpts_against?: number;
  fpts_against_decimal?: number;
  ppts?: number;
  ppts_decimal?: number;
  waiver_position?: number;
  waiver_budget_used?: number;
  [field: string]: number | undefined;
};

export type SleeperRoster = {
  roster_id: number;
  owner_id: string;
  players?: string[] | null;
  starters?: string[] | null;
  reserve?: string[] | null;
  taxi?: string[] | null;
  settings?: SleeperRosterSettings;
};

export type SleeperMatchup = {
  roster_id: number;
  matchup_id?: number | null;
  starters?: string[];
  players?: string[];
  points?: number;
  players_points?: Record<string, number>;
};

export type SleeperDraftPick = {
  round: number;
  pick_no: number;
  roster_id: number;
  player_id: string;
  metadata?: { first_name?: string; last_name?: string; position?: string };
};

export type SleeperBracketMatch = {
  p?: number;
  w?: number | null;
};

export type StatRow = Record<string, number | undefined>;
export type StatMap = Record<string, StatRow | undefined>;

export type SleeperGame = {
  game_id?: string;
  week: number;
  home: string;
  away: string;
  status?: string | null;
};

export type SleeperScoreMeta = {
  home_team?: string;
  away_team?: string;
  home_record?: string;
  away_record?: string;
  status?: string;
  spread?: Record<string, number | undefined>;
  moneyline?: Record<string, number | undefined>;
  stadium_details?: { type?: string };
  forecast_wind_speed?: number | string;
  forecast_temp_high?: number | string;
  forecast_description?: string;
};

export type SleeperScore = {
  game_id?: string;
  start_time?: number;
  metadata?: SleeperScoreMeta;
};

export type SleeperPlayer = {
  first_name?: string;
  last_name?: string;
  full_name?: string;
  position?: string;
  team?: string | null;
  status?: string | null;
  injury_status?: string | null;
  injury_body_part?: string | null;
  injury_notes?: string | null;
  depth_chart_order?: number | null;
  active?: boolean;
};

export type SleeperPlayers = Record<string, SleeperPlayer>;

export type SleeperTrending = {
  player_id: string;
  count: number;
};

export type SleeperResearch = Record<string, { owned?: number }>;

export type SleeperTransaction = {
  transaction_id?: string;
  type?: string;
  status?: string;
  roster_ids?: number[];
  adds?: Record<string, unknown> | null;
  drops?: Record<string, unknown> | null;
  settings?: { waiver_bid?: number } | null;
};

export type SnapshotPlayer = {
  name: string;
  team?: string | null;
  position?: string | null;
  injury?: string | null;
  depth?: number | null;
};

export type LeagueSnap = {
  data: {
    state: SleeperState;
    league: SleeperLeague;
    users: SleeperUser[];
    rosters: SleeperRoster[];
  };
};

export type StoredSnapshot = {
  date?: string;
  takenAt?: string;
  data: {
    state?: SleeperState;
    league?: SleeperLeague;
    users?: SleeperUser[];
    rosters?: SleeperRoster[];
    matchups?: SleeperMatchup[];
    players: Record<string, SnapshotPlayer>;
  };
};

/** Read-only Sleeper data the jobs depend on; the HTTP adapter is `createSleeperClient`. */
export type SleeperClient = {
  state(): Promise<SleeperState>;
  league(id: string): Promise<SleeperLeague>;
  users(id: string): Promise<SleeperUser[]>;
  rosters(id: string): Promise<SleeperRoster[]>;
  matchups(id: string, week: number): Promise<SleeperMatchup[]>;
  draftPicks(id: string): Promise<SleeperDraftPick[]>;
  winnersBracket(id: string): Promise<SleeperBracketMatch[]>;
  seasonStats(season: string): Promise<StatMap>;
  projections(season: string, week: number): Promise<StatMap>;
  schedule(season: string): Promise<SleeperGame[]>;
  scores(season: string, week: number): Promise<SleeperScore[]>;
  players(): Promise<SleeperPlayers>;
  trending(type: 'add' | 'drop', hours: number, limit: number): Promise<SleeperTrending[]>;
  stats(season: string, week: number): Promise<StatMap>;
  research(season: string, week: number): Promise<SleeperResearch>;
  transactions?(id: string, week: number): Promise<SleeperTransaction[]>;
};

export type MarketOpts = { isDynasty: boolean; numQbs: number; numTeams: number; ppr: number };
/** Independent consensus ROS value (FantasyCalc), keyed by Sleeper player id. */
export type MarketValue = { value: number; overallRank: number; positionRank: number; trend30Day: number };
export type MarketMap = Record<string, MarketValue>;
export type MarketFetch = (opts: MarketOpts) => Promise<MarketMap>;

/** The slice of a player a news search needs. */
export type Searchable = Pick<PlayerFact, 'name' | 'team' | 'pos'>;

/** Whether a report is about the player rather than naming him in news about someone else; undefined when it cannot tell. */
export type SubjectCheck = (p: Searchable, n: NewsItem) => Promise<boolean | undefined>;

/** Dated news for one player up to `at`, kept only when it is about him (`about` decides past the title); the Exa adapter is `exaNews`. A failed search yields none. */
export type NewsSearch = (p: Searchable, at: number, about?: SubjectCheck) => Promise<NewsItem[]>;
