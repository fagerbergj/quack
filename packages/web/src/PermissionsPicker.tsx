import { getSettings, setSessionPermissions, type PermissionsMode } from './api.ts';
import { keepDraft, useSessionPick } from './ModelPicker.tsx';
import { useLoad } from './useLoad.ts';

const EMPTY_SETTINGS: { defaultPermissions?: PermissionsMode } = {};

/** Per-session Ask / Auto permissions selector beside Model in the composer. */
export function PermissionsPicker({ sessionKey }: { sessionKey: string }) {
  const { data: settings } = useLoad(getSettings, [], EMPTY_SETTINGS);
  const { now, saving, error, save } = useSessionPick(sessionKey);
  const effective = now.resolvedPermissions ?? now.permissions;
  if (!effective) return null;
  const fallback: PermissionsMode = settings.defaultPermissions ?? 'auto';
  const source = now.permissions ? 'this session\'s setting' : 'from Settings';
  const detail = effective === 'auto'
    ? `Auto permissions (${source}): the decision model auto-approves actions explicitly requested in your messages; uncertain actions and design reviews still ask.`
    : `Ask permissions (${source}): ask before running destructive or external actions.`;
  const change = (next: PermissionsMode) => save(() => setSessionPermissions(sessionKey, next === fallback ? null : next));
  const tip = error || detail;
  return (
    <div className="flex flex-none items-center gap-1 text-[12px] leading-4 text-muted">
      <label htmlFor="permissions-pick" className="flex-none">Permissions:</label>
      <span id="permissions-pick-detail" className="sr-only">{tip}</span>
      <select
        id="permissions-pick"
        value={effective}
        disabled={saving}
        aria-busy={saving || undefined}
        onChange={(e) => change(e.target.value as PermissionsMode)}
        onKeyDown={keepDraft}
        title={tip}
        aria-describedby="permissions-pick-detail"
        aria-invalid={error ? true : undefined}
        className={`focus-ring h-8 cursor-pointer rounded border-0 bg-transparent py-0 text-[12px] transition hover:text-ink disabled:cursor-default disabled:opacity-50 lg:h-7 ${error ? 'text-danger' : effective === 'auto' ? 'font-medium text-accent-ink' : 'text-muted'}`}
      >
        <option value="ask">Ask</option>
        <option value="auto">Auto</option>
      </select>
    </div>
  );
}
