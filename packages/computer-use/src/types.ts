export type ComputerDriverKind = 'browser' | 'android';

export type ComputerViewportPreset = 'desktop' | 'mobile';
export type ComputerColorScheme = 'light' | 'dark';
export type ComputerImageFormat = 'jpeg' | 'png';
export type ComputerMouseButton = 'left' | 'right' | 'middle';

export type ComputerAction =
  | { type: 'click'; x: number; y: number; button?: ComputerMouseButton }
  | { type: 'double_click'; x: number; y: number }
  | { type: 'right_click'; x: number; y: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'pointer_down'; x: number; y: number; button?: ComputerMouseButton }
  | { type: 'pointer_up'; x?: number; y?: number; button?: ComputerMouseButton }
  | { type: 'drag'; fromX: number; fromY: number; toX: number; toY: number; steps?: number; durationMs?: number }
  | { type: 'hold'; x: number; y: number; durationMs: number }
  | { type: 'scroll'; x?: number; y?: number; deltaX?: number; deltaY?: number }
  | { type: 'type'; text: string; delayMs?: number }
  | { type: 'press'; key: string }
  | { type: 'key_hold'; key: string; durationMs: number }
  | { type: 'wait'; ms: number }
  | { type: 'navigate'; url: string }
  | { type: 'reload' };

export type ComputerSessionErrorCounts = {
  console?: number;
  page?: number;
  network?: number;
};

export type ComputerSessionSummary = {
  id: string;
  driver?: ComputerDriverKind;
  device?: string;
  apiLevel?: number;
  url: string;
  title?: string;
  width: number;
  height: number;
  viewport?: { width: number; height: number };
  preset?: ComputerViewportPreset;
  colorScheme?: ComputerColorScheme;
  hasTouch?: boolean;
  createdAt?: string;
  lastActivityAt?: string;
  lastActiveAt?: string;
  actionCount?: number;
  errorCount?: number;
  errorCounts?: ComputerSessionErrorCounts;
};

export type ComputerScreenshot = {
  mimeType: string;
  base64: string;
  width?: number;
  height?: number;
};

export type ComputerBinaryScreenshot = {
  buffer: Buffer;
  mimeType: string;
};

export type DomHintElement = {
  tag: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  id?: string;
  testId?: string;
  selector?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  centerX?: number;
  centerY?: number;
  isCanvas?: boolean;
  disabled?: boolean;
};

export type ComputerConsoleEntry = {
  type: string;
  text: string;
  timestamp?: string;
  location?: string;
};

export type ComputerPageError = {
  message: string;
  stack?: string;
  timestamp?: string;
};

export type ComputerNetworkError = {
  url: string;
  method?: string;
  status?: number;
  failureText?: string;
  resourceType?: string;
  timestamp?: string;
};

export type ComputerActionLogEntry = {
  at?: string;
  action: ComputerAction | Record<string, unknown>;
  durationMs?: number;
  error?: string;
};

export type ComputerRecentErrors = {
  consoleErrors: ComputerConsoleEntry[];
  pageErrors: ComputerPageError[];
  networkErrors: ComputerNetworkError[];
};

export type ComputerDeviceStatus = {
  name: string;
  target?: string;
  connected: boolean;
  booted: boolean;
  apiLevel?: number;
  width?: number;
  height?: number;
  model?: string;
  error?: string;
};

export type ComputerHealth = {
  ok: boolean;
  driver: string;
  activeSessions: number;
  maxSessions: number;
  devices?: ComputerDeviceStatus[];
};

export type ComputerSessionsResponse = {
  sessions: ComputerSessionSummary[];
  maxSessions: number;
};

export type ComputerOpenInput = {
  id?: string;
  driver?: ComputerDriverKind;
  device?: string;
  url: string;
  package?: string;
  activity?: string;
  apkUrl?: string;
  apkPath?: string;
  clearData?: boolean;
  preset?: ComputerViewportPreset;
  width?: number;
  height?: number;
  colorScheme?: ComputerColorScheme;
  hasTouch?: boolean;
  grid?: boolean;
  gridStep?: number;
  waitMs?: number;
  format?: ComputerImageFormat;
};

export type ComputerOpenResult = {
  session: ComputerSessionSummary;
  screenshot: ComputerScreenshot;
  domHints: DomHintElement[];
  recentErrors: ComputerRecentErrors;
};

export type ComputerActionInput = {
  actions: ComputerAction[];
  waitAfterMs?: number;
  grid?: boolean;
  gridStep?: number;
  format?: ComputerImageFormat;
};

export type ComputerActionResult = {
  session: ComputerSessionSummary;
  screenshot: ComputerScreenshot;
  newErrors: ComputerRecentErrors;
};

export type ComputerScreenshotOptions = {
  fresh?: boolean;
  grid?: boolean;
  gridStep?: number;
  format?: ComputerImageFormat;
};

export type ComputerScreenshotResponse = {
  session: ComputerSessionSummary;
  screenshot: ComputerScreenshot;
};

export type ComputerLogs = {
  session: ComputerSessionSummary;
  console: ComputerConsoleEntry[];
  pageErrors: ComputerPageError[];
  networkErrors: ComputerNetworkError[];
  actions: ComputerActionLogEntry[];
};

export type ComputerDomHintsResponse = {
  session: ComputerSessionSummary;
  elements: DomHintElement[];
};

export type ComputerCloseResult = {
  ok: true;
  closed: string;
};

export type ComputerCloseAllResult = {
  ok: boolean;
  closed: string[];
  errors: Array<{ id: string; error: string }>;
};

export type ComputerUseSettings = {
  driver?: ComputerDriverKind;
  url?: string;
  androidUrl?: string;
  allowedHosts?: string;
  allowPublicUrls?: boolean;
  defaultGrid?: boolean;
};

export type ComputerDriverStatus = {
  kind: ComputerDriverKind;
  reachable: boolean;
  error?: string;
  health?: ComputerHealth;
  maxSessions: number;
};

export type ComputerOverview =
  | {
      configured: false;
      driver: ComputerDriverKind;
      message: string;
    }
  | {
      configured: true;
      driver: ComputerDriverKind;
      reachable: boolean;
      error?: string;
      health?: ComputerHealth;
      drivers?: ComputerDriverStatus[];
      sessions: ComputerSessionSummary[];
      maxSessions: number;
      allowedHosts: string[];
      allowPublicUrls: boolean;
      defaultGrid: boolean;
    };

export type PlaytestVerdict = 'pass' | 'issues_found' | 'broken';
export type PlaytestBugSeverity = 'critical' | 'major' | 'minor' | 'cosmetic';
export type PlaytestDefectCategory =
  | 'grounding_miss'
  | 'input_defect'
  | 'state_defect'
  | 'console_network_defect'
  | 'visual_defect';

export type PlaytestCheck = {
  name: string;
  passed: boolean;
  notes?: string;
};

export type PlaytestBug = {
  severity: PlaytestBugSeverity;
  category?: PlaytestDefectCategory;
  title: string;
  repro: string;
  expected: string;
  actual: string;
};

export type PlaytestReport = {
  game: string;
  url: string;
  verdict: PlaytestVerdict;
  viewportsTested: string[];
  summary: string;
  checks: PlaytestCheck[];
  bugs: PlaytestBug[];
  consoleErrorCount: number;
  networkErrorCount: number;
};

export type PlaytestStartInput = {
  url: string;
  driver?: ComputerDriverKind;
  game?: string;
  notes?: string;
  preset?: ComputerViewportPreset;
};

export type PlaytestStartResult = {
  sessionKey: string;
  url: string;
  game: string;
  created: boolean;
};
