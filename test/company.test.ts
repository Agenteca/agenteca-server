import { createHash, createHmac, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  companyFromEnv,
  type CompanyOptions,
  companySpace,
  createUser,
  type Db,
  defaultExtensions,
  DeviceSignIns,
  issueToken,
  OidcClient,
  type OidcOptions,
  openCompanySpace,
  SecretBox,
  SpaceReader,
  type SpacesOptions,
} from '../src/index.js';
import { type DirectoryAccount, FakeDirectory } from './directory.js';
import { cleanupTmp, harness, type Harness, tmpDir } from './helpers.js';

const WEB = 'https://agenteca.acme.test';
const ADMINS = 'agenteca-admins';
const alice: DirectoryAccount = {
  sub: 'a-1',
  name: 'Alice Martin',
  email: 'alice@acme.test',
  email_verified: true,
  groups: ['staff', ADMINS],
};
const bob: DirectoryAccount = {
  sub: 'b-2',
  name: 'Bob Durand',
  email: 'bob@acme.test',
  email_verified: true,
  groups: ['staff', 'finance'],
};

let directory: FakeDirectory;
let h: Harness;
let slug: string;
let audits: string[];
/** Session of the account of the installation. */
let local: string;

const setUp = async (more: Partial<OidcOptions> = {}, d = new FakeDirectory()): Promise<void> => {
  directory = d;
  audits = [];
  const company: CompanyOptions = {
    name: 'Acmé',
    days: 7,
    legalUrl: 'https://acme.test/legal',
    directory: new OidcClient({
      issuer: d.issuer,
      clientId: d.clientId,
      clientSecret: d.clientSecret,
      adminGroup: ADMINS,
      fetch: d.fetch,
      ...more,
    }),
  };
  const spaces = { creation: 'nobody', secrets: new SecretBox(randomBytes(32)) } as SpacesOptions;
  h = await harness(
    {},
    {
      ...defaultExtensions(),
      auditSink: { record: (e: unknown) => void audits.push(JSON.stringify(e)) },
    },
    { company, spaces, webUrl: `${WEB}/`, publicUrl: `${WEB}/` },
  );
  spaces.reader = new SpaceReader({
    db: h.db,
    secrets: spaces.secrets,
    run: () => Promise.reject(new Error('nothing to read')),
    workDir: path.join(await tmpDir(), 'work'),
  } as ConstructorParameters<typeof SpaceReader>[0]);
  openCompanySpace(h.db, 'Acmé');
  slug = companySpace(h.db)!.slug;
  local = issueToken(h.db, h.userIds.admin, 'session', 'session').token;
};
beforeEach(() => setUp());
afterAll(cleanupTmp);

/** What the site does, then the directory, then the site again. */
const start = async () => {
  const [state, nonce, verifier] = [1, 2, 3].map(() => randomBytes(32).toString('base64url')) as [
    string,
    string,
    string,
  ];
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const r = await h.call('POST', '/api/v1/auth/company/start', { body: { state, nonce, challenge } });
  return { r, state, nonce, verifier };
};
const signIn = async (account: DirectoryAccount) => {
  const { r, state, nonce, verifier } = await start();
  expect(r.status).toBe(200);
  const back = directory.agree(r.body.url as string, account);
  expect(back.state).toBe(state);
  return h.call('POST', '/api/v1/auth/company', { body: { code: back.code, verifier, nonce } });
};
const session = async (account: DirectoryAccount): Promise<string> => {
  const r = await signIn(account);
  expect(r.body).toMatchObject({ token: expect.stringMatching(/^ags_/) });
  return r.body.token as string;
};
const get = (url: string, token?: string) => h.call('GET', url, token ? { token } : {});
const members = async (token = local): Promise<any[]> =>
  (await get(`/api/v1/spaces/${slug}/members`, token)).body.items as any[];
const idOf = (db: Db, email: string): number =>
  db.prepare('SELECT id FROM users WHERE email = ?').pluck().get(email) as number;
const team = (body: unknown, token = local) =>
  h.call('POST', `/api/v1/spaces/${slug}/teams`, { token, body });
const myTeams = async (token: string): Promise<string[]> =>
  ((await get(`/api/v1/spaces/${slug}`, token)).body.teams as Array<{ name: string }>).map((t) => t.name);

