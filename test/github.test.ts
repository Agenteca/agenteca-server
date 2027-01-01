import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { namedTools } from '../src/schemas.js';
import { MIGRATIONS, openDb, refreshAll, type GitHubOptions } from '../src/index.js';
import { textHash } from '../src/translation.js';
import { cleanupTmp, commit, demoPackage, gitRepo, harness, tmpDir } from './helpers.js';

afterAll(cleanupTmp);
afterEach(() => {
  vi.useRealTimers();
});

const ID = 'github.com/acme/demo-pack';

/** A fake GitHub: two users, their permissions on a few repositories. */
function fakeGitHub(): { options: GitHubOptions; calls: string[] } {
  const users: Record<string, { id: number; login: string; name: string }> = {
    'gh-alice': { id: 101, login: 'alice', name: 'Alice' },
    'gh-bob': { id: 102, login: 'bob', name: 'Bob' },
    'gh-root': { id: 103, login: 'Agenteca', name: 'Agenteca' },
    'gh-carol': { id: 104, login: 'carol', name: 'Carol' },
    // A token of the same person, issued to another GitHub app: refused by the command line sign-in.
    'gh-alice-other-app': { id: 101, login: 'alice', name: 'Alice' },
  };
  const appTokens = new Set(['gh-alice', 'gh-bob', 'gh-root', 'gh-carol']);
  const repos: Record<string, { private?: boolean; size?: number; push: Record<string, boolean> }> = {
    'acme/demo-pack': { push: { alice: true, Agenteca: true, carol: true } },
    'acme/secret': { private: true, push: { alice: true } },
    'acme/kit': { push: { alice: true, carol: true } },
    'acme/huge': { size: 600 * 1024, push: { alice: true } },
  };
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url === 'https://github.com/login/oauth/access_token') {
      const body = JSON.parse(String(init?.body)) as { code: string; client_secret: string };
      if (body.client_secret !== 'secret') return json(401, { error: 'incorrect_client_credentials' });
      const token = `gh-${body.code.replace(/^code-/, '')}`;
      return users[token]
        ? json(200, { access_token: token })
        : json(200, { error: 'bad_verification_code' });
    }
    if (url === 'https://api.github.com/applications/client-id/token' && init?.method === 'POST') {
      const basic = new Headers(init.headers).get('authorization');
      if (basic !== `Basic ${Buffer.from('client-id:secret').toString('base64')}`)
        return json(401, { message: 'Bad credentials' });
      const token = (JSON.parse(String(init.body)) as { access_token: string }).access_token;
      return appTokens.has(token)
        ? json(200, { user: { id: users[token]!.id, login: users[token]!.login } })
        : json(404, {});
    }
    const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const me = users[auth];
    if (!me) return json(401, { message: 'Bad credentials' });
    if (url === 'https://api.github.com/user')
      return json(200, {
        id: me.id,
        login: me.login,
        name: me.name,
        avatar_url: `https://avatars.example/${me.id}`,
      });
    if (url.startsWith('https://api.github.com/user/repos'))
      return json(
        200,
        Object.entries(repos)
          .filter(([, r]) => !r.size)
          .map(([full, r]) => ({
            full_name: full,
            description: null,
            private: r.private === true,
            fork: false,
            pushed_at: '2026-11-01T00:00:00Z',
            permissions: { admin: false, push: r.push[me.login] === true },
          })),
      );
    const perm =
      /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/.exec(url);
    if (perm) {
      const r = repos[`${perm[1]}/${perm[2]}`];
      if (!r || r.push[me.login] !== true) return json(403, { message: 'Must have push access' });
      const login = decodeURIComponent(perm[3]!);
      if (!Object.values(users).some((u) => u.login === login)) return json(404, { message: 'Not Found' });
      const write = r.push[login] === true;
      return json(200, { permission: write ? 'write' : 'read', role_name: write ? 'write' : 'read' });
    }
    const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(url);
    if (m) {
      const r = repos[`${m[1]}/${m[2]}`];
      if (!r) return json(404, { message: 'Not Found' });
      return json(200, {
        full_name: `${m[1]}/${m[2]}`,
        private: r.private === true,
        size: r.size ?? 120,
        permissions: { admin: false, push: r.push[me.login] === true },
      });
    }
    return json(404, { message: 'Not Found' });
  }) as typeof fetch;
  return {
    options: { clientId: 'client-id', clientSecret: 'secret', adminLogins: ['agenteca'], fetch: fakeFetch },
    calls,
  };
}

