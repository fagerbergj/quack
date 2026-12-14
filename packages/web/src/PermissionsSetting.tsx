import { useState } from 'react';
import { getSettings, setDefaultPermissions, type PermissionsMode } from './api.ts';
import { useLoad } from './useLoad.ts';

const EMPTY: { defaultPermissions?: PermissionsMode } = {};
const OPTIONS: Array<{ value: PermissionsMode; label: string; help: string }> = [
  { value: 'ask', label: 'Ask', help: 'Ask before running destructive or external actions.' },
  { value: 'auto', label: 'Auto', help: 'Ask the decision model whether an action was explicitly requested and matches your goal; uncertain actions and plan/contract reviews still ask.' },
];

/** Default approval permissions mode across sessions; kept on the server so it applies on every device. */
export function PermissionsSetting() {
  const { data, error: loadError, reload } = useLoad(getSettings, [], EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const current: PermissionsMode = data.defaultPermissions ?? 'ask';
  const change = (next: PermissionsMode) => {
    setBusy(true);
    setError('');
    setDefaultPermissions(next).then(reload, (e: Error) => setError(e.message)).finally(() => setBusy(false));
  };
  return (
    <fieldset className="m-0 min-w-0 rounded-[18px] border border-line bg-surface p-3.5 shadow-card">
      <legend className="px-1 text-xs font-semibold tracking-wider text-muted uppercase">Permissions</legend>
      <p className="m-0 mb-2 px-1 text-[13.5px] text-ink-2">Default for sessions. A session can switch between Ask and Auto in the message box.</p>
      <div className="flex flex-col gap-1">
        {OPTIONS.map((o) => (
          <label key={o.value} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg px-2 py-2 text-ink hover:bg-soft">
            <input
              type="radio"
              name="default-permissions"
              value={o.value}
              checked={current === o.value}
              disabled={busy}
              onChange={() => change(o.value)}
              className="mt-0.5 size-5 flex-none accent-accent"
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[15px]">{o.label}</span>
              <span className="text-[12.5px] text-ink-2">{o.help}</span>
            </span>
          </label>
        ))}
      </div>
      {(error || loadError) && <p role="alert" className="m-0 mt-2 text-[13.5px] text-danger [overflow-wrap:anywhere]">{error || loadError}</p>}
    </fieldset>
  );
}
