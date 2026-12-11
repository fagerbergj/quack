import { appMcpExtension, type McpToolDef, type McpToolInfo } from '@quack/sdk';

type TreeNode = { id: string; name: string; folder?: boolean; state?: string; error?: string; children?: TreeNode[] };

export const REMARKABLE_MCP_INFO: readonly McpToolInfo[] = [
  {
    name: 'remarkable_list',
    description: 'List notebooks and folders on the connected reMarkable tablet with each document\'s id and ingest state (new, changed, ingesting, current, failed).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'remarkable_ingest',
    description: 'Queue deterministic OCR and transcript ingestion for one or more reMarkable document ids.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Document ids from remarkable_list to ingest' },
        requestId: { type: 'string', description: 'Optional idempotency key for the ingest batch' },
      },
      required: ['ids'],
      additionalProperties: true,
    },
    annotations: { destructiveHint: true },
  },
];

function formatTree(nodes: readonly TreeNode[], depth = 0): string[] {
  const pad = '  '.repeat(depth);
  return nodes.flatMap((n) => {
    if (n.folder) return [`${pad}- [folder] ${n.name}`, ...formatTree(n.children ?? [], depth + 1)];
    const err = n.error ? ` (${n.error})` : '';
    return [`${pad}- ${n.name} | id=${n.id} | state=${n.state ?? 'unknown'}${err}`];
  });
}

export type RemarkableMcpDeps = {
  listTree: () => Promise<TreeNode[]>;
  ingestIds: (ids: string[], requestId?: string) => Promise<{ batch: string }>;
};

/** Builds the MCP tool definitions served by `/apps/remarkable/mcp`. */
export function remarkableMcpTools(deps: RemarkableMcpDeps): McpToolDef[] {
  const [listInfo, ingestInfo] = REMARKABLE_MCP_INFO;
  return [
    {
      ...listInfo!,
      async execute() {
        const tree = await deps.listTree();
        const lines = formatTree(tree);
        return { text: lines.length ? lines.join('\n') : 'No reMarkable documents found.' };
      },
    },
    {
      ...ingestInfo!,
      async execute(args) {
        const ids = Array.isArray(args.ids) ? args.ids.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
        if (!ids.length) return { text: 'ids must be a non-empty array of document ids.', isError: true };
        const requestId = typeof args.requestId === 'string' && args.requestId ? args.requestId : undefined;
        try {
          const { batch } = await deps.ingestIds(ids, requestId);
          return { text: `Queued reMarkable ingest batch ${batch} for ${ids.length} document(s).` };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
  ];
}

/** Session extension exposing reMarkable MCP tools (deferred by default). */
export function remarkableSessionExtensions(opts?: { deferred?: boolean; endpoint?: { url: string; token: string }; fetch?: typeof fetch }) {
  return appMcpExtension('remarkable', REMARKABLE_MCP_INFO, opts);
}