async function setup(limits?: { submissionsPerDay?: number }) {
  const repo = await gitRepo(
    demoPackage('1.0.0', { 'README.md': '# Demo\n\nReads your diffs.\n' }),
    'v1.0.0',
  );
  const gh = fakeGitHub();
  const h = await harness({ [ID]: repo }, undefined, {
    github: gh.options,
    webUrl: 'https://agenteca.example/',
    ...(limits ? { limits } : {}),
  });
  const signIn = async (who: string) => {
    const res = await h.call('POST', '/api/v1/auth/github', {
      body: { code: `code-${who}`, redirectUri: 'https://agenteca.example/auth/github/callback' },
    });
    return res;
  };
  return { h, repo, gh, signIn };
}

describe('size of a repository', () => {
  it('refuses to copy a very large repository before reading anything', async () => {
    const { h, signIn } = await setup();
    const { token } = (await signIn('alice')).body;
    const res = await h.call('POST', '/api/v1/packages', { token, body: { source: 'acme/huge' } });
    expect([res.status, res.body.error.code]).toEqual([422, 'REPOSITORY_TOO_LARGE']);
  });
});

describe('sign-in with GitHub', () => {
  it('tells the site which sign-in methods exist', async () => {
    const plain = await harness();
    expect((await plain.call('GET', '/api/v1/auth/providers')).body).toEqual({
      github: null,
      company: null,
      work: null,
      password: true,
      spaces: false,
      spacesOpen: false,
      visits: false,
    });
    expect(
      (await plain.call('POST', '/api/v1/auth/github', { body: { code: 'x', redirectUri: 'https://a.b/c' } }))
        .status,
    ).toBe(404);
    const { h } = await setup();
    expect((await h.call('GET', '/api/v1/auth/providers')).body.github).toEqual({
      clientId: 'client-id',
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      deviceCodeUrl: 'https://github.com/login/device/code',
      accessTokenUrl: 'https://github.com/login/oauth/access_token',
    });
  });

  it('creates the account on first sign-in, then updates it, without a personal address', async () => {
    const { h, signIn } = await setup();
    const first = await signIn('alice');
    expect(first.status).toBe(200);
    expect(first.body.user).toMatchObject({
      login: 'alice',
      name: 'Alice',
      role: 'reader',
      email: '101+alice@users.noreply.github.com',
      avatarUrl: 'https://avatars.example/101',
    });
    const me = await h.call('GET', '/api/v1/me', { token: first.body.token });
    expect(me.body.login).toBe('alice');
    const again = await signIn('alice');
    expect(again.body.user.id).toBe(first.body.user.id);
    // The account has no password: the password sign-in refuses it.
    const pwd = await h.call('POST', '/api/v1/auth/login', {
      body: { email: '101+alice@users.noreply.github.com', password: '!github' },
    });
    expect(pwd.status).toBe(401);
    expect((await signIn('mallory')).body.error.code).toBe('GITHUB_OAUTH_FAILED');
  });

  it('gives the administrator role to the configured logins only', async () => {
    const { h, signIn } = await setup();
    const root = await signIn('root');
    expect(root.body.user.role).toBe('admin');
    expect((await h.call('GET', '/api/v1/users', { token: root.body.token })).status).toBe(200);
  });
});

