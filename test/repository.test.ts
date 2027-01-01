import { afterAll, describe, expect, it } from 'vitest';
import { GitHubStars, refreshAll, refreshStars } from '../src/index.js';
import { cleanupTmp, commit, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const SOURCE = 'acme/demo-pack';
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A GitHub where the repository at an address can be replaced by another one. */
async function setup() {
  const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
  const at: Record<string, { id: number; push: string[] } | undefined> = {
    [SOURCE]: { id: 1001, push: ['alice'] },
  };
  const users: Record<string, number> = { alice: 1, mallory: 2 };
  const state = { down: false, asked: 0 };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://github.com/login/oauth/access_token')
      return answer(200, { access_token: (JSON.parse(String(init?.body)) as { code: string }).code });
    const login = /^Bearer (\w+)$/.exec(new Headers(init?.headers).get('authorization') ?? '')?.[1] ?? '';
    if (url === 'https://api.github.com/user')
      return answer(200, { id: users[login], login, name: login, avatar_url: null });
    state.asked++;
    if (state.down) return answer(403, { message: 'rate limit' });
    const found = at[url.replace('https://api.github.com/repos/', '')];
    if (!found) return answer(404, {});
    const permissions = { push: found.push.includes(login) };
    return answer(200, { id: found.id, full_name: SOURCE, private: false, stargazers_count: 5, permissions });
  }) as typeof globalThis.fetch;
  const github = new GitHubStars({ fetch });
  const h = await harness({ 'github.com/acme/demo-pack': repo, 'github.com/acme/other': repo }, undefined, {
    github: { clientId: 'client-id', clientSecret: 'secret', fetch },
    stars: github,
  });
  const signIn = async (code: string): Promise<string> =>
    (
      await h.call('POST', '/api/v1/auth/github', {
        body: { code, redirectUri: 'https://agenteca.example/auth/github/callback' },
      })
    ).body.token;
  const publish = (token: string, body: Record<string, unknown> = {}) =>
    h.call('POST', '/api/v1/packages', { token, body: { source: SOURCE, ...body } });
  const shown = async (id: number) => (await h.call('GET', `/api/v1/packages/${id}`)).status;
  const reports = async () =>
    (await h.call('GET', '/api/v1/reports', { token: h.tokens.admin })).body.items as Array<{
      reason: string;
      details: string;
    }>;
  /** Someone else takes the address, with a new version in their repository. */
  const takeOver = async () => {
    at[SOURCE] = { id: 2002, push: ['mallory'] };
    await commit(repo, demoPackage('9.9.9'), 'v9.9.9');
  };
  return { h, at, state, github, signIn, publish, shown, reports, takeOver };
}

