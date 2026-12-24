import { getConfigSnapshot, getExtensionGraph, retestAction, runTimedCheck, settingsAction, type CheckContext } from './checks-helpers.ts';
import type { CheckItem } from './types.ts';

export const checkMasterKey = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'config.master-key', 'Master encryption key', 'config', async () => {
    const cfg = await getConfigSnapshot(ctx);
    if (!cfg?.masterKey) {
      return {
        status: 'failing',
        title: 'Master encryption key could not be verified',
        whyItMatters: 'Quack needs the master encryption key to read stored integration secrets and API keys.',
        evidence: [{ label: 'Config store', value: 'Unavailable' }],
        actions: [settingsAction('Open security settings', '#/settings/secrets'), retestAction('config.master-key')],
      };
    }
    const { source, keyVersion } = cfg.masterKey;
    return {
      status: 'passing',
      title: 'Master encryption key is active',
      passingDetail: `Encryption key active (${source}, v${keyVersion})`,
      evidence: [{ label: 'Source', value: source }, { label: 'Version', value: `v${keyVersion}` }],
    };
  });

export const checkRequiredSettings = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'config.required-settings', 'Required settings', 'config', async () => {
    const cfg = await getConfigSnapshot(ctx);
    if (!cfg) {
      return {
        status: 'warning',
        title: 'Could not inspect extension settings',
        whyItMatters: 'Missing required settings prevent extensions from connecting when you need them.',
        evidence: [{ label: 'Config endpoint', value: 'Unreachable' }],
        actions: [settingsAction('Open settings', '#/settings/general'), retestAction('config.required-settings')],
      };
    }
    const missing = cfg.extensions.filter((e) => e.loaded && e.missingRequired.length > 0);
    if (missing.length === 0) {
      return { status: 'passing', title: 'All required settings are present', passingDetail: 'All required settings are present' };
    }
    const first = missing[0]!;
    const total = missing.reduce((sum, e) => sum + e.missingRequired.length, 0);
    return {
      status: 'failing',
      title: `${total} required setting${total === 1 ? ' is' : 's are'} missing`,
      whyItMatters: 'Extensions with missing required settings cannot authenticate or run properly.',
      evidence: missing.slice(0, 4).map((e) => ({ label: e.name, value: e.missingRequired.join(', ') })),
      actions: [
        settingsAction(`Configure ${first.name}`, `#/settings/extensions/${first.name}?field=${first.missingRequired[0]!}`),
        retestAction('config.required-settings'),
      ],
    };
  });

export const checkSecretReferences = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'config.secret-references', 'Secret references', 'config', async () => {
    const cfg = await getConfigSnapshot(ctx);
    if (!cfg) return { status: 'skipped', title: 'Secret registry unavailable', passingDetail: 'Config store unavailable' };
    const broken = cfg.secrets.filter((s) => s.ref.source !== 'stored' && !s.ref.resolved);
    if (broken.length === 0) {
      return {
        status: 'passing',
        title: 'All secret references resolve cleanly',
        passingDetail: `${cfg.secrets.length} secret${cfg.secrets.length === 1 ? '' : 's'} verified`,
      };
    }
    const first = broken[0]!;
    return {
      status: 'failing',
      title: `${broken.length} secret reference${broken.length === 1 ? '' : 's'} cannot be resolved`,
      whyItMatters: 'Services depending on unresolved environment or file secrets will fail to authenticate.',
      evidence: broken.slice(0, 4).map((s) => ({
        label: s.label,
        value: s.ref.source === 'stored' ? 'stored' : `${s.ref.source}: ${s.ref.key} missing`,
      })),
      actions: [settingsAction('Fix in secrets', `#/settings/secrets?field=${first.key}`), retestAction('config.secret-references')],
    };
  });

export const checkConfigExtensions = (ctx: CheckContext): Promise<CheckItem> =>
  runTimedCheck(ctx, 'config.extensions', 'Extension configuration', 'config', async () => {
    const graph = await getExtensionGraph(ctx);
    if (!graph) {
      return {
        status: 'passing',
        title: 'Extension configuration loaded',
        passingDetail: `${Object.keys(ctx.deployment.extensions ?? {}).length} extensions configured`,
      };
    }
    const badNodes = graph.nodes.filter((n) => n.missingDeps.length > 0);
    if (graph.problems.length > 0 || badNodes.length > 0) {
      const first = badNodes[0];
      return {
        status: 'failing',
        title: 'Extension dependency configuration has conflicts',
        whyItMatters: 'Extensions with missing dependencies or cycles will not load cleanly on boot.',
        evidence: [
          ...graph.problems.slice(0, 3).map((p, i) => ({ label: `Problem ${i + 1}`, value: p })),
          ...badNodes.slice(0, 3).map((n) => ({ label: n.name, value: `Missing ${n.missingDeps.join(', ')}` })),
        ],
        actions: [
          settingsAction('Review extensions', first ? `#/settings/extensions/${first.name}` : '#/settings/extensions'),
          retestAction('config.extensions'),
        ],
      };
    }
    const loadedCount = graph.nodes.filter((n) => n.state === 'loaded').length;
    return { status: 'passing', title: 'Extension dependency graph is valid', passingDetail: `${loadedCount} extensions configured cleanly` };
  });
