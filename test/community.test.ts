import { afterAll, describe, expect, it } from 'vitest';
import { GitHubStars, DailyGuard, recordStars, refreshStars, trendScores } from '../src/index.js';
import { cleanupTmp, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const DEMO = 'github.com/acme/demo-pack';
const OTHER = 'github.com/acme/other-pack';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** GitHub as seen by the server: sign-in of alice, maintainer of acme/demo-pack, and the stars. */
function fakeGitHub(stars: Record<string, number>, calls: Array<{ url: string; auth: string }> = []) {
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    calls.push({ url, auth });
    if (url === 'https://github.com/login/oauth/access_token') return json(200, { access_token: 'gh-alice' });
    if (url === 'https://api.github.com/user') return json(200, { id: 101, login: 'alice', name: 'Alice' });
    const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(url);
    if (m && `${m[1]}/${m[2]}` in stars)
      return json(200, {
        full_name: `${m[1]}/${m[2]}`,
        private: false,
        stargazers_count: stars[`${m[1]}/${m[2]}`],
        permissions: { push: auth === 'Bearer gh-alice' },
      });
    return json(404, { message: 'Not Found' });
  }) as typeof fetch;
  return fakeFetch;
}

async function setup(stars: Record<string, number> = { 'acme/demo-pack': 42, 'acme/other-pack': 7 }) {
  const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
  const calls: Array<{ url: string; auth: string }> = [];
  const fetch = fakeGitHub(stars, calls);
  const h = await harness({ [DEMO]: repo, [OTHER]: repo }, undefined, {
    github: { clientId: 'client-id', clientSecret: 'secret', fetch },
    stars: new GitHubStars({ clientId: 'client-id', clientSecret: 'secret', fetch }),
    callerAddress: (c) => c.req.header('x-test-caller'),
    limits: { installsPerCallerPerDay: 3 },
  });
  const alice = (
    await h.call('POST', '/api/v1/auth/github', {
      body: { code: 'code-alice', redirectUri: 'https://agenteca.example/auth/github/callback' },
    })
  ).body.token as string;
  const publish = async (source: string, token: string, name?: string) => {
    const res = await h.call('POST', '/api/v1/packages', {
      token,
      body: { source, ...(name ? { name } : {}) },
    });
    expect(res.status).toBe(201);
    return res.body.package as { id: number; stars: number | null; rating: unknown };
  };
  return { h, alice, calls, publish };
}

