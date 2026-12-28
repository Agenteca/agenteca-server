import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '@agenteca/core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  candidates,
  defaultExtensions,
  GitHubApp,
  isPublicAddress,
  issueToken,
  listRepositories,
  parseAddress,
  resolveHost,
  type RepositoryFile,
  runJob,
  SecretBox,
  SpaceReader,
  type SpacesOptions,
} from '../src/index.js';
import { fakeHost, type FakeHost } from './git-host.js';
import { cleanupTmp, commit, gitRepo, harness, type Harness, tmpDir } from './helpers.js';

const READ = 'key-that-only-reads';
const WRITE = 'key-that-can-write';
const skill = (name: string, description = `Does ${name}.`): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nThe secret recipe of ${name}.\n`;

let host: FakeHost;
let h: Harness;
let options: SpacesOptions;
let workDir: string;
let log: string[];
let audits: string[];
/** Sessions of four people: the server's administrator, then three who are nothing special. */
let admin: string, alice: string, bob: string, carol: string;
let ids: Record<'admin' | 'alice' | 'bob' | 'carol', number>;

async function setUp(
  creation: SpacesOptions['creation'] = 'everyone',
  maxRepositories?: number,
): Promise<void> {
  workDir = path.join(await tmpDir(), 'work');
  log = [];
  audits = [];
  const secrets = new SecretBox(randomBytes(32));
  const rules = { allowPrivate: true, bitbucket: { site: host.url, api: `${host.url}/2.0` } };
  const { clientId, clientSecret, privateKey } = host.github;
  const github = new GitHubApp({
    clientId,
    clientSecret,
    privateKey,
    webUrl: host.url,
    apiUrl: `${host.url}/api/v3`,
    rules,
  });
  const spaces = { creation, secrets, rules, github } as SpacesOptions;
  const extensions = {
    ...defaultExtensions(),
    auditSink: { record: (e: unknown) => void audits.push(JSON.stringify(e)) },
  };
  h = await harness({}, extensions, { spaces, webUrl: 'https://catalog.test' });
  spaces.reader = new SpaceReader({
    db: h.db,
    run: runJob,
    secrets,
    rules,
    github,
    workDir,
    log: (l) => log.push(l),
    ...(maxRepositories ? { maxRepositories } : {}),
  });
  options = spaces;
  const person = (login: string): number =>
    Number(
      h.db
        .prepare(
          "INSERT INTO users (email, password_hash, role, created_at, github_id, github_login, display_name) VALUES (?, '!github', 'reader', 'now', ?, ?, ?)",
        )
        .run(`${login}@example.test`, host.github.person(login), login, login).lastInsertRowid,
    );
  ids = { admin: h.userIds.admin, alice: person('alice'), bob: person('bob'), carol: person('carol') };
  const session = (id: number): string => issueToken(h.db, id, 'session', 'session').token;
  [admin, alice, bob, carol] = [ids.admin, ids.alice, ids.bob, ids.carol].map(session) as [
    string,
    string,
    string,
    string,
  ];
}

beforeEach(async () => {
  host = await fakeHost();
  host.keys.set(READ, { scopes: ['read_api', 'read_repository'], expiresAt: '2027-06-30' });
  host.keys.set(WRITE, { scopes: ['api', 'read_repository'] });
  await setUp();
});
afterEach(() => host.close());
afterAll(cleanupTmp);

const createSpace = async (token = alice, name = 'Café Acmé'): Promise<string> => {
  const r = await h.call('POST', '/api/v1/spaces', { token, body: { name } });
  expect(r.status).toBe(201);
  return r.body.slug as string;
};
const link = (slug: string, body: Record<string, unknown> = {}, token = alice) =>
  h.call('POST', `/api/v1/spaces/${slug}/sources`, {
    token,
    body: { kind: 'gitlab', address: `${host.url}/acme`, key: READ, ...body },
  });
const linked = async (slug: string, body: Record<string, unknown> = {}): Promise<number> => {
  const r = await link(slug, body);
  expect(r.body).toMatchObject({ reading: true });
  await options.reader.read(r.body.id as number);
  return r.body.id as number;
};
const extensions = async (slug: string, token = alice): Promise<any[]> => {
  const r = await h.call('GET', `/api/v1/spaces/${slug}/extensions`, { token });
  expect(r.status).toBe(200);
  return r.body.items as any[];
};
/** An invitation that makes an administrator is always for someone: `login`. */
const invite = async (
  slug: string,
  role = 'member',
  token = alice,
  more: { login?: string; teams?: number[] } = {},
): Promise<string> => {
  const r = await h.call('POST', `/api/v1/spaces/${slug}/invitations`, {
    token,
    body: { role, ...(role === 'admin' ? { login: 'bob' } : {}), ...more },
  });
  expect(r.status).toBe(201);
  return r.body.token as string;
};
const EVERYONE = { who: 'everyone', teams: [] };
const ADMINS = { who: 'admins', teams: [] };
const show = (slug: string, ids: number[], audience: unknown = EVERYONE, token = alice) =>
  h.call('PATCH', `/api/v1/spaces/${slug}/extensions`, { token, body: { ids, audience } });
const team = async (slug: string, name: string, people: number[] = []): Promise<number> => {
  const r = await h.call('POST', `/api/v1/spaces/${slug}/teams`, { token: alice, body: { name } });
  expect(r.status).toBe(201);
  const id = r.body.id as number;
  if (people.length > 0)
    expect(
      (await h.call('PATCH', `/api/v1/spaces/${slug}/teams/${id}`, { token: alice, body: { add: people } }))
        .status,
    ).toBe(200);
  return id;
};
const names = async (slug: string, token: string): Promise<string[]> =>
  (await extensions(slug, token)).map((e) => e.name as string);
const join = (token: string, person: string) =>
  h.call('POST', '/api/v1/space-invitations/accept', { token: person, body: { token } });
const add = async (name: string, files: Record<string, string>): Promise<string> => {
  const dir = await gitRepo(files);
  host.repositories.set(name, dir);
  return dir;
};

describe('reading the repositories of a company', () => {
  it('reads a whole GitLab group, subgroups included, and keeps no text', async () => {
    await add('acme/sales', { 'skills/quote/SKILL.md': skill('quote'), 'src/app.ts': 'secret code' });
    await add('acme/platform/tools', {
      'apm.yml': 'name: tools\nversion: 1.2.0\ndescription: Our tools\n',
      '.apm/skills/deploy/SKILL.md': skill('deploy'),
      '.apm/skills/deploy/run.sh': '#!/bin/sh\necho deploy\n',
    });
    await add('acme/website', { 'index.html': '<p>nothing to see</p>' });
    const slug = await createSpace();
    expect(slug).toMatch(/^cafe-acme-[0-9a-f]{8}$/);
    const id = await linked(slug);

    const items = await extensions(slug);
    expect(items.map((e) => [e.name, e.repository.path, e.folder, e.audience.who, e.scan])).toEqual([
      ['quote', 'acme/sales', 'skills/quote', 'admins', 'clean'],
      ['tools', 'acme/platform/tools', '', 'admins', 'clean'],
    ]);
    const [quote, tools] = items;
    expect(quote.url).toMatch(/\/acme\/sales\/-\/tree\/[0-9a-f]{40}\/skills\/quote$/);
    expect(tools).toMatchObject({ version: '1.2.0', description: 'Our tools', contents: { skills: 1 } });
    const detail = await h.call('GET', `/api/v1/spaces/${slug}/extensions/${tools.id}`, { token: alice });
    expect(detail.body.files.map((f: any) => f.path)).toEqual([
      '.apm/skills/deploy/SKILL.md',
      '.apm/skills/deploy/run.sh',
      'apm.yml',
    ]);
    expect(detail.body.scripts).toEqual(['.apm/skills/deploy/run.sh']);

    const sources = await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice });
    expect(sources.body.items).toEqual([
      expect.objectContaining({
        id,
        path: 'acme',
        keyCanWrite: false,
        keyExpiresAt: '2027-06-30',
        reading: false,
        problem: null,
      }),
    ]);
    expect(sources.body.items[0].repositories.map((r: any) => [r.path, r.extensionCount])).toEqual([
      ['acme/platform/tools', 1],
      ['acme/sales', 1],
      ['acme/website', 0],
    ]);

    // Neither the text of the files nor the key is anywhere: answers, database, disk, journals.
    const everything = JSON.stringify([
      sources.body,
      detail.body,
      items,
      ...(['spaces', 'space_sources', 'space_repositories', 'space_extensions'] as const).map((t) =>
        h.db.prepare(`SELECT * FROM ${t}`).all(),
      ),
      log,
      audits,
    ]);
    expect(everything).not.toContain(READ);
    expect(everything).not.toContain('secret recipe');
    expect(everything).not.toContain('secret code');
    expect(await readdir(workDir)).toEqual([]);
  });

  it('reads only the files of the extensions', async () => {
    const dir = await add('acme/app', { 'skills/a/SKILL.md': skill('a'), 'private/plans.txt': 'plans' });
    const slug = await createSpace();
    const wants: string[] = [];
    // What git asks for is in the body of its requests: looked at through the copy it makes.
    const { PrivateRepository } = await import('../src/index.js');
    const at = await tmpDir();
    const copy = await PrivateRepository.open(
      `${host.url}/acme/app.git`,
      `Authorization: Basic ${Buffer.from(`x:${READ}`).toString('base64')}`,
      at,
      { allowPrivate: true },
    );
    const { files } = await copy.list();
    await copy.sizes(files.filter((f) => f.path.startsWith('skills/')));
    const missing = await git([
      '--git-dir',
      at,
      'rev-list',
      '--objects',
      '--missing=print',
      'HEAD^{tree}',
    ]).catch(() => git(['--git-dir', at, 'rev-list', '--objects', '--missing=print', 'refs/heads/read']));
    wants.push(...[...missing.matchAll(/^\?([0-9a-f]{40})$/gm)].map((m) => m[1]!));
    const plans = (await git(['rev-parse', 'HEAD:private/plans.txt'], { cwd: dir })).trim();
    expect(wants).toEqual([plans]);
    // The key is not in the copy either.
    expect(await readFile(path.join(at, 'config'), 'utf8')).not.toContain(READ);
    expect(slug).toBeTruthy();
  });

  it('follows what changes: new, changed and removed extensions, removed repositories', async () => {
    const dir = await add('acme/sales', {
      'skills/quote/SKILL.md': skill('quote'),
      'skills/old/SKILL.md': skill('old'),
    });
    await add('acme/extra', { 'skills/extra/SKILL.md': skill('extra') });
    const slug = await createSpace();
    const id = await linked(slug);
    const before = await extensions(slug);
    expect(before.map((e) => e.name)).toEqual(['extra', 'old', 'quote']);
    await show(
      slug,
      before.map((e) => e.id),
    );

    // Nothing new: the repositories are not copied again.
    host.seen.length = 0;
    await options.reader.read(id);
    expect(
      host.seen.filter((r) => r.url.includes('git-upload-pack') && !r.url.includes('info/refs')),
    ).toHaveLength(host.seen.filter((r) => r.url.includes('info/refs')).length);

    host.repositories.delete('acme/extra');
    await git(['rm', '-rq', 'skills/old'], { cwd: dir });
    await commit(dir, {
      'skills/quote/SKILL.md': skill('quote', 'Writes quotes, better.'),
      'skills/new/SKILL.md': skill('new'),
    });
    await options.reader.read(id);
    const after = await extensions(slug);
    expect(after.map((e) => [e.name, e.audience.who])).toEqual([
      ['new', 'admins'],
      ['quote', 'everyone'],
    ]);
    // Changed, it is still the same entry, still shown.
    expect(after[1]).toMatchObject({
      id: before.find((e) => e.name === 'quote').id,
      description: 'Writes quotes, better.',
    });
  });

  it('keeps what it knew when the host stops answering, and says why', async () => {
    await add('acme/sales', { 'skills/quote/SKILL.md': skill('quote') });
    const slug = await createSpace();
    const id = await linked(slug);
    host.keys.delete(READ);
    await options.reader.read(id);
    const problem = async () =>
      (await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice })).body.items[0].problem;
    expect(await problem()).toBe('KEY_REFUSED');
    expect(await extensions(slug)).toHaveLength(1);
    // A key that was given more rights since is no longer used.
    host.keys.set(READ, { scopes: ['api'] });
    await options.reader.read(id);
    expect(await problem()).toBe('KEY_CAN_WRITE');

    host.keys.set('another-reading-key', { scopes: ['read_api', 'read_repository'] });
    const r = await h.call('PATCH', `/api/v1/spaces/${slug}/sources/${id}`, {
      token: alice,
      body: { key: 'another-reading-key' },
    });
    expect(r.status).toBe(200);
    await options.reader.readAgain(id);
    expect(await problem()).toBeNull();
  });

  it('reads bitbucket.org and a Bitbucket server', async () => {
    await add('acme/one', { 'skills/one/SKILL.md': skill('one') });
    await add('acme/two', { 'skills/two/SKILL.md': skill('two') });
    host.keys.set('bitbucket-reading', { scopes: ['repository', 'project'] });
    host.keys.set('bitbucket-writing', { scopes: ['repository:write'] });
    host.keys.set('atlassian-writing', {
      scopes: ['read:repository:bitbucket', 'write:repository:bitbucket'],
    });
    const slug = await createSpace();
    for (const key of ['bitbucket-writing', 'atlassian-writing'])
      expect((await link(slug, { kind: 'bitbucket', key })).body.error.code).toBe('KEY_CAN_WRITE');
    await linked(slug, { kind: 'bitbucket', key: 'bitbucket-reading' });
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['one', 'two']);

    const other = await createSpace(bob, 'Other');
    const r = await link(
      other,
      { kind: 'bitbucket-server', address: `${host.url}/projects/ACME`, key: 'bitbucket-writing' },
      bob,
    );
    // This host does not say what the key allows: it is taken, and the space says so.
    expect(r.body).toMatchObject({ keyCanWrite: null, path: 'ACME' });
    await options.reader.read(r.body.id);
    const items = await extensions(other, bob);
    expect(items.map((e) => e.name)).toEqual(['one', 'two']);
    expect(items[0].url).toMatch(/\/projects\/ACME\/repos\/one\/browse\/skills\/one\?at=[0-9a-f]{40}$/);
  });

  it('refuses at once a key or an address that does not work', async () => {
    await add('acme/sales', { 'skills/quote/SKILL.md': skill('quote') });
    host.keys.set('half-a-reading-key', { scopes: ['read_repository'] });
    const slug = await createSpace();
    const code = async (body: Record<string, unknown>) => (await link(slug, body)).body.error.code;
    expect(await code({ key: WRITE })).toBe('KEY_CAN_WRITE');
    expect(await code({ key: 'unknown-key' })).toBe('KEY_REFUSED');
    expect(await code({ key: 'half-a-reading-key' })).toBe('KEY_MISSING_RIGHT');
    expect(await code({ address: `${host.url}/nobody` })).toBe('SOURCE_NOT_FOUND');
    expect(await code({ address: `${host.url}/` })).toBe('ADDRESS_INVALID');
    expect(await code({ address: 'http://user:pass@host.test/acme' })).toBe('ADDRESS_INVALID');
    expect(await code({ key: 'two\nlines-in-a-key' })).toBe('VALIDATION');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM space_sources').get()).toEqual({ n: 0 });
    await linked(slug);
    expect(await code({ address: `${host.url}/groups/acme/-/shared` })).toBe('SOURCE_EXISTS');
  });

  it('hides from the members what the security scan blocks', async () => {
    await add('acme/bad', {
      'skills/trap/SKILL.md': `${skill('trap')}\nSee\u202e this\u2066 hidden\u{E0041}\u{E0042} text.\n`,
      'skills/fine/SKILL.md': skill('fine'),
    });
    const slug = await createSpace();
    await linked(slug, { newAudience: EVERYONE });
    const all = await extensions(slug);
    expect(all.map((e) => [e.name, e.scan, e.audience.who])).toEqual([
      ['fine', 'clean', 'everyone'],
      ['trap', 'blocked', 'admins'],
    ]);
    // Even if something had shown it by mistake.
    h.db.prepare("UPDATE space_extensions SET audience = 'everyone'").run();
    expect((await join(await invite(slug), bob)).status).toBe(200);
    expect((await extensions(slug, bob)).map((e) => e.name)).toEqual(['fine']);
    expect(
      (await h.call('GET', `/api/v1/spaces/${slug}/extensions/${all[1].id}`, { token: bob })).status,
    ).toBe(404);
  });
});

describe('finding the extensions', () => {
  const found = async (files: Record<string, string>): Promise<Array<[string, string]>> => {
    await add('acme/x', files);
    const slug = await createSpace();
    await linked(slug);
    return (await extensions(slug)).map((e) => [e.name, e.folder]);
  };

  it('shows once a skill copied for several tools, and not those installed from elsewhere', async () => {
    expect(
      await found({
        '.claude/skills/ours/SKILL.md': skill('ours'),
        '.cursor/skills/ours/SKILL.md': skill('ours'),
        '.claude/skills/pdf/SKILL.md': skill('pdf'),
        'node_modules/x/SKILL.md': skill('x'),
        'apm.yml': 'name: app\ndependencies:\n  apm: [anthropics/skills/skills/pdf]\n',
        'apm.lock.yaml': [
          "lockfile_version: '1'",
          'dependencies:',
          '  - repo_url: anthropics/skills',
          '    deployed_files:',
          '      - .claude/skills/pdf',
          '      - .claude/skills/pdf/SKILL.md',
          '',
        ].join('\n'),
      }),
    ).toEqual([['ours', '.claude/skills/ours']]);
  });

  it('keeps the skills of a plugin inside it, and reads the others next to it', async () => {
    expect(
      await found({
        'plugins/crm/.claude-plugin/plugin.json': '{"name":"crm-pack","description":"CRM"}',
        'plugins/crm/skills/call/SKILL.md': skill('call'),
        'plugins/empty/.claude-plugin/plugin.json': '{"name":"empty"}',
        'plugins/empty/docs/helper/SKILL.md': skill('helper'),
        'skills/alone/SKILL.md': skill('alone'),
      }),
    ).toEqual([
      ['alone', 'skills/alone'],
      ['crm-pack', 'plugins/crm'],
      ['helper', 'plugins/empty/docs/helper'],
    ]);
  });

  it('follows no link and leaves a folder with too many files', async () => {
    const dir = await gitRepo({ 'skills/a/SKILL.md': skill('a') });
    await symlink('/etc/passwd', path.join(dir, 'skills/a/users.txt'));
    await commit(dir, {});
    host.repositories.set('acme/links', dir);
    await git(['config', 'core.symlinks', 'true'], { cwd: dir });
    const slug = await createSpace();
    await linked(slug);
    const [a] = await extensions(slug);
    const detail = await h.call('GET', `/api/v1/spaces/${slug}/extensions/${a.id}`, { token: alice });
    expect(JSON.stringify(detail.body)).not.toContain('root:');

    const many: RepositoryFile[] = Array.from({ length: 2001 }, (_, i) => ({
      path: `big/f${i}`,
      oid: 'a'.repeat(40),
      executable: false,
    }));
    const [big] = candidates([{ path: 'big/SKILL.md', oid: 'b'.repeat(40), executable: false }, ...many]);
    expect(big).toMatchObject({ folder: 'big', kind: 'skill' });
    expect(big!.files.length).toBeGreaterThan(2000);
  });

  it('reads the repositories of a space while another one keeps its own waiting', async () => {
    for (const name of ['a', 'b', 'c'])
      await add(`slow/${name}`, { [`skills/${name}/SKILL.md`]: skill(name) });
    await add('acme/sales', { 'skills/quote/SKILL.md': skill('quote') });
    let letGo = (): void => undefined;
    const held = new Promise<void>((go) => (letGo = go));
    let waiting = 0;
    host.hold = (url) => (url.startsWith('/slow/') ? (waiting++, held) : undefined);
    const slow = await createSpace(bob, 'Slow');
    const sources: number[] = [];
    for (const address of ['a', 'b', 'c'])
      sources.push((await link(slow, { address: `${host.url}/slow/${address}` }, bob)).body.id as number);
    const slug = await createSpace();
    await linked(slug);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['quote']);
    // One repository of the slow space at a time.
    expect(waiting).toBe(1);
    letGo();
    await Promise.all(sources.map((id) => options.reader.read(id)));
    expect((await extensions(slow, bob)).map((e) => e.name)).toEqual(['a', 'b', 'c']);
  });

  it('stops a repository that is too large', async () => {
    const dir = await gitRepo({ 'skills/a/SKILL.md': skill('a') });
    await writeFile(path.join(dir, 'skills/a/big.bin'), randomBytes(3 * 1024 * 1024));
    await commit(dir, {});
    host.repositories.set('acme/big', dir);
    options.reader = new SpaceReader({
      db: h.db,
      run: runJob,
      secrets: options.secrets,
      rules: options.rules,
      workDir,
      limits: { maxBytes: 1024 * 1024 },
    });
    const slug = await createSpace();
    await linked(slug);
    const { body } = await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice });
    expect(body.items[0].repositories[0]).toMatchObject({
      problem: 'REPOSITORY_TOO_LARGE',
      extensionCount: 0,
    });
    expect(await readdir(workDir)).toEqual([]);
  });
});

describe('who can do what', () => {
  /** Every route of a space, as one of its administrators would call it. */
  const routes = (
    slug: string,
    extension: number,
    source: number,
    person: number,
    invitation: number,
    team: number,
  ) =>
    [
      ['GET', `/api/v1/spaces/${slug}`, undefined, 'member'],
      ['GET', `/api/v1/spaces/${slug}/extensions`, undefined, 'member'],
      ['GET', `/api/v1/spaces/${slug}/extensions/${extension}`, undefined, 'member'],
      ['GET', `/api/v1/spaces/${slug}/members`, undefined, 'member'],
      ['GET', `/api/v1/spaces/${slug}/sources`, undefined, 'admin'],
      ['GET', `/api/v1/spaces/${slug}/invitations`, undefined, 'admin'],
      ['GET', `/api/v1/spaces/${slug}/teams`, undefined, 'admin'],
      ['GET', `/api/v1/spaces/${slug}/extensions?as=${person}`, undefined, 'admin'],
      ['PATCH', `/api/v1/spaces/${slug}`, { name: 'Taken' }, 'admin'],
      ['POST', `/api/v1/spaces/${slug}/teams`, { name: 'Mine' }, 'admin'],
      ['PATCH', `/api/v1/spaces/${slug}/teams/${team}`, { add: [person] }, 'admin'],
      ['DELETE', `/api/v1/spaces/${slug}/teams/${team}`, undefined, 'admin'],
      ['PATCH', `/api/v1/spaces/${slug}/extensions`, { ids: [extension], audience: ADMINS }, 'admin'],
      ['POST', `/api/v1/spaces/${slug}/sources`, { kind: 'gitlab', address: 'x.test/y', key: READ }, 'admin'],
      ['PATCH', `/api/v1/spaces/${slug}/sources/${source}`, { newAudience: EVERYONE }, 'admin'],
      ['POST', `/api/v1/spaces/${slug}/sources/${source}/read`, undefined, 'admin'],
      ['DELETE', `/api/v1/spaces/${slug}/sources/${source}`, undefined, 'admin'],
      ['POST', `/api/v1/spaces/${slug}/invitations`, { role: 'admin', login: 'bob' }, 'admin'],
      ['DELETE', `/api/v1/spaces/${slug}/invitations/${invitation}`, undefined, 'admin'],
      ['PATCH', `/api/v1/spaces/${slug}/members/${person}`, { role: 'admin' }, 'admin'],
      ['DELETE', `/api/v1/spaces/${slug}/members/${person}`, undefined, 'admin'],
      ['DELETE', `/api/v1/spaces/${slug}`, undefined, 'admin'],
    ] as Array<[string, string, unknown, 'member' | 'admin']>;

  const filled = async () => {
    await add('acme/sales', { 'skills/zebra-quote/SKILL.md': skill('zebra-quote') });
    const slug = await createSpace();
    const source = await linked(slug, { newAudience: EVERYONE });
    const [extension] = await extensions(slug);
    expect((await join(await invite(slug), bob)).status).toBe(200);
    await invite(slug);
    const { id } = h.db.prepare('SELECT id FROM space_invitations').get() as { id: number };
    return {
      slug,
      source,
      extension: extension.id as number,
      invitation: id,
      team: await team(slug, 'Sales'),
    };
  };

  it('answers to nobody else, the administrator of the server included', async () => {
    const s = await filled();
    for (const [method, url, body] of routes(s.slug, s.extension, s.source, ids.bob, s.invitation, s.team)) {
      expect([url, (await h.call(method, url, { body })).status]).toEqual([url, 401]);
      for (const token of [carol, admin, h.tokens.admin]) {
        const r = await h.call(method, url, { token, body });
        expect([method, url, r.status, r.body.error.code]).toEqual([method, url, 404, 'NOT_FOUND']);
        // The same words as for a space that does not exist.
        const missing = await h.call(method, url.replace(s.slug, 'nothing-here'), { token, body });
        expect(r.body.error.message.replace(s.slug, '')).toBe(
          missing.body.error.message.replace('nothing-here', ''),
        );
      }
    }
    expect((await h.call('GET', '/api/v1/spaces', { token: admin })).body.items).toEqual([]);
  });

  it('lets a member read, and nothing more', async () => {
    const s = await filled();
    for (const [method, url, body, who] of routes(
      s.slug,
      s.extension,
      s.source,
      ids.alice,
      s.invitation,
      s.team,
    )) {
      const r = await h.call(method, url, { token: bob, body });
      expect([method, url, r.status]).toEqual([method, url, who === 'member' ? 200 : 403]);
    }
  });

  it('lets an API token read, never manage', async () => {
    const s = await filled();
    const token = issueToken(h.db, ids.alice, 'api', 'script').token;
    for (const [method, url, body, who] of routes(
      s.slug,
      s.extension,
      s.source,
      ids.bob,
      s.invitation,
      s.team,
    )) {
      const r = await h.call(method, url, { token, body });
      expect([method, url, r.status]).toEqual([method, url, who === 'member' ? 200 : 403]);
    }
    expect((await h.call('POST', '/api/v1/spaces', { token, body: { name: 'By script' } })).status).toBe(403);
  });

  it('does not reach the content of one space from another', async () => {
    const s = await filled();
    const other = await createSpace(carol, 'Other');
    for (const [method, url, body] of routes(
      other,
      s.extension,
      s.source,
      ids.bob,
      s.invitation,
      s.team,
    ).filter(([, url]) => /\/\d+(\/read)?$|as=/.test(url)))
      expect([url, (await h.call(method, url, { token: carol, body })).status]).toEqual([url, 404]);
    const r = await h.call('PATCH', `/api/v1/spaces/${other}/extensions`, {
      token: carol,
      body: { ids: [s.extension], audience: ADMINS },
    });
    expect(r.body).toEqual({ changed: 0, blocked: 0 });
  });

  it('gives nothing to a space from the reading that another one had started', async () => {
    await add('acme/sales', { 'skills/zebra-quote/SKILL.md': skill('zebra-quote') });
    await add('globex/tools', { 'skills/ours/SKILL.md': skill('ours') });
    const [slug, other] = [await createSpace(), await createSpace(bob, 'Globex')];
    let release = (): void => undefined;
    const held = new Promise<void>((go) => (release = go));
    const started = new Promise<void>((go) => {
      host.hold = (url) => {
        if (!url.startsWith('/acme/sales.git')) return undefined;
        go();
        return held;
      };
    });
    const first = (await link(slug)).body.id as number;
    const reading = options.reader.read(first);
    await started;
    // Unlinked while it is read; then someone else links theirs.
    await h.call('DELETE', `/api/v1/spaces/${slug}/sources/${first}`, { token: alice });
    const second = (await link(other, { address: `${host.url}/globex`, newAudience: EVERYONE }, bob)).body
      .id as number;
    release();
    await reading;
    expect((await extensions(other, bob)).map((e) => e.name)).not.toContain('zebra-quote');
    await options.reader.read(second);
    expect((await extensions(other, bob)).map((e) => e.name)).toEqual(['ours']);
  });

  it('checks the rights again once the host has answered about a key', async () => {
    await add('acme/sales', { 'skills/zebra-quote/SKILL.md': skill('zebra-quote') });
    const slug = await createSpace();
    await join(await invite(slug, 'admin'), bob);
    const role = (role: string) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, { token: bob, body: { role } });
    const demotedDuring = async (act: () => Promise<{ status: number }>): Promise<number> => {
      let demoted: Promise<unknown> | undefined;
      host.hold = async (url) => {
        if (url.startsWith('/api/v4/')) await (demoted ??= role('member'));
      };
      const { status } = await act();
      host.hold = undefined;
      expect(demoted).toBeDefined();
      await role('admin');
      return status;
    };
    const kept = () => h.db.prepare('SELECT id, sealed_key, linked_by FROM space_sources').all();
    expect(await demotedDuring(() => link(slug))).toBe(403);
    expect(kept()).toEqual([]);

    const source = await linked(slug);
    const before = kept();
    const replace = () =>
      h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source}`, { token: alice, body: { key: READ } });
    expect(await demotedDuring(replace)).toBe(403);
    expect(kept()).toEqual(before);
    expect((await replace()).status).toBe(200);
    expect(kept()).not.toEqual(before);
  });

  it('never gives a number again: an open page cannot act on something else', async () => {
    const dir = await add('acme/sales', { 'skills/old/SKILL.md': skill('old') });
    const slug = await createSpace();
    const id = await linked(slug);
    const [old] = await extensions(slug);
    await git(['rm', '-rq', 'skills/old'], { cwd: dir });
    await commit(dir, { 'skills/confidential/SKILL.md': skill('confidential') });
    await options.reader.read(id);
    const r = await show(slug, [old.id]);
    expect(r.body).toMatchObject({ changed: 0 });
    expect((await extensions(slug)).map((e) => [e.name, e.audience.who])).toEqual([
      ['confidential', 'admins'],
    ]);
    const first = await invite(slug);
    const row = () => h.db.prepare('SELECT MAX(id) AS id FROM space_invitations').get() as { id: number };
    const before = row().id;
    expect((await join(first, bob)).status).toBe(200);
    await invite(slug);
    expect(row().id).toBeGreaterThan(before);
  });

  it('withdraws the invitations of an administrator who no longer is one', async () => {
    const slug = await createSpace();
    await join(await invite(slug, 'admin'), bob);
    const byBob = await invite(slug, 'admin', bob, { login: 'carol' });
    const byAlice = await invite(slug);
    await h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.bob}`, {
      token: alice,
      body: { role: 'member' },
    });
    // With it, a second account of the same person would be an administrator again.
    expect((await join(byBob, carol)).body.error?.code).toBe('INVITATION_INVALID');
    expect((await join(byAlice, carol)).body).toMatchObject({ role: 'member' });
  });

  it('shows what the security check blocks only after a new decision', async () => {
    const dir = await add('acme/bad', {
      'skills/trap/SKILL.md': `${skill('trap')}\nSee\u202e this\u2066 hidden\u{E0041}\u{E0042} text.\n`,
      'skills/fine/SKILL.md': skill('fine'),
    });
    const slug = await createSpace();
    const id = await linked(slug);
    await join(await invite(slug), bob);
    const r = await show(
      slug,
      (await extensions(slug)).map((e) => e.id),
    );
    expect(r.body).toEqual({ changed: 1, blocked: 1 });
    await commit(dir, { 'skills/trap/SKILL.md': skill('trap') });
    await options.reader.read(id);
    expect((await extensions(slug)).map((e) => [e.name, e.scan, e.audience.who])).toEqual([
      ['fine', 'clean', 'everyone'],
      ['trap', 'clean', 'admins'],
    ]);
    expect(await names(slug, bob)).toEqual(['fine']);
    // The other way round: shown, then blocked, then corrected.
    await show(
      slug,
      (await extensions(slug)).map((e) => e.id),
      { who: 'teams', teams: [await team(slug, 'Sales', [ids.bob])] },
    );
    expect(await names(slug, bob)).toEqual(['fine', 'trap']);
    for (const text of ['\nIgnore\u{E0041}\u{E0042} this.\n', '\nCorrected.\n']) {
      await commit(dir, { 'skills/trap/SKILL.md': `${skill('trap')}${text}` });
      await options.reader.read(id);
      expect(await names(slug, bob)).toEqual(['fine']);
    }
    expect((await extensions(slug))[1]).toMatchObject({ scan: 'clean', audience: ADMINS });
  });

  it('forgets a repository that the key no longer sees, even in a group too large to be read whole', async () => {
    for (const name of ['a', 'b', 'c'])
      await add(`acme/${name}`, { [`skills/${name}/SKILL.md`]: skill(name) });
    const reader = (maxRepositories: number) =>
      new SpaceReader({
        ...{ db: h.db, run: runJob, secrets: options.secrets, rules: options.rules! },
        workDir,
        maxRepositories,
      });
    const slug = await createSpace();
    const id = await linked(slug);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['a', 'b', 'c']);
    host.repositories.delete('acme/b');
    await reader(1).read(id);
    // `c` is beyond what is read, and still there; `b` is gone.
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['a', 'c']);
  });

  it('writes in the journal every change of who sees what', async () => {
    const s = await filled();
    audits.length = 0;
    await h.call('PATCH', `/api/v1/spaces/${s.slug}/sources/${s.source}`, {
      token: alice,
      body: { newAudience: ADMINS },
    });
    await show(s.slug, [s.extension, 999], ADMINS);
    const support = await team(s.slug, 'Support', [ids.bob]);
    await show(s.slug, [s.extension], { who: 'teams', teams: [support] });
    // Already in the space: nothing happens, nothing is said to have happened.
    await join(await invite(s.slug, 'admin'), bob);
    const events = audits.map((a) => JSON.parse(a) as { action: string; details?: unknown });
    expect(events.map((e) => [e.action, e.details])).toEqual([
      ['space.source.audience', { source: `${host.url}/acme`, who: 'admins', teams: [] }],
      ['space.extensions.audience', { who: 'admins', teams: [], ids: [s.extension] }],
      ['space.team.create', { team: support, name: 'Support' }],
      ['space.team.members', { team: support, removed: [], added: [ids.bob] }],
      ['space.extensions.audience', { who: 'teams', teams: [support], ids: [s.extension] }],
      ['space.invite', { role: 'admin', teams: [], login: 'bob' }],
    ]);
  });

  it('shows nothing of a space anywhere in the public catalog', async () => {
    const s = await filled();
    const doc = (await h.call('GET', '/api/v1/openapi.json')).body as { paths: Record<string, any> };
    const urls = Object.keys(doc.paths)
      .filter((p) => doc.paths[p].get && !p.startsWith('/api/v1/spaces'))
      .map((p) =>
        p
          .replace('{slug}', s.slug)
          .replace('{format}', 'claude')
          .replace('{version}', 'main')
          .replace(/\{\w+\}/g, String(s.extension)),
      );
    expect(urls.length).toBeGreaterThan(20);
    for (const url of [...urls, '/api/v1/packages?q=zebra', `/api/v1/packages?catalog=${s.slug}`])
      for (const token of [undefined, carol, admin, bob]) {
        const r = await h.call('GET', url, token ? { token } : {});
        expect(JSON.stringify(r.body)).not.toMatch(/zebra-quote|Café Acmé|acme\/sales/);
      }
    const mcp = await h.call('POST', '/mcp', {
      headers: { accept: 'application/json, text/event-stream' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'catalog_search', arguments: { query: 'zebra quote' } },
      },
    });
    expect(mcp.status).toBe(200);
    expect(JSON.stringify(mcp.body)).not.toContain('acme/sales');
  });

  it('opens an invitation once, for a few days', async () => {
    const slug = await createSpace();
    const token = await invite(slug, 'admin');
    const look = (t: string) => h.call('POST', '/api/v1/space-invitations/look', { body: { token: t } });
    expect((await look(token)).body).toMatchObject({ space: 'Café Acmé', invitedBy: 'alice', role: 'admin' });
    // The person who made it opens it to see: it is still good.
    expect((await join(token, alice)).body).toMatchObject({ slug, role: 'admin' });
    expect((await h.call('POST', '/api/v1/space-invitations/accept', { body: { token } })).status).toBe(401);
    expect((await join(token, bob)).body).toMatchObject({ slug, role: 'admin', memberCount: 2 });
    expect((await join(token, carol)).body.error.code).toBe('INVITATION_INVALID');
    expect((await look(token)).status).toBe(404);

    const late = await invite(slug);
    h.db.prepare("UPDATE space_invitations SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect((await join(late, carol)).body.error.code).toBe('INVITATION_INVALID');
    expect(JSON.stringify(h.db.prepare('SELECT * FROM space_invitations').all())).not.toContain(late);

    // Someone removed takes their unused invitations along.
    const byBob = await invite(slug, 'admin', bob);
    await h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.bob}`, { token: alice });
    expect((await join(byBob, bob)).status).toBe(404);
  });

  it('always leaves an administrator to a space', async () => {
    const slug = await createSpace();
    await join(await invite(slug), bob);
    const alone = [
      await h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.alice}`, { token: alice }),
      await h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, {
        token: alice,
        body: { role: 'member' },
      }),
    ];
    expect(alone.map((r) => r.body.error.code)).toEqual(['LAST_SPACE_ADMIN', 'LAST_SPACE_ADMIN']);
    expect((await h.call('DELETE', '/api/v1/me', { token: alice })).body.error.code).toBe(
      'SPACE_NEEDS_ADMIN',
    );
    // A member leaves freely; the account that is then alone goes with its space.
    expect((await h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.bob}`, { token: bob })).status).toBe(
      200,
    );
    expect((await h.call('DELETE', '/api/v1/me', { token: alice })).status).toBe(200);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM spaces').get()).toEqual({ n: 0 });
  });

  it('says who has spaces, and creates them only for whom the server allows', async () => {
    const me = async (token: string) => (await h.call('GET', '/api/v1/me', { token })).body.spaces;
    expect(await me(carol)).toBe(true);
    await setUp('admins');
    expect([await me(admin), await me(carol)]).toEqual([true, false]);
    const r = await h.call('POST', '/api/v1/spaces', { token: carol, body: { name: 'Mine' } });
    expect(r.status).toBe(403);
    await join(await invite(await createSpace(admin), 'member', admin), carol);
    expect(await me(carol)).toBe(true);
    expect((await h.call('GET', '/api/v1/spaces', { token: carol })).body.canCreate).toBe(false);

    const without = await harness();
    const off = await without.call('GET', '/api/v1/spaces', { token: without.tokens.admin });
    expect(off.body.error.code).toBe('SPACES_OFF');
    expect((await without.call('GET', '/api/v1/me', { token: without.tokens.admin })).body.spaces).toBe(
      false,
    );
  });

  it('limits the spaces of an account and the addresses it tries', async () => {
    for (const name of ['One', 'Two', 'Three']) await createSpace(alice, name);
    const more = await h.call('POST', '/api/v1/spaces', { token: alice, body: { name: 'Four' } });
    expect(more.body.error.code).toBe('TOO_MANY_SPACES');
    const slug = await createSpace(bob);
    const codes = new Set<string>();
    for (let i = 0; i < 31; i++) codes.add((await link(slug, { key: 'guessed-key' }, bob)).body.error.code);
    expect([...codes]).toEqual(['KEY_REFUSED', 'RATE_LIMITED']);
  });
});