describe('packages added by their maintainers', () => {
  it('previews, then publishes a repository the user can write to', async () => {
    const { h, signIn } = await setup();
    const alice = (await signIn('alice')).body.token as string;

    const preview = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack', dryRun: true },
    });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      name: 'demo-pack',
      nameAvailable: true,
      latestVersion: '1.0.0',
      scanBlocked: false,
      tools: ['claude', 'cursor'],
      contents: { agents: ['reviewer'] },
    });
    expect((await h.call('GET', '/api/v1/packages')).body.total).toBe(0);

    const created = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack', tags: ['review'] },
    });
    expect(created.status).toBe(201);
    const pkg = created.body.package;
    expect(pkg).toMatchObject({
      status: 'published',
      scan: 'clean',
      owner: { login: 'alice', name: 'Alice' },
      contents: { skills: 1, agents: 1, hooks: 0, mcpServers: 0 },
      webUrl: `https://agenteca.example/packages/${pkg.id}`,
      featured: false,
    });
    const version = await h.call('GET', `/api/v1/packages/${pkg.id}/versions/1.0.0`);
    expect(version.body.readme).toContain('Reads your diffs.');
    const mine = await h.call('GET', '/api/v1/me/packages', { token: alice });
    expect(mine.body.items.map((p: { name: string }) => p.name)).toEqual(['demo-pack']);
    const repos = await h.call('GET', '/api/v1/me/github/repositories', { token: alice });
    expect(repos.body.items).toEqual([
      expect.objectContaining({ fullName: 'acme/demo-pack', packages: [{ id: pkg.id, name: 'demo-pack' }] }),
      expect.objectContaining({ fullName: 'acme/kit', packages: [] }),
    ]);
  });

  it('refuses people who cannot write to the repository, private repositories and other hosts', async () => {
    const { h, signIn } = await setup();
    const bob = (await signIn('bob')).body.token as string;
    const alice = (await signIn('alice')).body.token as string;
    const denied = await h.call('POST', '/api/v1/packages', {
      token: bob,
      body: { source: 'acme/demo-pack' },
    });
    expect([denied.status, denied.body.error.code]).toEqual([403, 'NOT_MAINTAINER']);
    const secret = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/secret' },
    });
    expect([secret.status, secret.body.error.code]).toEqual([422, 'REPOSITORY_PRIVATE']);
    const other = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'gitlab.com/acme/demo-pack' },
    });
    expect([other.status, other.body.error.code]).toEqual([422, 'SOURCE_NOT_GITHUB']);
    const local = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.reader,
      body: { source: 'acme/demo-pack' },
    });
    expect([local.status, local.body.error.code]).toEqual([403, 'GITHUB_ACCOUNT_REQUIRED']);
    expect((await h.call('POST', '/api/v1/packages', { body: { source: 'acme/demo-pack' } })).status).toBe(
      401,
    );
  });

  it('asks to sign in with GitHub again once its token is forgotten', async () => {
    const { h, signIn } = await setup();
    const alice = (await signIn('alice')).body.token as string;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    const res = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack' },
    });
    expect([res.status, res.body.error.code]).toEqual([401, 'GITHUB_REAUTH_REQUIRED']);
  });

  it('signs the command line in with a token of its GitHub app, and refuses any other token', async () => {
    const { h } = await setup();
    const res = await h.call('POST', '/api/v1/auth/github/token', { body: { accessToken: 'gh-alice' } });
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^agk_/);
    expect(res.body.user).toMatchObject({ login: 'alice', role: 'reader' });
    // The same account as on the site, and a token the user can see and revoke.
    const tokens = await h.call('GET', '/api/v1/tokens', { token: res.body.token });
    expect(tokens.body.items).toEqual([expect.objectContaining({ name: 'ahub', kind: 'api' })]);
    // At once, it can add a repository its user maintains.
    const preview = await h.call('POST', '/api/v1/packages', {
      token: res.body.token,
      body: { source: 'acme/demo-pack', dryRun: true },
    });
    expect(preview.status).toBe(200);
    for (const accessToken of ['gh-alice-other-app', 'gh-unknown']) {
      const refused = await h.call('POST', '/api/v1/auth/github/token', { body: { accessToken } });
      expect([refused.status, refused.body.error.code]).toEqual([401, 'GITHUB_OAUTH_FAILED']);
    }
  });

  it('confirms the GitHub access of the command line again, for the same account only', async () => {
    const { h } = await setup();
    const cli = (await h.call('POST', '/api/v1/auth/github/token', { body: { accessToken: 'gh-alice' } }))
      .body.token as string;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    const later = await h.call('POST', '/api/v1/packages', {
      token: cli,
      body: { source: 'acme/demo-pack', dryRun: true },
    });
    expect([later.status, later.body.error.code]).toEqual([401, 'GITHUB_REAUTH_REQUIRED']);
    const bob = await h.call('PUT', '/api/v1/auth/github/token', {
      token: cli,
      body: { accessToken: 'gh-bob' },
    });
    expect([bob.status, bob.body.error.code]).toEqual([403, 'GITHUB_ACCOUNT_MISMATCH']);
    const again = await h.call('PUT', '/api/v1/auth/github/token', {
      token: cli,
      body: { accessToken: 'gh-alice' },
    });
    expect(again.status).toBe(200);
    expect(
      (
        await h.call('POST', '/api/v1/packages', {
          token: cli,
          body: { source: 'acme/demo-pack', dryRun: true },
        })
      ).status,
    ).toBe(200);
    expect(
      (await h.call('PUT', '/api/v1/auth/github/token', { body: { accessToken: 'gh-alice' } })).status,
    ).toBe(401);
  });

  it('limits the number of new packages per day', async () => {
    const { h, signIn } = await setup({ submissionsPerDay: 0 });
    const alice = (await signIn('alice')).body.token as string;
    const res = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack' },
    });
    expect([res.status, res.body.error.code]).toEqual([429, 'RATE_LIMITED']);
  });

  it('lets only the maintainer edit the entry, keeps the edits on refresh, and lets admins feature it', async () => {
    const { h, repo, signIn } = await setup();
    const alice = (await signIn('alice')).body.token as string;
    const root = (await signIn('root')).body.token as string;
    const id = (
      await h.call('POST', '/api/v1/packages', { token: alice, body: { source: 'acme/demo-pack' } })
    ).body.package.id;
    const edit = await h.call('PATCH', `/api/v1/packages/${id}`, {
      token: alice,
      body: {
        description: 'Code review, done by a careful colleague.',
        tags: ['review', 'quality'],
        tools: ['claude'],
      },
    });
    expect(edit.body).toMatchObject({
      description: 'Code review, done by a careful colleague.',
      tags: ['review', 'quality'],
      tools: ['claude'],
    });
    expect(
      (await h.call('PATCH', `/api/v1/packages/${id}`, { token: alice, body: { featured: true } })).status,
    ).toBe(403);
    expect(
      (await h.call('PATCH', `/api/v1/packages/${id}`, { token: h.tokens.reader, body: { tags: [] } }))
        .status,
    ).toBe(403);
    // Featured by an administrator: the package itself did not change, nor its date.
    const dated = (await h.call('GET', `/api/v1/packages/${id}`, { token: root })).body.updatedAt;
    expect(
      (await h.call('PATCH', `/api/v1/packages/${id}`, { token: root, body: { featured: true } })).body,
    ).toMatchObject({ featured: true, updatedAt: dated });
    // Another maintainer of the same repository cannot take over the entry.
    const carol = (await signIn('carol')).body.token as string;
    const listed = await h.call('POST', '/api/v1/packages', {
      token: carol,
      body: { source: 'acme/demo-pack' },
    });
    expect([listed.status, listed.body.error.code]).toEqual([409, 'ALREADY_LISTED']);
    expect(
      (await h.call('PATCH', `/api/v1/packages/${id}`, { token: carol, body: { tags: [] } })).status,
    ).toBe(403);

    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    const refreshed = await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: alice });
    expect(refreshed.body.package).toMatchObject({
      latestVersion: '1.1.0',
      description: 'Code review, done by a careful colleague.',
      tools: ['claude'],
      featured: true,
    });
    const reset = await h.call('PATCH', `/api/v1/packages/${id}`, {
      token: alice,
      body: { description: null, tools: null },
    });
    expect(reset.body).toMatchObject({
      description: 'Relecture de code assistée',
      tools: ['claude', 'cursor'],
    });

    expect((await h.call('GET', '/api/v1/packages?featured=true')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/packages?tag=QUALITY')).body.total).toBe(1);
    expect((await h.call('GET', '/api/v1/tags')).body.items).toEqual([
      { tag: 'quality', count: 1 },
      { tag: 'review', count: 1 },
    ]);
  });
});

