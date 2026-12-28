import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultExtensions,
  GoogleDirectory,
  issueToken,
  MicrosoftDirectory,
  SecretBox,
  SpaceReader,
  type SpacesOptions,
  upsertGitHubUser,
  workFromEnv,
  type WorkProvider,
} from '../src/index.js';
import { type DirectoryAccount, FakeDirectory } from './directory.js';
import { cleanupTmp, harness, type Harness, tmpDir } from './helpers.js';

const WEB = 'https://catalog.test';
const ACME = randomUUID();
const OTHER = randomUUID();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const PERSONAL = '9188040d-6c67-4c5b-b112-36a304b66dad';

const google = (
  name: string,
  domain = 'acme.test',
  more: Record<string, unknown> = {},
): DirectoryAccount => ({
  sub: `g-${name}`,
  name,
  email: `${name}@${domain}`,
  email_verified: true,
  hd: domain,
  ...more,
});
const numbers = new Map<string, string>();
const microsoft = (name: string, tid = ACME, more: Record<string, unknown> = {}): DirectoryAccount => {
  const who = `${name} ${tid}`;
  numbers.set(who, numbers.get(who) ?? randomUUID());
  return {
    iss: `https://login.microsoftonline.com/${tid}/v2.0`,
    sub: `m-${who}`,
    oid: numbers.get(who)!,
    tid,
    name,
    preferred_username: `${name}@acme.test`,
    email: `${name}@acme.test`,
    xms_edov: true,
    ...more,
  };
};

let directories: Record<WorkProvider, FakeDirectory>;
let h: Harness;
let audits: string[];
/** Someone who signs in with GitHub. */
let octo: string;