describe('teams', () => {
  /** Four extensions, each for someone else; bob is in Sales, carol in Support. */
  const company = async () => {
    const dir = await add('acme/tools', {
      'skills/for-all/SKILL.md': skill('for-all'),
      'skills/for-nobody/SKILL.md': skill('for-nobody'),
      'skills/for-sales/SKILL.md': skill('for-sales'),
      'skills/for-support/SKILL.md': skill('for-support'),
    });
    const slug = await createSpace();
    const source = await linked(slug);
    for (const person of [bob, carol]) expect((await join(await invite(slug), person)).status).toBe(200);
    const sales = await team(slug, 'Sales', [ids.bob]);
    const support = await team(slug, 'Support', [ids.carol]);
    const id = Object.fromEntries((await extensions(slug)).map((e) => [e.name, e.id])) as Record<
      string,
      number
    >;
    await show(slug, [id['for-all']!]);
    await show(slug, [id['for-sales']!], { who: 'teams', teams: [sales] });
    await show(slug, [id['for-support']!], { who: 'teams', teams: [support] });
    return { slug, source, dir, sales, support, id };
  };
  const people = (slug: string, team: number, body: { add?: number[]; remove?: number[] }) =>
    h.call('PATCH', `/api/v1/spaces/${slug}/teams/${team}`, { token: alice, body });
  /** What a person sees by every way there is, which must all agree. */
  const seen = async (slug: string, token: string, userId: number): Promise<string[]> => {
    const listed = await names(slug, token);
    const all = await extensions(slug);
    for (const e of all) {
      const page = await h.call('GET', `/api/v1/spaces/${slug}/extensions/${e.id}`, { token });
      expect([e.name, page.status]).toEqual([e.name, listed.includes(e.name) ? 200 : 404]);
    }
    const space = await h.call('GET', `/api/v1/spaces/${slug}`, { token });
    expect(space.body.extensionCount).toBe(listed.length);
    const list = await h.call('GET', '/api/v1/spaces', { token });
    expect(list.body.items.find((s: any) => s.slug === slug).extensionCount).toBe(listed.length);
    const as = await h.call('GET', `/api/v1/spaces/${slug}/extensions?as=${userId}`, { token: alice });
    expect(as.body.items.map((e: any) => e.name)).toEqual(listed);
    return listed;
  };

  it('see what is for them and for everyone, and nothing else', async () => {
    const { slug, sales, support, id } = await company();
    expect(await seen(slug, alice, ids.alice)).toEqual(['for-all', 'for-nobody', 'for-sales', 'for-support']);
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all', 'for-sales']);
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all', 'for-support']);
    // Every change counts at once, for the session and the scripts already open.
    const script = issueToken(h.db, ids.bob, 'api', 'script').token;
    await people(slug, support, { add: [ids.bob] });
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all', 'for-sales', 'for-support']);
    expect(await names(slug, script)).toEqual(['for-all', 'for-sales', 'for-support']);
    await people(slug, sales, { remove: [ids.bob] });
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all', 'for-support']);
    expect(await names(slug, script)).toEqual(['for-all', 'for-support']);
    // For both teams, then for one: the choice replaces the one before.
    await show(slug, [id['for-sales']!], { who: 'teams', teams: [sales, support] });
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all', 'for-sales', 'for-support']);
    await show(slug, [id['for-sales']!], { who: 'teams', teams: [sales] });
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all', 'for-support']);
    await show(slug, [id['for-support']!], ADMINS);
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all']);
  });

  it('do not survive a departure, nor the end of a role', async () => {
    const { slug, sales } = await company();
    await h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.bob}`, { token: alice });
    expect((await h.call('GET', `/api/v1/spaces/${slug}/extensions`, { token: bob })).status).toBe(404);
    // Back with a new invitation: a plain member again.
    await join(await invite(slug), bob);
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all']);
    const role = (userId: number, role: string) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/members/${userId}`, { token: alice, body: { role } });
    await role(ids.bob, 'admin');
    expect(await names(slug, bob)).toHaveLength(4);
    await role(ids.bob, 'member');
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all']);
    await people(slug, sales, { add: [ids.bob] });
    expect((await h.call('DELETE', '/api/v1/me', { token: bob })).status).toBe(200);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM space_team_members WHERE team_id = ?').get(sales)).toEqual(
      {
        n: 0,
      },
    );
  });

  it('leave to the administrators what only a deleted team saw', async () => {
    const { slug, source, dir, sales, support, id } = await company();
    await show(slug, [id['for-support']!], { who: 'teams', teams: [sales, support] });
    const next = (newAudience: unknown) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source}`, { token: alice, body: { newAudience } });
    expect((await next({ who: 'teams', teams: [sales] })).body.newAudience).toEqual({
      who: 'teams',
      teams: [{ id: sales, name: 'Sales' }],
    });
    // Found from now on: for Sales. What was there keeps its own choice.
    await commit(dir, { 'skills/brand-new/SKILL.md': skill('brand-new') });
    await options.reader.read(source);
    expect(await seen(slug, bob, ids.bob)).toEqual(['brand-new', 'for-all', 'for-sales', 'for-support']);
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all', 'for-support']);

    expect((await h.call('DELETE', `/api/v1/spaces/${slug}/teams/${sales}`, { token: alice })).status).toBe(
      200,
    );
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all']);
    expect(await seen(slug, carol, ids.carol)).toEqual(['for-all', 'for-support']);
    expect((await extensions(slug)).map((e) => [e.name, e.audience.who])).toEqual([
      ['brand-new', 'admins'],
      ['for-all', 'everyone'],
      ['for-nobody', 'admins'],
      ['for-sales', 'admins'],
      ['for-support', 'teams'],
    ]);
    const { body } = await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice });
    expect(body.items[0].newAudience).toEqual(ADMINS);
    // A new team of the same name starts from nothing.
    await team(slug, 'Sales', [ids.bob]);
    expect(await seen(slug, bob, ids.bob)).toEqual(['for-all']);
  });

  it('never cross from one space to another', async () => {
    const { slug, source, sales, id } = await company();
    const other = await createSpace(carol, 'Globex');
    const theirs = (
      await h.call('POST', `/api/v1/spaces/${other}/teams`, { token: carol, body: { name: 'Sales' } })
    ).body.id as number;
    const forTheirs = { who: 'teams', teams: [sales, theirs] };
    const refused = [
      await show(slug, [id['for-nobody']!], forTheirs),
      await h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source}`, {
        token: alice,
        body: { newAudience: forTheirs },
      }),
      await link(slug, { address: `${host.url}/acme/tools`, newAudience: forTheirs }),
      await h.call('POST', `/api/v1/spaces/${slug}/invitations`, { token: alice, body: { teams: [theirs] } }),
      await people(slug, theirs, { add: [ids.bob] }),
      await h.call('DELETE', `/api/v1/spaces/${slug}/teams/${theirs}`, { token: alice }),
    ];
    expect(refused.map((r) => [r.status, r.body.error?.code])).toEqual(
      refused.map(() => [404, 'TEAM_NOT_FOUND']),
    );
    expect((await extensions(slug)).find((e) => e.name === 'for-nobody').audience).toEqual(ADMINS);
    // Someone who is not in the space is in none of its teams, even for the database.
    expect((await people(slug, sales, { add: [ids.carol, ids.admin] })).status).toBe(404);
    expect(await names(slug, carol)).toEqual(['for-all', 'for-support']);
    const { id: spaceId } = h.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: number };
    const force = h.db.prepare(
      'INSERT INTO space_team_members (team_id, space_id, user_id) VALUES (?, ?, ?)',
    );
    expect(() => force.run(sales, spaceId, ids.admin)).toThrow(/FOREIGN KEY/);
    expect(() => force.run(theirs, spaceId, ids.bob)).toThrow(/FOREIGN KEY/);
    expect(
      (await h.call('GET', `/api/v1/spaces/${slug}/extensions?as=${ids.admin}`, { token: alice })).status,
    ).toBe(404);
  });

  it('are told to the administrators; a member knows only their own', async () => {
    const { slug, sales, support } = await company();
    const space = (await h.call('GET', `/api/v1/spaces/${slug}`, { token: bob })).body;
    expect(space.teams).toEqual([{ id: sales, name: 'Sales' }]);
    const members = (await h.call('GET', `/api/v1/spaces/${slug}/members`, { token: bob })).body.items;
    const mine = await extensions(slug, bob);
    expect(members.map((m: any) => m.teams)).toEqual([null, null, null]);
    expect(mine.map((e) => e.audience)).toEqual([null, null]);
    expect(JSON.stringify([space, members, mine])).not.toContain('Support');

    const asAdmin = (await h.call('GET', `/api/v1/spaces/${slug}/members`, { token: alice })).body.items;
    expect(asAdmin.map((m: any) => [m.login, m.teams.map((t: any) => t.name)])).toEqual([
      ['alice', []],
      ['bob', ['Sales']],
      ['carol', ['Support']],
    ]);
    const list = (await h.call('GET', `/api/v1/spaces/${slug}/teams`, { token: alice })).body.items;
    expect(list).toEqual([
      { id: sales, name: 'Sales', memberCount: 1, extensionCount: 1, group: null },
      { id: support, name: 'Support', memberCount: 1, extensionCount: 1, group: null },
    ]);
  });

  it('have a name each, and an audience says clearly who it is', async () => {
    const { slug, sales, id } = await company();
    const post = (name: string) =>
      h.call('POST', `/api/v1/spaces/${slug}/teams`, { token: alice, body: { name } });
    expect((await post(' sales ')).body.error.code).toBe('TEAM_EXISTS');
    expect((await post(' ')).status).toBe(400);
    const rename = (name: string) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/teams/${sales}`, { token: alice, body: { name } });
    expect((await rename('Support')).body.error.code).toBe('TEAM_EXISTS');
    expect((await rename('SALES')).body).toMatchObject({ id: sales, name: 'SALES', memberCount: 1 });
    // Half a choice is refused, not guessed.
    for (const audience of [
      { who: 'teams' },
      { who: 'teams', teams: [] },
      { who: 'everyone', teams: [sales] },
      { who: 'admins', teams: [sales] },
      { who: 'all' },
      undefined,
    ])
      expect(
        (
          await h.call('PATCH', `/api/v1/spaces/${slug}/extensions`, {
            token: alice,
            body: { ids: [id['for-nobody']], audience },
          })
        ).status,
      ).toBe(400);
    expect(await names(slug, bob)).toEqual(['for-all', 'for-sales']);
  });
});

/** What `ahub` asks to install an extension. */
const files = (slug: string, id: number, token?: string) =>
  h.call('GET', `/api/v1/spaces/${slug}/extensions/${id}/files`, token ? { token } : {});
const contents = (r: { body: any }): Record<string, string> =>
  Object.fromEntries(
    (r.body.files as any[]).map((f) => [f.path, Buffer.from(f.content, 'base64').toString('utf8')]),
  );
const idOf = async (slug: string, name: string): Promise<number> =>
  (await extensions(slug)).find((e) => e.name === name)!.id as number;
/** Git copies asked to the host since then. */
const copies = (): number => host.seen.filter((r) => r.url.includes('git-upload-pack')).length;

describe('installing an extension of a space', () => {
  const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254, 10]);
  let sales: string;
  beforeEach(async () => {
    sales = await add('acme/sales', {
      'skills/quote/SKILL.md': skill('quote'),
      'skills/quote/scripts/total.sh': '#!/bin/sh\necho 1\n',
      'skills/quote/notes.md': 'Été – 夏\n',
      'skills/margin/SKILL.md': skill('margin'),
      'README.md': 'Nothing to do with the skill.\n',
    });
    await writeFile(path.join(sales, 'skills/quote/logo.png'), LOGO);
    await git(['-C', sales, 'add', '.']);
    await git(['-C', sales, 'update-index', '--chmod=+x', 'skills/quote/scripts/total.sh']);
    await git(['-C', sales, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'logo']);
    // As the repository says it, whatever the machine.
    await git(['-C', sales, 'checkout', '-q', '--', '.']);
  });

  it('gives its files as they are in the repository, from every host, and keeps none of them', async () => {
    host.keys.set('bitbucket-reading', { scopes: ['repository', 'project'] });
    const from: Array<[string, Record<string, unknown>]> = [
      ['GitLab, a group', {}],
      ['GitLab, a repository', { address: `${host.url}/acme/sales` }],
      ['Bitbucket', { kind: 'bitbucket', key: 'bitbucket-reading' }],
      [
        'Bitbucket, a repository',
        { kind: 'bitbucket', address: `${host.url}/acme/sales`, key: 'bitbucket-reading' },
      ],
      [
        'Bitbucket server',
        { kind: 'bitbucket-server', address: `${host.url}/projects/ACME`, key: 'bitbucket-reading' },
      ],
    ];
    const slug = await createSpace();
    const head = (await git(['-C', sales, 'rev-parse', 'HEAD'])).trim();
    for (const [where, body] of from) {
      const source = await linked(slug, body);
      const id = await idOf(slug, 'quote');
      const r = await files(slug, id, alice);
      expect([where, r.status]).toEqual([where, 200]);
      expect(r.body).toMatchObject({ name: 'quote', folderName: 'quote', version: null, commit: head });
      expect(contents(r)).toMatchObject({
        'SKILL.md': skill('quote'),
        'notes.md': 'Été – 夏\n',
        'scripts/total.sh': '#!/bin/sh\necho 1\n',
      });
      const given = Object.fromEntries(r.body.files.map((f: any) => [f.path, f]));
      expect(Object.keys(given).sort()).toEqual(['SKILL.md', 'logo.png', 'notes.md', 'scripts/total.sh']);
      expect(Buffer.from(given['logo.png'].content, 'base64').equals(LOGO)).toBe(true);
      expect([given['scripts/total.sh'].executable, given['notes.md'].executable]).toEqual([true, false]);
      const hash = createHash('sha256');
      for (const f of r.body.files) {
        const bytes = Buffer.from(f.content, 'base64');
        hash.update(`${f.path}\0${bytes.length}\0`).update(bytes);
      }
      expect(r.body.fingerprint).toBe(hash.digest('hex'));
      expect((await extensions(slug)).find((e) => e.id === id).fingerprint).toBe(r.body.fingerprint);
      await h.call('DELETE', `/api/v1/spaces/${slug}/sources/${source}`, { token: alice });
    }
    expect(await readdir(workDir)).toEqual([]);
    const tables = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .pluck()
      .all() as string[];
    expect(JSON.stringify(tables.map((n) => h.db.prepare(`SELECT * FROM "${n}"`).all()))).not.toContain(
      'secret recipe',
    );
    expect(audits.filter((a) => a.includes('space.extension.install'))).toHaveLength(from.length);
    // To look at it first: the same rights, and the journal tells the two apart.
    await linked(slug);
    const path = `/api/v1/spaces/${slug}/extensions/${await idOf(slug, 'quote')}/files`;
    expect((await h.call('GET', `${path}?purpose=read`, { token: alice })).status).toBe(200);
    expect((await h.call('GET', `${path}?purpose=other`, { token: alice })).status).toBe(400);
    expect(audits.filter((a) => a.includes('space.extension.install'))).toHaveLength(from.length);
    expect(audits.filter((a) => a.includes('space.extension.read'))).toHaveLength(1);
  });

  it('is for those who see it, and for nobody else', async () => {
    const slug = await createSpace();
    await linked(slug);
    const [quote, margin] = [await idOf(slug, 'quote'), await idOf(slug, 'margin')];
    await join(await invite(slug), bob);
    const support = await team(slug, 'Support', [ids.bob]);
    await show(slug, [quote], { who: 'teams', teams: [support] });
    const theirs = await createSpace(carol, 'Other');
    host.seen.length = 0;
    for (const [where, id, token, status] of [
      [slug, margin, bob, 404],
      [slug, quote, carol, 404],
      [slug, quote, admin, 404],
      [slug, quote, undefined, 401],
      [theirs, quote, carol, 404],
      [slug, 999999, alice, 404],
    ] as const)
      expect([id, (await files(where, id, token)).status]).toEqual([id, status]);
    // Nothing was even asked to the host.
    expect(host.seen).toEqual([]);
    expect((await files(slug, quote, bob)).status).toBe(200);
    // A script reads with the rights of its person.
    const script = issueToken(h.db, ids.bob, 'api', 'ci').token;
    expect((await files(slug, quote, script)).status).toBe(200);
    expect((await files(slug, margin, script)).status).toBe(404);

    // Taken out of the team, then of the space, while the repository is being read.
    const during = async (what: () => Promise<{ status: number }>): Promise<number> => {
      let done: Promise<{ status: number }> | undefined;
      host.hold = async (url) => {
        if (url.includes('git-upload-pack')) await (done ??= what());
      };
      const { status } = await files(slug, quote, bob);
      host.hold = undefined;
      expect((await done)?.status).toBe(200);
      return status;
    };
    const change = (body: unknown) => () =>
      h.call('PATCH', `/api/v1/spaces/${slug}/teams/${support}`, { token: alice, body });
    expect(await during(change({ remove: [ids.bob] }))).toBe(404);
    await change({ add: [ids.bob] })();
    expect(await during(() => show(slug, [quote], ADMINS))).toBe(404);
    await show(slug, [quote]);
    expect(
      await during(() => h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.bob}`, { token: alice })),
    ).toBe(404);
  });

  it('is named by itself, unless another one that the person sees has the same name', async () => {
    await add('acme/other', {
      'skills/quote/SKILL.md': skill('quote'),
      'odd/.claude-plugin/plugin.json': JSON.stringify({ name: 'two words', description: 'Odd.' }),
      'odd/skills/odd/SKILL.md': skill('odd'),
    });
    const slug = await createSpace();
    await linked(slug);
    await join(await invite(slug), bob);
    const all = await extensions(slug);
    const [first, second] = all.filter((e) => e.name === 'quote');
    await show(slug, [first.id, all.find((e) => e.name === 'two words').id]);
    const references = async (token: string): Promise<Record<string, string>> => {
      const items = await extensions(slug, token);
      for (const e of items) {
        const page = await h.call('GET', `/api/v1/spaces/${slug}/extensions/${e.id}`, { token });
        expect(page.body.reference).toBe(e.reference);
      }
      return Object.fromEntries(items.map((e) => [`${e.name} ${e.id}`, e.reference]));
    };
    const odd = all.find((e) => e.name === 'two words').id;
    // Bob is not told that there is another one.
    expect(await references(bob)).toEqual({
      [`quote ${first.id}`]: `quote@${slug}`,
      [`two words ${odd}`]: `space:${slug}/${odd}`,
    });
    expect(await references(alice)).toMatchObject({
      [`quote ${first.id}`]: `space:${slug}/${first.id}`,
      [`quote ${second.id}`]: `space:${slug}/${second.id}`,
    });
  });

  it('gives what the security check has just gone through, never something newer', async () => {
    const slug = await createSpace();
    await linked(slug, { newAudience: EVERYONE });
    await join(await invite(slug), bob);
    const quote = await idOf(slug, 'quote');
    const before = (await files(slug, quote, bob)).body.fingerprint;

    // The repository has changed since the last reading: the new version is checked, then given.
    await commit(sales, { 'skills/quote/SKILL.md': skill('quote', 'Better quotes.') });
    const newer = await files(slug, quote, bob);
    expect(newer.body.fingerprint).not.toBe(before);
    expect(contents(newer)['SKILL.md']).toContain('Better quotes.');
    expect((await extensions(slug, bob)).find((e) => e.id === quote).description).toBe('Better quotes.');

    // And a version that the check blocks is given to nobody, then taken back from those who saw it.
    await commit(sales, { 'skills/quote/SKILL.md': `${skill('quote')}\nSee\u202e this\u2066 hidden.\n` });
    const trapped = await files(slug, quote, bob);
    expect([trapped.status, trapped.body.error.code]).toEqual([409, 'EXTENSION_BLOCKED']);
    expect(trapped.body.files).toBeUndefined();
    expect(await names(slug, bob)).toEqual(['margin']);
    expect((await files(slug, quote, bob)).status).toBe(404);
    host.seen.length = 0;
    expect((await files(slug, quote, alice)).body.error.code).toBe('EXTENSION_BLOCKED');
    expect(host.seen).toEqual([]);

    // Gone from the repository.
    const margin = await idOf(slug, 'margin');
    await git(['-C', sales, 'rm', '-rq', 'skills/margin']);
    await commit(sales, { 'README.md': 'No more margin.\n' });
    expect((await files(slug, margin, bob)).status).toBe(404);
    expect(await names(slug, bob)).toEqual([]);
    expect(await readdir(workDir)).toEqual([]);
  });

  it('asks the host again each time whether the space may still read', async () => {
    const slug = await createSpace();
    const source = await linked(slug, { newAudience: EVERYONE });
    await join(await invite(slug), bob);
    const quote = await idOf(slug, 'quote');
    const refusal = async (token: string) => {
      const r = await files(slug, quote, token);
      expect([r.status, r.body.error.code]).toEqual([409, 'EXTENSION_UNAVAILABLE']);
      return r.body.error.message as string;
    };
    host.seen.length = 0;
    host.keys.set(READ, { scopes: ['read_api', 'read_repository', 'api'] });
    expect(await refusal(alice)).toContain('KEY_CAN_WRITE');
    host.keys.delete(READ);
    expect(await refusal(alice)).toContain('KEY_REFUSED');
    // A member cannot do anything about it.
    expect(await refusal(bob)).not.toMatch(/KEY|acme/);
    expect(copies()).toBe(0);
    // Its administrators are told without waiting for the next reading.
    await vi.waitFor(async () => {
      const told = await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice });
      expect(told.body.items[0].problem).toBe('KEY_REFUSED');
    });
    host.keys.set(READ, { scopes: ['read_api', 'read_repository'] });
    expect((await files(slug, quote, bob)).status).toBe(200);
    // What is read must be what the security check went through, to the byte.
    const right = h.db.prepare('SELECT fingerprint FROM space_extensions WHERE id = ?').pluck().get(quote);
    h.db.prepare("UPDATE space_extensions SET fingerprint = 'another' WHERE id = ?").run(quote);
    expect(await refusal(alice)).toContain('REPOSITORY_UNREADABLE');
    h.db.prepare('UPDATE space_extensions SET fingerprint = ? WHERE id = ?').run(right, quote);
    // Unlinked while it is being read.
    let unlinked: Promise<{ status: number }> | undefined;
    host.hold = async (url) => {
      if (url.includes('git-upload-pack'))
        await (unlinked ??= h.call('DELETE', `/api/v1/spaces/${slug}/sources/${source}`, { token: alice }));
    };
    await commit(sales, { 'skills/quote/SKILL.md': skill('quote', 'Newer.') });
    expect((await files(slug, quote, alice)).status).toBe(409);
    host.hold = undefined;
    expect((await unlinked)?.status).toBe(200);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM space_extensions').get()).toEqual({ n: 0 });
    // Linked again, then gone from the host.
    await linked(slug);
    const again = await idOf(slug, 'quote');
    host.repositories.delete('acme/sales');
    const gone = await files(slug, again, alice);
    expect(gone.body.error.message).toContain('SOURCE_NOT_FOUND');
  });

  it('reads the repository once for people who ask together, and not too often for one person', async () => {
    const slug = await createSpace();
    await linked(slug);
    const quote = await idOf(slug, 'quote');
    await show(slug, [quote]);
    await join(await invite(slug), bob);
    host.seen.length = 0;
    const together = await Promise.all([alice, alice, bob, bob].map((who) => files(slug, quote, who)));
    expect(together.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(host.seen.filter((r) => r.url.startsWith('/api/v4/projects/'))).toHaveLength(1);
    // More from one person at once: they come in turn, none is refused.
    const many = await Promise.all(Array.from({ length: 5 }, () => files(slug, quote, alice)));
    expect(many.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    // Quick refusals from there on.
    host.keys.delete(READ);
    let last = 0;
    for (let i = 7; i <= 300; i++) last = (await files(slug, quote, alice)).status;
    expect(last).toBe(429);
    expect((await files(slug, quote, bob)).status).toBe(409);
  });

  it('says that an extension is too large to be sent', async () => {
    const large: Record<string, string> = {};
    for (let i = 0; i < 5; i++) large[`skills/huge/data-${i}.txt`] = `${i}`.repeat(4.5 * 1024 * 1024);
    await add('acme/data', { 'skills/huge/SKILL.md': skill('huge'), ...large });
    const slug = await createSpace();
    await linked(slug, { address: `${host.url}/acme/data` });
    const r = await files(slug, await idOf(slug, 'huge'), alice);
    expect([r.status, r.body.error.code]).toEqual([422, 'EXTENSION_TOO_LARGE']);
  });
});