describe('an address on GitHub that changes hands', () => {
  it('hides the package at the next round instead of publishing what the newcomer put there', async () => {
    const { h, at, github, signIn, publish, shown, reports, takeOver } = await setup();
    const id = (await publish(await signIn('alice'))).body.package.id;
    expect(await refreshAll(h.db, h.indexer, 500, github)).toEqual({
      refreshed: 1,
      unchanged: 0,
      failed: [],
    });
    await takeOver();
    const round = await refreshAll(h.db, h.indexer, 500, github);
    expect(round).toMatchObject({ refreshed: 0, failed: [{ name: 'demo-pack' }] });
    expect(await shown(id)).toBe(404);
    const seen = (await h.call('GET', `/api/v1/packages/${id}`, { token: h.tokens.admin })).body;
    expect(seen).toMatchObject({ status: 'blocked', repositoryChanged: true, latestVersion: '1.0.0' });
    // The people who installed it are told too: an update would bring what the newcomer wrote.
    expect((await h.call('GET', '/api/v1/withdrawn')).body.items).toEqual([
      { source: 'acme/demo-pack', since: seen.updatedAt ?? expect.any(String) },
    ]);
    expect(await reports()).toMatchObject([{ reason: 'repository', details: 'acme/demo-pack: 1001 → 2002' }]);
    // One report, however many rounds see it, even once a moderator has closed it.
    await refreshAll(h.db, h.indexer, 500, github);
    expect(await reports()).toHaveLength(1);
    h.db.prepare("UPDATE reports SET status = 'dismissed'").run();
    await refreshAll(h.db, h.indexer, 500, github);
    expect(await reports()).toHaveLength(0);

    // The first repository is back at its address: the package too.
    at[SOURCE] = { id: 1001, push: ['alice'] };
    expect(await refreshAll(h.db, h.indexer, 500, github)).toEqual({
      refreshed: 1,
      unchanged: 0,
      failed: [],
    });
    expect(await shown(id)).toBe(200);
  });

  it('is seen by the reading of the stars too, which are not those of the package', async () => {
    const { h, github, signIn, publish, shown, takeOver } = await setup();
    const id = (await publish(await signIn('alice'))).body.package.id;
    await takeOver();
    expect(await refreshStars(h.db, github)).toEqual({ updated: 0, skipped: 1, interrupted: false });
    expect(await shown(id)).toBe(404);
  });

  it('gives nothing to the newcomer: neither the entry, nor a new version', async () => {
    const { h, signIn, publish, shown, takeOver } = await setup();
    const id = (await publish(h.tokens.editor)).body.package.id;
    await takeOver();
    const mallory = await signIn('mallory');
    const claim = await h.call('POST', `/api/v1/packages/${id}/claim`, { token: mallory });
    expect([claim.status, claim.body.error.code]).toEqual([409, 'REPOSITORY_CHANGED']);
    // Hidden at once, without waiting for the next round.
    expect(await shown(id)).toBe(404);
    for (const body of [{}, { dryRun: true }]) {
      const again = await publish(mallory, body);
      expect([again.status, again.body.error.code]).toEqual([409, 'REPOSITORY_CHANGED']);
    }
    // Restoring the entry does not show it either.
    const restored = await h.call('POST', `/api/v1/packages/${id}/restore`, { token: h.tokens.admin });
    expect(restored.body).toMatchObject({ status: 'blocked', repositoryChanged: true });
  });

  it('lets the catalog team accept the other repository, not a reader nor the maintainer alone', async () => {
    const { h, signIn, publish, shown, reports, takeOver } = await setup();
    const alice = await signIn('alice');
    const id = (await publish(alice)).body.package.id;
    await takeOver();
    const refresh = (token: string, body?: unknown) =>
      h.call('POST', `/api/v1/packages/${id}/refresh`, { token, ...(body ? { body } : {}) });
    expect((await refresh(h.tokens.editor)).status).toBe(409);
    expect((await refresh(alice, { acceptRepository: true })).status).toBe(409);
    const accepted = await refresh(h.tokens.editor, { acceptRepository: true });
    expect(accepted.body.package).toMatchObject({
      status: 'published',
      repositoryChanged: false,
      latestVersion: '9.9.9',
    });
    expect(await shown(id)).toBe(200);
    expect(await reports()).toEqual([]);
    expect((await refresh(alice)).status).toBe(200);
  });

  it('lets the maintainer who made the repository again publish it again', async () => {
    const { at, signIn, publish, shown } = await setup();
    const alice = await signIn('alice');
    const id = (await publish(alice)).body.package.id;
    at[SOURCE] = { id: 3003, push: ['alice'] };
    const again = await publish(alice);
    expect(again.body.package).toMatchObject({ id, status: 'published', repositoryChanged: false });
    expect((await publish(alice)).status).toBe(201);
    expect(await shown(id)).toBe(200);
  });
});

describe('when GitHub does not answer', () => {
  it('reads a known repository later, first in line, and asks only once', async () => {
    const { h, state, github, signIn, publish, shown } = await setup();
    const id = (await publish(await signIn('alice'))).body.package.id;
    h.db.prepare("UPDATE packages SET refreshed_at = 'before'").run();
    state.down = true;
    expect(await refreshAll(h.db, h.indexer, 500, github)).toMatchObject({ refreshed: 0, failed: [{}] });
    expect(h.db.prepare('SELECT refreshed_at FROM packages').get()).toEqual({ refreshed_at: 'before' });
    expect(await shown(id)).toBe(200);
    const refused = await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: h.tokens.editor });
    expect([refused.status, refused.body.error.code]).toEqual([502, 'GITHUB_UNAVAILABLE']);
  });

  it('still adds and reads the repositories whose number is not known', async () => {
    const { h, state, github, publish } = await setup();
    state.down = true;
    expect((await publish(h.tokens.editor)).status).toBe(201);
    expect((await publish(h.tokens.editor, { source: 'acme/other', name: 'other' })).status).toBe(201);
    state.asked = 0;
    expect(await refreshAll(h.db, h.indexer, 500, github)).toEqual({
      refreshed: 2,
      unchanged: 0,
      failed: [],
    });
    expect(state.asked).toBe(1);
    state.down = false;
    // `acme/other` is not on this GitHub: nothing to compare, nothing hidden.
    await refreshAll(h.db, h.indexer, 500, github);
    expect(h.db.prepare('SELECT name, github_repo_id FROM packages ORDER BY name').all()).toEqual([
      { name: 'demo-pack', github_repo_id: 1001 },
      { name: 'other', github_repo_id: null },
    ]);
  });
});