describe('GitHub stars', () => {
  it('are read when a maintainer adds the package, with their own reading of the repository', async () => {
    const { h, alice, calls, publish } = await setup();
    const pkg = await publish(DEMO, alice);
    expect(pkg.stars).toBe(42);
    expect(pkg.rating).toEqual({ average: null, count: 0 });
    // A single request to GitHub for the repository: the maintainer check gave the stars.
    expect(calls.filter((c) => c.url.endsWith('/repos/acme/demo-pack'))).toHaveLength(1);
    expect((await h.call('GET', `/api/v1/packages/${pkg.id}`)).body.stars).toBe(42);
  });

  it('are read with the credentials of the server for an editor, then refreshed', async () => {
    const { h, calls, publish } = await setup();
    const pkg = await publish(DEMO, h.tokens.editor);
    expect(pkg.stars).toBe(42);
    const read = calls.find((c) => c.url.endsWith('/repos/acme/demo-pack'))!;
    expect(read.auth).toBe(`Basic ${Buffer.from('client-id:secret').toString('base64')}`);

    const counts = { 'acme/demo-pack': 50 };
    const stars = new GitHubStars({ token: 'server-token', fetch: fakeGitHub(counts, calls) });
    const report = await refreshStars(h.db, stars);
    expect(report).toEqual({ updated: 1, skipped: 0, interrupted: false });
    expect(calls.at(-1)!.auth).toBe('Bearer server-token');
    expect((await h.call('GET', `/api/v1/packages/${pkg.id}`)).body.stars).toBe(50);
    const history = h.db.prepare('SELECT * FROM package_star_history WHERE package_id = ?').all(pkg.id);
    expect(history).toHaveLength(1);
  });

  it('stop at a rate limit and forget the repositories GitHub no longer shows', async () => {
    const { h, publish } = await setup();
    await publish(DEMO, h.tokens.editor);
    await publish(OTHER, h.tokens.editor, 'other-pack');
    let n = 0;
    const limited = new GitHubStars({
      fetch: (async () => (++n === 1 ? json(200, { stargazers_count: 3 }) : json(403, {}))) as typeof fetch,
    });
    const report = await refreshStars(h.db, limited);
    expect(report).toEqual({ updated: 1, skipped: 0, interrupted: true });
    // An unknown repository clears the stars without stopping the round.
    const gone = new GitHubStars({ fetch: (async () => json(404, {})) as typeof fetch });
    expect(await refreshStars(h.db, gone)).toEqual({ updated: 0, skipped: 2, interrupted: false });
    expect(
      (h.db.prepare('SELECT github_stars FROM packages').all() as Array<{ github_stars: number | null }>).map(
        (r) => r.github_stars,
      ),
    ).toEqual([null, null]);
  });

  it('give the most starred and the trending packages', async () => {
    const { h, publish } = await setup();
    const demo = await publish(DEMO, h.tokens.editor);
    const other = await publish(OTHER, h.tokens.editor, 'other-pack');
    const now = new Date('2026-11-18T12:00:00Z');
    const tenDaysAgo = new Date('2026-11-08T12:00:00Z');
    recordStars(h.db, demo.id, 40, tenDaysAgo);
    recordStars(h.db, demo.id, 42, now);
    recordStars(h.db, other.id, 2, tenDaysAgo);
    recordStars(h.db, other.id, 9, now);
    expect([...trendScores(h.db, now)]).toEqual([
      [demo.id, 2],
      [other.id, 7],
    ]);
    const byStars = await h.call('GET', '/api/v1/packages?sort=stars');
    expect(byStars.body.items.map((p: { name: string }) => p.name)).toEqual(['demo-pack', 'other-pack']);
    const trending = await h.call('GET', '/api/v1/packages?sort=trending');
    // Real clock: the history points above are more than a week old for "now", so the gains still count.
    expect(trending.status).toBe(200);
    expect(trending.body.items).toHaveLength(2);
  });
});