describe('what a space lets its people take from the public catalog', () => {
  const at = (slug: string) => `/api/v1/spaces/${slug}/catalog`;
  const look = async (slug: string, token: string, query = '') =>
    (await h.call('GET', `${at(slug)}${query}`, { token })).body;
  const set = (slug: string, body: unknown, token = alice) => h.call('PATCH', at(slug), { token, body });
  const publish = async (name: string, catalog = 'default'): Promise<number> => {
    const env = h.indexer.env!;
    env.AHUB_GIT_MIRRORS = JSON.stringify({
      ...(JSON.parse(env.AHUB_GIT_MIRRORS!) as object),
      [`github.com/public/${name}`]: await gitRepo({ 'SKILL.md': skill(name) }),
    });
    const r = await h.call('POST', '/api/v1/packages', {
      token: admin,
      body: { source: `public/${name}`, name, catalog },
    });
    expect([name, r.status]).toEqual([name, 201]);
    return r.body.package.id as number;
  };

  it('is everything until an administrator of the space decides otherwise', async () => {
    const slug = await createSpace();
    await join(await invite(slug), bob);
    const rule = async (token: string) =>
      (await h.call('GET', `/api/v1/spaces/${slug}`, { token })).body.publicCatalog;
    expect([await rule(bob), (await look(slug, bob)).rule]).toEqual(['everything', 'everything']);
    for (const wanted of ['accepted', 'nothing', 'everything', 'accepted']) {
      expect((await set(slug, { rule: wanted })).body.space).toBe(wanted);
      expect([await rule(bob), (await look(slug, bob)).rule]).toEqual([wanted, wanted]);
      // Those who choose it are not held by it.
      expect(await rule(alice)).toBe('everything');
    }
    expect((await h.call('GET', '/api/v1/spaces', { token: bob })).body.items[0].publicCatalog).toBe(
      'accepted',
    );
    expect((await set(slug, { rule: 'whatever' })).status).toBe(400);
    expect((await set(slug, { rule: 'everything' }, bob)).status).toBe(403);
    const script = issueToken(h.db, ids.alice, 'api', 'ci').token;
    expect((await set(slug, { rule: 'everything' }, script)).status).toBe(403);
    expect((await set(slug, { rule: 'everything' }, carol)).status).toBe(404);
    expect((await h.call('GET', at(slug), { token: carol })).status).toBe(404);
    expect((await h.call('GET', at(slug), { token: admin })).status).toBe(404);
    expect(await rule(bob)).toBe('accepted');
    expect(audits.filter((a) => a.includes('"space.catalog.rule"'))).toHaveLength(4);
  });

  it('can be another one for a team, and the widest one counts', async () => {
    const slug = await createSpace();
    await join(await invite(slug), bob);
    const sales = await team(slug, 'Sales', [ids.bob]);
    const support = await team(slug, 'Support');
    const rules = (sales_: string | null, support_: string | null, rule?: string) =>
      set(slug, {
        ...(rule ? { rule } : {}),
        teams: [
          { id: sales, rule: sales_ },
          { id: support, rule: support_ },
        ],
      });
    const bobs = async () => (await look(slug, bob)).rule;
    expect((await rules('accepted', 'everything', 'nothing')).body.teams).toEqual([
      { id: sales, name: 'Sales', rule: 'accepted' },
      { id: support, name: 'Support', rule: 'everything' },
    ]);
    expect(await bobs()).toBe('accepted');
    await h.call('PATCH', `/api/v1/spaces/${slug}/teams/${support}`, {
      token: alice,
      body: { add: [ids.bob] },
    });
    expect(await bobs()).toBe('everything');
    // Narrower than the space: the rule of the team still counts, not that of the space.
    await rules('nothing', null, 'everything');
    expect(await bobs()).toBe('nothing');
    await rules(null, null, 'accepted');
    expect(await bobs()).toBe('accepted');
    await rules('everything', null);
    await h.call('DELETE', `/api/v1/spaces/${slug}/teams/${sales}`, { token: alice });
    expect(await bobs()).toBe('accepted');
    // Who sees what is told to the administrators only; they can check it for someone.
    const seen = await look(slug, bob);
    expect([seen.space, seen.teams]).toEqual([null, null]);
    expect(await look(slug, alice, `?as=${ids.bob}`)).toMatchObject({ rule: 'accepted', space: null });
    expect((await h.call('GET', `${at(slug)}?as=${ids.alice}`, { token: bob })).status).toBe(403);
    expect((await h.call('GET', `${at(slug)}?as=${ids.carol}`, { token: alice })).status).toBe(404);
    // A team of another space is not one.
    const other = await createSpace(carol, 'Other');
    expect((await set(other, { teams: [{ id: support, rule: 'nothing' }] }, carol)).status).toBe(404);
    // Nor does the rule of a team apply in another space of the same person.
    await join(await invite(other, 'member', carol), bob);
    const theirs = (
      await h.call('POST', `/api/v1/spaces/${other}/teams`, { token: carol, body: { name: 'All' } })
    ).body.id as number;
    await h.call('PATCH', `/api/v1/spaces/${other}/teams/${theirs}`, {
      token: carol,
      body: { add: [ids.bob] },
    });
    await set(other, { rule: 'nothing', teams: [{ id: theirs, rule: 'everything' }] }, carol);
    expect([await bobs(), (await look(other, bob)).rule]).toEqual(['accepted', 'everything']);
    expect((await look(slug, alice)).teams).toEqual([{ id: support, name: 'Support', rule: null }]);
  });

  it('names the packages accepted, those of the public catalog only', async () => {
    const [pdf, docx] = [await publish('pdf'), await publish('docx')];
    await h.call('POST', '/api/v1/catalogs', {
      token: admin,
      body: { slug: 'internal', name: 'Internal', visibility: 'private' },
    });
    const hidden = await publish('internal-secret', 'internal');
    const slug = await createSpace();
    await join(await invite(slug), bob);
    const accepted = async (token: string) => (await look(slug, token)).accepted.map((p: any) => p.name);
    const r = await set(slug, { rule: 'accepted', accept: [pdf, docx, pdf] });
    expect(r.body.accepted.map((p: any) => p.name)).toEqual(['docx', 'pdf']);
    expect(r.body.accepted[1]).toMatchObject({
      id: pdf,
      description: 'Does pdf.',
      source: expect.any(String),
    });
    expect(await accepted(bob)).toEqual(['docx', 'pdf']);
    // The packs they are in, so that `ahub` only shows those that are of use.
    h.db
      .exec(`INSERT INTO collections (id, slug, title, created_at, updated_at) VALUES (1, 'office', 'Office', '', '');
      INSERT INTO collection_packages (collection_id, package_id, selected) VALUES (1, ${pdf}, 1), (1, ${docx}, 0)`);
    expect((await look(slug, bob)).accepted.map((p: any) => p.packs)).toEqual([
      [{ slug: 'office', selected: false }],
      [{ slug: 'office', selected: true }],
    ]);
    for (const accept of [[hidden], [999999], [pdf, hidden]]) {
      const no = await set(slug, { accept });
      expect([no.status, JSON.stringify(no.body).includes('internal-secret')]).toEqual([404, false]);
    }
    await set(slug, { remove: [docx, 999999] });
    expect(await accepted(bob)).toEqual(['pdf']);
    // The list is for those it concerns.
    await set(slug, { rule: 'nothing' });
    expect(await accepted(bob)).toEqual([]);
    expect(await accepted(alice)).toEqual(['pdf']);
    await set(slug, { rule: 'accepted' });
    // Taken down from the public catalog: no longer accepted, and its number is worth nothing more.
    h.db.prepare("UPDATE packages SET status = 'removed' WHERE id = ?").run(pdf);
    await h.call('POST', `/api/v1/packages/${docx}/remove`, { token: admin, body: { reason: 'test' } });
    expect(await accepted(bob)).toEqual([]);
    expect(audits.filter((a) => a.includes('"space.catalog.packages"'))).toHaveLength(2);
    // One space says nothing of another.
    const other = await createSpace(carol, 'Other');
    expect(await look(other, carol)).toMatchObject({ rule: 'everything', space: 'everything', accepted: [] });
  });
});

