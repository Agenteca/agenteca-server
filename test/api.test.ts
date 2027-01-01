import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildOpenApiDocument,
  defaultAccessPolicy,
  defaultExtensions,
  openDb,
  type AuditEvent,
} from '../src/index.js';
import { cleanupTmp, commit, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);
const SOURCE = 'acme/demo-pack';
const ID = 'github.com/acme/demo-pack';

describe('catalogue', () => {
  it('indexes a repository, makes it searchable and shows its content before installation', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    const h = await harness({ [ID]: repo });

    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE, tags: ['relecture', 'qualité'] },
    });
    expect(created.status).toBe(201);
    expect(created.body.versions).toEqual(['1.1.0', '1.0.0']);
    expect(created.body.package).toMatchObject({
      catalog: 'default',
      name: 'demo-pack',
      source: 'acme/demo-pack#v1.1.0',
      repository: 'acme/demo-pack',
      description: 'Relecture de code assistée',
      license: 'Apache-2.0',
      tools: ['claude', 'cursor'],
      tags: ['relecture', 'qualité'],
      nativePlugin: false,
      latestVersion: '1.1.0',
      status: 'published',
      installCommand: 'ahub add acme/demo-pack#v1.1.0',
    });
    const id = created.body.package.id;

    // Public search, without authentication.
    const all = await h.call('GET', '/api/v1/packages');
    expect(all.body).toMatchObject({ total: 1, page: 1, pageSize: 20 });
    expect((await h.call('GET', '/api/v1/packages?q=relecture+code')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?q=QUALITÉ')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?q=absent')).body.total).toBe(0);
    expect((await h.call('GET', '/api/v1/packages?tool=cursor')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?tool=codex')).body.total).toBe(0);
    expect((await h.call('GET', '/api/v1/packages?tool=emacs')).status).toBe(400);
    expect((await h.call('GET', '/api/v1/packages?author=ACME')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?author=someone-else')).body.total).toBe(0);
    expect((await h.call('GET', '/api/v1/packages?author=a/b')).status).toBe(400);

    const versions = await h.call('GET', `/api/v1/packages/${id}/versions`);
    expect(versions.body.items.map((v: any) => [v.version, v.ref, v.scanBlocked])).toEqual([
      ['1.1.0', 'v1.1.0', false],
      ['1.0.0', 'v1.0.0', false],
    ]);
    expect(versions.body.items[0].commit).toMatch(/^[0-9a-f]{40}$/);
    expect(versions.body.items[0].treeSha256).toMatch(/^sha256:/);

    const detail = await h.call('GET', `/api/v1/packages/${id}/versions/1.1.0`);
    expect(detail.body.contents).toMatchObject({ agents: ['reviewer'], skills: [{ name: 'review' }] });
    expect(detail.body.files.map((f: any) => f.path)).toEqual([
      '.apm/agents/reviewer.agent.md',
      '.apm/skills/review/SKILL.md',
      'apm.yml',
    ]);
    const file = await h.call(
      'GET',
      `/api/v1/packages/${id}/versions/1.1.0/file?path=${encodeURIComponent('.apm/skills/review/SKILL.md')}`,
    );
    expect(file.body.content).toContain('Relit une modification (v1.1.0)');
    expect(
      (await h.call('GET', `/api/v1/packages/${id}/versions/v1.0.0/file?path=apm.yml`)).body.content,
    ).toContain('version: 1.0.0');
    expect((await h.call('GET', `/api/v1/packages/${id}/versions/9.9.9`)).status).toBe(404);
    expect((await h.call('GET', `/api/v1/packages/${id}/versions/1.1.0/file?path=absent`)).status).toBe(404);
    // Every file with its text in one request: what ahub reads to show a package without git.
    const bulk = await h.call('GET', `/api/v1/packages/${id}/versions/1.1.0/files`);
    expect(bulk.status).toBe(200);
    const byPath = new Map(
      bulk.body.files.map((f: { path: string; content: string | null }) => [f.path, f.content]),
    );
    expect([...byPath.keys()]).toEqual([
      '.apm/agents/reviewer.agent.md',
      '.apm/skills/review/SKILL.md',
      'apm.yml',
    ]);
    expect(byPath.get('.apm/skills/review/SKILL.md')).toContain('Relit une modification (v1.1.0)');
    expect(byPath.get('apm.yml')).toContain('version: 1.1.0');

    // Refresh after a new tag.
    await commit(repo, demoPackage('1.2.0'), 'v1.2.0');
    const refreshed = await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: h.tokens.editor });
    expect(refreshed.body.package.latestVersion).toBe('1.2.0');
    expect((await h.call('GET', `/api/v1/packages/${id}/versions`)).body.items).toHaveLength(3);
  });

  it('reports a version whose scan is blocking', async () => {
    const hidden = [...'evil'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    const repo = await gitRepo(
      demoPackage('1.0.0', {
        '.apm/agents/reviewer.agent.md': `---\ndescription: Piégé.\n---\nTexte${hidden}\n`,
      }),
      'v1.0.0',
    );
    const h = await harness({ [ID]: repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    const id = created.body.package.id;
    expect(created.body.package).toMatchObject({ status: 'blocked', scan: 'blocked' });
    expect(created.body.package.statusReason).toContain('security scan');
    // Blocked: hidden from the public, shown with its findings to the people who can fix it.
    expect((await h.call('GET', `/api/v1/packages/${id}`)).status).toBe(404);
    expect((await h.call('GET', '/api/v1/packages')).body.total).toBe(0);
    const detail = await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0`, { token: h.tokens.editor });
    expect(detail.body.scanBlocked).toBe(true);
    expect(detail.body.findings[0]).toMatchObject({ ruleId: 'AHUB-U001', severity: 'critical' });

    // A clean new tag publishes the package; the blocked version stays readable only by maintainers.
    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    const fixed = await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: h.tokens.editor });
    expect(fixed.body.package).toMatchObject({ status: 'published', latestVersion: '1.1.0', scan: 'clean' });
    expect((await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0/file?path=apm.yml`)).status).toBe(403);
    expect((await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0/files`)).status).toBe(403);
    expect(
      (
        await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0/file?path=apm.yml`, {
          token: h.tokens.editor,
        })
      ).status,
    ).toBe(200);
  });

  it('indexes the default branch when the repository has no tag', async () => {
    const repo = await gitRepo({ 'SKILL.md': '---\nname: solo\ndescription: Un skill seul.\n---\nCorps\n' });
    const h = await harness({ 'github.com/acme/solo': repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/solo' },
    });
    expect(created.body.package).toMatchObject({
      name: 'solo',
      latestVersion: 'main',
      source: 'acme/solo',
      tools: [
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
        'agent-skills',
      ],
    });
  });

  it('gives its maintainer a quality checklist and a badge for the README', async () => {
    const repo = await gitRepo({ 'SKILL.md': '---\nname: solo\ndescription: Un skill seul.\n---\nCorps\n' });
    const h = await harness({ 'github.com/acme/solo': repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/solo' },
    });
    const id = created.body.package.id;

    const quality = await h.call('GET', `/api/v1/packages/${id}/quality`);
    expect(quality.status).toBe(200);
    expect(quality.body).toEqual({
      passed: 2,
      total: 6,
      checks: [
        { id: 'scan', status: 'ok' },
        { id: 'versions', status: 'missing' },
        { id: 'description', status: 'partial' },
        { id: 'license', status: 'missing' },
        { id: 'readme', status: 'missing' },
        { id: 'tools', status: 'ok' },
      ],
    });
    const mine = await h.call('GET', '/api/v1/me/packages', { token: h.tokens.editor });
    expect(mine.body.items[0].quality).toEqual(quality.body);

    const badge = await h.call('GET', `/api/v1/packages/${id}/badge.svg`);
    expect(badge.status).toBe(200);
    expect(badge.body).toMatch(/^<svg [^>]*role="img" aria-label="Agenteca: 16 tools">/);
    expect((await h.call('GET', '/api/v1/packages/9999/badge.svg')).status).toBe(404);
  });

  it('keeps examples of requests per language, shows them in the details and searches them', async () => {
    const repo = await gitRepo({ 'SKILL.md': '---\nname: solo\ndescription: Un skill seul.\n---\nCorps\n' });
    const h = await harness({ 'github.com/acme/solo': repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/solo' },
    });
    const id = created.body.package.id;
    expect((await h.call('PUT', `/api/v1/packages/${id}/examples`, { body: { en: ['x'] } })).status).toBe(
      401,
    );
    const saved = await h.call('PUT', `/api/v1/packages/${id}/examples`, {
      token: h.tokens.editor,
      body: { en: ['Plan my week of meetings.', 'Sort my inbox.'], fr: ['Organise ma semaine de réunions.'] },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({
      en: ['Plan my week of meetings.', 'Sort my inbox.'],
      fr: ['Organise ma semaine de réunions.'],
    });
    expect((await h.call('GET', `/api/v1/packages/${id}?lang=fr`)).body.examples).toEqual([
      'Organise ma semaine de réunions.',
    ]);
    // A language without examples falls back to English.
    expect((await h.call('GET', `/api/v1/packages/${id}?lang=es`)).body.examples).toEqual([
      'Plan my week of meetings.',
      'Sort my inbox.',
    ]);
    // The examples are searched, in every language.
    expect((await h.call('GET', '/api/v1/packages?q=réunions')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?q=inbox')).body.total).toBe(1);
    // An empty list removes a language; the others stay.
    await h.call('PUT', `/api/v1/packages/${id}/examples`, { token: h.tokens.editor, body: { fr: [] } });
    expect((await h.call('GET', `/api/v1/packages/${id}/examples`)).body).toEqual({
      en: ['Plan my week of meetings.', 'Sort my inbox.'],
    });
  });

  it('keeps a clear name per language, serves it with the package and searches it', async () => {
    const repo = await gitRepo({ 'SKILL.md': '---\nname: solo\ndescription: Un skill seul.\n---\nCorps\n' });
    const h = await harness({ 'github.com/acme/solo': repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/solo' },
    });
    const id = created.body.package.id;
    expect(created.body.package.title).toBeNull();
    const url = `/api/v1/packages/${id}/titles`;
    expect((await h.call('PUT', url, { body: { en: 'x' } })).status).toBe(401);
    expect((await h.call('PUT', url, { token: h.tokens.editor, body: { en: 'x'.repeat(81) } })).status).toBe(
      400,
    );
    const saved = await h.call('PUT', url, {
      token: h.tokens.editor,
      body: { en: 'Draw org charts', fr: 'Dessiner des organigrammes' },
    });
    expect(saved.body).toEqual({ en: 'Draw org charts', fr: 'Dessiner des organigrammes' });
    const title = async (lang: string) =>
      (await h.call('GET', `/api/v1/packages/${id}${lang}`)).body.title as string;
    expect(await title('')).toBe('Draw org charts');
    expect(await title('?lang=fr')).toBe('Dessiner des organigrammes');
    // A language without a name of its own falls back to English.
    expect(await title('?lang=es')).toBe('Draw org charts');
    const found = await h.call('GET', '/api/v1/packages?q=organigramme&lang=fr');
    expect(found.body).toMatchObject({ total: 1, partial: false });
    expect(found.body.items[0].title).toBe('Dessiner des organigrammes');
    const mine = await h.call('GET', '/api/v1/me/packages?lang=fr', { token: h.tokens.editor });
    expect(mine.body.items[0].title).toBe('Dessiner des organigrammes');
    // Half of the request only: the closest package, said as such.
    expect((await h.call('GET', '/api/v1/packages?q=organigramme+licorne')).body).toMatchObject({
      total: 1,
      partial: true,
    });
    // A typing mistake: the closest known word is searched, and the answer says so.
    expect(found.body).not.toHaveProperty('corrected');
    const mistyped = await h.call('GET', '/api/v1/packages?q=organigrame');
    expect(mistyped.body).toMatchObject({ total: 1, partial: false });
    const swapped = await h.call('GET', '/api/v1/packages?q=organigarmme');
    expect(swapped.body).toMatchObject({ total: 1, partial: false, corrected: 'organigramme' });
    // `null` removes a language; the others stay.
    await h.call('PUT', url, { token: h.tokens.editor, body: { fr: null } });
    expect((await h.call('GET', url)).body).toEqual({ en: 'Draw org charts' });
    expect(await title('?lang=fr')).toBe('Draw org charts');
  });

  it('indexes the default branch when no tagged version holds the folder (monorepo)', async () => {
    // The tags version the command line of the repository; the skill folder came later.
    const repo = await gitRepo({ 'package.json': '{"name":"cli","version":"1.0.0"}\n' }, 'v1.0.0');
    await commit(repo, { 'skills/tool/SKILL.md': '---\nname: tool\ndescription: Un outil.\n---\nCorps\n' });
    const h = await harness({ 'github.com/acme/mono': repo });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/mono/skills/tool' },
    });
    expect(created.status).toBe(201);
    expect(created.body.package).toMatchObject({
      name: 'tool',
      latestVersion: 'main',
      source: 'acme/mono/skills/tool',
    });
    expect(created.body.skipped).toEqual([]);
    const missing = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/mono/skills/absent' },
    });
    expect([missing.status, missing.body.error.code]).toEqual([422, 'PACKAGE_INVALID']);
  });

  it('serves the description in the language of the visitor when it is translated', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ [ID]: repo });
    const id = (
      await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: SOURCE } })
    ).body.package.id as number;
    const put = (language: string, text: string, token = h.tokens.editor) =>
      h.call('PUT', `/api/v1/packages/${id}/descriptions/${language}`, { token, body: { text } });

    expect((await put('es', 'Revisión de código asistida', h.tokens.reader)).status).toBe(403);
    expect((await put('de', 'Code-Review')).status).toBe(400);
    const saved = await put('es', 'Revisión de código asistida');
    expect(saved.body).toMatchObject({ language: 'es', text: 'Revisión de código asistida', stale: false });

    expect((await h.call('GET', `/api/v1/packages/${id}?lang=es`)).body).toMatchObject({
      description: 'Revisión de código asistida',
      descriptionLanguage: 'es',
      originalDescription: 'Relecture de code assistée',
    });
    // No translation in this language, or none asked for: the published text.
    for (const query of ['?lang=zh', '?lang=en', '']) {
      expect((await h.call('GET', `/api/v1/packages/${id}${query}`)).body).toMatchObject({
        description: 'Relecture de code assistée',
        descriptionLanguage: null,
        originalDescription: null,
      });
    }
    const list = await h.call('GET', '/api/v1/packages?lang=es&q=revisión');
    expect(list.body.items.map((p: { description: string }) => p.description)).toEqual([
      'Revisión de código asistida',
    ]);
    // Every translation is searched: a request in Spanish finds the package whatever the page's language.
    expect((await h.call('GET', '/api/v1/packages?q=asistida')).body.total).toBe(1);

    // A new description makes the translation stale: it is no longer served.
    await h.call('PATCH', `/api/v1/packages/${id}`, {
      token: h.tokens.editor,
      body: { description: 'Relecture de code, par un collègue attentif.' },
    });
    expect((await h.call('GET', `/api/v1/packages/${id}?lang=es`)).body.description).toBe(
      'Relecture de code, par un collègue attentif.',
    );
    expect((await h.call('GET', `/api/v1/packages/${id}/descriptions`)).body).toMatchObject({
      original: 'Relecture de code, par un collègue attentif.',
      items: [{ language: 'es', stale: true }],
    });
    expect(
      (await h.call('DELETE', `/api/v1/packages/${id}/descriptions/es`, { token: h.tokens.editor })).status,
    ).toBe(200);
    expect((await h.call('GET', `/api/v1/packages/${id}/descriptions`)).body.items).toEqual([]);
  });

  it('keeps a translation when its author changes a few words of a long description', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ [ID]: repo });
    const id = (
      await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: SOURCE } })
    ).body.package.id as number;
    const describe = (description: string) =>
      h.call('PATCH', `/api/v1/packages/${id}`, { token: h.tokens.editor, body: { description } });
    const long = (sdks: string) =>
      `Build, deploy and operate applications: infrastructure as code, core services, databases, monitoring, messaging, SDKs (${sdks}), cost reviews.`;
    await describe(long('boto3, JS, Swift'));
    await h.call('PUT', `/api/v1/packages/${id}/descriptions/fr`, {
      token: h.tokens.editor,
      body: { text: 'Construisez et exploitez vos applications.' },
    });
    const inFrench = async () => (await h.call('GET', `/api/v1/packages/${id}?lang=fr`)).body;

    await describe(long('Java, boto3, JS, Swift'));
    expect(await inFrench()).toMatchObject({
      description: 'Construisez et exploitez vos applications.',
      descriptionLanguage: 'fr',
      originalDescription: long('Java, boto3, JS, Swift'),
    });
    expect((await h.call('GET', `/api/v1/packages/${id}/descriptions`)).body.items[0].stale).toBe(false);
    expect((await h.call('GET', '/api/v1/packages?q=exploitez')).body.total).toBe(1);

    // Compared with the text that was translated, not with the last one: small changes do not add up.
    await describe(long('Java, boto3, JS, Swift, Go, Rust, PHP'));
    expect((await inFrench()).descriptionLanguage).toBeNull();
    // One word is enough when it turns the sentence around.
    await describe(`Deprecated. ${long('boto3, JS, Swift')}`);
    expect((await inFrench()).descriptionLanguage).toBeNull();
    // Back to the text that was translated.
    await describe(long('boto3, JS, Swift'));
    expect((await inFrench()).descriptionLanguage).toBe('fr');
  });

  it('lets the publisher name a package and state its tools, and keeps them on refresh', async () => {
    // Two native plugins of different tools that both call themselves "agenteca".
    const plugin = (tool: string) => ({
      'plugin.json': JSON.stringify({
        name: 'agenteca',
        version: '0.1.0',
        description: `Plugin for ${tool}.`,
      }),
      'skills/hub/SKILL.md': '---\nname: hub\ndescription: Use the catalog.\n---\nBody\n',
    });
    const claude = await gitRepo(plugin('Claude Code'), 'v0.1.0');
    const codex = await gitRepo(plugin('Codex'), 'v0.1.0');
    const h = await harness({
      'github.com/acme/plugin-claude': claude,
      'github.com/acme/plugin-codex': codex,
    });
    const first = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/plugin-claude', tools: ['claude'] },
    });
    expect(first.body.package).toMatchObject({ name: 'agenteca', latestVersion: '0.1.0', tools: ['claude'] });

    const clash = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/plugin-codex' },
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toContain('"name" field');

    const named = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/plugin-codex', name: 'agenteca-codex', tools: ['codex'] },
    });
    expect(named.body.package).toMatchObject({ name: 'agenteca-codex', tools: ['codex'] });

    const refreshed = await h.call('POST', `/api/v1/packages/${first.body.package.id}/refresh`, {
      token: h.tokens.editor,
    });
    expect(refreshed.body.package.tools).toEqual(['claude']);
    const bad = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/plugin-codex', name: 'other', tools: ['emacs'] },
    });
    expect(bad.status).toBe(400);
  });

  it('refuses invalid or unreadable sources', async () => {
    const empty = await gitRepo({ 'README.md': 'rien' });
    const h = await harness({ 'github.com/acme/vide': empty });
    const local = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: './chemin/local' },
    });
    expect([local.status, local.body.error.code]).toEqual([422, 'SOURCE_INVALID']);
    const invalid = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/vide' },
    });
    expect([invalid.status, invalid.body.error.code]).toEqual([422, 'PACKAGE_INVALID']);
    expect((await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: {} })).status).toBe(400);
    expect((await h.call('GET', '/api/v1/packages')).body.total).toBe(0);
  });

  it('exports the catalog to the native marketplace formats', async () => {
    const plugin = await gitRepo(
      {
        '.claude-plugin/plugin.json': JSON.stringify({
          name: 'my-plugin',
          version: '1.0.0',
          description: 'Un plugin',
        }),
        'skills/s/SKILL.md': '---\nname: s\ndescription: S.\n---\n',
      },
      'v1.0.0',
    );
    const apm = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ 'github.com/acme/my-plugin': plugin, [ID]: apm });
    await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: 'acme/my-plugin' } });
    await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: SOURCE } });

    const claude = await h.call('GET', '/api/v1/catalogs/default/export/claude');
    expect(claude.body.path).toBe('.claude-plugin/marketplace.json');
    expect(claude.body.marketplace).toMatchObject({ name: 'default', owner: { name: 'Catalogue' } });
    expect(claude.body.marketplace.plugins).toEqual([
      {
        name: 'my-plugin',
        description: 'Un plugin',
        version: '1.0.0',
        source: { source: 'github', repo: 'acme/my-plugin', ref: 'v1.0.0' },
      },
    ]);
    expect(claude.body.skipped).toHaveLength(1);

    const codex = await h.call('GET', '/api/v1/catalogs/default/export/codex?all=true');
    expect(codex.body.path).toBe('.agents/plugins/marketplace.json');
    expect(codex.body.marketplace.plugins.map((p: any) => p.name)).toEqual(['demo-pack', 'my-plugin']);
    expect((await h.call('GET', '/api/v1/catalogs/default/export/copilot')).body.path).toBe(
      '.github/plugin/marketplace.json',
    );
    expect((await h.call('GET', '/api/v1/catalogs/default/export/emacs')).status).toBe(400);
  });
});