describe('ratings and reviews', () => {
  it('lets any signed-in account rate a package once, but not its maintainer', async () => {
    const { h, alice, publish } = await setup();
    const pkg = await publish(DEMO, alice);
    const url = `/api/v1/packages/${pkg.id}/reviews`;
    expect((await h.call('PUT', `${url}/mine`, { body: { rating: 5 } })).status).toBe(401);
    const own = await h.call('PUT', `${url}/mine`, { token: alice, body: { rating: 5 } });
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('OWN_PACKAGE');
    expect((await h.call('PUT', `${url}/mine`, { token: h.tokens.reader, body: { rating: 6 } })).status).toBe(
      400,
    );

    const saved = await h.call('PUT', `${url}/mine`, {
      token: h.tokens.reader,
      body: { rating: 4, body: '  Utile pour relire.  ' },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      rating: 4,
      body: 'Utile pour relire.',
      version: '1.0.0',
      hidden: false,
    });
    await h.call('PUT', `${url}/mine`, { token: h.tokens.editor, body: { rating: 1 } });
    // Sending it again replaces it.
    await h.call('PUT', `${url}/mine`, { token: h.tokens.editor, body: { rating: 2, body: 'Bof' } });

    const list = await h.call('GET', url);
    expect(list.body.summary).toEqual({ average: 3, count: 2, distribution: [0, 1, 0, 1, 0] });
    expect(list.body.items).toHaveLength(2);
    expect(list.body.mine).toBeNull();
    expect((await h.call('GET', url, { token: h.tokens.reader })).body.mine.rating).toBe(4);
    expect((await h.call('GET', `/api/v1/packages/${pkg.id}`)).body.rating).toEqual({ average: 3, count: 2 });

    expect((await h.call('DELETE', `${url}/mine`, { token: h.tokens.editor })).status).toBe(200);
    expect((await h.call('DELETE', `${url}/mine`, { token: h.tokens.editor })).status).toBe(404);
    expect((await h.call('GET', url)).body.summary.count).toBe(1);
  });

  it('ranks by rating without letting a single review win', async () => {
    const { h, alice, publish } = await setup();
    const demo = await publish(DEMO, alice);
    const other = await publish(OTHER, h.tokens.editor, 'other-pack');
    await h.call('PUT', `/api/v1/packages/${other.id}/reviews/mine`, {
      token: h.tokens.reader,
      body: { rating: 5 },
    });
    for (const token of [h.tokens.reader, h.tokens.editor, h.tokens.admin])
      await h.call('PUT', `/api/v1/packages/${demo.id}/reviews/mine`, { token, body: { rating: 5 } });
    const res = await h.call('GET', '/api/v1/packages?sort=rating');
    expect(
      res.body.items.map((p: { name: string; rating: { count: number } }) => [p.name, p.rating.count]),
    ).toEqual([
      ['demo-pack', 3],
      ['other-pack', 1],
    ]);
  });

  it('can be reported, then hidden by a moderator', async () => {
    const { h, alice, publish } = await setup();
    const pkg = await publish(DEMO, alice);
    const url = `/api/v1/packages/${pkg.id}/reviews`;
    const review = (
      await h.call('PUT', `${url}/mine`, { token: h.tokens.editor, body: { rating: 1, body: 'insulte' } })
    ).body;
    const report = await h.call('POST', `/api/v1/reviews/${review.id}/reports`, {
      token: alice,
      body: { reason: 'offensive' },
    });
    expect(report.status).toBe(201);
    const queue = await h.call('GET', '/api/v1/reports', { token: h.tokens.admin });
    expect(queue.body.items[0]).toMatchObject({
      reason: 'offensive',
      review: { id: review.id, body: 'insulte' },
    });

    expect(
      (await h.call('PATCH', `/api/v1/reviews/${review.id}`, { token: alice, body: { hidden: true } }))
        .status,
    ).toBe(403);
    const hidden = await h.call('PATCH', `/api/v1/reviews/${review.id}`, {
      token: h.tokens.admin,
      body: { hidden: true },
    });
    expect(hidden.body.hidden).toBe(true);
    expect((await h.call('GET', '/api/v1/reports', { token: h.tokens.admin })).body.items).toHaveLength(0);

    const pub = await h.call('GET', url);
    expect(pub.body.items).toHaveLength(0);
    expect(pub.body.summary.count).toBe(0);
    // Its author still sees it, marked as hidden; a moderator sees it in the list.
    expect((await h.call('GET', url, { token: h.tokens.editor })).body.mine.hidden).toBe(true);
    expect((await h.call('GET', url, { token: h.tokens.admin })).body.items).toHaveLength(1);
    // A hidden review cannot be reported again.
    expect(
      (
        await h.call('POST', `/api/v1/reviews/${review.id}/reports`, {
          token: alice,
          body: { reason: 'spam' },
        })
      ).status,
    ).toBe(404);
  });
});

