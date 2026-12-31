import { Script } from 'node:vm';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanupTmp, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const ID = 'github.com/acme/demo-pack';
const HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

async function setup({ tagged = true, webUrl }: { tagged?: boolean; webUrl?: string } = {}) {
  const repo = await gitRepo(demoPackage('1.0.0'), tagged ? 'v1.0.0' : undefined);
  const h = await harness({ [ID]: repo }, undefined, webUrl ? { webUrl } : {});
  const created = await h.call('POST', '/api/v1/packages', {
    token: h.tokens.editor,
    body: { source: 'acme/demo-pack', tags: ['code-review'] },
  });
  expect(created.status).toBe(201);
  let id = 0;
  const rpc = async (method: string, params?: unknown) => {
    const res = await h.call('POST', '/mcp', {
      headers: HEADERS,
      body: { jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) },
    });
    expect(res.status).toBe(200);
    return res.body;
  };
  return { h, rpc };
}

describe('remote MCP server (/mcp)', () => {
  it('introduces itself and lists read-only tools', async () => {
    const { rpc } = await setup();
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(init.result.serverInfo.name).toBe('agenteca');
    const tools = (await rpc('tools/list')).result.tools as Array<{
      name: string;
      annotations: { readOnlyHint: boolean };
    }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      'catalog_packs',
      'catalog_search',
      'catalog_uses',
      'package_info',
    ]);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it('says that it has no stream to open and no session to end', async () => {
    const { h } = await setup();
    for (const method of ['GET', 'DELETE']) {
      const res = await h.call(method, '/mcp', { headers: { accept: 'text/event-stream' } });
      expect(res.status).toBe(405);
      expect(res.body).toMatchObject({ jsonrpc: '2.0', id: null });
    }
  });

  it('searches the catalog, by words or by publisher, and gives the install command', async () => {
    const { rpc } = await setup();
    const found = (await rpc('tools/call', { name: 'catalog_search', arguments: { query: 'relecture' } }))
      .result;
    expect(found.content[0].text).toContain('**demo-pack**');
    expect(found.structuredContent.results[0].installCommand).toBe('ahub add demo-pack@agenteca');
    const byPublisher = (await rpc('tools/call', { name: 'catalog_search', arguments: { query: 'acme' } }))
      .result;
    expect(byPublisher.structuredContent.total).toBe(1);
    const none = (
      await rpc('tools/call', { name: 'catalog_search', arguments: { query: 'nothing-like-this' } })
    ).result;
    expect(none.content[0].text).toBe('No package found.');
  });

  it('gives the page of a package by its name', async () => {
    const { h, rpc } = await setup({ webUrl: 'https://hub.example' });
    const page = 'https://hub.example/packages/demo-pack';
    for (const [name, args] of [
      ['catalog_search', { query: 'demo' }],
      ['package_info', { name: 'demo-pack' }],
    ] as const) {
      const { content, structuredContent } = (await rpc('tools/call', { name, arguments: args })).result;
      expect(content[0].text, name).toContain(`Page: ${page}`);
      expect((structuredContent.results?.[0] ?? structuredContent).webUrl, name).toBe(page);
    }
    // Programs keep the number: the apps already installed read it to share a selection.
    const { id, webUrl } = (await h.call('GET', '/api/v1/packages')).body.items[0];
    expect(webUrl).toBe(`https://hub.example/packages/${id}`);
  });

  it('gives the version of a package, never the name of a branch in its place', async () => {
    const read = async (rpc: Awaited<ReturnType<typeof setup>>['rpc']) => ({
      search: (await rpc('tools/call', { name: 'catalog_search', arguments: { query: 'demo' } })).result,
      info: (await rpc('tools/call', { name: 'package_info', arguments: { name: 'demo-pack' } })).result,
    });
    const tagged = await read((await setup()).rpc);
    expect(tagged.search.structuredContent.results[0].version).toMatch(/1\.0\.0/);
    expect(tagged.info.structuredContent.version).toMatch(/1\.0\.0/);
    expect(tagged.info.structuredContent).not.toHaveProperty('branch');

    const untagged = await read((await setup({ tagged: false })).rpc);
    expect(untagged.search.structuredContent.results[0].version).toBeNull();
    expect(untagged.search.content[0].text).not.toContain('· main ·');
    expect(untagged.info.structuredContent).toMatchObject({ version: null, branch: 'main' });
    expect(untagged.info.content[0].text).toContain('demo-pack (branch main) — ');
  });

  it('describes the catalog without telling the assistant to run anything', async () => {
    const { rpc } = await setup();
    const { instructions } = (
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '0' },
      })
    ).result;
    const { tools } = (await rpc('tools/list')).result as {
      tools: Array<{ name: string; title: string; description: string }>;
    };
    for (const words of [instructions, ...tools.map((t) => t.description)])
      expect(words).not.toMatch(/npx|--yes|\brun the\b|do not|\bjust say\b/i);
    for (const t of tools) {
      expect(t.title).toBeTruthy();
      expect(t.name.length).toBeLessThanOrEqual(64);
    }
    const found = (await rpc('tools/call', { name: 'catalog_search', arguments: { query: 'demo' } })).result;
    expect(found.content[0].text).toContain('Description by its author: ');
  });

  it('reads a package with its contents, its scan and how the user installs it', async () => {
    const { rpc } = await setup();
    const info = (
      await rpc('tools/call', { name: 'package_info', arguments: { name: 'demo-pack', tool: 'claude' } })
    ).result;
    expect(info.isError).toBeFalsy();
    expect(info.content[0].text).toContain('Security scan: nothing to report');
    expect(info.content[0].text).toContain('ahub add demo-pack@agenteca --tool claude --dry-run');
    expect(info.content[0].text).toContain('then asks for confirmation');
    expect(info.content[0].text).not.toMatch(/npx|--yes/);
    expect(info.structuredContent.installCommand).toContain('--tool claude');
    expect(info.content[0].text).toContain('agents: reviewer');
    const missing = (await rpc('tools/call', { name: 'package_info', arguments: { name: 'unknown' } }))
      .result;
    expect(missing.isError).toBe(true);
    const uses = (await rpc('tools/call', { name: 'catalog_uses', arguments: {} })).result;
    expect(uses.content[0].text).toContain('code-review (1)');
  });
});

