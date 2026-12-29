export type HomelabSettings = {
  komodoUrl?: string;
  defaultServer?: string;
  webhookDebounceMs?: number;
  unhealthyGraceMs?: number;
};

export type KomodoOid = { $oid?: string } | string;

export type KomodoServerRaw = {
  id?: string;
  _id?: KomodoOid;
  name?: string;
  info?: {
    state?: string;
    version?: string | null;
    core_count?: number | null;
    stats?: {
      cpu_perc?: number | null;
      load_average?: { one?: number | null } | null;
      mem_used_gb?: number | null;
      mem_total_gb?: number | null;
      disk_used_gb?: number | null;
      disk_total_gb?: number | null;
    } | null;
  } | null;
};

export type KomodoStackServiceRaw = {
  service?: string;
  image?: string;
  update_available?: boolean;
};

export type KomodoStackListItemRaw = {
  id?: string;
  _id?: KomodoOid;
  name?: string;
  tags?: string[];
  info?: {
    server_id?: string;
    server_name?: string;
    state?: string;
    status?: string | null;
    services?: KomodoStackServiceRaw[];
    project_missing?: boolean;
    auto_update?: boolean;
    poll_for_updates?: boolean;
  } | null;
};

export type KomodoStackDetailRaw = {
  _id?: KomodoOid;
  id?: string;
  name?: string;
  description?: string | null;
  config?: {
    server_id?: string;
    project_name?: string;
    file_contents?: string;
    environment?: string;
    poll_for_updates?: boolean;
    auto_update?: boolean;
    auto_update_skip_services?: string[];
    ignore_services?: string[];
  } | null;
  info?: {
    missing_files?: string[];
    latest_services?: Array<{ service_name?: string; image?: string }>;
  } | null;
};

export type KomodoContainerRaw = {
  server_id?: string;
  server_name?: string;
  name?: string;
  id?: string;
  image?: string;
  state?: string;
  status?: string;
  health?: string | null;
  compose_project?: string | null;
  stats?: {
    cpu_perc?: number | string | null;
    mem_usage?: string | null;
  } | null;
};

export type KomodoContainerLogRaw = {
  stdout?: string;
  stderr?: string;
  success?: boolean;
};

export type KomodoUpdateLogRaw = {
  stage?: string;
  command?: string;
  stdout?: string;
  stderr?: string;
  success?: boolean;
  start_ts?: number;
  end_ts?: number | null;
};

export type KomodoUpdateRaw = {
  _id?: KomodoOid;
  id?: string;
  operation?: string;
  status?: string;
  success?: boolean;
  username?: string;
  operator?: string;
  start_ts?: number;
  end_ts?: number | null;
  no_op?: boolean;
  target?: { type?: string; id?: string } | null;
  logs?: KomodoUpdateLogRaw[] | null;
};

export type KomodoUpdateListItemRaw = {
  _id?: KomodoOid;
  id?: string;
  operation?: string;
  start_ts?: number;
  end_ts?: number | null;
  success?: boolean;
  status?: string;
  username?: string;
  target?: { type?: string; id?: string } | null;
};

export type KomodoUpdatesPageRaw = {
  updates?: KomodoUpdateListItemRaw[];
  next_page?: number | null;
};

export type KomodoCheckUpdateRaw = {
  stack?: string;
  services?: KomodoStackServiceRaw[];
};

export type HomelabServer = {
  id: string;
  name: string;
  state: string;
  version?: string;
  coreCount?: number;
  cpuPerc?: number;
  loadAverage1m?: number;
  memUsedGb?: number;
  memTotalGb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
};

export type HomelabStackService = {
  service: string;
  image: string;
  updateAvailable: boolean;
};

type HomelabStackBase = {
  id: string;
  name: string;
  serverId: string;
  serverName: string;
  state: string;
  services: HomelabStackService[];
  updatesAvailable: number;
};

export type HomelabStack = HomelabStackBase & {
  tags: string[];
  status?: string;
  projectMissing?: boolean;
  autoUpdate?: boolean;
  pollForUpdates?: boolean;
};

export type HomelabStackDetail = HomelabStackBase & {
  status: string;
  description: string;
  projectName: string;
  fileContents: string;
  environmentKeys: string[];
  autoUpdate: boolean;
  pollForUpdates: boolean;
  autoUpdateSkipServices: string[];
  ignoreServices: string[];
};

export type HomelabStackConfigPatch = {
  fileContents?: string;
  autoUpdate?: boolean;
  pollForUpdates?: boolean;
  autoUpdateSkipServices?: string[];
};

export type HomelabContainer = {
  serverId: string;
  serverName: string;
  name: string;
  id: string;
  image: string;
  state: string;
  status: string;
  health?: string;
  composeProject?: string;
  cpuPerc?: number;
  memUsage?: string;
};

export type HomelabOverviewCounts = {
  stacksTotal: number;
  stacksRunning: number;
  stacksUnhealthy: number;
  updatesAvailable: number;
  containersTotal: number;
  containersRunning: number;
  containersUnhealthy: number;
};

export type HomelabOverview =
  | { configured: false; message: string }
  | {
      configured: true;
      komodoUrl: string;
      servers: HomelabServer[];
      stacks: HomelabStack[];
      containers: HomelabContainer[];
      counts: HomelabOverviewCounts;
    };

export type HomelabStackCheckResult = {
  stack: string;
  services: HomelabStackService[];
  updatesAvailable: number;
};

export type HomelabCheckUpdatesStack = {
  id: string;
  name: string;
  services: HomelabStackService[];
  error?: string;
};

export type HomelabCheckUpdatesResult = {
  checked: number;
  updatesAvailable: number;
  stacks: HomelabCheckUpdatesStack[];
};

export type HomelabActionResult = {
  ok: true;
  updateId: string;
  operation: string;
  status: string;
  success: boolean;
  timedOut?: boolean;
  containers?: HomelabContainer[];
};

export type HomelabContainerLogs = {
  server: string;
  container: string;
  stdout: string;
  stderr: string;
};

export type HomelabUpdateSummary = {
  id: string;
  operation: string;
  targetType: string;
  targetId: string;
  status: string;
  success: boolean;
  username: string;
  startTs: number;
  endTs?: number;
};

export type HomelabUpdateLog = {
  stage: string;
  command: string;
  stdout: string;
  stderr: string;
  success: boolean;
  startTs?: number;
  endTs?: number;
};

export type HomelabUpdateDetail = HomelabUpdateSummary & {
  noOp?: boolean;
  logs: HomelabUpdateLog[];
};

export type HomelabUpdatesResponse = {
  updates: HomelabUpdateSummary[];
  nextPage: number | null;
};

export type StackAction = 'deploy' | 'pull' | 'restart';
export type ContainerAction = 'start' | 'stop' | 'restart';

export type HomelabDigestEntry = {
  stack: string;
  service: string;
  image: string;
  fromVersion?: string;
  toVersion?: string;
  summary: string;
  releaseUrl?: string;
};

export type HomelabDigestSkipped = {
  stack: string;
  service: string;
  image: string;
  fromVersion?: string;
  toVersion?: string;
  reason: string;
  actionNeeded?: string;
  releaseUrl?: string;
};

export type HomelabUpdateDigest = {
  title: string;
  summary: string;
  checkedStacks: number;
  highlights?: string[];
  updated: HomelabDigestEntry[];
  skipped: HomelabDigestSkipped[];
};
