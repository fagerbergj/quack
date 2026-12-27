import { createClient } from '../../api.ts';

const api = createClient('apps/homelab');

export type HomelabServer = {
  id: string;
  name: string;
  state: string;
  version?: string;
  cpuPerc?: number;
  memUsedGb?: number;
  memTotalGb?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  coreCount?: number;
  loadAverage1m?: number;
  loadOne?: number;
};

export type HomelabStackService = {
  service: string;
  image: string;
  updateAvailable: boolean;
};

export type HomelabStack = {
  id: string;
  name: string;
  tags?: string[];
  serverId: string;
  serverName: string;
  state: string;
  status?: string;
  services: HomelabStackService[];
  updatesAvailable: number;
  projectMissing?: boolean;
  autoUpdate?: boolean;
  pollForUpdates?: boolean;
};

export type HomelabContainer = {
  id: string;
  name: string;
  serverId: string;
  serverName: string;
  image: string;
  state: string;
  status: string;
  health?: string;
  composeProject?: string;
  project?: string;
  cpuPerc?: number | string;
  memUsage?: string;
};

export type HomelabCounts = Record<
  'stacksTotal' | 'stacksRunning' | 'stacksUnhealthy' | 'updatesAvailable' | 'containersTotal' | 'containersRunning' | 'containersUnhealthy',
  number
>;

export type HomelabOverview =
  | { configured: false; message: string }
  | {
      configured: true;
      komodoUrl: string;
      servers: HomelabServer[];
      stacks: HomelabStack[];
      containers: HomelabContainer[];
      counts: HomelabCounts;
    };

export type HomelabStackDetail = HomelabStack & {
  description: string;
  projectName: string;
  fileContents: string;
  environmentKeys: string[];
  autoUpdate: boolean;
  pollForUpdates: boolean;
  autoUpdateSkipServices: string[];
  ignoreServices: string[];
};

export type HomelabUpdate = {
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

export type ContainerAction = 'start' | 'stop' | 'restart';
export type HomelabActionResult = { ok: true; updateId: string; operation: string; status: string; success: boolean };

export const getHomelabOverview = () => api.get<HomelabOverview>('/overview');

export const getHomelabStack = (id: string) =>
  api.get<HomelabStackDetail>(`/stacks/${encodeURIComponent(id)}`);

export const updateHomelabStack = (
  id: string,
  body: Partial<Pick<HomelabStackDetail, 'fileContents' | 'autoUpdate' | 'pollForUpdates' | 'autoUpdateSkipServices'>>,
) => api.patch<HomelabStackDetail>(`/stacks/${encodeURIComponent(id)}`, body);

export const checkHomelabStackUpdates = (id: string) =>
  api.post<{ stack: string; services: HomelabStackService[]; updatesAvailable: number }>(`/stacks/${encodeURIComponent(id)}/check-updates`);

export const deployHomelabStack = (id: string, services?: string[]) =>
  api.post<HomelabActionResult>(`/stacks/${encodeURIComponent(id)}/deploy`, services?.length ? { services } : {});

export const pullHomelabStack = (id: string, services?: string[]) =>
  api.post<HomelabActionResult>(`/stacks/${encodeURIComponent(id)}/pull`, services?.length ? { services } : {});

export const restartHomelabStack = (id: string, services?: string[]) =>
  api.post<HomelabActionResult>(`/stacks/${encodeURIComponent(id)}/restart`, services?.length ? { services } : {});

export const checkAllHomelabUpdates = () =>
  api.post<{ checked: number; updatesAvailable: number; stacks: Array<{ id: string; name: string; services: HomelabStackService[] }> }>('/check-updates');

export const getHomelabContainerLogs = (name: string, opts?: { server?: string; tail?: number }) =>
  api.get<{ server: string; container: string; stdout: string; stderr: string }>(`/containers/${encodeURIComponent(name)}/logs`, opts);

export const runHomelabContainerAction = (name: string, action: ContainerAction, server?: string) =>
  api.post<HomelabActionResult>(`/containers/${encodeURIComponent(name)}/${action}`, server ? { server } : {});

export type HomelabUpdatesPage = { updates: HomelabUpdate[]; nextPage: number | null };

export const listHomelabUpdates = (page = 0) =>
  api.get<HomelabUpdatesPage>('/updates', { page });

export const backupHomelabDb = () =>
  api.post<HomelabActionResult>('/backup');
