export const QUACK_A2UI_CATALOG_ID = 'https://quack.local/a2ui/v1/dashboard.json';

const DYN_STR = { $ref: 'common_types.json#/$defs/DynamicString' };
const CHILD = { $ref: 'common_types.json#/$defs/Child' };
const CHILD_LIST = { $ref: 'common_types.json#/$defs/ChildList' };
const WEIGHT = { $ref: '#/$defs/Weight' };
const TONES = ['neutral', 'accent', 'info', 'success', 'warning', 'danger'] as const;
const BADGE_TONES = ['neutral', 'accent', 'info', 'success', 'warning', 'danger', 'merged'] as const;
const CALLOUT_TONES = ['info', 'success', 'warning', 'danger'] as const;
const EMAIL_ACTIONS = ['archive', 'mark_read', 'trash'] as const;

const QUACK_A2UI_COMPONENTS: Record<string, Record<string, unknown>> = {
  Grid: {
    type: 'object',
    properties: {
      component: { const: 'Grid' },
      children: CHILD_LIST,
      columns: { type: 'integer', enum: [2, 3, 4], default: 2 },
      weight: WEIGHT,
    },
    required: ['component', 'children'],
  },
  StatTile: {
    type: 'object',
    properties: {
      component: { const: 'StatTile' },
      label: DYN_STR,
      value: DYN_STR,
      detail: DYN_STR,
      tone: { type: 'string', enum: [...TONES], default: 'neutral' },
      weight: WEIGHT,
    },
    required: ['component', 'label', 'value'],
  },
  Badge: {
    type: 'object',
    properties: {
      component: { const: 'Badge' },
      text: DYN_STR,
      tone: { type: 'string', enum: [...BADGE_TONES], default: 'neutral' },
      weight: WEIGHT,
    },
    required: ['component', 'text'],
  },
  Callout: {
    type: 'object',
    properties: {
      component: { const: 'Callout' },
      title: DYN_STR,
      body: DYN_STR,
      tone: { type: 'string', enum: [...CALLOUT_TONES], default: 'info' },
      child: CHILD,
      weight: WEIGHT,
    },
    required: ['component', 'title'],
  },
  EventRow: {
    type: 'object',
    properties: {
      component: { const: 'EventRow' },
      day: DYN_STR,
      time: DYN_STR,
      title: DYN_STR,
      location: DYN_STR,
      meta: DYN_STR,
      note: DYN_STR,
      badge: DYN_STR,
      tone: { type: 'string', enum: [...TONES], default: 'neutral' },
      child: CHILD,
      weight: WEIGHT,
    },
    required: ['component', 'day', 'time', 'title'],
  },
  EmailRow: {
    type: 'object',
    properties: {
      component: { const: 'EmailRow' },
      sender: DYN_STR,
      subject: DYN_STR,
      summary: DYN_STR,
      time: DYN_STR,
      account: DYN_STR,
      threadId: DYN_STR,
      badge: DYN_STR,
      tone: { type: 'string', enum: [...TONES], default: 'neutral' },
      replyPrompt: DYN_STR,
      replyLabel: DYN_STR,
      actions: { type: 'array', items: { type: 'string', enum: [...EMAIL_ACTIONS] } },
      weight: WEIGHT,
    },
    required: ['component', 'sender', 'subject', 'account', 'threadId'],
  },
  Details: {
    type: 'object',
    properties: {
      component: { const: 'Details' },
      summary: DYN_STR,
      child: CHILD,
      open: { type: 'boolean', default: false },
      weight: WEIGHT,
    },
    required: ['component', 'summary', 'child'],
  },
};

/** Extends the A2UI v1.0 basicCatalog JSON document with Quack's rich dashboard components. */
export function extendA2uiBasicCatalog(baseJson: Record<string, unknown>): Record<string, unknown> {
  const baseComponents = (baseJson.components ?? {}) as Record<string, unknown>;
  const baseDefs = (baseJson.$defs ?? {}) as Record<string, unknown>;
  const anyComp = (baseDefs.anyComponent ?? { oneOf: [] }) as { oneOf?: unknown[] };
  const addedRefs = Object.keys(QUACK_A2UI_COMPONENTS).map((name) => ({ $ref: `#/components/${name}` }));
  return {
    ...baseJson,
    catalogId: QUACK_A2UI_CATALOG_ID,
    $id: QUACK_A2UI_CATALOG_ID,
    title: 'Quack Dashboard Catalog',
    components: { ...baseComponents, ...QUACK_A2UI_COMPONENTS },
    $defs: {
      ...baseDefs,
      anyComponent: { ...anyComp, oneOf: [...(anyComp.oneOf ?? []), ...addedRefs] },
    },
  };
}