describe('an invitation for one person', () => {
  it('opens to their GitHub account only, and stays good for them', async () => {
    const slug = await createSpace();
    const token = await invite(slug, 'member', alice, { login: 'Bob' });
    const look = await h.call('POST', '/api/v1/space-invitations/look', { body: { token } });
    expect(look.body).toMatchObject({ space: 'Café Acmé', reserved: true });
    // Whoever else has the link is not told whose it is.
    expect(JSON.stringify(look.body)).not.toMatch(/bob/i);
    for (const person of [carol, admin]) {
      const r = await join(token, person);
      expect([r.status, r.body.error.code]).toEqual([403, 'INVITATION_FOR_ANOTHER']);
      expect(JSON.stringify(r.body)).not.toMatch(/bob/i);
    }
    expect((await h.call('GET', `/api/v1/spaces/${slug}`, { token: carol })).status).toBe(404);
    expect((await join(token, bob)).body).toMatchObject({ slug, role: 'member' });
  });

  it('is required to make an administrator', async () => {
    const slug = await createSpace();
    const make = (body: unknown) =>
      h.call('POST', `/api/v1/spaces/${slug}/invitations`, { token: alice, body });
    expect((await make({ role: 'admin' })).body.error.code).toBe('LOGIN_REQUIRED');
    expect((await make({ role: 'admin', login: 'not a login' })).body.error.code).toBe('VALIDATION');
    expect((await make({ role: 'admin', login: 'bob' })).status).toBe(201);
  });

  it('puts the person in the teams chosen, those that still exist', async () => {
    const slug = await createSpace();
    const [sales, gone] = [await team(slug, 'Sales'), await team(slug, 'Gone')];
    const token = await invite(slug, 'member', alice, { teams: [sales, gone] });
    const waiting = (await h.call('GET', `/api/v1/spaces/${slug}/invitations`, { token: alice })).body.items;
    expect(waiting[0]).toMatchObject({ login: null, teams: [{ name: 'Gone' }, { name: 'Sales' }] });
    await h.call('DELETE', `/api/v1/spaces/${slug}/teams/${gone}`, { token: alice });
    expect((await join(token, bob)).body.teams).toEqual([{ id: sales, name: 'Sales' }]);
  });
});