describe('moderation', () => {
  it('records reports, lets an admin take a package down and put it back', async () => {
    const { h, signIn } = await setup();
    const alice = (await signIn('alice')).body.token as string;
    const bob = (await signIn('bob')).body.token as string;
    const root = (await signIn('root')).body.token as string;
    const id = (
      await h.call('POST', '/api/v1/packages', { token: alice, body: { source: 'acme/demo-pack' } })
    ).body.package.id;

    expect(
      (await h.call('POST', `/api/v1/packages/${id}/reports`, { body: { reason: 'spam' } })).status,
    ).toBe(401);
    const report = await h.call('POST', `/api/v1/packages/${id}/reports`, {
      token: bob,
      body: { reason: 'malicious', details: 'Asks the model to read ~/.ssh.' },
    });
    expect(report.status).toBe(201);
    expect((await h.call('GET', '/api/v1/reports', { token: bob })).status).toBe(403);
    const open = await h.call('GET', '/api/v1/reports', { token: root });
    expect(open.body.items).toEqual([
      expect.objectContaining({
        reason: 'malicious',
        reporter: 'bob',
        status: 'open',
        package: { id, name: 'demo-pack', status: 'published' },
      }),
    ]);

    expect(
      (await h.call('POST', `/api/v1/packages/${id}/remove`, { token: alice, body: { reason: 'x' } })).status,
    ).toBe(403);
    const removed = await h.call('POST', `/api/v1/packages/${id}/remove`, {
      token: root,
      body: { reason: 'Reads private keys.' },
    });
    expect(removed.body).toMatchObject({ status: 'removed', statusReason: 'Reads private keys.' });
    expect((await h.call('GET', `/api/v1/packages/${id}`)).status).toBe(404);
    expect((await h.call('GET', '/api/v1/reports', { token: root })).body.items).toEqual([]);
    // Nothing is said to the people who have it, unless the administrator chose to.
    const withdrawn = async () => (await h.call('GET', '/api/v1/withdrawn')).body.items;
    expect(await withdrawn()).toEqual([]);
    await h.call('POST', `/api/v1/packages/${id}/remove`, {
      token: root,
      body: { reason: 'Reads private keys.', warn: true },
    });
    expect(await withdrawn()).toEqual([
      { source: 'acme/demo-pack', since: expect.stringMatching(/^20\d\d-\d\d-\d\dT/) },
    ]);
    // The maintainer still sees it, with the reason, but cannot delete it to add it again.
    const mine = await h.call('GET', '/api/v1/me/packages', { token: alice });
    expect(mine.body.items[0]).toMatchObject({ status: 'removed', statusReason: 'Reads private keys.' });
    expect((await h.call('DELETE', `/api/v1/packages/${id}`, { token: alice })).status).toBe(403);
    // A refresh does not bring it back.
    await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: alice });
    expect((await h.call('GET', `/api/v1/packages/${id}`)).status).toBe(404);

    const restored = await h.call('POST', `/api/v1/packages/${id}/restore`, { token: root });
    expect(restored.body).toMatchObject({ status: 'published', statusReason: null });
    expect(await withdrawn()).toEqual([]);
    const other = await h.call('POST', `/api/v1/packages/${id}/reports`, {
      token: bob,
      body: { reason: 'broken' },
    });
    const dismissed = await h.call('POST', `/api/v1/reports/${other.body.id}/dismiss`, { token: root });
    expect(dismissed.body.status).toBe('dismissed');
  });
});

