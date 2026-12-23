import { afterAll, describe, expect, it } from 'vitest';
import { AHUB_VERSION } from '@agenteca/core';
import { cleanupTmp, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const ID = 'github.com/acme/demo-pack';
const HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

async function setup({ tagged } = { tagged: true }) {
  const repo = await gitRepo(demoPackage('1.0.0'), tagged ? 'v1.0.0' : undefined);
  const h = await harness({ [ID]: repo });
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
    expect(tools.map((t) => t.name).sort()).toEqual(['catalog_search', 'catalog_uses', 'package_info']);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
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

  it('reads a package with its contents, scan and plan-first install steps', async () => {
    const { rpc } = await setup();
    const info = (
      await rpc('tools/call', { name: 'package_info', arguments: { name: 'demo-pack', tool: 'claude' } })
    ).result;
    expect(info.isError).toBeFalsy();
    expect(info.content[0].text).toContain('Security scan: nothing to report');
    expect(info.content[0].text).toContain('ahub add demo-pack@agenteca --tool claude --dry-run --json');
    expect(info.content[0].text).toContain('--yes --expect-plan <planHash>');
    expect(info.content[0].text).toContain(`npx -y @agenteca/cli@${AHUB_VERSION}`);
    expect(info.structuredContent.installCommand).toContain('--tool claude');
    expect(info.content[0].text).toContain('agents: reviewer');
    const missing = (await rpc('tools/call', { name: 'package_info', arguments: { name: 'unknown' } }))
      .result;
    expect(missing.isError).toBe(true);
    const uses = (await rpc('tools/call', { name: 'catalog_uses', arguments: {} })).result;
    expect(uses.content[0].text).toContain('code-review (1)');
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