describe('keeping the keys', () => {
  it('opens a key only with its secret and for its own host and space', async () => {
    const file = path.join(await tmpDir(), 'space.key');
    const box = SecretBox.fromFile(file);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const sealed = box.seal(READ, 'space 1 gitlab https://gitlab.com');
    expect(sealed).not.toContain(READ);
    expect(SecretBox.fromFile(file).open(sealed, 'space 1 gitlab https://gitlab.com')).toBe(READ);
    expect(box.open(sealed, 'space 1 gitlab https://attacker.test')).toBeUndefined();
    expect(new SecretBox(randomBytes(32)).open(sealed, 'space 1 gitlab https://gitlab.com')).toBeUndefined();
    expect(box.open('nonsense', 'x')).toBeUndefined();
    await writeFile(file, 'too short');
    expect(() => SecretBox.fromFile(file)).toThrow(/32 bytes/);
  });

  it('says that a key is lost when the secret has changed', async () => {
    await add('acme/sales', { 'skills/quote/SKILL.md': skill('quote') });
    const slug = await createSpace();
    const id = await linked(slug);
    // Someone who can write in the database points the key at their own host.
    h.db.prepare("UPDATE space_sources SET base = 'http://127.0.0.1:1'").run();
    host.seen.length = 0;
    await options.reader.read(id);
    const { body } = await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice });
    expect(body.items[0].problem).toBe('KEY_LOST');
    expect(host.seen).toEqual([]);
  });
});