describe('what an installation leaves out', () => {
  it('says it of the automations that start a script of the package, and counts the others', async () => {
    const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
    const plugin = await gitRepo(
      {
        '.claude-plugin/plugin.json': '{"name":"kit","version":"1.0.0"}',
        'skills/s/SKILL.md': '---\nname: s\ndescription: S.\n---\n',
        'hooks/hooks.json': JSON.stringify({ hooks: { Stop: [hook('sh ${CLAUDE_PLUGIN_ROOT}/x.sh')] } }),
        'workflows/scan.js': "export const meta = { name: 'scan' }\n",
      },
      'v1.0.0',
    );
    const h = await harness({ 'github.com/acme/kit': plugin });
    const { body } = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: 'acme/kit' },
    });
    expect(body.package.contents).toMatchObject({ skills: 1, hooks: 0 });
    const version = await h.call('GET', `/api/v1/packages/${body.package.id}/versions/1.0.0`);
    expect(version.body.contents.hooks).toEqual([{ name: 'hooks', events: ['Stop'], notInstalled: 'all' }]);
    expect(version.body.contents.workflows).toEqual(['scan']);
    expect(version.body.files.map((f: { path: string }) => f.path)).toContain('workflows/scan.js');
  });
});

describe('accounts and roles', () => {
  it('opens and closes a session, without revealing whether an account exists', async () => {
    const h = await harness();
    const wrong = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'admin@example.test', password: 'faux' },
    });
    const unknown = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'personne@example.test', password: 'faux' },
    });
    expect([wrong.status, wrong.body.error.message]).toEqual([unknown.status, unknown.body.error.message]);
    expect(wrong.status).toBe(401);

    const login = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'ADMIN@example.test', password: 'mot-de-passe-admin' },
    });
    expect(login.status).toBe(200);
    expect(login.body.user).toMatchObject({ email: 'admin@example.test', role: 'admin' });
    expect(new Date(login.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect((await h.call('GET', '/api/v1/me', { token: login.body.token })).body.role).toBe('admin');
    // Tokens and passwords are never stored in clear.
    const stored =
      JSON.stringify(h.db.prepare('SELECT * FROM tokens').all()) +
      JSON.stringify(h.db.prepare('SELECT * FROM users').all());
    expect(stored).not.toContain(login.body.token);
    expect(stored).not.toContain('mot-de-passe-admin');

    expect((await h.call('POST', '/api/v1/auth/logout', { token: login.body.token })).status).toBe(200);
    expect((await h.call('GET', '/api/v1/me', { token: login.body.token })).status).toBe(401);
    expect((await h.call('GET', '/api/v1/me')).status).toBe(401);
    expect((await h.call('GET', '/api/v1/me', { token: 'ags_inconnu' })).body.error.code).toBe(
      'TOKEN_INVALID',
    );
  });

  it('refuses an expired session token', async () => {
    const h = await harness();
    const login = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'reader@example.test', password: 'mot-de-passe-reader' },
    });
    h.db.prepare("UPDATE tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'session'").run();
    expect((await h.call('GET', '/api/v1/me', { token: login.body.token })).status).toBe(401);
  });

  it('creates and revokes API tokens', async () => {
    const h = await harness();
    const created = await h.call('POST', '/api/v1/tokens', { token: h.tokens.editor, body: { name: 'ci' } });
    expect(created.status).toBe(201);
    expect((await h.call('GET', '/api/v1/me', { token: created.body.token })).body.role).toBe('editor');
    expect((await h.call('GET', '/api/v1/tokens', { token: h.tokens.editor })).body.items).toHaveLength(2);
    // A user only revokes their own tokens.
    expect(
      (await h.call('DELETE', `/api/v1/tokens/${created.body.id}`, { token: h.tokens.reader })).status,
    ).toBe(404);
    expect(
      (await h.call('DELETE', `/api/v1/tokens/${created.body.id}`, { token: h.tokens.editor })).status,
    ).toBe(200);
    expect((await h.call('GET', '/api/v1/me', { token: created.body.token })).status).toBe(401);
  });

  it('applies the three base roles', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ [ID]: repo });
    const body = { source: SOURCE };
    expect((await h.call('POST', '/api/v1/packages', { body })).status).toBe(401);
    expect((await h.call('POST', '/api/v1/packages', { token: h.tokens.reader, body })).status).toBe(403);
    const created = await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body });
    expect(created.status).toBe(201);
    const id = created.body.package.id;
    expect((await h.call('DELETE', `/api/v1/packages/${id}`, { token: h.tokens.reader })).status).toBe(403);
    expect(
      (await h.call('POST', '/api/v1/catalogs', { token: h.tokens.editor, body: { slug: 'x', name: 'X' } }))
        .status,
    ).toBe(403);
    expect((await h.call('GET', '/api/v1/users', { token: h.tokens.editor })).status).toBe(403);
    expect((await h.call('GET', '/api/v1/users', { token: h.tokens.admin })).body.items).toHaveLength(3);
    expect(
      (
        await h.call('POST', '/api/v1/users', {
          token: h.tokens.admin,
          body: { email: 'nouveau@example.test', password: 'court', role: 'reader' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call('POST', '/api/v1/users', {
          token: h.tokens.admin,
          body: { email: 'nouveau@example.test', password: 'un-mot-de-passe-long', role: 'reader' },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.call('POST', '/api/v1/users', {
          token: h.tokens.admin,
          body: { email: 'nouveau@example.test', password: 'un-mot-de-passe-long', role: 'reader' },
        })
      ).status,
    ).toBe(409);
    // The account that added a package can delete it.
    expect((await h.call('DELETE', `/api/v1/packages/${id}`, { token: h.tokens.editor })).status).toBe(200);
    expect((await h.call('GET', `/api/v1/packages/${id}`)).status).toBe(404);
  });

  it('finds a package by its name, for those who can read it only', async () => {
    const h = await harness({ [ID]: await gitRepo(demoPackage('1.0.0'), 'v1.0.0') });
    const added = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    const { id } = added.body.package;
    const at = '/api/v1/catalogs/default/packages';
    const byId = await h.call('GET', `/api/v1/packages/${id}`);
    const byName = await h.call('GET', `${at}/demo-pack`);
    expect(byName.status).toBe(200);
    expect(byName.body).toEqual(byId.body);
    for (const none of ['demo', 'DEMO-PACK', '%25', "demo-pack'--", String(id)])
      expect((await h.call('GET', `${at}/${encodeURIComponent(none)}`)).status).toBe(404);

    // Taken down: the same answer as for a name that does not exist, without its number.
    const taken = await h.call('POST', `/api/v1/packages/${id}/remove`, {
      token: h.tokens.admin,
      body: { reason: 'test' },
    });
    expect(taken.status).toBe(200);
    const [hidden, missing] = [await h.call('GET', `${at}/demo-pack`), await h.call('GET', `${at}/nothing`)];
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(JSON.parse(JSON.stringify(missing.body).replace('nothing', 'demo-pack')));
    expect((await h.call('GET', `${at}/demo-pack`, { token: h.tokens.editor })).body.id).toBe(id);
  });

  it('entirely hides a private catalog from non-members', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ [ID]: repo });
    expect(
      (
        await h.call('POST', '/api/v1/catalogs', {
          token: h.tokens.admin,
          body: { slug: 'interne', name: 'Interne', visibility: 'private' },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.call('POST', '/api/v1/catalogs', {
          token: h.tokens.admin,
          body: { slug: 'interne', name: 'Interne' },
        })
      ).status,
    ).toBe(409);
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.admin,
      body: { source: SOURCE, catalog: 'interne' },
    });
    const id = created.body.package.id;

    // Anonymous user and non-member global editor: the catalog does not exist for them.
    for (const token of [undefined, h.tokens.editor, h.tokens.reader]) {
      const opts = token ? { token } : {};
      expect((await h.call('GET', '/api/v1/catalogs', opts)).body.items.map((c: any) => c.slug)).toEqual([
        'default',
      ]);
      expect((await h.call('GET', '/api/v1/catalogs/interne', opts)).status).toBe(404);
      expect((await h.call('GET', '/api/v1/packages', opts)).body.total).toBe(0);
      expect((await h.call('GET', `/api/v1/packages/${id}`, opts)).status).toBe(404);
      const named = await h.call('GET', '/api/v1/catalogs/interne/packages/demo-pack', opts);
      expect([named.status, named.body.error.message]).toEqual([404, 'catalog "interne" not found']);
      expect(
        (await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0/file?path=apm.yml`, opts)).status,
      ).toBe(404);
      expect((await h.call('GET', '/api/v1/catalogs/interne/export/claude', opts)).status).toBe(404);
    }
    expect(
      (
        await h.call('POST', '/api/v1/packages', {
          token: h.tokens.editor,
          body: { source: SOURCE, catalog: 'interne' },
        })
      ).status,
    ).toBe(404);

    // The reader becomes an editor member of this catalog only.
    expect(
      (
        await h.call('PUT', `/api/v1/catalogs/interne/members/${h.userIds.reader}`, {
          token: h.tokens.editor,
          body: { role: 'editor' },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.call('PUT', `/api/v1/catalogs/interne/members/${h.userIds.reader}`, {
          token: h.tokens.admin,
          body: { role: 'editor' },
        })
      ).status,
    ).toBe(200);
    expect((await h.call('GET', '/api/v1/packages', { token: h.tokens.reader })).body.total).toBe(1);
    expect((await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: h.tokens.reader })).status).toBe(
      200,
    );
    expect(
      (await h.call('POST', '/api/v1/packages', { token: h.tokens.reader, body: { source: SOURCE } })).status,
    ).toBe(403);
    expect(
      (
        await h.call('DELETE', `/api/v1/catalogs/interne/members/${h.userIds.reader}`, {
          token: h.tokens.admin,
        })
      ).status,
    ).toBe(200);
    expect((await h.call('GET', '/api/v1/packages', { token: h.tokens.reader })).body.total).toBe(0);
  });

  it('decides access through the default policy', () => {
    const pub = { id: 1, slug: 'p', visibility: 'public' as const };
    const priv = { id: 2, slug: 'q', visibility: 'private' as const };
    const u = (role: 'admin' | 'editor' | 'reader') => ({ id: 1, email: 'x', role });
    expect(defaultAccessPolicy.can(null, 'package.read', pub)).toBe(true);
    expect(defaultAccessPolicy.can(null, 'package.read', priv)).toBe(false);
    expect(defaultAccessPolicy.can(u('editor'), 'package.read', priv)).toBe(false);
    expect(defaultAccessPolicy.can(u('reader'), 'package.read', priv, 'reader')).toBe(true);
    expect(defaultAccessPolicy.can(u('reader'), 'package.publish', priv, 'reader')).toBe(false);
    expect(defaultAccessPolicy.can(u('reader'), 'package.publish', pub, 'editor')).toBe(true);
    expect(defaultAccessPolicy.can(u('admin'), 'package.delete', priv)).toBe(true);
    expect(defaultAccessPolicy.can(u('editor'), 'catalog.create')).toBe(false);
  });
});

describe('premium extension points', () => {
  it('lets a module replace the access policy, the validation and the log', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const events: AuditEvent[] = [];
    const h = await harness(
      { [ID]: repo },
      {
        ...defaultExtensions(),
        edition: 'test',
        auditSink: { record: (e) => void events.push(e) },
        publishGate: { review: async () => ({ decision: 'pending' }) },
      },
    );
    expect((await h.call('GET', '/healthz')).body).toEqual({
      status: 'ok',
      version: '0.2.0',
      edition: 'test',
    });
    const created = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    expect(created.body.package.status).toBe('pending');
    // Awaiting validation: invisible to the public, visible to whoever can publish.
    expect((await h.call('GET', '/api/v1/packages')).body.total).toBe(0);
    expect((await h.call('GET', `/api/v1/packages/${created.body.package.id}`)).status).toBe(404);
    expect(
      (await h.call('GET', `/api/v1/packages/${created.body.package.id}`, { token: h.tokens.editor })).status,
    ).toBe(200);
    await h.call('POST', '/api/v1/packages', { token: h.tokens.reader, body: { source: SOURCE } });
    expect(events.map((e) => [e.action, e.outcome, e.actor])).toEqual([
      ['package.publish', 'success', 'editor@example.test'],
      ['package.publish', 'denied', 'reader@example.test'],
    ]);
  });
});

describe('contrat OpenAPI', () => {
  it('serves an OpenAPI 3.1 document identical to the committed file', async () => {
    const h = await harness();
    const served = await h.call('GET', '/api/v1/openapi.json');
    expect(served.status).toBe(200);
    expect(served.body.openapi).toBe('3.1.0');
    expect(Object.keys(served.body.paths)).toContain('/api/v1/packages/{id}/versions/{version}/file');
    expect(Object.keys(served.body.paths)).toContain('/api/v1/packages/{id}/versions/{version}/files');
    expect(served.body.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    const db = openDb(':memory:');
    const committed = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    // If this test fails after an API change: "npm run openapi", then update the version and the CHANGELOG.
    expect(JSON.parse(JSON.stringify(buildOpenApiDocument(db)))).toEqual(committed);
  });

  it('answers unknown routes in JSON', async () => {
    const h = await harness();
    const r = await h.call('GET', '/api/v1/inconnu');
    expect([r.status, r.body.error.code]).toEqual([404, 'NOT_FOUND']);
  });
});