beforeEach(async () => {
  directories = {
    google: new FakeDirectory('https://accounts.google.com'),
    microsoft: new FakeDirectory('https://login.microsoftonline.com/organizations/v2.0'),
  };
  directories.microsoft.tamper.discovery = { issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' };
  audits = [];
  const application = (d: FakeDirectory) => ({
    clientId: d.clientId,
    clientSecret: d.clientSecret,
    fetch: d.fetch,
  });
  const spaces = { creation: 'everyone', secrets: new SecretBox(randomBytes(32)) } as SpacesOptions;
  h = await harness(
    {},
    { ...defaultExtensions(), auditSink: { record: (e: unknown) => void audits.push(JSON.stringify(e)) } },
    {
      spaces,
      webUrl: `${WEB}/`,
      publicUrl: `${WEB}/`,
      work: {
        days: 7,
        directories: {
          google: new GoogleDirectory(application(directories.google)),
          microsoft: new MicrosoftDirectory(application(directories.microsoft)),
        },
      },
    },
  );
  spaces.reader = new SpaceReader({
    db: h.db,
    secrets: spaces.secrets,
    run: () => Promise.reject(new Error('nothing to read')),
    workDir: path.join(await tmpDir(), 'work'),
  } as ConstructorParameters<typeof SpaceReader>[0]);
  const user = upsertGitHubUser(h.db, { id: 7, login: 'octo', name: 'Octo', avatarUrl: null }, false);
  octo = issueToken(h.db, user.id, 'session', 'github').token;
});
afterAll(cleanupTmp);

const start = async (provider: WorkProvider) => {
  const [state, nonce, verifier] = [1, 2, 3].map(() => randomBytes(32).toString('base64url')) as [
    string,
    string,
    string,
  ];
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const r = await h.call('POST', `/api/v1/auth/work/${provider}/start`, {
    body: { state, nonce, challenge },
  });
  return { r, state, nonce, verifier };
};
const signIn = async (provider: WorkProvider, account: DirectoryAccount) => {
  const { r, nonce, verifier } = await start(provider);
  expect(r.status).toBe(200);
  const { code } = directories[provider].agree(r.body.url as string, account);
  return h.call('POST', `/api/v1/auth/work/${provider}`, { body: { code, verifier, nonce } });
};
const session = async (provider: WorkProvider, account: DirectoryAccount): Promise<string> => {
  const r = await signIn(provider, account);
  expect(r.body).toMatchObject({ token: expect.stringMatching(/^ags_/) });
  return r.body.token as string;
};
const get = (url: string, token?: string) => h.call('GET', url, token ? { token } : {});
const me = async (token: string): Promise<any> => (await get('/api/v1/me', token)).body;
const createSpace = async (token: string): Promise<string> => {
  const r = await h.call('POST', '/api/v1/spaces', { token, body: { name: 'Acme tools' } });
  expect(r.status).toBe(201);
  return r.body.slug as string;
};
const door = (slug: string, token: string, open = true) =>
  h.call('PUT', `/api/v1/spaces/${slug}/door`, { token, body: { open } });
const join = (slug: string, token: string) => h.call('POST', `/api/v1/spaces/${slug}/join`, { token });
const open = async (token: string): Promise<string[]> =>
  ((await get('/api/v1/spaces', token)).body.open as Array<{ slug: string }>).map((s) => s.slug);
const mine = async (token: string): Promise<string[]> =>
  ((await get('/api/v1/spaces', token)).body.items as Array<{ slug: string }>).map((s) => s.slug);
const invite = async (slug: string, token: string, body: Record<string, unknown>) =>
  h.call('POST', `/api/v1/spaces/${slug}/invitations`, { token, body });
const accept = (invitation: string, token: string) =>
  h.call('POST', '/api/v1/space-invitations/accept', { token, body: { token: invitation } });
const people = async (slug: string, token: string): Promise<any[]> =>
  (await get(`/api/v1/spaces/${slug}/members`, token)).body.items as any[];

describe('sign-in with a work account', () => {
  it('sends to the page of each provider, with an address to come back of its own', async () => {
    const asked = async (provider: WorkProvider) => {
      const { r, state, nonce } = await start(provider);
      const q = Object.fromEntries(new URL(r.body.url as string).searchParams);
      expect(q).toMatchObject({ state, nonce, code_challenge_method: 'S256', scope: 'openid profile email' });
      return [q.redirect_uri, q.prompt, q.hd];
    };
    expect(await asked('google')).toEqual([`${WEB}/auth/google/callback`, 'select_account', '*']);
    expect(await asked('microsoft')).toEqual([`${WEB}/auth/microsoft/callback`, 'select_account', undefined]);
  });

  it('opens an account without any role, that keeps its company', async () => {
    expect(await me(await session('google', google('anne')))).toMatchObject({
      email: 'anne@acme.test',
      name: 'anne',
      login: null,
      role: 'reader',
      work: { provider: 'google', company: 'acme.test' },
    });
    expect(await me(await session('microsoft', microsoft('bert')))).toMatchObject({
      email: 'bert@acme.test',
      role: 'reader',
      work: { provider: 'microsoft', company: 'acme.test' },
    });
    expect(audits.join()).not.toMatch(/anne|bert/);
  });

  it('is the same person at each sign-in, whatever their address becomes', async () => {
    const before = await me(await session('google', google('anne')));
    const after = await me(
      await session('google', google('anne', 'acme.test', { email: 'anne.b@acme.test', name: 'Anne B.' })),
    );
    expect(after).toMatchObject({ id: before.id, email: 'anne.b@acme.test', name: 'Anne B.' });
  });

  it('never takes an address for a person', async () => {
    const ids = new Set<number>();
    const password = await h.call('POST', '/api/v1/auth/login', {
      body: { email: 'admin@example.test', password: 'mot-de-passe-admin' },
    });
    ids.add(password.body.user.id as number);
    const address = { email: 'admin@example.test' };
    for (const token of [
      await session('google', google('x', 'example.test', address)),
      await session('google', google('y', 'example.test', address)),
      await session('microsoft', microsoft('x', ACME, address)),
      await session('microsoft', microsoft('x', OTHER, address)),
      octo,
    ]) {
      const user = await me(token);
      expect(user.role).toBe('reader');
      ids.add(user.id as number);
    }
    expect(ids.size).toBe(6);
  });

  it('refuses the accounts that no company manages, and closes what they had opened', async () => {
    const token = await session('google', google('anne'));
    for (const [provider, account] of [
      ['google', google('anne', 'acme.test', { hd: undefined })],
      ['google', google('perso', 'gmail.com', { hd: '' })],
      ['microsoft', microsoft('perso', PERSONAL)],
    ] as Array<[WorkProvider, DirectoryAccount]>) {
      const r = await signIn(provider, account);
      expect([r.status, r.body.error.code]).toEqual([403, 'WORK_ACCOUNT_REQUIRED']);
    }
    expect((await get('/api/v1/me', token)).status).toBe(401);
  });

  it.each([
    ['another tenant than the one that signs', { iss: `https://login.microsoftonline.com/${OTHER}/v2.0` }],
    ['no tenant', { tid: undefined }],
    ['a tenant that is not a number', { tid: '../x', iss: 'https://login.microsoftonline.com/../x/v2.0' }],
    [
      'the name of all of them',
      { tid: '{tenantid}', iss: 'https://login.microsoftonline.com/{tenantid}/v2.0' },
    ],
    ['another host', { iss: `https://login.example/${ACME}/v2.0` }],
    ['no number for the person', { oid: undefined }],
    ['another application', { aud: 'someone-else' }],
    ['another sign-in', { nonce: 'x' }],
    ['an old identity', { exp: 1 }],
  ])('refuses from Microsoft %s', async (_, claims) => {
    const r = await signIn('microsoft', microsoft('eve', ACME, claims));
    expect([r.status, r.body.error.code]).toEqual([401, 'DIRECTORY_REFUSED']);
  });

  it('refuses a key of one tenant for another', async () => {
    const d = directories.microsoft;
    const issuer = (tid: string) => `https://login.microsoftonline.com/${tid}/v2.0`;
    d.keyIssuer = issuer(OTHER);
    expect((await signIn('microsoft', microsoft('bert'))).status).toBe(401);
  });

  it.each([issuerOf('{tenantid}'), issuerOf(ACME)])('takes a key published for %s', async (issuer) => {
    directories.microsoft.keyIssuer = issuer;
    expect((await signIn('microsoft', microsoft('bert'))).status).toBe(200);
  });

  it('does not take the answer of one provider for that of the other', async () => {
    const { r, nonce, verifier } = await start('google');
    const { code } = directories.google.agree(r.body.url as string, google('anne'));
    const crossed = await h.call('POST', '/api/v1/auth/work/microsoft', { body: { code, verifier, nonce } });
    expect(crossed.status).toBe(401);
    directories.google.tamper.claims = (c) => ({ ...c, iss: issuerOf(ACME), tid: ACME });
    expect((await signIn('google', google('anne'))).status).toBe(401);
  });

  it('forgets someone whom their company no longer recognises after a week', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = await session('google', google('anne'));
      const { body } = await h.call('POST', '/api/v1/tokens', { token, body: { name: 'pc' } });
      vi.setSystemTime(Date.now() + 6.9 * 24 * 60 * 60 * 1000);
      expect((await get('/api/v1/spaces', body.token as string)).status).toBe(200);
      vi.setSystemTime(Date.now() + 0.2 * 24 * 60 * 60 * 1000);
      expect((await get('/api/v1/spaces', body.token as string)).status).toBe(401);
      await session('google', google('anne'));
      expect((await get('/api/v1/spaces', body.token as string)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives nothing on the public side: neither a review, nor a package, nor a password', async () => {
    const token = await session('google', google('anne'));
    const catalog = h.db.prepare("SELECT id FROM catalogs WHERE slug = 'default'").pluck().get();
    const id = Number(
      h.db
        .prepare(
          "INSERT INTO packages (catalog_id, name, source, status, created_at, updated_at) VALUES (?, 'demo', 'github.com/a/b', 'published', 'now', 'now')",
        )
        .run(catalog).lastInsertRowid,
    );
    const review = await h.call('PUT', `/api/v1/packages/${id}/reviews/mine`, { token, body: { rating: 5 } });
    expect([review.status, review.body.error.code]).toEqual([403, 'GITHUB_ACCOUNT_REQUIRED']);
    const add = await h.call('POST', '/api/v1/packages', {
      token,
      body: { catalog: 'default', source: 'github.com/a/c' },
    });
    expect([add.status, add.body.error.code]).toEqual([403, 'GITHUB_ACCOUNT_REQUIRED']);
    const { email } = h.db.prepare("SELECT email FROM users WHERE work_email = 'anne@acme.test'").get() as {
      email: string;
    };
    for (const password of ['!directory', '', 'x'])
      expect((await h.call('POST', '/api/v1/auth/login', { body: { email, password } })).status).not.toBe(
        200,
      );
  });

  it('says what it offers, and nothing when it is not set up', async () => {
    expect((await get('/api/v1/auth/providers')).body.work).toEqual({
      google: true,
      microsoft: true,
      clientId: 'ahub',
      deviceCodeUrl: `${WEB}/api/v1/auth/device/code`,
      accessTokenUrl: `${WEB}/api/v1/auth/device/token`,
    });
    const plain = await harness();
    for (const [url, options] of [
      [
        '/api/v1/auth/work/google/start',
        { state: 's'.repeat(43), nonce: 'n'.repeat(43), challenge: 'c'.repeat(43) },
      ],
      ['/api/v1/auth/work/google', { code: 'c', verifier: 'v'.repeat(43), nonce: 'n'.repeat(43) }],
    ] as const)
      expect((await plain.call('POST', url, { body: options })).status).toBe(404);
    expect((await plain.call('POST', '/api/v1/auth/device/code', { headers: FORM, form: {} })).status).toBe(
      404,
    );
  });

  it('is read from the settings, both values together', () => {
    expect(workFromEnv({})).toBeUndefined();
    expect(workFromEnv({ AGENTECA_GOOGLE_CLIENT_ID: '', AGENTECA_GOOGLE_CLIENT_SECRET: '' })).toBeUndefined();
    expect(() => workFromEnv({ AGENTECA_MICROSOFT_CLIENT_ID: 'x' })).toThrow(/go together/);
    const work = workFromEnv({ AGENTECA_GOOGLE_CLIENT_ID: 'x', AGENTECA_GOOGLE_CLIENT_SECRET: 'y' });
    expect([Object.keys(work!.directories), work!.days]).toEqual([['google'], 7]);
  });
});

describe('the door of a company', () => {
  let anne: string, bert: string, slug: string;
  beforeEach(async () => {
    [anne, bert] = [await session('google', google('anne')), await session('google', google('bert'))];
    slug = await createSpace(anne);
  });

  it('lets in the people of the company of the administrator, once open, as members', async () => {
    expect(await open(bert)).toEqual([]);
    expect((await join(slug, bert)).status).toBe(404);
    expect((await door(slug, anne)).body.door).toEqual({ company: 'acme.test', yours: true });
    expect(await open(bert)).toEqual([slug]);
    expect(await open(anne)).toEqual([]);
    const joined = await join(slug, bert);
    expect(joined.body).toMatchObject({ slug, role: 'member', teams: [], door: null });
    expect(await open(bert)).toEqual([]);
    expect(await people(slug, anne)).toMatchObject([
      { name: 'anne', role: 'admin' },
      { name: 'bert', role: 'member', email: 'bert@acme.test', emailChecked: true, work: 'acme.test' },
    ]);
    expect(await people(slug, bert)).toMatchObject([
      { email: null, emailChecked: false, work: null, seenAt: null },
      { email: null, emailChecked: false, work: null, seenAt: null },
    ]);
  });

  it('does not exist for anyone else', async () => {
    await door(slug, anne);
    const strangers = [
      await session('google', google('carl', 'other.test')),
      await session('google', google('dora', 'other.test', { email: 'dora@acme.test' })),
      // Another provider is another company, even with the same name and addresses.
      await session('microsoft', microsoft('bert')),
      octo,
      h.tokens.admin,
    ];
    for (const token of strangers) {
      expect(await open(token)).toEqual([]);
      const r = await join(slug, token);
      expect([r.status, r.body.error.code]).toEqual([404, 'NOT_FOUND']);
    }
    expect((await h.call('POST', `/api/v1/spaces/${slug}/join`)).status).toBe(401);
  });

  it('is opened by an administrator, for their own company, from the site', async () => {
    expect((await door(slug, bert)).status).toBe(404);
    await door(slug, anne);
    await join(slug, bert);
    expect((await door(slug, bert, false)).status).toBe(403);
    const { body } = await h.call('POST', '/api/v1/tokens', { token: anne, body: { name: 'pc' } });
    expect((await door(slug, body.token as string, false)).status).toBe(403);
    const other = await createSpace(octo);
    const r = await door(other, octo);
    expect([r.status, r.body.error.code]).toEqual([409, 'WORK_ACCOUNT_REQUIRED']);
    // Nothing of what is sent chooses the company.
    await h.call('PUT', `/api/v1/spaces/${slug}/door`, {
      token: anne,
      body: { open: true, company: 'google:other.test' },
    });
    expect(h.db.prepare('SELECT door_company FROM spaces WHERE slug = ?').pluck().get(slug)).toBe(
      'google:acme.test',
    );
  });

  it('closes, and leaves those who are in', async () => {
    await door(slug, anne);
    await join(slug, bert);
    expect((await door(slug, anne, false)).body.door).toBeNull();
    expect((await join(slug, await session('google', google('carl')))).status).toBe(404);
    expect(await mine(bert)).toEqual([slug]);
  });

  it('stays closed to someone who was shown out, even with a new account, until they are invited', async () => {
    await door(slug, anne);
    await join(slug, bert);
    const { id } = await me(bert);
    expect((await h.call('DELETE', `/api/v1/spaces/${slug}/members/${id}`, { token: anne })).status).toBe(
      200,
    );
    expect(await open(bert)).toEqual([]);
    expect((await join(slug, bert)).status).toBe(404);
    expect((await h.call('DELETE', '/api/v1/me', { token: bert })).status).toBe(200);
    const again = await session('google', google('bert'));
    expect((await join(slug, again)).status).toBe(404);
    // Nothing says who it was.
    expect(JSON.stringify(h.db.prepare('SELECT * FROM space_shown_out').all())).not.toContain('g-bert');
    const { body } = await invite(slug, anne, {});
    expect((await accept(body.token as string, again)).status).toBe(200);
    await h.call('DELETE', `/api/v1/spaces/${slug}/members/${(await me(again)).id}`, { token: again });
    expect(await open(again)).toEqual([slug]);
  });

  it('takes back what it gave when another company manages the account', async () => {
    const other = await createSpace(anne);
    await door(slug, anne);
    await join(slug, bert);
    await accept((await invite(other, anne, {})).body.token as string, bert);
    expect((await mine(bert)).sort()).toEqual([slug, other].sort());
    const moved = await session('google', { ...google('bert', 'elsewhere.test'), sub: 'g-bert' });
    expect(await mine(moved)).toEqual([other]);
  });

  it('does not take a space from an administrator, chosen by another one', async () => {
    await door(slug, anne);
    await join(slug, bert);
    const { id } = await me(bert);
    await h.call('PATCH', `/api/v1/spaces/${slug}/members/${id}`, { token: anne, body: { role: 'admin' } });
    const moved = await session('google', { ...google('bert', 'elsewhere.test'), sub: 'g-bert' });
    expect(await mine(moved)).toEqual([slug]);
  });
});

describe('an invitation for the address of a work account', () => {
  let anne: string, slug: string;
  beforeEach(async () => {
    anne = await session('google', google('anne'));
    slug = await createSpace(anne);
  });
  const reserved = async (email = 'Bert@acme.test', role = 'admin'): Promise<string> => {
    const r = await invite(slug, anne, { role, email });
    expect(r.body).toMatchObject({ role, email, login: null });
    return r.body.token as string;
  };

  it('is used by the account that has it, at Google or at Microsoft', async () => {
    for (const token of [
      await session('google', google('bert')),
      await session('microsoft', microsoft('bert')),
    ])
      expect((await accept(await reserved(), token)).body).toMatchObject({ slug, role: 'admin' });
  });

  it('is refused to the others, and to an address that the directory has not checked', async () => {
    const invitation = await reserved();
    const refused = async (token: string) => (await accept(invitation, token)).body.error.code as string;
    expect(await refused(octo)).toBe('INVITATION_FOR_ANOTHER');
    expect(await refused(await session('google', google('carl')))).toBe('INVITATION_FOR_ANOTHER');
    // The administrator of any tenant writes the address of anyone in it.
    for (const claims of [{ xms_edov: undefined }, { xms_edov: false }, { xms_edov: 0 }, { xms_edov: '0' }]) {
      const token = await session('microsoft', microsoft('bert', OTHER, claims));
      expect(await refused(token)).toBe('ADDRESS_NOT_CHECKED');
    }
    expect(
      await refused(await session('google', google('bert', 'acme.test', { email_verified: false }))),
    ).toBe('ADDRESS_NOT_CHECKED');
    // The user name is not an address that was checked either.
    const username = microsoft('x', OTHER, { preferred_username: 'bert@acme.test', email: undefined });
    expect(await refused(await session('microsoft', username))).toBe('ADDRESS_NOT_CHECKED');
    expect(await people(slug, anne)).toHaveLength(1);
  });

  it('says that it is reserved, not for whom', async () => {
    const { body } = await h.call('POST', '/api/v1/space-invitations/look', {
      body: { token: await reserved() },
    });
    expect(body).toMatchObject({ reserved: true, reservedFor: 'work' });
    expect(JSON.stringify(body)).not.toMatch(/bert/i);
  });

  it('is for one account only', async () => {
    for (const [body, code] of [
      [{ role: 'admin' }, 'LOGIN_REQUIRED'],
      [{ login: 'octo', email: 'a@b.test' }, 'VALIDATION'],
      [{ email: 'not an address' }, 'VALIDATION'],
    ] as const)
      expect((await invite(slug, anne, body)).body.error.code).toBe(code);
  });

  it('shows the administrators an address that was not checked as such', async () => {
    const eve = await session('microsoft', microsoft('eve', OTHER, { xms_edov: undefined }));
    await accept((await invite(slug, anne, {})).body.token as string, eve);
    expect((await people(slug, anne))[1]).toMatchObject({ email: 'eve@acme.test', emailChecked: false });
  });
});

describe('a computer signed in with a code of the site', () => {
  const agree = async (session: string): Promise<string> => {
    const { body } = await h.call('POST', '/api/v1/auth/device/code', { headers: FORM, form: {} });
    expect(body.verification_uri).toBe(`${WEB}/activate`);
    const answer = await h.call('POST', '/api/v1/auth/device/answer', {
      token: session,
      body: { code: body.user_code, agree: true },
    });
    expect(answer.status).toBe(200);
    const agreed = await h.call('POST', '/api/v1/auth/device/token', {
      headers: FORM,
      form: { device_code: body.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
    });
    return agreed.body.access_token as string;
  };
  const finish = (accessToken: string) =>
    h.call('POST', '/api/v1/auth/github/token', { body: { accessToken } });
  const signedIn = async (session: string) => {
    const accessToken = await agree(session);
    return { accessToken, r: await finish(accessToken) };
  };

  it('has the rights of the person, for as long as their company recognises them', async () => {
    const anne = await session('google', google('anne'));
    const slug = await createSpace(anne);
    const { accessToken, r } = await signedIn(anne);
    expect(r.body).toMatchObject({
      token: expect.stringMatching(/^agk_/),
      expiresAt: expect.any(String),
      user: { login: 'anne@acme.test', work: { company: 'acme.test' } },
    });
    expect(await mine(r.body.token as string)).toEqual([slug]);
    // It works once.
    const again = await h.call('POST', '/api/v1/auth/github/token', { body: { accessToken } });
    expect([again.status, again.body.error.code]).toEqual([401, 'SIGN_IN_INVALID']);
  });

  it('is not that of the next account, when the person deletes theirs before it is done', async () => {
    const bert = await session('google', google('bert'));
    const { id } = await me(bert);
    const accessToken = await agree(bert);
    await h.call('DELETE', '/api/v1/me', { token: bert });
    await new Promise((r) => setTimeout(r, 5));
    expect((await me(await session('google', google('carl')))).id).toBe(id);
    expect((await finish(accessToken)).status).toBe(401);
  });

  it('serves the people who sign in with GitHub too', async () => {
    const { r } = await signedIn(octo);
    expect(r.body).toMatchObject({ expiresAt: null, user: { login: 'octo', work: null } });
  });
});

function issuerOf(tid: string): string {
  return `https://login.microsoftonline.com/${tid}/v2.0`;
}