describe('automatic refresh', () => {
  it('publishes new tags, and keeps the previous version when a new one is blocked', async () => {
    const { h, repo } = await setup();
    const id = (
      await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: 'acme/demo-pack' } })
    ).body.package.id;
    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    expect(await refreshAll(h.db, h.indexer)).toEqual({ refreshed: 1, unchanged: 0, failed: [] });
    expect((await h.call('GET', `/api/v1/packages/${id}`)).body.latestVersion).toBe('1.1.0');

    const hidden = [...'evil'].map((ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join('');
    await commit(
      repo,
      demoPackage('1.2.0', { '.apm/agents/reviewer.agent.md': `---\ndescription: x\n---\nText${hidden}\n` }),
      'v1.2.0',
    );
    await refreshAll(h.db, h.indexer);
    const pkg = (await h.call('GET', `/api/v1/packages/${id}`)).body;
    expect(pkg).toMatchObject({ status: 'published', latestVersion: '1.1.0', scan: 'clean' });
    const versions = (await h.call('GET', `/api/v1/packages/${id}/versions`)).body.items;
    expect(versions.find((v: { version: string }) => v.version === '1.2.0').scanBlocked).toBe(true);
  });
});

describe('database migrations', () => {
  it('keeps accounts, packages and their versions when upgrading from version 2', async () => {
    const file = `${await tmpDir()}/old.sqlite`;
    const old = new Database(file);
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const [i, m] of MIGRATIONS.slice(0, 2).entries()) {
      old.exec(m);
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i + 1, 'then');
    }
    old.exec(`
      INSERT INTO users (id, email, password_hash, role, created_at) VALUES (1, 'a@b.c', 'x', 'admin', 'then');
      INSERT INTO catalogs (id, slug, name, visibility, created_at) VALUES (1, 'default', 'C', 'public', 'then');
      INSERT INTO packages (id, catalog_id, name, source, tools, tags, status, created_at, updated_at, declared_tools)
        VALUES (7, 1, 'old', 'acme/old', '["claude"]', '[]', 'pending', 'then', 'then', '["claude"]');
      INSERT INTO package_versions (id, package_id, version, ref, summary, indexed_at) VALUES (3, 7, '1.0.0', 'v1.0.0', '{}', 'then');
    `);
    old.close();

    const db = openDb(file);
    expect(db.prepare('SELECT email, role, github_id FROM users').get()).toEqual({
      email: 'a@b.c',
      role: 'admin',
      github_id: null,
    });
    expect(
      db.prepare('SELECT name, status, declared_tools, owner_user_id, featured FROM packages').get(),
    ).toEqual({
      name: 'old',
      status: 'pending',
      declared_tools: '["claude"]',
      owner_user_id: null,
      featured: 0,
    });
    // The versions still point to their package: deleting it deletes them.
    db.prepare('DELETE FROM packages WHERE id = 7').run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM package_versions').get()).toEqual({ n: 0 });
    db.close();
  });

  it('extends the inferred tools of existing packages to the new tools, not the stated ones', async () => {
    const file = `${await tmpDir()}/old.sqlite`;
    const old = new Database(file);
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const [i, m] of MIGRATIONS.slice(0, 5).entries()) {
      old.exec(m);
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i + 1, 'then');
    }
    const five = '["claude","codex","copilot","cursor","opencode"]';
    old.exec(`
      INSERT INTO catalogs (id, slug, name, visibility, created_at) VALUES (1, 'default', 'C', 'public', 'then');
      INSERT INTO packages (id, catalog_id, name, source, tools, tags, status, created_at, updated_at, declared_tools) VALUES
        (1, 1, 'inferred', 'acme/a', '${five}', '[]', 'published', 'then', 'then', NULL),
        (2, 1, 'stated', 'acme/b', '${five}', '[]', 'published', 'then', 'then', '${five}'),
        (3, 1, 'single', 'acme/c', '["claude"]', '[]', 'published', 'then', 'then', NULL);
    `);
    old.close();

    const db = openDb(file);
    const tools = (db.prepare('SELECT tools FROM packages ORDER BY id').all() as { tools: string }[]).map(
      (r) => (JSON.parse(r.tools) as string[]).length,
    );
    // The sixteen assistants, and the others that read the shared folder of the skills.
    expect(tools).toEqual([17, 5, 1]);
    expect(
      namedTools(JSON.parse((db.prepare('SELECT tools FROM packages').get() as { tools: string }).tools)),
    ).toBe(16);
    db.close();
  });

  it('keeps the text each translation was made from, when it is still there', async () => {
    const file = `${await tmpDir()}/old.sqlite`;
    const old = new Database(file);
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const [i, m] of MIGRATIONS.slice(0, 11).entries()) {
      old.exec(m);
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i + 1, 'then');
    }
    old.exec(`
      INSERT INTO catalogs (id, slug, name, visibility, created_at) VALUES (1, 'default', 'C', 'public', 'then');
      INSERT INTO packages (id, catalog_id, name, source, tools, tags, status, created_at, updated_at, description, custom_description) VALUES
        (1, 1, 'published', 'acme/a', '[]', '[]', 'published', 'then', 'then', 'From the file', NULL),
        (2, 1, 'written', 'acme/b', '[]', '[]', 'published', 'then', 'then', 'From the file', 'By hand'),
        (3, 1, 'changed', 'acme/c', '[]', '[]', 'published', 'then', 'then', 'Another text', NULL);
    `);
    const add = old.prepare("INSERT INTO package_descriptions VALUES (?, 'fr', 'Texte', ?, 'then')");
    add.run(1, textHash('From the file'));
    add.run(2, textHash('By hand'));
    add.run(3, textHash('From the file'));
    old.close();

    const db = openDb(file);
    expect(
      db.prepare('SELECT source_text FROM package_descriptions ORDER BY package_id').pluck().all(),
    ).toEqual(['From the file', 'By hand', null]);
    db.close();
  });
});

