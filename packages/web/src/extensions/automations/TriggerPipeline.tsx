import { useMemo, useState } from 'react';
import { EmptyState, ToggleChip } from '../../ui/index.ts';
import type { AutomationInput, AutomationItem } from './api.ts';
import { groupTriggers, TriggerDetails } from './EventTriggers.tsx';
import { TriggerGraph } from './TriggerGraph.tsx';

/** Interactive event trigger pipeline view (desktop React Flow graph + mobile pipeline cards) with namespace chips. */
export function TriggerPipelineView({ items, nowMs, onToggle, onSave, onDelete }: {
  items: AutomationItem[];
  nowMs: number;
  onToggle: (s: AutomationItem) => void;
  onSave: (id: string, input: AutomationInput) => Promise<void>;
  onDelete: (s: AutomationItem) => void;
}) {
  const groups = useMemo(() => groupTriggers(items), [items]);
  const [groupFilter, setGroupFilter] = useState('all');
  const activeFilter = groupFilter !== 'all' && groups.some((g) => g.key === groupFilter) ? groupFilter : 'all';
  const filtered = useMemo(
    () => (activeFilter === 'all' ? items : groups.find((g) => g.key === activeFilter)?.items ?? items),
    [activeFilter, groups, items],
  );

  if (items.length === 0) {
    return (
      <EmptyState
        title="No event triggers yet."
        detail="Create an event trigger to visualize its event-to-target pipeline here."
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {groups.length > 1 && (
        <div role="group" aria-label="Trigger groups" className="flex flex-wrap items-center gap-1.5">
          <ToggleChip active={activeFilter === 'all'} onToggle={() => setGroupFilter('all')}>
            All ({items.length})
          </ToggleChip>
          {groups.map((g) => (
            <ToggleChip key={g.key} active={activeFilter === g.key} onToggle={() => setGroupFilter(g.key)}>
              {g.label} ({g.items.length})
            </ToggleChip>
          ))}
        </div>
      )}
      <TriggerGraph
        items={filtered}
        nowMs={nowMs}
        renderInspector={(s) => <TriggerDetails key={s.id} s={s} onToggle={() => onToggle(s)} onSave={onSave} onDelete={() => onDelete(s)} />}
      />
    </div>
  );
}
