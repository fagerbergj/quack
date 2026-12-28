import { createComponentImplementation, type ReactCatalogComponent } from '@a2ui/react';
import { Catalog, type ComponentApi } from '@a2ui/web_core';
import {
  BASIC_FUNCTIONS,
  basicCatalog,
  ButtonApi,
  CardApi,
  CheckBoxApi,
  ColumnApi,
  DividerApi,
  IconApi,
  ImageApi,
  ListApi,
  RowApi,
  TabsApi,
  TextApi,
  TextFieldApi,
} from '@a2ui/web_core/catalogs/basic/v1';
import { extendA2uiBasicCatalog, QUACK_A2UI_CATALOG_ID } from '@quack/sdk/a2ui';
import { useId, useState, type ReactNode } from 'react';
import { Markdown } from '../../Markdown.tsx';
import { Button, Card, Field, Switch, TabBar } from '../../ui/index.ts';
import { buildQuackDashboardComponents } from './a2uiDashboardComponents.tsx';

const JUSTIFY: Record<string, string> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  spaceBetween: 'justify-between',
  spaceAround: 'justify-around',
  spaceEvenly: 'justify-evenly',
  stretch: 'justify-stretch',
};

const ALIGN: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
};

const ICON_GLYPHS: Record<string, string> = {
  calendarToday: 'M7 3v3m10-3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  event: 'M7 3v3m10-3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  mail: 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm0 2 8 5 8-5',
  check: 'M5 13l4 4L19 7',
  delete: 'M4 7h16m-10 4v6m4-6v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  warning: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z',
  notifications: 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9m-4.3 13a2 2 0 0 1-3.4 0',
  star: 'M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21 7 14.2 2 9.3l6.9-1Z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35',
  add: 'M12 5v14m-7-7h14',
};

const renderChildren = (children: unknown, buildChild: (id: string, basePath?: string) => ReactNode): ReactNode => {
  if (Array.isArray(children)) {
    return children.map((item, i) => {
      if (typeof item === 'string') return <div key={`${item}-${i}`} className="min-w-0">{buildChild(item)}</div>;
      if (item && typeof item === 'object' && 'id' in item) {
        const entry = item as { id: string; basePath?: string };
        return <div key={`${entry.id}-${entry.basePath ?? i}`} className="min-w-0">{buildChild(entry.id, entry.basePath)}</div>;
      }
      return null;
    });
  }
  return null;
};

const A2uiText = createComponentImplementation(TextApi, ({ props }) => {
  const caption = props.variant === 'caption';
  return (
    <div className={caption ? 'text-xs text-muted [&_p]:m-0' : 'text-sm text-ink [&_h1]:mt-0 [&_h1]:mb-1 [&_h1]:text-base [&_h2]:mt-0 [&_h2]:mb-1 [&_h2]:text-[15px] [&_h3]:mt-0 [&_h3]:mb-1 [&_h3]:text-sm [&_p]:m-0'}>
      <Markdown text={String(props.text ?? '')} />
    </div>
  );
});

const A2uiColumn = createComponentImplementation(ColumnApi, ({ props, buildChild }) => (
  <div className={`flex min-w-0 flex-col gap-2.5 ${JUSTIFY[props.justify ?? 'start'] ?? ''} ${ALIGN[props.align ?? 'stretch'] ?? ''}`.trim()}>
    {renderChildren(props.children, buildChild)}
  </div>
));

const A2uiRow = createComponentImplementation(RowApi, ({ props, buildChild }) => (
  <div className={`flex min-w-0 flex-wrap gap-2 ${JUSTIFY[props.justify ?? 'start'] ?? ''} ${ALIGN[props.align ?? 'center'] ?? 'items-center'}`.trim()}>
    {renderChildren(props.children, buildChild)}
  </div>
));

const A2uiCard = createComponentImplementation(CardApi, ({ props, buildChild }) => (
  <Card className="p-3.5">{props.child ? buildChild(props.child) : null}</Card>
));

const A2uiList = createComponentImplementation(ListApi, ({ props, buildChild }) => {
  const horiz = props.direction === 'horizontal';
  return (
    <div className={`flex min-w-0 gap-2.5 ${horiz ? 'flex-row overflow-x-auto pb-1' : 'flex-col'} ${ALIGN[props.align ?? 'stretch'] ?? ''}`.trim()}>
      {renderChildren(props.children, buildChild)}
    </div>
  );
});