describe('a repository listed once', () => {
  it('reads it again under its name instead of adding a second entry', async () => {
    const { h, signIn } = await setup();
    const alice = (await signIn('alice')).body.token as string;
    const first = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack', name: 'demo-review', tools: ['claude'] },
    });
    expect(first.body.package.name).toBe('demo-review');
    const preview = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack', dryRun: true },
    });
    expect(preview.body).toMatchObject({
      name: 'demo-review',
      nameAvailable: true,
      listedAs: { id: first.body.package.id, name: 'demo-review' },
      tools: ['claude'],
    });
    const again = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack' },
    });
    expect(again.body.package.id).toBe(first.body.package.id);
    const renamed = await h.call('POST', '/api/v1/packages', {
      token: alice,
      body: { source: 'acme/demo-pack', name: 'other-name' },
    });
    expect([renamed.status, renamed.body.error.code]).toEqual([409, 'ALREADY_LISTED']);
    expect((await h.call('GET', '/api/v1/packages')).body.total).toBe(1);
  });
});

describe('packages claimed by their authors', () => {
  const skill = (name: string) => ({
    [`${name}/SKILL.md`]: `---\nname: ${name}\ndescription: Skill ${name}.\n---\n\nDo ${name}.\n`,
  });
  async function claimSetup() {
    const kit = await gitRepo({ ...skill('one'), ...skill('two'), ...skill('three'), LICENSE: 'MIT\n' });
    const gh = fakeGitHub();
    const h = await harness({ 'github.com/acme/kit': kit }, undefined, { github: gh.options });
    const signIn = async (who: string) =>
      (
        await h.call('POST', '/api/v1/auth/github', {
          body: { code: `code-${who}`, redirectUri: 'https://agenteca.example/auth/github/callback' },
        })
      ).body.token as string;
    const root = await signIn('root');
    const ids: Record<string, number> = {};
    for (const [name, token] of [
      ['one', root],
      ['two', root],
      ['three', h.tokens.editor],
    ] as const) {
      const res = await h.call('POST', '/api/v1/packages', { token, body: { source: `acme/kit/${name}` } });
      expect(res.status).toBe(201);
      ids[name] = res.body.package.id;
    }
    return { h, gh, signIn, ids };
  }
  const owner = async (h: Awaited<ReturnType<typeof claimSetup>>['h'], id: number) =>
    (await h.call('GET', `/api/v1/packages/${id}`)).body.owner?.login ?? null;

  it('hands a package listed by the catalog team to a maintainer of its repository', async () => {
    const { h, signIn, ids } = await claimSetup();
    const alice = await signIn('alice');
    const bob = await signIn('bob');

    expect((await h.call('POST', `/api/v1/packages/${ids.one}/claim`)).status).toBe(401);
    const denied = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: bob });
    expect([denied.status, denied.body.error.code]).toEqual([403, 'NOT_MAINTAINER']);
    const local = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: h.tokens.reader });
    expect([local.status, local.body.error.code]).toEqual([403, 'GITHUB_ACCOUNT_REQUIRED']);

    const preview = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, {
      token: alice,
      body: { repository: true, dryRun: true },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.dryRun).toBe(true);
    expect(preview.body.packages.map((p: { name: string }) => p.name)).toEqual(['one', 'three', 'two']);
    expect(await owner(h, ids.one!)).toBe('Agenteca');

    const claimed = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: alice });
    expect(claimed.status).toBe(200);
    expect(claimed.body.packages).toEqual([
      expect.objectContaining({ name: 'one', owner: expect.objectContaining({ login: 'alice' }) }),
    ]);
    expect(await owner(h, ids.one!)).toBe('alice');
    expect(await owner(h, ids.two!)).toBe('Agenteca');
    const mine = await h.call('GET', '/api/v1/me/packages', { token: alice });
    expect(mine.body.items.map((p: { name: string }) => p.name)).toEqual(['one']);
    const again = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: alice });
    expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_OWNER']);
  });

  it('leaves a package with a maintainer who can write to the repository', async () => {
    const { h, signIn, ids } = await claimSetup();
    const alice = await signIn('alice');
    const carol = await signIn('carol');
    await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: alice });

    const refused = await h.call('POST', `/api/v1/packages/${ids.one}/claim`, { token: carol });
    expect([refused.status, refused.body.error.code]).toEqual([409, 'OWNER_IS_MAINTAINER']);
    expect(refused.body.error.message).toContain('@alice');

    const all = await h.call('POST', `/api/v1/packages/${ids.two}/claim`, {
      token: carol,
      body: { repository: true },
    });
    expect(all.status).toBe(200);
    expect(all.body.packages.map((p: { name: string }) => p.name)).toEqual(['three', 'two']);
    expect(all.body.kept).toEqual([
      { id: ids.one, name: 'one', owner: expect.objectContaining({ login: 'alice' }) },
    ]);
    expect(await owner(h, ids.one!)).toBe('alice');
    expect(await owner(h, ids.two!)).toBe('carol');
    expect(await owner(h, ids.three!)).toBe('carol');
  });
});