describe('collections', () => {
  it('offer packages to add to the ones they install, and say what each one is for', async () => {
    const { h, publish } = await setup();
    const token = h.tokens.admin;
    const demo = await publish(DEMO, h.tokens.editor);
    const other = await publish(OTHER, h.tokens.editor, 'other-pack');
    const body = {
      title: 'Writing',
      family: 'create',
      choices: [
        { id: demo.id, labels: { en: 'Write a letter', fr: 'Écrire une lettre' }, connections: false },
        { id: other.id, kind: 'app', brand: 'Notes', labels: { en: 'Pages' }, selected: false },
      ],
    };
    const saved = await h.call('PUT', '/api/v1/collections/writing', { token, body });
    expect(saved.body).toMatchObject({
      family: 'create',
      packageCount: 1,
      choiceCount: 2,
      appCount: 1,
      packages: [{ id: demo.id }],
    });

    // The clients that know nothing of the choice see an ordinary collection: what it installs.
    const list = (query: string) => h.call('GET', `/api/v1/packages?collection=writing${query}`);
    expect((await list('')).body.items.map((p: { id: number }) => p.id)).toEqual([demo.id]);
    const all = (await list('&choices=all&lang=fr')).body.items;
    expect(all.map((p: { choice: unknown }) => p.choice)).toEqual([
      { kind: 'task', label: 'Écrire une lettre', brand: null, selected: true, connections: false },
      { kind: 'app', label: 'Pages', brand: 'Notes', selected: false, connections: true },
    ]);
    expect((await h.call('GET', '/api/v1/packages')).body.items[0].choice).toBeUndefined();

    // Under each choice, one thing to ask for, in the language of the reader or else in English.
    const asked = { en: ['Write to my landlord.', 'Answer this letter.'], fr: ['Écris à mon propriétaire.'] };
    await h.call('PUT', `/api/v1/packages/${demo.id}/examples`, { token, body: asked });
    const examples = async (query: string) =>
      (await list(query)).body.items.map((p: { examples?: string[] }) => p.examples);
    expect(await examples('&choices=all&lang=fr')).toEqual([['Écris à mon propriétaire.'], []]);
    expect(await examples('&choices=all&lang=es')).toEqual([['Write to my landlord.'], []]);
    expect(await examples('')).toEqual([['Write to my landlord.']]);

    // Saved again with ids alone, it keeps what it said, and what it offers.
    const plain = { title: 'Writing', packages: [demo.id] };
    expect((await h.call('PUT', '/api/v1/collections/writing', { token, body: plain })).body).toMatchObject({
      family: 'create',
      packageCount: 1,
      choiceCount: 2,
    });
    expect((await list('&choices=all')).body.items[0].choice.label).toBe('Write a letter');
    // With nothing installed by itself, its preview shows what it offers.
    const mine = await h.call('PUT', '/api/v1/collections/mine', {
      token,
      body: { ...body, family: 'live', icon: 'home' },
    });
    expect(mine.body).toMatchObject({ family: 'live', icon: 'home' });
    expect((await h.call('DELETE', '/api/v1/collections/mine', { token })).status).toBeLessThan(300);
    const none = { ...body, family: null, choices: [{ id: other.id, selected: false }] };
    expect((await h.call('PUT', '/api/v1/collections/writing', { token, body: none })).body).toMatchObject({
      family: null,
      packageCount: 0,
      choiceCount: 1,
      preview: [{ id: other.id }],
    });
  });

  it('are managed by administrators and list their published packages in order', async () => {
    const { h, alice, publish } = await setup();
    const demo = await publish(DEMO, alice);
    const other = await publish(OTHER, h.tokens.editor, 'other-pack');
    const body = {
      title: 'Writing',
      description: 'Write better, faster.',
      translations: { fr: { title: 'Écriture', description: 'Écrire mieux, plus vite.' } },
      icon: 'pen',
      packages: [other.id, demo.id],
    };
    expect((await h.call('PUT', '/api/v1/collections/writing', { token: alice, body })).status).toBe(403);
    expect(
      (
        await h.call('PUT', '/api/v1/collections/writing', {
          token: h.tokens.admin,
          body: { ...body, packages: [999] },
        })
      ).status,
    ).toBe(422);
    const saved = await h.call('PUT', '/api/v1/collections/writing', { token: h.tokens.admin, body });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      slug: 'writing',
      icon: 'pen',
      packageCount: 2,
      translations: { fr: { title: 'Écriture' } },
      packages: [
        { id: other.id, name: 'other-pack' },
        { id: demo.id, name: 'demo-pack' },
      ],
    });

    const listed = await h.call('GET', '/api/v1/packages?collection=writing');
    expect(listed.body.items.map((p: { name: string }) => p.name)).toEqual(['other-pack', 'demo-pack']);
    expect((await h.call('GET', '/api/v1/packages?collection=nothing')).body.total).toBe(0);

    // A package taken down leaves the collection without being removed from it.
    await h.call('POST', `/api/v1/packages/${other.id}/remove`, {
      token: h.tokens.admin,
      body: { reason: 'spam' },
    });
    const all = await h.call('GET', '/api/v1/collections');
    expect(all.body.items).toEqual([
      expect.objectContaining({
        slug: 'writing',
        packageCount: 1,
        preview: [{ id: demo.id, name: 'demo-pack' }],
      }),
    ]);
    expect(all.body.items[0].packages).toBeUndefined();

    expect((await h.call('DELETE', '/api/v1/collections/writing', { token: h.tokens.admin })).status).toBe(
      200,
    );
    expect((await h.call('GET', '/api/v1/collections/writing')).status).toBe(404);
  });
});