const A2uiButton = createComponentImplementation(ButtonApi, ({ props, buildChild }) => {
  const variant = props.variant === 'primary' ? 'primary' : props.variant === 'borderless' ? 'ghost' : undefined;
  return (
    <Button size="sm" variant={variant} disabled={props.isValid === false} onClick={() => void props.action?.()}>
      {props.child ? buildChild(props.child) : null}
    </Button>
  );
});

const A2uiTabs = createComponentImplementation(TabsApi, ({ props, buildChild }) => {
  const [active, setActive] = useState(0);
  const tabs: { title?: string; child: string }[] = props.tabs ?? [];
  const current = tabs[active] ?? tabs[0];
  const options = tabs.map((tab, i) => [String(i), tab.title ?? `Tab ${i + 1}`] as const);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <TabBar label="Dashboard sections" value={String(active)} options={options} onChange={(v) => setActive(Number(v))} />
      <div role="tabpanel" className="min-w-0">
        {current?.child ? buildChild(current.child) : null}
      </div>
    </div>
  );
});

const A2uiDivider = createComponentImplementation(DividerApi, ({ props }) =>
  props.axis === 'vertical'
    ? <span role="separator" aria-orientation="vertical" className="self-stretch border-l border-line" />
    : <hr className="my-0.5 w-full border-0 border-t border-line" />,
);

const A2uiIcon = createComponentImplementation(IconApi, ({ props }) => {
  const name = typeof props.name === 'string' ? props.name : '';
  const path = ICON_GLYPHS[name] ?? ICON_GLYPHS.notifications!;
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-none text-ink-2">
      <path d={path} />
    </svg>
  );
});

function CheckBoxField({ label, value, onChange }: { label?: string; value: boolean; onChange?: (next: boolean) => void }) {
  const id = useId();
  return (
    <div className="inline-flex items-center gap-2.5 text-sm text-ink">
      <Switch id={id} checked={value} label={label || undefined} onChange={(next) => onChange?.(next)} />
      {label && <label htmlFor={id} className="cursor-pointer select-none">{label}</label>}
    </div>
  );
}

const A2uiCheckBox = createComponentImplementation(CheckBoxApi, ({ props }) => (
  <CheckBoxField label={props.label ? String(props.label) : undefined} value={Boolean(props.value)} onChange={props.setValue} />
));

const A2uiTextField = createComponentImplementation(TextFieldApi, ({ props }) => (
  <Field
    type="text"
    label={props.label ? String(props.label) : undefined}
    value={String(props.value ?? '')}
    placeholder={props.placeholder ?? ''}
    onChange={(e) => props.setValue?.(e.target.value)}
  />
));

const SAFE_IMAGE_RE = /^https?:\/\//i;

const A2uiImage = createComponentImplementation(ImageApi, ({ props }) => {
  const url = String(props.url ?? '').trim();
  if (!SAFE_IMAGE_RE.test(url)) return null;
  return <img src={url} alt={props.description ?? ''} className="max-h-64 rounded-xl border border-line object-cover" />;
});

const QUACK_COMPONENTS: ReactCatalogComponent[] = [
  A2uiText,
  A2uiColumn,
  A2uiRow,
  A2uiCard,
  A2uiList,
  A2uiButton,
  A2uiTabs,
  A2uiDivider,
  A2uiIcon,
  A2uiCheckBox,
  A2uiTextField,
  A2uiImage,
];

const schemaCatalog = Catalog.fromJson(extendA2uiBasicCatalog(basicCatalog.toJson()) as never, '1.0');
const DASHBOARD_COMPONENTS: ReactCatalogComponent[] = [
  ...QUACK_COMPONENTS,
  ...buildQuackDashboardComponents(schemaCatalog, renderChildren),
];

/** Official A2UI v1.0 basicCatalog mapped directly onto Quack's React UI primitives. */
export const quackA2uiCatalog = new Catalog<ComponentApi>(
  basicCatalog.id,
  '1.0',
  QUACK_COMPONENTS as unknown as ComponentApi[],
  BASIC_FUNCTIONS,
);

/** Extended Quack A2UI v1.0 dashboard catalog with rich KPI, Callout, EventRow, EmailRow, and Details primitives. */
export const quackDashboardCatalog = new Catalog<ComponentApi>(
  QUACK_A2UI_CATALOG_ID,
  '1.0',
  DASHBOARD_COMPONENTS as unknown as ComponentApi[],
  BASIC_FUNCTIONS,
);