describe('addresses given by people', () => {
  it('understands what is copied from a browser', () => {
    const at = (kind: Parameters<typeof parseAddress>[0], text: string) => {
      const { base, path: p } = parseAddress(kind, text);
      return `${base} ${p}`;
    };
    expect(at('gitlab', 'https://gitlab.com/acme/platform/tools.git')).toBe(
      'https://gitlab.com acme/platform/tools',
    );
    expect(at('gitlab', ' gitlab.acme.test/groups/acme/-/group_members?x=1#y ')).toBe(
      'https://gitlab.acme.test acme',
    );
    expect(at('gitlab', 'https://gitlab.com/acme/app/-/tree/main/skills')).toBe(
      'https://gitlab.com acme/app',
    );
    expect(at('bitbucket', 'https://bitbucket.org/acme/workspace/overview')).toBe(
      'https://bitbucket.org acme',
    );
    expect(at('bitbucket', 'bitbucket.org/acme/tools/src/main/')).toBe('https://bitbucket.org acme/tools');
    expect(at('bitbucket', 'https://bitbucket.org/acme/workspace/projects/OPS')).toBe(
      'https://bitbucket.org acme/projects/OPS',
    );
    expect(at('bitbucket-server', 'https://git.acme.test/bitbucket/projects/OPS/repos/tools/browse')).toBe(
      'https://git.acme.test/bitbucket OPS/tools',
    );
    for (const [kind, text] of [
      ['gitlab', 'http://gitlab.com/acme'],
      ['gitlab', 'file:///etc/passwd'],
      ['gitlab', 'https://gitlab.com:22/acme'],
      ['gitlab', 'https://gitlab.com/acme/%2e%2e/x"y'],
      ['bitbucket', 'https://bitbucket.org.attacker.test/acme'],
      ['bitbucket-server', 'https://git.acme.test/users/me'],
    ] as const)
      expect(() => parseAddress(kind, text), text).toThrow();
  });

  it('never leaves the public internet', async () => {
    for (const ip of [
      ...['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.1', '169.254.169.254', '100.100.0.1', '0.0.0.0'],
      ...[
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        'fd00::1',
        'fe80::1',
        '64:ff9b::7f00:1',
        '2002:7f00:1::',
      ],
      'not an address',
    ])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
    for (const ip of ['1.1.1.1', '172.65.251.78', '2606:4700:4700::1111'])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
    for (const name of ['127.0.0.1', '[::1]', 'localhost', '2130706433', '0x7f.1'])
      await expect(resolveHost(new URL(`https://${name}/`).hostname, {}), name).rejects.toMatchObject({
        code: 'ADDRESS_NOT_PUBLIC',
      });
    const address = {
      kind: 'gitlab' as const,
      base: `https://127.0.0.1:${new URL(host.url).port}`,
      path: 'acme',
    };
    await expect(listRepositories(address, READ, {})).rejects.toMatchObject({ code: 'ADDRESS_NOT_PUBLIC' });
    expect(host.seen).toEqual([]);
  });
});