describe('the whole list, kept ready for visitors without an account', () => {
  const list = async (h: Awaited<ReturnType<typeof setup>>['h'], query = '', token?: string) =>
    (await h.call('GET', `/api/v1/packages?page=1&pageSize=100${query}`, token ? { token } : {})).body as {
      items: Array<{ name: string; installs?: number; title?: string }>;
      total: number;
    };
  const names = (body: { items: Array<{ name: string }> }) => body.items.map((p) => p.name).sort();

  it('follows every change at once, a count included', async () => {
    const { h, publish } = await setup();
    const demo = await publish(DEMO, h.tokens.editor);
    expect(names(await list(h))).toEqual(['demo-pack']);
    expect(await list(h)).toEqual(await list(h, '', h.tokens.admin));
    await publish(OTHER, h.tokens.editor, 'other-pack');
    expect(names(await list(h))).toEqual(['demo-pack', 'other-pack']);
    await h.call('POST', '/api/v1/installs', {
      body: { installs: [{ name: 'demo-pack', tool: 'claude' }] },
      headers: { 'x-test-caller': '203.0.113.9' },
    });
    expect((await list(h)).items.find((p) => p.name === 'demo-pack')!.installs).toBe(1);
    await h.call('POST', `/api/v1/packages/${demo.id}/remove`, {
      token: h.tokens.admin,
      body: { reason: 'spam' },
    });
    expect(names(await list(h))).toEqual(['other-pack']);
  });

  it('answers each question with its own list, and never with what an account alone may read', async () => {
    const { h, publish } = await setup();
    await publish(DEMO, h.tokens.editor);
    await h.call('POST', '/api/v1/catalogs', {
      token: h.tokens.admin,
      body: { slug: 'interne', name: 'Interne', visibility: 'private' },
    });
    const hidden = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.admin,
      body: { source: OTHER, catalog: 'interne', name: 'secret-pack' },
    });
    expect(hidden.status).toBe(201);
    for (let i = 0; i < 2; i++) {
      expect(names(await list(h, '', h.tokens.admin))).toEqual(['demo-pack', 'secret-pack']);
      expect(names(await list(h))).toEqual(['demo-pack']);
      expect(names(await list(h, '&catalog=interne'))).toEqual([]);
      expect(names(await list(h, '&catalog=interne', h.tokens.admin))).toEqual(['secret-pack']);
      expect(names(await list(h, '&tag=nothing-has-it'))).toEqual([]);
      expect(names(await list(h, '&q=demo'))).toEqual(['demo-pack']);
      expect((await h.call('GET', '/api/v1/packages?page=2&pageSize=1')).body).toMatchObject({
        items: [],
        total: 1,
        page: 2,
        pageSize: 1,
      });
    }
  });
});

describe('install counts', () => {
  const report = (h: Awaited<ReturnType<typeof setup>>['h'], caller: string, installs: unknown[]) =>
    h.call('POST', '/api/v1/installs', { body: { installs }, headers: { 'x-test-caller': caller } });

  it('count a computer once a day per package and tool, and ignore what the catalog does not list', async () => {
    const { h, publish } = await setup();
    const demo = await publish(DEMO, h.tokens.editor);
    await publish(OTHER, h.tokens.editor, 'other-pack');
    const first = await report(h, '203.0.113.1', [
      { name: 'demo-pack', version: '1.0.0', tool: 'claude' },
      { name: 'demo-pack', version: '1.0.0', tool: 'cursor' },
      { name: 'unknown-pack', tool: 'claude' },
      { name: 'demo-pack', tool: 'emacs' },
    ]);
    expect(first).toEqual({ status: 202, body: { counted: 2 } });
    // Same computer, same day: not counted again. Another computer: counted.
    expect((await report(h, '203.0.113.1', [{ name: 'demo-pack', tool: 'claude' }])).body.counted).toBe(0);
    expect((await report(h, '198.51.100.7', [{ name: 'demo-pack', tool: 'claude' }])).body.counted).toBe(1);

    const stored = h.db.prepare('SELECT * FROM package_installs ORDER BY tool').all();
    // Only totals per package, day and tool: no address, no version.
    expect(Object.keys(stored[0] as object).sort()).toEqual(['count', 'day', 'package_id', 'tool']);
    expect(stored.map((r: any) => [r.tool, r.count])).toEqual([
      ['claude', 2],
      ['cursor', 1],
    ]);
    expect((await h.call('GET', `/api/v1/packages/${demo.id}`)).body.installs).toBe(3);
    const list = await h.call('GET', '/api/v1/packages?sort=installs');
    expect(list.body.items.map((p: { name: string; installs: number }) => [p.name, p.installs])).toEqual([
      ['demo-pack', 3],
      ['other-pack', 0],
    ]);
    expect(trendScores(h.db).get(demo.id)).toBe(3);
  });

  it('stop counting a computer past its daily limit, and reject malformed reports', async () => {
    const { h, publish } = await setup();
    await publish(DEMO, h.tokens.editor);
    await publish(OTHER, h.tokens.editor, 'other-pack');
    const all = ['claude', 'codex', 'copilot', 'cursor'].map((tool) => ({ name: 'demo-pack', tool }));
    expect((await report(h, '203.0.113.9', all)).body.counted).toBe(3);
    expect((await report(h, '203.0.113.9', [{ name: 'other-pack', tool: 'claude' }])).body.counted).toBe(0);
    expect((await report(h, '203.0.113.9', [])).status).toBe(400);
    expect((await h.call('POST', '/api/v1/installs', { body: { installs: 'demo-pack' } })).status).toBe(400);
  });

  it('forget callers every day', () => {
    const guard = new DailyGuard(10);
    const day1 = new Date('2026-12-01T10:00:00Z');
    expect(guard.accept('203.0.113.1', '1:claude', day1)).toBe(true);
    expect(guard.accept('203.0.113.1', '1:claude', day1)).toBe(false);
    expect(guard.accept('203.0.113.1', '1:claude', new Date('2026-12-02T00:00:01Z'))).toBe(true);
  });
});