describe('sign-in with the directory of the company', () => {
  it('sends the browser to the directory with all that the sign-in is checked with', async () => {
    const { r, state, nonce, verifier } = await start();
    const url = new URL(r.body.url as string);
    expect(url.origin + url.pathname).toBe(`${directory.issuer}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: 'acme',
      response_type: 'code',
      client_id: 'agenteca',
      redirect_uri: `${WEB}/auth/company/callback`,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
  });

  it('asks who the person is again when they want another account', async () => {
    const given = { redirectUri: `${WEB}/auth/company/callback`, state: 's', nonce: 'n', challenge: 'c' };
    const prompt = async (client: OidcClient, another?: boolean) =>
      new URL(await client.authorizeUrl({ ...given, another })).searchParams.get('prompt');
    const client = (issuer: string) => {
      const d = new FakeDirectory(issuer);
      return new OidcClient({
        issuer,
        clientId: 'a',
        clientSecret: 'b',
        adminGroup: ADMINS,
        domains: ['acme.test'],
        fetch: d.fetch,
      });
    };
    const acme = client('https://login.acme.test');
    expect(await prompt(acme)).toBeNull();
    expect(await prompt(acme, false)).toBeNull();
    expect(await prompt(acme, true)).toBe('login');
    expect(await prompt(client('https://accounts.google.com'), true)).toBe('select_account');
  });

  it('lets people into the space of the company, with the role that the directory gives', async () => {
    const r = await signIn(alice);
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ email: 'alice@acme.test', name: 'Alice Martin', role: 'admin' });
    const hers = await get('/api/v1/spaces', r.body.token as string);
    expect(hers.body).toMatchObject({
      canCreate: false,
      items: [{ slug, name: 'Acmé', role: 'admin', company: true }],
    });
    const his = await get('/api/v1/spaces', await session(bob));
    expect(his.body.items).toMatchObject([{ slug, role: 'member' }]);
    expect(await members()).toMatchObject([
      { role: 'admin', email: 'admin@example.test', seenAt: null },
      { role: 'admin', email: 'alice@acme.test', seenAt: expect.any(String) },
      { role: 'member', email: 'bob@acme.test' },
    ]);
  });

  it('tells members neither the addresses nor the last sign-ins of the others', async () => {
    await session(alice);
    for (const m of await members(await session(bob)))
      expect(m).toMatchObject({ email: null, seenAt: null, teams: null });
  });

  it('takes the rights back at the first sign-in without the group', async () => {
    const before = await session(alice);
    expect((await get(`/api/v1/spaces/${slug}/teams`, before)).status).toBe(200);
    await session({ ...alice, groups: ['staff'] });
    // In every session of hers, the old ones included.
    expect((await get(`/api/v1/spaces/${slug}/teams`, before)).status).toBe(403);
    expect((await get('/api/v1/users', before)).status).toBe(403);
  });

  it('recognises people by their number, not by their address', async () => {
    await session(bob);
    await session({ ...bob, email: 'robert@acme.test', name: 'Robert Durand' });
    expect((await members()).filter((m) => m.seenAt)).toMatchObject([
      { name: 'Robert Durand', email: 'robert@acme.test' },
    ]);
    // Someone who arrives later with the old address, then with the one of an account that has left.
    await session({ ...bob, sub: 'c-3', email: 'robert@acme.test', groups: [] });
    const people = (await members()).filter((m) => m.seenAt);
    expect(people.map((m) => m.email as string).sort()).toEqual([
      expect.stringMatching(/^[0-9a-f]{16}@directory\.invalid$/),
      'robert@acme.test',
    ]);
  });

  it('gives nothing of an account that has a password to someone with its address', async () => {
    const r = await signIn({ ...bob, email: 'ADMIN@example.test' });
    expect(r.body.user).toMatchObject({
      role: 'reader',
      email: expect.stringMatching(/@directory\.invalid$/),
    });
    expect(r.body.user.id).not.toBe(h.userIds.admin);
  });

  it('never takes the number of another directory for the same person', async () => {
    const first = (await signIn(bob)).body.user.id as number;
    const other = new FakeDirectory('https://other.test');
    const db = h.db;
    const { letIn } = await import('../src/index.js');
    const client = new OidcClient({
      issuer: other.issuer,
      clientId: other.clientId,
      clientSecret: other.clientSecret,
      adminGroup: ADMINS,
      fetch: other.fetch,
    });
    const verifier = randomBytes(32).toString('base64url');
    const redirectUri = `${WEB}/auth/company/callback`;
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const url = await client.authorizeUrl({ redirectUri, state: 's', nonce: 'n', challenge });
    const { code } = other.agree(url, bob);
    const person = await client.signIn({ code, redirectUri, verifier, nonce: 'n' });
    expect(letIn(db, person, 7).id).not.toBe(first);
  });

  it('refuses a password for an account of the directory, and new accounts with one', async () => {
    await session(alice);
    const r = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'alice@acme.test', password: '!directory' },
    });
    expect(r.status).toBe(401);
    const made = await h.call('POST', '/api/v1/users', {
      token: local,
      body: { email: 'eve@acme.test', password: 'a-long-password', role: 'admin' },
    });
    expect(made).toMatchObject({ status: 403, body: { error: { code: 'DIRECTORY_MANAGED' } } });
  });

  it.each(['RS256', 'PS256', 'ES256'] as const)('checks %s signatures, and follows new keys', async (alg) => {
    directory.newKey(alg);
    expect((await signIn(bob)).status).toBe(200);
    vi.useFakeTimers({ now: Date.now() + 2 * 60 * 1000, toFake: ['Date'] });
    try {
      directory.newKey(alg);
      expect((await signIn(bob)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the address and the groups apart when the identity does not have them', async () => {
    const { groups, email, email_verified, ...bare } = alice;
    directory.tamper.userinfo = { sub: alice.sub, groups, email, email_verified };
    expect((await signIn(bare as DirectoryAccount)).body.user).toMatchObject({
      role: 'admin',
      email: 'alice@acme.test',
    });
    // What is said of someone else is not used.
    directory.tamper.userinfo = { sub: 'z-9', groups, email, email_verified };
    expect((await signIn(bare as DirectoryAccount)).body.user.role).toBe('reader');
  });
});

describe('an identity that is not the right one', () => {
  const now = (): number => Math.floor(Date.now() / 1000);
  const claims = {
    'of another directory': () => ({ iss: 'https://evil.test' }),
    'for another application': () => ({ aud: 'payroll' }),
    'for several, given to another': () => ({ aud: ['agenteca', 'payroll'], azp: 'payroll' }),
    'for several, given to nobody': () => ({ aud: ['agenteca', 'payroll'] }),
    'that has expired': () => ({ exp: now() - 120 }),
    'without an end': () => ({ exp: undefined }),
    'that starts later': () => ({ nbf: now() + 600 }),
    'of another sign-in': () => ({ nonce: 'other' }),
    'without a nonce': () => ({ nonce: undefined }),
    'of nobody': () => ({ sub: '' }),
    'with a number that is not text': () => ({ sub: 12 }),
  };
  it.each(Object.entries(claims))('is refused: %s', async (_name, change) => {
    directory.tamper.claims = (c) => ({ ...c, ...change() });
    expect(await signIn(alice)).toMatchObject({
      status: 401,
      body: { error: { code: 'DIRECTORY_REFUSED' } },
    });
    expect((await members()).length).toBe(1);
  });

  const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const tokens = {
    'changed after it was signed': (t: string) => {
      const [head, , signature] = t.split('.');
      const body = { ...JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()), sub: 'x' };
      return `${head}.${part(body)}.${signature}`;
    },
    'without a signature': (t: string) => `${part({ alg: 'none' })}.${t.split('.')[1]}.`,
    'signed with the public key as a shared secret': (t: string) => {
      const data = `${part({ alg: 'HS256' })}.${t.split('.')[1]}`;
      return `${data}.${createHmac('sha256', 'agenteca').update(data).digest('base64url')}`;
    },
    'signed with the key of someone else': (t: string) =>
      new FakeDirectory(directory.issuer).signed(
        JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>,
      ),
    'that is not a token': () => 'a.b.c',
  };
  it.each(Object.entries(tokens))('is refused: %s', async (_name, change) => {
    directory.tamper.token = change;
    expect((await signIn(alice)).status).toBe(401);
    expect((await members()).length).toBe(1);
  });

  it('is refused with the verifier or the nonce of another sign-in, and works once', async () => {
    const mine = await start();
    const other = await start();
    const { code } = directory.agree(mine.r.body.url as string, alice);
    const send = (body: unknown) => h.call('POST', '/api/v1/auth/company', { body });
    expect((await send({ code, verifier: other.verifier, nonce: mine.nonce })).status).toBe(401);
    const again = directory.agree(mine.r.body.url as string, alice).code;
    expect((await send({ code: again, verifier: mine.verifier, nonce: other.nonce })).status).toBe(401);
    const good = directory.agree(mine.r.body.url as string, alice).code;
    const body = { code: good, verifier: mine.verifier, nonce: mine.nonce };
    expect((await send(body)).status).toBe(200);
    expect((await send(body)).status).toBe(401);
  });

  it('says when the directory does not answer, or is not the one of the settings', async () => {
    directory.down = true;
    expect((await start()).r).toMatchObject({
      status: 502,
      body: { error: { code: 'DIRECTORY_UNAVAILABLE' } },
    });
    directory.down = false;
    directory.tamper.discovery = { issuer: 'https://login.acme.test/realms/other' };
    expect((await start()).r.status).toBe(502);
    directory.tamper.discovery = { token_endpoint: 'http://login.acme.test/token' };
    expect((await start()).r.status).toBe(502);
  });
});

describe('who the directory can let in', () => {
  it('only the addresses of the company that it has checked, when domains are given', async () => {
    await setUp({ domains: ['acme.test'] });
    expect((await signIn(alice)).status).toBe(200);
    for (const change of [
      { email: 'alice@acme.test.evil.test' },
      { email: 'alice@evil.test' },
      { email_verified: false },
      { email_verified: undefined },
      { email: undefined },
    ])
      expect(await signIn({ ...alice, sub: 'x', ...change })).toMatchObject({
        status: 403,
        body: { error: { code: 'ACCOUNT_NOT_ALLOWED' } },
      });
  });

  it('only the accounts of the company at Google, whatever their address says', async () => {
    const google = (domains?: string[]) =>
      new OidcClient({
        issuer: 'https://accounts.google.com',
        clientId: 'a',
        clientSecret: 'b',
        adminEmails: ['alice@acme.test'],
        ...(domains ? { domains } : {}),
      });
    expect(() => google()).toThrow('AGENTECA_OIDC_DOMAINS');
    expect(() => google(['acme.test'])).not.toThrow();
    await setUp(
      { domains: ['acme.test'], adminEmails: ['alice@acme.test'] },
      new FakeDirectory('https://accounts.google.com'),
    );
    expect((await signIn(alice)).status).toBe(403);
    expect((await signIn({ ...alice, hd: 'evil.test' })).status).toBe(403);
    expect((await signIn({ ...alice, hd: 'acme.test', groups: undefined })).body.user.role).toBe('admin');
  });

  it('only the people of one group, when it is given, and the administrators', async () => {
    await setUp({ memberGroup: '/agenteca' });
    const carol = { ...bob, sub: 'c-3', email: 'carol@acme.test' };
    expect((await signIn(alice)).status).toBe(200);
    for (const groups of [undefined, [], ['agenteca'], ['/other/agenteca'], ['/agenteca/sub'], '/agenteca2'])
      expect(await signIn({ ...carol, groups }), JSON.stringify(groups)).toMatchObject({
        status: 403,
        body: { error: { code: 'ACCOUNT_NOT_ALLOWED' } },
      });
    expect((await members()).filter((m) => m.seenAt)).toHaveLength(1);
    expect(audits.join()).toContain('not in the group /agenteca');

    // Out of the group: what was open closes at the first try to sign in, and opens again with the group.
    const token = await session({ ...carol, groups: ['/agenteca', 'finance'] });
    const api = (await h.call('POST', '/api/v1/tokens', { token, body: { name: 'laptop' } })).body
      .token as string;
    const other = await session(alice);
    expect((await signIn({ ...carol, groups: ['finance'] })).status).toBe(403);
    expect((await get('/api/v1/me', token)).status).toBe(401);
    expect((await get('/api/v1/me', api)).status).toBe(401);
    expect((await get('/api/v1/me', other)).status).toBe(200);
    await session({ ...carol, groups: ['/agenteca'] });
    expect((await get('/api/v1/me', api)).status).toBe(200);
  });

  it('administrators named by address, only when the directory has checked it', async () => {
    await setUp({ adminGroup: undefined, adminEmails: ['Alice@acme.test'] } as Partial<OidcOptions>);
    expect((await signIn({ ...alice, email_verified: false })).body.user.role).toBe('reader');
    expect((await signIn({ ...alice, email_verified: undefined })).body.user.role).toBe('reader');
    expect((await signIn(alice)).body.user.role).toBe('admin');
  });
});

describe('a company server', () => {
  it('answers to nobody who is not signed in, except to sign in', async () => {
    for (const url of [
      '/api/v1/packages/1',
      '/api/v1/catalogs',
      '/api/v1/collections',
      '/api/v1/spaces',
      '/opencode/skills/index.json',
      '/mcp',
      '/api/v1/unknown',
    ])
      expect((await get(url)).status, url).toBe(401);
    expect((await get('/healthz')).status).toBe(200);
    // The list says nothing, so that `ahub` can add the server before it signs in.
    expect((await get('/api/v1/packages?page=1')).body).toMatchObject({ items: [], total: 0 });
    expect((await get('/api/v1/packages', await session(bob))).status).toBe(200);
    expect((await get('/api/v1/auth/providers')).body).toMatchObject({
      company: { name: 'Acmé', legalUrl: 'https://acme.test/legal', privacyUrl: null },
      github: { clientId: 'ahub', deviceCodeUrl: `${WEB}/api/v1/auth/device/code` },
      spacesOpen: false,
    });
  });

  it('forgets someone whom the directory has not recognised for a week', async () => {
    const token = await session(bob);
    const api = (await h.call('POST', '/api/v1/tokens', { token, body: { name: 'laptop' } })).body
      .token as string;
    expect((await get('/api/v1/me', api)).status).toBe(200);
    const day = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ now: Date.now() + 6 * day, toFake: ['Date'] });
    try {
      expect((await get('/api/v1/me', api)).status).toBe(200);
      vi.setSystemTime(Date.now() + 1.01 * day);
      expect((await get('/api/v1/me', api)).status).toBe(401);
      // Recognised again: what is on their computer works again.
      await session(bob);
      expect((await get('/api/v1/me', api)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows someone out at once, with all their tokens', async () => {
    const token = await session(bob);
    const api = (await h.call('POST', '/api/v1/tokens', { token, body: { name: 'laptop' } })).body
      .token as string;
    const id = idOf(h.db, 'bob@acme.test');
    const remove = (who: number, by: string) =>
      h.call('DELETE', `/api/v1/spaces/${slug}/members/${who}`, { token: by });
    expect((await remove(h.userIds.admin, token)).status).toBe(403);
    expect((await remove(id, token)).body.error.code).toBe('DIRECTORY_MANAGED');
    expect((await remove(id, local)).status).toBe(200);
    for (const t of [token, api]) expect((await get('/api/v1/me', t)).status).toBe(401);
    expect((await members()).map((m) => m.userId)).toEqual([h.userIds.admin]);
    expect(h.db.prepare('SELECT COUNT(*) FROM users WHERE directory_id IS NOT NULL').pluck().get()).toBe(0);
  });

  it('keeps the account of the installation as an administrator', async () => {
    const hers = await session(alice);
    const r = await h.call('DELETE', `/api/v1/spaces/${slug}/members/${h.userIds.admin}`, { token: hers });
    expect(r).toMatchObject({ status: 409, body: { error: { code: 'DIRECTORY_MANAGED' } } });
    openCompanySpace(h.db, 'Acme SAS');
    expect(companySpace(h.db)).toMatchObject({ slug, name: 'Acme SAS' });
    expect(h.db.prepare('SELECT COUNT(*) FROM spaces').pluck().get()).toBe(1);
  });

  it('leaves to the directory what it decides', async () => {
    const hers = await session(alice);
    await session(bob);
    const id = idOf(h.db, 'bob@acme.test');
    const at = `/api/v1/spaces/${slug}`;
    for (const [method, url, body] of [
      ['PATCH', at, { name: 'Other' }],
      ['DELETE', at, undefined],
      ['PATCH', `${at}/members/${id}`, { role: 'admin' }],
      ['POST', `${at}/invitations`, {}],
    ] as const)
      expect(await h.call(method, url, { token: hers, body }), `${method} ${url}`).toMatchObject({
        status: 409,
        body: { error: { code: 'DIRECTORY_MANAGED' } },
      });
    const made = await h.call('POST', '/api/v1/spaces', { token: hers, body: { name: 'Mine' } });
    expect(made.status).toBe(403);
  });

  it('survives the end of the account of its only administrator', async () => {
    const hers = await session(alice);
    h.db.prepare('DELETE FROM users WHERE id = ?').run(h.userIds.admin);
    createUser(h.db, 'second@example.test', 'a-long-password', 'admin');
    expect((await h.call('DELETE', '/api/v1/me', { token: hers })).status).toBe(200);
    expect(companySpace(h.db)).toMatchObject({ slug });
  });
});

describe('teams that are groups of the directory', () => {
  it('have the people of the group, and follow it', async () => {
    const his = await session(bob);
    const made = await team({ name: 'Finance', group: 'finance' });
    expect(made).toMatchObject({ status: 201, body: { group: 'finance', memberCount: 1 } });
    expect(await myTeams(his)).toEqual(['Finance']);
    const hers = await session({ ...alice, groups: ['finance'] });
    expect(await myTeams(hers)).toEqual(['Finance']);
    await session({ ...bob, groups: [] });
    expect(await myTeams(his)).toEqual([]);
    expect(await myTeams(hers)).toEqual(['Finance']);
  });

  it('take nobody by hand, unlike the other teams', async () => {
    await session(bob);
    const id = idOf(h.db, 'bob@acme.test');
    const group = (await team({ name: 'Finance', group: 'finance' })).body.id as number;
    const free = (await team({ name: 'Projet X' })).body.id as number;
    const change = (one: number, body: unknown) =>
      h.call('PATCH', `/api/v1/spaces/${slug}/teams/${one}`, { token: local, body });
    for (const body of [{ add: [id] }, { remove: [id] }])
      expect((await change(group, body)).body.error.code).toBe('DIRECTORY_MANAGED');
    expect((await change(free, { add: [id] })).body).toMatchObject({ group: null, memberCount: 1 });
    // A group replaces the people chosen; without it any more, they stay, and are chosen again.
    expect((await change(free, { group: 'nobody-yet' })).body).toMatchObject({ memberCount: 0 });
    expect((await change(group, { group: null })).body).toMatchObject({ group: null, memberCount: 1 });
    expect((await change(group, { remove: [id] })).body).toMatchObject({ memberCount: 0 });
    // The free teams stay as they are when someone signs in.
    await change(group, { add: [id] });
    const his = await session({ ...bob, groups: [] });
    expect(await myTeams(his)).toEqual(['Finance']);
  });

  it('tells the administrators, and them only, which groups are known', async () => {
    const his = await session(bob);
    await session(alice);
    const url = `/api/v1/spaces/${slug}/groups`;
    expect((await get(url, his)).status).toBe(403);
    expect((await get(url, local)).body.items).toEqual([
      { name: ADMINS, memberCount: 1 },
      { name: 'finance', memberCount: 1 },
      { name: 'staff', memberCount: 2 },
    ]);
  });
});

describe('sign-in of ahub with a code', () => {
  const form = async (url: string, fields: Record<string, string>) =>
    h.call('POST', url, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      form: fields,
    });
  const begin = () => form('/api/v1/auth/device/code', { client_id: 'ahub', scope: '' });
  const poll = (device_code: string) =>
    form('/api/v1/auth/device/token', {
      client_id: 'ahub',
      device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
  const answer = (code: string, token?: string, agree = true) =>
    h.call('POST', '/api/v1/auth/device/answer', { ...(token ? { token } : {}), body: { code, agree } });
  const redeem = (accessToken: unknown) =>
    h.call('POST', '/api/v1/auth/github/token', { body: { accessToken } });

  it('gives the account of the person who entered the code', async () => {
    const begun = (await begin()).body;
    expect(begun).toMatchObject({
      user_code: expect.stringMatching(/^[B-Z]{4}-[B-Z]{4}$/),
      verification_uri: `${WEB}/activate`,
      interval: 5,
    });
    expect((await poll(begun.device_code)).body).toEqual({ error: 'authorization_pending' });
    const his = await session(bob);
    expect((await answer(` ${(begun.user_code as string).toLowerCase()} `, his)).status).toBe(200);
    // Nobody else can answer after that.
    expect((await answer(begun.user_code, local)).status).toBe(404);
    const { access_token } = (await poll(begun.device_code)).body;
    expect((await poll(begun.device_code)).body).toEqual({ error: 'expired_token' });
    const signed = await redeem(access_token);
    expect(signed).toMatchObject({ status: 200, body: { user: { login: 'bob@acme.test' } } });
    expect((await redeem(access_token)).status).toBe(401);
    const mine = await get('/api/v1/spaces', signed.body.token as string);
    expect(mine.body.items).toMatchObject([{ slug, role: 'member' }]);
    // This token reads the space; it changes nothing in it.
    expect((await get('/api/v1/me', access_token)).status).toBe(401);
  });

  it('is refused by the person, by an API token and by a stranger', async () => {
    const begun = (await begin()).body;
    expect((await answer(begun.user_code)).status).toBe(401);
    const his = await session(bob);
    const api = (await h.call('POST', '/api/v1/tokens', { token: his, body: { name: 'x' } })).body.token;
    expect((await answer(begun.user_code, api)).body.error.code).toBe('SESSION_REQUIRED');
    expect((await answer(begun.user_code, his, false)).status).toBe(200);
    expect((await poll(begun.device_code)).body).toEqual({ error: 'access_denied' });
    for (const sent of ['agd_x', '', null, 3]) expect((await redeem(sent)).status).toBe(401);
  });

  it('stops someone who tries codes', async () => {
    const his = await session(bob);
    const seen = [];
    for (let i = 0; i < 21; i++) seen.push((await answer('BBBB-BBBB', his)).status);
    expect(seen.at(-2)).toBe(404);
    expect(seen.at(-1)).toBe(429);
  });

  it('ends in time, and does not fill the memory', () => {
    const devices = new DeviceSignIns();
    const someone = { id: 1, createdAt: '2026-01-01T00:00:00.000Z' };
    const begun = devices.begin(0)!;
    expect(devices.poll(begun.deviceCode, 601_000)).toBe('expired');
    expect(devices.answer(begun.userCode, someone, 601_000)).toBe(false);
    const other = devices.begin(0)!;
    expect(devices.answer(other.userCode, someone, 1000)).toBe(true);
    const { accessToken } = devices.poll(other.deviceCode, 2000) as { accessToken: string };
    expect(devices.redeem(accessToken, 400_000)).toBeUndefined();
    let n = 0;
    while (devices.begin(500_000)) n++;
    expect(n).toBeLessThanOrEqual(2000);
    expect(devices.begin(2_000_000)).toBeDefined();
  });
});

describe('the settings of a company server', () => {
  const env = {
    AGENTECA_COMPANY: 'Acme',
    AGENTECA_OIDC_ISSUER: 'https://login.acme.test',
    AGENTECA_OIDC_CLIENT_ID: 'agenteca',
    AGENTECA_OIDC_CLIENT_SECRET: 'secret',
    AGENTECA_OIDC_ADMIN_GROUP: ADMINS,
  };
  it('are read together or not at all', async () => {
    expect(companyFromEnv({ PATH: '/bin' })).toBeUndefined();
    expect(companyFromEnv(env)).toMatchObject({ name: 'Acme', days: 7 });
    const file = path.join(await tmpDir(), 'secret');
    await writeFile(file, 'from-a-file\n');
    const { AGENTECA_OIDC_CLIENT_SECRET: _, ...without } = env;
    expect(
      companyFromEnv({ ...without, AGENTECA_OIDC_CLIENT_SECRET_FILE: file })?.directory.options.clientSecret,
    ).toBe('from-a-file');
  });
  it.each([
    [{ AGENTECA_COMPANY: '' }, 'go together'],
    [{ AGENTECA_OIDC_ISSUER: '' }, 'go together'],
    [{ AGENTECA_OIDC_ISSUER: 'http://login.acme.test' }, 'https'],
    [{ AGENTECA_OIDC_CLIENT_SECRET: '' }, 'required'],
    [{ AGENTECA_OIDC_ADMIN_GROUP: '' }, 'administrators'],
    [{ AGENTECA_SIGN_IN_DAYS: '0' }, 'between 1 and 90'],
    [{ AGENTECA_GITHUB_CLIENT_ID: 'x' }, 'its directory only'],
    [{ AGENTECA_LEGAL_URL: 'javascript:alert(1)' }, 'web address'],
  ])('are refused at the start when they cannot work: %j', (change, why) => {
    expect(() => companyFromEnv({ ...env, ...change })).toThrow(why);
  });
});