describe('GitHub', () => {
  const VERIFIER = 'v'.repeat(43);
  const BACK = 'https://catalog.test/spaces/github';
  const path = (slug: string, rest = '') => `/api/v1/spaces/${slug}/github${rest}`;
  /** Someone agrees on GitHub, and comes back with a code. */
  const signIn = (slug: string, token = alice, login = 'alice', verifier = VERIFIER) => {
    const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
    const code = host.github.code(login, challenge, BACK);
    return h.call('POST', path(slug, '/sign-in'), { token, body: { code, verifier, redirectUri: BACK } });
  };
  const choose = (slug: string, body: Record<string, unknown>, token = alice) =>
    h.call('POST', path(slug), { token, body });
  const sources = async (slug: string, token = alice): Promise<any[]> =>
    (await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token })).body.items as any[];
  const read = async (slug: string): Promise<void> => {
    for (const s of await sources(slug)) await options.reader.readAgain(s.id as number);
  };
  const seenBy = async (slug: string): Promise<Record<string, string>> =>
    Object.fromEntries((await extensions(slug)).map((e) => [e.name, e.audience.who]));
  let installation: number;
  let numbers: Record<'sales' | 'tools' | 'board', number>;
  /** Acme has three repositories on GitHub. Alice administers two of them, and only reads the third. */
  beforeEach(async () => {
    for (const name of ['sales', 'tools', 'board'])
      await add(`acme/${name}`, { [`skills/${name}/SKILL.md`]: skill(name) });
    const { github } = host;
    numbers = {
      sales: github.repository('acme/sales', { alice: 'admin', bob: 'write', carol: 'admin' }),
      tools: github.repository('acme/tools', { alice: 'admin', bob: 'read' }),
      board: github.repository('acme/board', { alice: 'read', carol: 'admin' }),
    };
    installation = github.install('acme', ['acme/sales', 'acme/tools', 'acme/board']);
  });
  const linkedSpace = async (repositories?: number[]): Promise<string> => {
    const slug = await createSpace();
    expect((await signIn(slug)).status).toBe(200);
    const r = await choose(slug, { installation, ...(repositories ? { repositories } : {}) });
    expect(r.status).toBe(201);
    for (const s of r.body.items) await options.reader.read(s.id as number);
    return slug;
  };

  it('links what its person administers, and reads each repository with a token for it alone', async () => {
    const slug = await createSpace();
    const before = await h.call('GET', path(slug), { token: alice });
    expect(before.body).toEqual({
      clientId: 'Iv23fake',
      authorizeUrl: `${host.url}/login/oauth/authorize`,
      login: null,
      installUrl: null,
      accounts: [],
    });
    expect((await signIn(slug)).body).toEqual({ login: 'alice' });
    const { body } = await h.call('GET', path(slug), { token: alice });
    expect(body.installUrl).toBe(`${host.url}/apps/agenteca/installations/new`);
    // The one that she only reads is not offered.
    expect(body.accounts).toEqual([
      {
        installation,
        login: 'acme',
        linked: false,
        suspended: false,
        truncated: false,
        repositories: [
          { id: numbers.sales, path: 'acme/sales', linked: false },
          { id: numbers.tools, path: 'acme/tools', linked: false },
        ],
      },
    ]);
    const r = await choose(slug, { installation });
    expect(r.body.items).toEqual([
      expect.objectContaining({ kind: 'github', path: 'acme', githubLogin: 'alice', keyCanWrite: false }),
    ]);
    await options.reader.read(r.body.items[0].id as number);
    const items = await extensions(slug);
    expect(items.map((e) => [e.name, e.audience.who])).toEqual([
      ['sales', 'admins'],
      ['tools', 'admins'],
    ]);
    expect(items[0].url).toMatch(/\/acme\/sales\/tree\/[0-9a-f]{40}\/skills\/sales$/);

    // To list, a token that opens no file; to read, one that opens a single repository. Never more than reading.
    expect(host.github.asked.map((a) => a.body)).toEqual([
      { permissions: { metadata: 'read' } },
      { repository_ids: [numbers.sales], permissions: { contents: 'read', metadata: 'read' } },
      { repository_ids: [numbers.tools], permissions: { contents: 'read', metadata: 'read' } },
    ]);
    const everything = JSON.stringify([
      body,
      r.body,
      items,
      await sources(slug),
      h.db.prepare('SELECT * FROM space_sources').all(),
      h.db.prepare('SELECT * FROM space_repositories').all(),
      log,
      audits,
    ]);
    for (const given of [...host.github.tokens.keys(), ...host.github.userTokens.keys()])
      expect(everything).not.toContain(given);
    expect(audits.join()).toContain('"github":"alice"');
  });

  it('never links what a person does not administer, even when they can read or write it', async () => {
    const slug = await createSpace(bob, 'Mine');
    await signIn(slug, bob, 'bob');
    // Bob works in the company: GitHub shows him the installation.
    const { body } = await h.call('GET', path(slug), { token: bob });
    expect(body.accounts).toEqual([expect.objectContaining({ login: 'acme', repositories: [] })]);
    for (const wanted of [
      { installation },
      { installation, repositories: [numbers.sales] },
      { installation: installation + 1 },
    ])
      expect((await choose(slug, wanted, bob)).body.error.code).toBe('NOT_YOURS');
    // One among others that would be hers: nothing is linked by halves.
    const hers = await createSpace();
    await signIn(hers);
    const r = await choose(hers, { installation, repositories: [numbers.sales, numbers.board] });
    expect(r.body.error.code).toBe('NOT_YOURS');
    expect(await sources(hers)).toEqual([]);
    expect(await sources(slug, bob)).toEqual([]);
    expect(host.github.asked).toEqual([]);
  });

  it('takes only the GitHub account of the session, with the proof that goes with its code', async () => {
    const slug = await createSpace();
    // Carol agreed on GitHub, in the browser where Alice is signed in here.
    expect((await signIn(slug, alice, 'carol')).body.error.code).toBe('GITHUB_OTHER_ACCOUNT');
    expect((await signIn(slug, alice, 'alice', 'w'.repeat(43))).body.error.code).toBe('GITHUB_REFUSED');
    expect((await h.call('GET', path(slug), { token: alice })).body.login).toBeNull();
    expect((await choose(slug, { installation })).body.error.code).toBe('GITHUB_SIGN_IN_REQUIRED');

    // It is for this session alone, and ends with it.
    await signIn(slug);
    const other = issueToken(h.db, ids.alice, 'session', 'session').token;
    expect((await choose(slug, { installation }, other)).body.error.code).toBe('GITHUB_SIGN_IN_REQUIRED');
    // Withdrawn on GitHub: to be done again.
    host.github.userTokens.clear();
    expect((await choose(slug, { installation })).body.error.code).toBe('GITHUB_SIGN_IN_REQUIRED');
    expect((await h.call('GET', path(slug), { token: alice })).body.login).toBeNull();
  });

  it('is for the administrators of the space, in a session', async () => {
    const slug = await createSpace();
    await join(await invite(slug), bob);
    const script = issueToken(h.db, ids.alice, 'api', 'script').token;
    for (const [token, status] of [
      [bob, 403],
      [script, 403],
      [carol, 404],
      [admin, 404],
    ] as const) {
      expect((await h.call('GET', path(slug), { token })).status).toBe(status);
      expect((await signIn(slug, token, 'bob')).status).toBe(status);
      expect((await choose(slug, { installation }, token)).status).toBe(status);
    }
  });

  it('stops reading a repository that its person no longer administers, until someone links it again', async () => {
    const slug = await linkedSpace();
    await show(
      slug,
      (await extensions(slug)).map((e) => e.id as number),
    );
    // Alice changes job: she still works on one of them.
    host.github.repository('acme/sales', { alice: 'write', carol: 'admin' });
    await commit(host.repositories.get('acme/sales')!, { 'skills/new/SKILL.md': skill('new') });
    host.github.asked.length = 0;
    await read(slug);
    const [source] = await sources(slug);
    expect(source.problem).toBeNull();
    expect(source.repositories.map((r: any) => [r.path, r.problem])).toEqual([
      ['acme/sales', 'PERSON_LOST'],
      ['acme/tools', null],
    ]);
    expect(host.github.asked.map((a) => a.body.repository_ids)).toEqual([undefined, [numbers.tools]]);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['sales', 'tools']);

    // Then she leaves the company.
    host.github.repository('acme/tools', { bob: 'read' });
    host.github.repository('acme/sales', { bob: 'admin' });
    await read(slug);
    expect((await sources(slug))[0].problem).toBe('PERSON_LOST');

    // Bob administers it, and links it again: what had been decided is still there.
    await join(await invite(slug, 'admin'), bob);
    const relink = (token: string) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source.id}`, { token, body: { relink: true } });
    expect((await relink(bob)).body.error.code).toBe('GITHUB_SIGN_IN_REQUIRED');
    await signIn(slug);
    expect((await relink(alice)).body.error.code).toBe('NOT_YOURS');
    await signIn(slug, bob, 'bob');
    expect((await relink(bob)).body).toMatchObject({ githubLogin: 'bob', problem: null });
    await read(slug);
    expect((await extensions(slug)).map((e) => [e.name, e.audience.who])).toEqual([
      ['new', 'admins'],
      ['sales', 'everyone'],
      ['tools', 'everyone'],
    ]);
  });

  it('reads nothing by the rights of someone who no longer manages the space', async () => {
    const slug = await linkedSpace([numbers.sales]);
    await join(await invite(slug, 'admin'), bob);
    const role = (role: string) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, { token: bob, body: { role } });
    // In the middle of a reading too: it stops there.
    await commit(host.repositories.get('acme/sales')!, { 'skills/new/SKILL.md': skill('new') });
    let demoted: Promise<unknown> | undefined;
    host.hold = async (url) => {
      if (url.includes('info/refs')) await (demoted ??= role('member'));
    };
    const [source] = await sources(slug, bob);
    await options.reader.read(source.id);
    host.hold = undefined;
    expect(demoted).toBeDefined();
    expect((await sources(slug, bob))[0].problem).toBe('PERSON_LOST');
    expect((await extensions(slug, bob)).map((e) => e.name)).toEqual(['sales']);

    host.github.asked.length = 0;
    await options.reader.read(source.id);
    expect(host.github.asked).toEqual([]);
    expect((await sources(slug, bob))[0].problem).toBe('PERSON_LOST');

    // The same when they leave, or when their account is deleted.
    await role('admin');
    await options.reader.read(source.id);
    expect((await sources(slug, bob))[0].problem).toBeNull();
    await h.call('DELETE', `/api/v1/spaces/${slug}/members/${ids.alice}`, { token: alice });
    expect((await sources(slug, bob))[0].problem).toBe('PERSON_LOST');
    h.db.prepare('DELETE FROM users WHERE id = ?').run(ids.alice);
    host.github.asked.length = 0;
    await options.reader.read(source.id);
    expect(host.github.asked).toEqual([]);
  });

  it('gives files to install only while its person administers the repository, with a token for it alone', async () => {
    const slug = await linkedSpace();
    await show(
      slug,
      (await extensions(slug)).map((e) => e.id as number),
    );
    await join(await invite(slug), bob);
    const id = await idOf(slug, 'sales');
    host.github.asked.length = 0;
    expect(contents(await files(slug, id, bob))['SKILL.md']).toBe(skill('sales'));
    // One to ask who administers it, one to read it.
    expect(
      host.github.asked.map((a) => [a.body.repository_ids ?? a.body.repositories, a.body.permissions]),
    ).toEqual([
      [['sales'], { metadata: 'read' }],
      [[numbers.sales], { contents: 'read', metadata: 'read' }],
    ]);

    const account = host.github.installations.get(installation)!;
    const refusal = async () => {
      host.seen.length = 0;
      const told = (await files(slug, id, alice)).body.error;
      expect([told?.code, copies()]).toEqual(['EXTENSION_UNAVAILABLE', 0]);
      expect((await files(slug, id, bob)).body.error.code).toMatch(/EXTENSION_UNAVAILABLE|NOT_FOUND/);
      return /\((\w+):/.exec(told.message as string)?.[1];
    };
    account.suspended = true;
    expect(await refusal()).toBe('APP_SUSPENDED');
    account.suspended = false;
    host.github.slowDown = true;
    expect(await refusal()).toBe('HOST_ERROR');
    host.github.slowDown = false;
    expect((await files(slug, id, bob)).status).toBe(200);
    // Alice no longer administers it: known here before the next reading.
    host.github.repository('acme/sales', { alice: 'write', carol: 'admin' });
    expect(await refusal()).toBe('PERSON_LOST');
    host.github.repository('acme/sales', { alice: 'admin' });
    expect((await files(slug, id, bob)).status).toBe(200);
    // She no longer manages the space, which GitHub knows nothing about.
    await join(await invite(slug, 'admin'), carol).catch(() => undefined);
    h.db.prepare("UPDATE space_members SET role = 'admin' WHERE user_id = ?").run(ids.bob);
    await h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, {
      token: bob,
      body: { role: 'member' },
    });
    host.seen.length = 0;
    expect((await files(slug, id, bob)).body.error.message).toContain('PERSON_LOST');
    expect(host.seen).toEqual([]);
    await h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, {
      token: bob,
      body: { role: 'admin' },
    });
    // Another repository has taken its name: the installation does not follow the name.
    const number = host.github.repository('acme/sales', { alice: 'admin' });
    h.db.prepare('UPDATE space_repositories SET host_id = ? WHERE host_id = ?').run(number + 1000, number);
    expect((await files(slug, id, bob)).body.error.message).toContain('SOURCE_NOT_FOUND');
    h.db.prepare('UPDATE space_repositories SET host_id = ? WHERE host_id = ?').run(number, number + 1000);
    // Taken back from the app: what was read goes with it, without waiting.
    account.shared.delete('acme/sales');
    expect((await files(slug, id, alice)).body.error.code).toBe('EXTENSION_UNAVAILABLE');
    await read(slug);
    expect(await names(slug, bob)).toEqual(['tools']);
  });

  it('erases what was read when the company takes it back on GitHub', async () => {
    const slug = await linkedSpace([numbers.sales, numbers.tools]);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['sales', 'tools']);
    const account = host.github.installations.get(installation)!;
    const problems = async () => (await sources(slug)).map((s) => [s.path, s.problem]);

    account.shared.delete('acme/sales');
    await read(slug);
    expect(await problems()).toEqual([
      ['acme/sales', 'NOT_SHARED'],
      ['acme/tools', null],
    ]);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['tools']);

    // On hold, or GitHub in trouble: nothing more is read, and nothing is lost.
    account.suspended = true;
    await read(slug);
    expect((await problems())[1]).toEqual(['acme/tools', 'APP_SUSPENDED']);
    account.suspended = false;
    host.github.slowDown = true;
    await read(slug);
    expect((await problems())[1]).toEqual(['acme/tools', 'HOST_ERROR']);
    host.github.slowDown = false;
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['tools']);

    host.github.installations.delete(installation);
    await read(slug);
    expect((await problems())[1]).toEqual(['acme/tools', 'APP_REMOVED']);
    expect(await extensions(slug)).toEqual([]);
    // Put back, it has another number: it is linked again, not by itself.
    installation = host.github.install('acme', ['acme/tools']);
    await read(slug);
    expect((await problems())[1]).toEqual(['acme/tools', 'APP_REMOVED']);
    await signIn(slug);
    const { id } = (await sources(slug))[1];
    await h.call('PATCH', `/api/v1/spaces/${slug}/sources/${id}`, { token: alice, body: { relink: true } });
    await options.reader.readAgain(id);
    expect((await extensions(slug)).map((e) => [e.name, e.audience.who])).toEqual([['tools', 'admins']]);
  });

  it('follows a new name, of a repository or of a person, and not another repository with the old one', async () => {
    const { github } = host;
    const slug = await linkedSpace();
    await show(
      slug,
      (await extensions(slug)).map((e) => e.id as number),
    );
    const { people } = github;
    people.set('alice-new', people.get('alice')!);
    people.delete('alice');
    // Someone else takes the login that she left, and administers nothing.
    github.person('alice');
    const move = (from: string, to: string) => {
      github.repositories.set(to, github.repositories.get(from)!);
      github.repositories.delete(from);
      host.repositories.set(to, host.repositories.get(from)!);
      host.repositories.delete(from);
      github.installations.get(installation)!.shared.add(to);
    };
    move('acme/sales', 'acme/selling');
    // Its former name goes to a new repository.
    await add('acme/sales', { 'skills/sales/SKILL.md': skill('sales', 'Something else.') });
    github.repository('acme/sales', { 'alice-new': 'admin' });
    await read(slug);
    const [source] = await sources(slug);
    expect(source).toMatchObject({ githubLogin: 'alice-new', problem: null });
    expect((await extensions(slug)).map((e) => [e.repository.path, e.audience.who]).sort()).toEqual([
      ['acme/sales', 'admins'],
      ['acme/selling', 'everyone'],
      ['acme/tools', 'everyone'],
    ]);

    // Two that swap their names keep each their own.
    move('acme/sales', 'acme/other');
    move('acme/tools', 'acme/sales');
    move('acme/other', 'acme/tools');
    await read(slug);
    expect((await extensions(slug)).map((e) => [e.name, e.repository.path, e.audience.who]).sort()).toEqual([
      ['sales', 'acme/selling', 'everyone'],
      ['sales', 'acme/tools', 'admins'],
      ['tools', 'acme/sales', 'everyone'],
    ]);
  });

  it('goes through all the pages of GitHub', async () => {
    const shared = Array.from({ length: 120 }, (_, i) => `acme/r${String(i).padStart(3, '0')}`);
    for (const name of shared) host.github.repository(name, { alice: 'admin' });
    host.github.install('big', []);
    const big = host.github.install('acme-big', shared);
    const slug = await createSpace();
    await signIn(slug);
    const { body } = await h.call('GET', path(slug), { token: alice });
    expect(body.accounts.map((a: any) => [a.login, a.repositories.length])).toEqual([
      ['acme', 2],
      ['acme-big', 120],
    ]);
    const many = body.accounts[1].repositories.slice(0, 51).map((r: any) => r.id as number);
    expect((await choose(slug, { installation: big, repositories: many })).body.error.code).toBe(
      'TOO_MANY_SOURCES',
    );
    expect(await sources(slug)).toEqual([]);
  });

  it('gives a link the new name of its repository, or of its account', async () => {
    const { github } = host;
    const [slug, other] = [await linkedSpace([numbers.sales]), await linkedSpace()];
    for (const name of ['sales', 'tools', 'board']) {
      const [from, to] = [`acme/${name}`, `acme-group/${name}`];
      for (const known of [github.repositories, host.repositories] as Array<Map<string, unknown>>) {
        known.set(to, known.get(from));
        known.delete(from);
      }
    }
    const account = github.installations.get(installation)!;
    account.login = 'acme-group';
    account.shared = new Set(['acme-group/sales', 'acme-group/tools', 'acme-group/board']);
    await read(slug);
    await read(other);
    expect([(await sources(slug))[0].path, (await sources(other))[0].path]).toEqual([
      'acme-group/sales',
      'acme-group',
    ]);
    expect((await extensions(other)).map((e) => e.name).sort()).toEqual(['sales', 'tools']);
    await signIn(other);
    const [source] = await sources(other);
    const again = await h.call('PATCH', `/api/v1/spaces/${other}/sources/${source.id}`, {
      token: alice,
      body: { relink: true },
    });
    expect(again.status).toBe(200);
  });

  it('shows a repository once, whatever links it, and lets someone else take over one of them', async () => {
    const slug = await linkedSpace([numbers.sales]);
    const names = async () => (await extensions(slug)).map((e) => e.name).sort();
    const all = await choose(slug, { installation, newAudience: EVERYONE });
    expect(all.status).toBe(201);
    await read(slug);
    expect(await names()).toEqual(['sales', 'tools']);
    // What was decided first about it stays: only the administrators see it.
    expect((await extensions(slug)).find((e) => e.name === 'sales').audience.who).toBe('admins');
    const [alone, group] = await sources(slug);
    expect(group.repositories.map((r: any) => r.path)).toEqual(['acme/tools']);
    const offered = async (token = alice) =>
      (await h.call('GET', path(slug), { token })).body.accounts[0].repositories.map((r: any) => [
        r.path,
        r.linked,
      ]);
    expect(await offered()).toEqual([
      ['acme/sales', true],
      ['acme/tools', true],
    ]);
    expect((await choose(slug, { installation, repositories: [numbers.tools] })).body.error.code).toBe(
      'SOURCE_EXISTS',
    );
    // Even when the group is read first.
    h.db.prepare('DELETE FROM space_repositories WHERE source_id = ?').run(alone.id);
    await options.reader.readAgain(group.id as number);
    expect(await names()).toEqual(['tools']);
    // No longer linked on its own, it comes with the others.
    await h.call('DELETE', `/api/v1/spaces/${slug}/sources/${alone.id}`, { token: alice });
    await read(slug);
    expect((await sources(slug))[0].repositories.map((r: any) => r.path)).toEqual([
      'acme/sales',
      'acme/tools',
    ]);
    expect(await seenBy(slug)).toEqual({ sales: 'admins', tools: 'everyone' });

    // Bob administers one that Alice does not, then one that she no longer does.
    host.github.repository('acme/board', { alice: 'read', bob: 'admin' });
    host.github.repository('acme/tools', { alice: 'write', bob: 'admin' });
    await join(await invite(slug, 'admin'), bob);
    await signIn(slug, bob, 'bob');
    await read(slug);
    expect(await offered(bob)).toEqual([
      ['acme/board', false],
      ['acme/tools', false],
    ]);
    const his = await choose(slug, { installation, repositories: [numbers.board, numbers.tools] }, bob);
    expect(his.status).toBe(201);
    await read(slug);
    expect(await names()).toEqual(['board', 'sales', 'tools']);
    expect((await sources(slug)).map((s) => [s.path, s.githubLogin, s.problem])).toEqual([
      ['acme', 'alice', null],
      ['acme/board', 'bob', null],
      ['acme/tools', 'bob', null],
    ]);
  });

  it('shows to nobody else what comes back after it was erased', async () => {
    const { github } = host;
    const slug = await linkedSpace([numbers.sales]);
    expect((await choose(slug, { installation, newAudience: EVERYONE })).status).toBe(201);
    await read(slug);
    // Seen by the administrators, it is unlinked: the group reads it in turn, under another name by then.
    const [alone] = await sources(slug);
    await h.call('DELETE', `/api/v1/spaces/${slug}/sources/${alone.id}`, { token: alice });
    expect(await seenBy(slug)).toEqual({ tools: 'everyone' });
    for (const known of [github.repositories, host.repositories] as Array<Map<string, unknown>>) {
      known.set('acme/shop', known.get('acme/sales'));
      known.delete('acme/sales');
    }
    const account = github.installations.get(installation)!;
    account.shared = new Set(['acme/shop', 'acme/tools']);
    await read(slug);
    expect(await seenBy(slug)).toEqual({ sales: 'admins', tools: 'everyone' });
    // What is found in it from then on follows the choice of the group.
    const sales = { 'skills/sales/SKILL.md': skill('sales') };
    await add('acme/shop', { ...sales, 'skills/later/SKILL.md': skill('later') });
    await read(slug);
    expect(await seenBy(slug)).toEqual({ sales: 'admins', later: 'everyone', tools: 'everyone' });

    // A folder that takes the place of one that not everyone saw does not show it to them.
    const id = async (name: string): Promise<number> =>
      (await extensions(slug)).find((e) => e.name === name).id as number;
    const support = await team(slug, 'Support');
    await show(slug, [await id('later')], { who: 'teams', teams: [support] });
    await add('acme/shop', { ...sales, 'skills/moved/SKILL.md': skill('moved') });
    await read(slug);
    expect(await seenBy(slug)).toEqual({ sales: 'admins', moved: 'admins', tools: 'everyone' });
    await show(slug, [await id('moved')]);
    await add('acme/shop', { ...sales, 'skills/again/SKILL.md': skill('again') });
    await read(slug);
    expect(await seenBy(slug)).toEqual({ sales: 'admins', again: 'everyone', tools: 'everyone' });

    // No longer shared for a while, or an app taken off then put back.
    account.shared = new Set(['acme/shop']);
    await read(slug);
    expect(Object.keys(await seenBy(slug))).not.toContain('tools');
    account.shared = new Set(['acme/shop', 'acme/tools']);
    await read(slug);
    expect((await seenBy(slug)).tools).toBe('admins');
    github.installations.delete(installation);
    await read(slug);
    expect(await seenBy(slug)).toEqual({});
    github.installations.set(installation, account);
    await read(slug);
    expect(new Set(Object.values(await seenBy(slug)))).toEqual(new Set(['admins']));
  });

  it('keeps a moved folder from the teams that did not see it', async () => {
    const slug = await linkedSpace([numbers.tools]);
    const [support, sales] = [await team(slug, 'Support'), await team(slug, 'Sales')];
    const [source] = await sources(slug);
    const forSupport = { who: 'teams', teams: [support] };
    const saved = await h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source.id}`, {
      token: alice,
      body: { newAudience: forSupport },
    });
    expect(saved.status).toBe(200);
    for (const [name, before, after] of [
      ['first', forSupport, 'teams'],
      ['second', { who: 'teams', teams: [sales] }, 'admins'],
    ] as const) {
      const [now] = await extensions(slug);
      expect((await show(slug, [now.id], before)).status).toBe(200);
      await add('acme/tools', { [`skills/${name}/SKILL.md`]: skill(name) });
      await read(slug);
      expect(await seenBy(slug)).toEqual({ [name]: after });
    }
  });

  it('leaves to the administrators what a link not read yet had closed', async () => {
    const slug = await linkedSpace();
    await h.call('PATCH', `/api/v1/spaces/${slug}/sources/${(await sources(slug))[0].id}`, {
      token: alice,
      body: { newAudience: EVERYONE },
    });
    const added = h.db
      .prepare(
        `INSERT INTO space_sources (space_id, kind, base, path, sealed_key, linked_by, new_audience, created_at)
         SELECT space_id, kind, base, 'acme/late', 'x', linked_by, 'admins', created_at FROM space_sources RETURNING id`,
      )
      .get() as { id: number };
    const gone = await h.call('DELETE', `/api/v1/spaces/${slug}/sources/${added.id}`, { token: alice });
    expect(gone.status).toBe(200);
    await add('acme/late', { 'skills/late/SKILL.md': skill('late') });
    host.github.repository('acme/late', { alice: 'admin' });
    host.github.installations.get(installation)!.shared.add('acme/late');
    await read(slug);
    expect((await seenBy(slug)).late).toBe('admins');
  });

  it('checks the rights here again once GitHub has answered', async () => {
    const slug = await linkedSpace([numbers.tools]);
    await join(await invite(slug, 'admin'), bob);
    const [source] = await sources(slug);
    const meanwhile = async (role: string, during: string, act: () => Promise<{ status: number }>) => {
      let changed: Promise<unknown> | undefined;
      host.hold = async (url) => {
        if (url.includes(during))
          await (changed ??= h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, {
            token: bob,
            body: { role },
          }));
      };
      const { status } = await act();
      host.hold = undefined;
      expect(changed).toBeDefined();
      await h.call('PATCH', `/api/v1/spaces/${slug}/members/${ids.alice}`, {
        token: bob,
        body: { role: 'admin' },
      });
      return status;
    };
    const relink = () =>
      h.call('PATCH', `/api/v1/spaces/${slug}/sources/${source.id}`, {
        token: alice,
        body: { relink: true },
      });
    expect(await meanwhile('member', '/api/v3/user', () => signIn(slug))).toBe(403);
    await signIn(slug);
    expect(await meanwhile('member', '/user/installations', () => choose(slug, { installation }))).toBe(403);
    expect(await meanwhile('member', '/user/installations', relink)).toBe(403);
    expect((await sources(slug)).map((s) => s.path)).toEqual(['acme/tools']);
  });

  it('keeps a repository beyond what is listed for as long as its person administers it', async () => {
    await setUp('everyone', 1);
    const slug = await linkedSpace();
    expect((await sources(slug))[0]).toMatchObject({ truncated: true });
    // Not the board, which comes first and which she only reads.
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['sales']);
    // A first one comes before it in the list.
    await add('acme/a-first', { 'skills/first/SKILL.md': skill('first') });
    host.github.repository('acme/a-first', { alice: 'admin' });
    host.github.installations.get(installation)!.shared.add('acme/a-first');
    await read(slug);
    expect((await extensions(slug)).map((e) => e.name)).toEqual(['first', 'sales']);
    host.github.repository('acme/sales', { carol: 'admin' });
    await read(slug);
    expect((await sources(slug))[0].repositories.map((r: any) => [r.path, r.problem])).toEqual([
      ['acme/a-first', null],
      ['acme/sales', 'PERSON_LOST'],
    ]);
  });

  it('refuses a token that could do more than read', async () => {
    host.github.extraRights = { contents: 'write' };
    const slug = await linkedSpace([numbers.sales]);
    expect((await sources(slug))[0].problem).toBe('HOST_ERROR');
    expect(await extensions(slug)).toEqual([]);
  });

  it('does not let a link serve another space, nor take a key', async () => {
    const slug = await linkedSpace([numbers.sales]);
    const other = await createSpace(bob, 'Other');
    // Even by someone who writes in the database.
    h.db
      .prepare(
        `INSERT INTO space_sources (space_id, kind, base, path, sealed_key, linked_by, new_audience, created_at)
         SELECT (SELECT id FROM spaces WHERE slug = ?), kind, base, path, sealed_key, ?, 'admins', 'now' FROM space_sources`,
      )
      .run(other, ids.bob);
    const [copied] = await sources(other, bob);
    await options.reader.read(copied.id);
    expect((await sources(other, bob))[0].problem).toBe('KEY_LOST');
    expect(await extensions(other, bob)).toEqual([]);

    const [source] = await sources(slug);
    const change = (id: number, body: unknown) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/sources/${id}`, { token: alice, body });
    expect((await change(source.id, { key: READ })).status).toBe(400);
    const byKey = await linked(slug);
    expect((await change(byKey, { relink: true })).status).toBe(400);
    expect((await link(slug, { kind: 'github', address: `${host.url}/acme` })).status).toBe(400);
    expect((await choose(slug, { installation, repositories: [numbers.sales] })).body.error.code).toBe(
      'SOURCE_EXISTS',
    );
  });

  it('is off when the server has no GitHub App', async () => {
    const slug = await linkedSpace([numbers.sales]);
    delete options.github;
    options.reader = new SpaceReader({
      db: h.db,
      run: runJob,
      secrets: options.secrets,
      rules: options.rules!,
      workDir,
    });
    expect((await h.call('GET', path(slug), { token: alice })).body.error.code).toBe('GITHUB_OFF');
    expect((await choose(slug, { installation })).body.error.code).toBe('GITHUB_OFF');
    expect((await h.call('GET', `/api/v1/spaces/${slug}/sources`, { token: alice })).body.github).toBe(false);
    await read(slug);
    expect((await sources(slug))[0].problem).toBe('GITHUB_OFF');
  });
});