describe('packs in the conversation (MCP Apps)', () => {
  const withPack = async () => {
    const { h, rpc } = await setup();
    await h.call('PUT', '/api/v1/collections/writing', {
      token: h.tokens.admin,
      body: {
        title: 'Writing',
        description: 'Write better.',
        translations: { fr: { title: 'Écriture', description: 'Écrire mieux.' } },
        icon: 'pen',
        packages: [1],
      },
    });
    const packs = async (args: unknown) =>
      (await rpc('tools/call', { name: 'catalog_packs', arguments: args })).result;
    return { h, rpc, packs };
  };

  it('links its tool to a page of its own, which asks for no network access', async () => {
    const { rpc } = await setup();
    const { tools } = (await rpc('tools/list')).result;
    const linked = tools.filter((t: { _meta?: { ui?: unknown } }) => t._meta?.ui);
    expect(linked.map((t: { name: string }) => t.name)).toEqual(['catalog_packs']);
    const uri = linked[0]._meta.ui.resourceUri as string;
    expect((await rpc('resources/list')).result.resources).toEqual([
      expect.objectContaining({ uri, mimeType: 'text/html;profile=mcp-app' }),
    ]);
    const [page] = (await rpc('resources/read', { uri })).result.contents;
    expect(page).toMatchObject({ uri, mimeType: 'text/html;profile=mcp-app' });
    expect(page._meta.ui.csp).toBeUndefined();
    const html = page.text as string;
    expect(html).not.toMatch(/innerHTML|<(script|link|img)[^>]+(src|href)=/);
    const script = /<script>\n([\s\S]+)<\/script>/.exec(html)![1]!;
    expect(() => new Script(script)).not.toThrow();
  });

  it('lists the packs, then gives the extensions of one with the command that installs them all', async () => {
    const { h, packs } = await withPack();
    const all = await packs({ language: 'fr' });
    expect(all.structuredContent).toMatchObject({
      site: 'https://agenteca.org',
      language: 'fr',
      packs: [{ slug: 'writing', title: 'Écriture', description: 'Écrire mieux.', icon: 'pen', count: 1 }],
    });
    const one = await packs({ pack: 'writing' });
    expect(one.structuredContent.pack).toMatchObject({
      title: 'Writing',
      installCommand: 'ahub add pack:writing@agenteca',
    });
    expect(one.structuredContent.packages).toEqual([
      expect.objectContaining({ id: 1, name: 'demo-pack', author: 'acme', scan: 'clean', selected: true }),
    ]);
    // Without the page, the text says as much.
    expect(one.content[0].text).toContain('ahub add pack:writing@agenteca');
    expect(one.content[0].text).toContain('https://agenteca.org/collections/writing');
    // A pack that only offers: nothing installed unless chosen.
    await h.call('PUT', '/api/v1/collections/writing', {
      token: h.tokens.admin,
      body: {
        title: 'Writing',
        choices: [{ id: 1, kind: 'app', brand: 'Notes', labels: { en: 'Pages' }, selected: false }],
      },
    });
    const offer = await packs({ pack: 'writing' });
    expect(offer.content[0].text).toContain('- Notes: Pages (demo-pack)');
    expect(offer.structuredContent.packages[0]).toMatchObject({ brand: 'Notes', selected: false });
    const none = await packs({ pack: 'cooking' });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toContain('writing');
  });
});

describe('OpenCode skill catalog (/opencode/skills/)', () => {
  it('serves an index and the Agenteca skill', async () => {
    const h = await harness();
    const index = await h.call('GET', '/opencode/skills/index.json');
    expect(index.status).toBe(200);
    expect(index.body.skills).toEqual([
      { name: 'hub', version: expect.stringMatching(/^[0-9a-f]{12}$/), files: ['SKILL.md'] },
    ]);
    const skill = await h.call('GET', '/opencode/skills/hub/SKILL.md');
    expect(skill.status).toBe(200);
    expect(skill.body).toMatch(/^---\nname: hub\n/);
    expect(skill.body).toContain('https://agenteca.org/mcp');
  });
});

describe('OpenAI domain verification (/.well-known/openai-apps-challenge)', () => {
  it('serves the configured token as plain text, and nothing without one', async () => {
    const without = await harness();
    expect((await without.call('GET', '/.well-known/openai-apps-challenge')).status).toBe(404);
    const h = await harness({}, undefined, { openaiAppsChallenge: 'tok-123' });
    const res = await h.call('GET', '/.well-known/openai-apps-challenge');
    expect(res.status).toBe(200);
    // A token of digits would parse as JSON: compare as text.
    expect(String(res.body)).toBe('tok-123');
  });
});
