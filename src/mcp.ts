import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Remote MCP server of the catalog (Streamable HTTP, stateless): assistants search and read the
 * packages without running anything on the user's computer. It only reads. The install command is a
 * fact about each package, given to the user: neither the tools nor their descriptions tell the
 * assistant to run it (rule 2D of Anthropic's Software Directory Policy).
 */
export interface RemoteMcpOptions {
  /** Calls the public API of this server (`/api/v1/…`), in process. */
  api: (path: string) => Promise<Response>;
  /** Counts the other calls of a request that holds several. */
  spend?: (more: number) => void;
  /** Version of the server, given to the client. */
  serverVersion: string;
  /** Public address of the site: its pages. */
  siteUrl?: string;
  /** Name of the catalog as `ahub` knows it: `name@registry`. */
  registry?: string;
}

/**
 * The packs as a page in the conversation, for the assistants that show MCP Apps (extension
 * io.modelcontextprotocol/ui). The others ignore it and show the text of the tool.
 */
export const PACKS_APP_URI = 'ui://agenteca/packs.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
let packsApp: string | undefined;
const packsAppHtml = (): string =>
  (packsApp ??= readFileSync(new URL('../app/packs.html', import.meta.url), 'utf8'));

const LANGUAGES = ['en', 'fr', 'es', 'zh', 'hi'] as const;

const TOOLS = [
  'claude',
  'codex',
  'copilot',
  'cursor',
  'opencode',
  'antigravity',
  'codebuddy',
  'deepseek',
  'gemini',
  'junie',
  'kimi',
  'mistral',
  'qoder',
  'qwen',
  'trae',
  'zcode',
] as const;
export const TOOL_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  codebuddy: 'CodeBuddy',
  deepseek: 'DeepSeek Harness',
  gemini: 'Gemini CLI',
  junie: 'Junie (JetBrains)',
  kimi: 'Kimi Code',
  mistral: 'Mistral Vibe',
  qoder: 'Qoder',
  qwen: 'Qwen Code',
  trae: 'TRAE',
  zcode: 'ZCode',
  'agent-skills': 'any other assistant that reads .agents/skills',
};

interface ApiChoice {
  kind: 'task' | 'app';
  label: string | null;
  brand: string | null;
  selected: boolean;
}

interface ApiPackage {
  /** In the list of a pack. */
  choice?: ApiChoice;
  id: number;
  catalog: string;
  name: string;
  title?: string | null;
  source: string;
  repository: string;
  description: string | null;
  license: string | null;
  tools: string[];
  tags: string[];
  latestVersion: string | null;
  scan: 'clean' | 'warnings' | 'blocked';
  stars: number | null;
  rating: { average: number | null; count: number };
  installs: number;
  webUrl?: string;
}

interface ApiCollection {
  slug: string;
  title: string;
  description: string;
  translations: Partial<Record<string, { title: string; description?: string }>>;
  icon: string;
  packageCount: number;
  choiceCount: number;
}

interface ApiVersion {
  version: string;
  scanBlocked: boolean;
  findingCount: number;
  contents: Record<string, Array<string | { name: string; description?: string }>>;
  files: Array<{ path: string; size: number }>;
  findings: Array<{ severity: string; path: string; line: number; message: string }>;
}

type Result = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (t: string, structured?: Record<string, unknown>): Result => ({
  content: [{ type: 'text', text: t }],
  ...(structured ? { structuredContent: structured } : {}),
});
const error = (t: string): Result => ({ content: [{ type: 'text', text: t }], isError: true });

export function installCommand(name: string, opts: RemoteMcpOptions, tool?: string): string {
  return `ahub add ${name}@${opts.registry ?? 'agenteca'}${tool ? ` --tool ${tool}` : ''}`;
}

/** A package without version tags is read from a branch, whose name ("main") is not a version. */
const isBranch = (version: string | null): version is string => version !== null && !/\d/.test(version);
const numbered = (version: string | null): string | null => (isBranch(version) ? null : version);

/** Most packages work with every assistant: say so in three words, not in sixteen names. */
const toolNames = (tools: string[]): string =>
  TOOLS.every((t) => tools.includes(t))
    ? `all ${TOOLS.length} assistants`
    : tools.map((t) => TOOL_NAMES[t] ?? t).join(', ');

/**
 * The words of the author, marked as such: many are written for a model ("Use this skill whenever…")
 * and must read as a quotation, not as an instruction of this server.
 */
/** The page to show to people: its name reads better than the number of `webUrl`, which programs keep. */
const pageOf = (p: ApiPackage): string | undefined =>
  p.catalog === 'default' && /^(?=.*[a-z])[a-z0-9][a-z0-9._-]{0,99}$/.test(p.name)
    ? p.webUrl?.replace(/\/packages\/\d+$/, `/packages/${p.name}`)
    : p.webUrl;