describe('account deletion', () => {
  it('deletes the account, its sessions and reviews, and leaves its packages and reports without it', async () => {
    const { h, alice, publish } = await setup();
    const demo = await publish(DEMO, alice);
    const other = await publish(OTHER, h.tokens.editor, 'other-pack');
    await h.call('PUT', `/api/v1/packages/${other.id}/reviews/mine`, {
      token: alice,
      body: { rating: 4, body: 'Utile.' },
    });
    expect(
      (
        await h.call('POST', `/api/v1/packages/${other.id}/reports`, {
          token: alice,
          body: { reason: 'broken', details: 'Ne s’installe pas.' },
        })
      ).status,
    ).toBe(201);
    const apiToken = (await h.call('POST', '/api/v1/tokens', { token: alice, body: { name: 'ci' } })).body
      .token as string;

    // An API token cannot delete the account: only a signed-in session can.
    const refused = await h.call('DELETE', '/api/v1/me', { token: apiToken });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('SESSION_REQUIRED');

    const deleted = await h.call('DELETE', '/api/v1/me', { token: alice });
    expect(deleted).toEqual({ status: 200, body: { ok: true, deletedPackages: 0, keptPackages: 1 } });
    expect((await h.call('GET', '/api/v1/me', { token: alice })).status).toBe(401);
    expect((await h.call('GET', '/api/v1/me', { token: apiToken })).status).toBe(401);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM users WHERE github_login = 'alice'").get()).toEqual({
      n: 0,
    });
    const kept = await h.call('GET', `/api/v1/packages/${demo.id}`);
    expect(kept.status).toBe(200);
    expect(kept.body.owner).toBeNull();
    expect((await h.call('GET', `/api/v1/packages/${other.id}`)).body.rating).toEqual({
      average: null,
      count: 0,
    });
    expect(h.db.prepare('SELECT user_id, reason FROM reports').all()).toEqual([
      { user_id: null, reason: 'broken' },
    ]);
  });

  it('can take the packages of the account along, except those taken down', async () => {
    const { h, alice, publish } = await setup();
    const demo = await publish(DEMO, alice);
    const deleted = await h.call('DELETE', '/api/v1/me?deletePackages=true', { token: alice });
    expect(deleted.body).toEqual({ ok: true, deletedPackages: 1, keptPackages: 0 });
    expect((await h.call('GET', `/api/v1/packages/${demo.id}`)).status).toBe(404);
  });

  it('keeps the only administrator', async () => {
    const { h } = await setup();
    const session = (
      await h.call('POST', '/api/v1/auth/login', {
        body: { email: 'admin@example.test', password: 'mot-de-passe-admin' },
      })
    ).body.token as string;
    const refused = await h.call('DELETE', '/api/v1/me', { token: session });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('LAST_ADMIN');
  });
});