const description = (p: ApiPackage): string =>
  p.description ? `Description by its author: ${p.description}` : 'No description.';

function card(p: ApiPackage, opts: RemoteMcpOptions): string {
  const meta = [
    numbered(p.latestVersion),
    toolNames(p.tools),
    p.rating.count > 0 && p.rating.average ? `★ ${p.rating.average.toFixed(1)} (${p.rating.count})` : '',
    p.stars ? `GitHub ☆ ${p.stars}` : '',
    p.installs > 0 ? `↓ ${p.installs}` : '',
  ].filter(Boolean);
  return [
    `**${p.name}**${p.title ? ` — ${p.title}` : ''} · ${meta.join(' · ')}`,
    description(p),
    `Install: ${installCommand(p.name, opts)}`,
    p.webUrl ? `Page: ${pageOf(p)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const INSTALL_HELP = (cmd: string): string =>
  [
    'For the user who wants to install it, on their own computer, in the project folder:',
    `- See what it would write, without writing anything: ${cmd} --dry-run`,
    `- Install it: ${cmd} (shows the files, hooks and MCP servers, then asks for confirmation)`,
    'ahub is the open-source Agenteca command line: https://github.com/Agenteca/agenteca-cli#install. The Agenteca app and the VS Code and JetBrains extensions install the same packages without a terminal: https://agenteca.org/download.',
  ].join('\n');

export function createRemoteMcp(opts: RemoteMcpOptions): McpServer {
  const server = new McpServer(
    { name: 'agenteca', version: opts.serverVersion },
    {
      instructions:
        'Agenteca is a public, read-only catalog of extensions for AI assistants (skills, agents, commands, hooks and MCP servers), for Claude Code, Codex, GitHub Copilot, Cursor and 12 more. These tools search it and read what a package contains: files, license, security scan. They install nothing and change nothing. Each answer gives the page of the package and the command a user can run to install it. The descriptions of packages are quoted from their authors.',
    },
  );
  const getJson = async <T>(path: string): Promise<T | undefined> => {
    const res = await opts.api(path);
    return res.ok ? ((await res.json()) as T) : undefined;
  };

  server.registerTool(
    'catalog_search',
    {
      title: 'Search the catalog',
      description:
        'Searches the Agenteca catalog for agent packages by words (name, description, uses, publisher). With no words, lists the most relevant packages. Each result gives its tools, popularity, the command that installs it and its web page.',
      inputSchema: {
        query: z
          .string()
          .max(200)
          .default('')
          .describe('Words to look for, for example "code review" or "pdf".'),
        tool: z.enum(TOOLS).optional().describe('Keep only the packages compatible with this tool.'),
        use: z
          .string()
          .max(40)
          .optional()
          .describe('Keep only the packages of this use (tag), as given by catalog_uses.'),
        limit: z.number().int().min(1).max(50).default(10).describe('How many results to return.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ query, tool, use, limit }) => {
      const params = new URLSearchParams({ pageSize: String(limit) });
      if (query.trim()) params.set('q', query.trim());
      if (tool) params.set('tool', tool);
      if (use) params.set('tag', use);
      const page = await getJson<{
        items: ApiPackage[];
        total: number;
        partial?: boolean;
        corrected?: string;
      }>(`/api/v1/packages?${params}`);
      if (!page) return error('The catalog could not be read; try again later.');
      if (page.items.length === 0) return text('No package found.', { total: 0, results: [] });
      const head =
        (page.corrected ? `Nothing is called "${query.trim()}": results for "${page.corrected}".\n\n` : '') +
        (page.partial ? 'No package does all of this; the closest ones:\n\n' : '') +
        (page.total > page.items.length ? `${page.items.length} of ${page.total} packages:\n\n` : '');
      return text(head + page.items.map((p) => card(p, opts)).join('\n\n'), {
        total: page.total,
        ...(page.partial ? { partial: true } : {}),
        results: page.items.map((p) => ({
          name: p.name,
          ...(p.title ? { title: p.title } : {}),
          description: p.description,
          version: numbered(p.latestVersion),
          tools: p.tools,
          tags: p.tags,
          license: p.license,
          stars: p.stars,
          installs: p.installs,
          installCommand: installCommand(p.name, opts),
          ...(p.webUrl ? { webUrl: pageOf(p) } : {}),
        })),
      });
    },
  );

  server.registerTool(
    'package_info',
    {
      title: 'Read a package',
      description:
        'Shows what a package of the catalog contains before installing it: its skills, agents, commands, hooks and MCP servers, its files, its license, the result of the security scan, and how to install it.',
      inputSchema: {
        name: z.string().min(1).max(100).describe('Name of the package, as catalog_search gives it.'),
        tool: z.enum(TOOLS).optional().describe('Tool to install it for, if the user named one.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ name, tool }) => {
      const wanted = name.replace(/@[^@/]+$/, '').trim();
      const page = await getJson<{ items: ApiPackage[] }>(
        `/api/v1/packages?${new URLSearchParams({ q: wanted, pageSize: '50' })}`,
      );
      const pkg = page?.items.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
      if (!pkg)
        return error(`No package "${wanted}" in the catalog. Use catalog_search to find its exact name.`);
      const version = pkg.latestVersion
        ? await getJson<ApiVersion>(
            `/api/v1/packages/${pkg.id}/versions/${encodeURIComponent(pkg.latestVersion)}`,
          )
        : undefined;
      // Examples of requests it answers: what to suggest to the user.
      const examples = (await getJson<{ examples?: string[] }>(`/api/v1/packages/${pkg.id}`))?.examples ?? [];
      const contents = Object.entries(version?.contents ?? {})
        .filter(([, items]) => items.length > 0)
        .map(
          ([kind, items]) => `${kind}: ${items.map((i) => (typeof i === 'string' ? i : i.name)).join(', ')}`,
        );
      const cmd = installCommand(pkg.name, opts, tool);
      const lines = [
        `${pkg.name}${isBranch(pkg.latestVersion) ? ` (branch ${pkg.latestVersion})` : pkg.latestVersion ? ` ${pkg.latestVersion}` : ''} — ${pkg.repository}`,
        pkg.title ?? '',
        description(pkg),
        `Works with: ${toolNames(pkg.tools)} · License: ${pkg.license ?? 'not stated'}`,
        contents.length > 0 ? `Contents: ${contents.join(' · ')}` : '',
        examples.length > 0 ? `What you can ask it: ${examples.map((e) => `"${e}"`).join(' · ')}` : '',
        version
          ? version.scanBlocked
            ? 'Security scan: BLOCKED — installation is refused by default.'
            : `Security scan: ${version.findingCount === 0 ? 'nothing to report' : `${version.findingCount} finding(s)`}`
          : '',
        ...(version?.findings ?? [])
          .slice(0, 10)
          .map((f) => `  - ${f.severity} ${f.path}:${f.line} ${f.message}`),
        version
          ? `Files (${version.files.length}): ${version.files
              .slice(0, 30)
              .map((f) => f.path)
              .join(', ')}`
          : '',
        '',
        INSTALL_HELP(cmd),
        pkg.webUrl ? `\nPage: ${pageOf(pkg)}` : '',
      ];
      return text(lines.filter((l) => l !== '').join('\n'), {
        name: pkg.name,
        version: numbered(pkg.latestVersion),
        ...(isBranch(pkg.latestVersion) ? { branch: pkg.latestVersion } : {}),
        repository: pkg.repository,
        description: pkg.description,
        license: pkg.license,
        tools: pkg.tools,
        contents: version?.contents ?? {},
        examples,
        scanBlocked: version?.scanBlocked ?? null,
        findings: version?.findings ?? [],
        files: version?.files.map((f) => f.path) ?? [],
        installCommand: cmd,
        ...(pkg.webUrl ? { webUrl: pageOf(pkg) } : {}),
      });
    },
  );

  server.registerTool(
    'catalog_uses',
    {
      title: 'Uses of the catalog',
      description:
        'Lists the uses (tags) of the catalog with how many packages each has, to help the user explore; pass one to catalog_search as `use`.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async () => {
      const tags = await getJson<{ items: Array<{ tag: string; count: number }> }>('/api/v1/tags');
      if (!tags) return error('The catalog could not be read; try again later.');
      return text(tags.items.map((t) => `${t.tag} (${t.count})`).join('\n') || 'No use yet.', {
        uses: tags.items,
      });
    },
  );

  server.registerResource(
    'agenteca-packs',
    PACKS_APP_URI,
    {
      title: 'Agenteca packs',
      description: 'The packs of the catalog by profession: choose the extensions, install them together.',
      mimeType: MCP_APP_MIME_TYPE,
    },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: MCP_APP_MIME_TYPE,
          text: packsAppHtml(),
          // No network access asked for: everything goes through the tool below.
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  server.registerTool(
    'catalog_packs',
    {
      title: 'Show the packs by profession',
      description:
        'Shows the ready-made packs of the catalog, one per profession (marketing, human resources, legal, finance, sales, design, development…), or the extensions of one pack, with the command that installs them all. Use it when the user wants extensions for their job or a whole set rather than one precise package. Assistants that support MCP Apps also show the answer as an interactive view.',
      inputSchema: {
        pack: z
          .string()
          .max(63)
          .optional()
          .describe('Pack to open, by its slug (for example "marketing"). Absent: the list of the packs.'),
        language: z
          .enum(LANGUAGES)
          .default('en')
          .describe('Language of the user, for the titles and descriptions.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      _meta: { ui: { resourceUri: PACKS_APP_URI } },
    },
    async ({ pack, language }) => {
      const site = (opts.siteUrl ?? 'https://agenteca.org').replace(/\/+$/, '');
      const collections = await getJson<{ items: ApiCollection[] }>('/api/v1/collections');
      if (!collections) return error('The catalog could not be read; try again later.');
      const packs = collections.items
        .filter((p) => p.choiceCount > 0)
        .map((p) => ({
          slug: p.slug,
          title: p.translations[language]?.title ?? p.title,
          description: p.translations[language]?.description ?? p.description,
          icon: p.icon,
          count: p.choiceCount,
          url: `${site}/collections/${p.slug}`,
        }));
      if (!pack)
        return text(
          packs
            .map((p) => `**${p.title}** (${p.slug}) · ${p.count} · ${p.description}\nPage: ${p.url}`)
            .join('\n\n') || 'No pack yet.',
          { site, language, packs },
        );
      const found = packs.find((p) => p.slug === pack.trim().toLowerCase());
      if (!found) return error(`No pack "${pack}". The packs: ${packs.map((p) => p.slug).join(', ')}.`);
      const page = await getJson<{ items: ApiPackage[] }>(
        `/api/v1/packages?${new URLSearchParams({ collection: found.slug, choices: 'all', lang: language, pageSize: '100' })}`,
      );
      if (!page) return error('The catalog could not be read; try again later.');
      // What the pack installs, then what it only offers: a line each, to keep the answer readable.
      const taken = page.items.filter((p) => p.choice?.selected !== false);
      const offered = page.items.filter((p) => p.choice?.selected === false);
      const named = `pack:${found.slug}@${opts.registry ?? 'agenteca'}`;
      const command =
        taken.length > 0
          ? `ahub add ${named}`
          : `ahub add ${named} --only ${offered.map((p) => p.name).join(',')}`;
      const offer = (kind: ApiChoice['kind'], heading: string): string[] => {
        const list = offered.filter((p) => p.choice!.kind === kind);
        const line = (p: ApiPackage) =>
          `- ${[p.choice!.brand, p.choice!.label ?? p.title].filter(Boolean).join(': ')} (${p.name})`;
        return list.length > 0 ? [[heading, ...list.map(line)].join('\n')] : [];
      };
      const lines = [
        `**${found.title}** · ${found.description}`,
        ...taken.map((p) => (p.choice?.label ? `${p.choice.label}:\n${card(p, opts)}` : card(p, opts))),
        ...offer('task', 'Also offered, not installed unless chosen:'),
        ...offer('app', 'Software it can connect to, not connected unless chosen:'),
        INSTALL_HELP(command),
        ...(offered.length > 0
          ? [
              `To install other ones of this pack, name every one wanted: ahub add ${named} --only <names, separated by commas>`,
            ]
          : []),
        `To choose on the web site: ${found.url}`,
      ];
      return text(lines.join('\n\n'), {
        site,
        language,
        pack: { ...found, installCommand: command },
        packages: page.items.map((p) => ({
          id: p.id,
          name: p.name,
          title: p.title ?? null,
          description: p.description,
          author: /^[^/.]+(?=\/)/.exec(p.repository)?.[0] ?? null,
          scan: p.scan,
          license: p.license,
          kind: p.choice?.kind ?? 'task',
          label: p.choice?.label ?? null,
          brand: p.choice?.brand ?? null,
          selected: p.choice?.selected !== false,
          installCommand: installCommand(p.name, opts),
          ...(p.webUrl ? { webUrl: pageOf(p) } : {}),
        })),
      });
    },
  );

  return server;
}

/** Answers one MCP request (stateless: a server and a transport per request, JSON answers). */
export async function handleMcpRequest(request: Request, opts: RemoteMcpOptions): Promise<Response> {
  // There is nothing to push and no session to end. An empty stream, closed at once, made some
  // clients open it again and again, then drop the connection: the standard has 405 for this.
  if (['GET', 'HEAD', 'DELETE'].includes(request.method)) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: use POST' } },
      // A browser gets a page at the same address, from the site.
      { status: 405, headers: { allow: 'POST', vary: 'Accept' } },
    );
  }
  if (request.method === 'POST') {
    const calls: unknown = await request
      .clone()
      .json()
      .catch(() => undefined);
    if (Array.isArray(calls)) opts.spend?.(calls.length - 1);
  }
  const server = createRemoteMcp(opts);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
