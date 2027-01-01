import { afterAll, describe, expect, it } from 'vitest';
import { issueToken, upsertGitHubUser } from '../src/auth.js';
import { openDb } from '../src/db.js';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { inspectSource, removeUnfinishedCopies } from '../src/indexer.js';
import { cleanupTmp, demoPackage, gitRepo, harness, tmpDir } from './helpers.js';

afterAll(cleanupTmp);

const signIn = (
  h: Awaited<ReturnType<typeof harness>>,
  email: string,
  password: string,
  from = '203.0.113.7',
) =>
  h.call('POST', '/api/v1/auth/login', { body: { email, password }, headers: { 'x-forwarded-for': from } });

describe('passwords', () => {
  it('stops guessing on one account, wherever the attempts come from', async () => {
    const h = await harness({}, undefined, {
      visitorAddress: (c) => c.req.header('x-forwarded-for'),
      limits: { signInsPerQuarterHour: 3 },
    });
    for (let i = 0; i < 6; i++)
      expect((await signIn(h, 'admin@example.test', 'wrong', `203.0.113.${i}`)).status).toBe(401);
    const refused = await signIn(h, ' ADMIN@example.test', 'mot-de-passe-admin', '198.51.100.1');
    expect([refused.status, refused.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expect((await signIn(h, 'editor@example.test', 'mot-de-passe-editor', '198.51.100.1')).status).toBe(200);
  });

  it('stops one address that tries many accounts, and starts again after a success', async () => {
    const h = await harness({}, undefined, {
      visitorAddress: (c) => c.req.header('x-forwarded-for'),
      limits: { signInsPerQuarterHour: 3 },
    });
    for (let i = 0; i < 2; i++) expect((await signIn(h, `x${i}@example.test`, 'wrong')).status).toBe(401);
    expect((await signIn(h, 'editor@example.test', 'mot-de-passe-editor')).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await signIn(h, `y${i}@example.test`, 'wrong')).status).toBe(401);
    expect((await signIn(h, 'editor@example.test', 'mot-de-passe-editor')).status).toBe(429);
  });

  it('does not let one computer lock an account out', async () => {
    const h = await harness({}, undefined, {
      visitorAddress: (c) => c.req.header('x-forwarded-for'),
      limits: { signInsPerQuarterHour: 3 },
    });
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await signIn(h, 'admin@example.test', 'wrong')).status);
    expect(statuses).toEqual([401, 401, 401, ...Array(9).fill(429)]);
    expect((await signIn(h, 'admin@example.test', 'mot-de-passe-admin', '198.51.100.1')).status).toBe(200);
  });

  it('takes as long for an account that does not exist', async () => {
    const h = await harness({}, undefined, { limits: { signInsPerQuarterHour: 1000 } });
    const time = async (email: string) => {
      const start = performance.now();
      for (let i = 0; i < 8; i++) await signIn(h, email, 'wrong');
      return performance.now() - start;
    };
    await time('admin@example.test');
    const [known, unknown] = [await time('admin@example.test'), await time('nobody@example.test')];
    expect(unknown).toBeGreaterThan(known / 3);
  });

  it('forgets the expired sessions', async () => {
    const h = await harness();
    issueToken(h.db, h.userIds.reader, 'session', 'old', new Date('2020-01-01'));
    const count = () => (h.db.prepare('SELECT COUNT(*) AS n FROM tokens').get() as { n: number }).n;
    expect(count()).toBe(4);
    issueToken(h.db, h.userIds.reader, 'session', 'new');
    expect(count()).toBe(4);
  });
});

describe('administrator given by a GitHub login', () => {
  it('stays with the first account, even when someone else takes the login', () => {
    const db = openDb(':memory:');
    const profile = (id: number, login: string) => ({ id, login, name: null, avatarUrl: null });
    expect(upsertGitHubUser(db, profile(1, 'boss'), true).role).toBe('admin');
    expect(upsertGitHubUser(db, profile(2, 'Boss'), true).role).toBe('reader');
    expect(upsertGitHubUser(db, profile(1, 'boss'), true).role).toBe('admin');
    // Renamed, and no longer listed: the role goes, and the login is free again.
    expect(upsertGitHubUser(db, profile(1, 'old-boss'), false).role).toBe('reader');
    expect(upsertGitHubUser(db, profile(2, 'boss'), true).role).toBe('admin');
  });
});

describe('what is sent and read', () => {
  it('refuses what is not JSON as the fault of the caller, not of the server', async () => {
    const h = await harness();
    const send = (type: string, raw: string) =>
      h.call('POST', '/api/v1/auth/login', { raw, headers: { 'content-type': type } });
    for (const [type, raw, status] of [
      ['application/json', '{', 400],
      ['text/plain', 'x', 415],
      ['application/x-www-form-urlencoded', 'a=b', 415],
    ] as const) {
      const answer = await send(type, raw);
      expect([answer.status, answer.body.error?.code], type).toEqual([status, 'VALIDATION']);
    }
  });

  it('refuses a large request, sooner when it comes from no one in particular', async () => {
    const h = await harness();
    const send = (kb: number, token?: string) =>
      h.call('POST', '/api/v1/installs', {
        body: { installs: 'x'.repeat(kb * 1024) },
        ...(token ? { token } : {}),
      });
    const refused = await send(33);
    expect([refused.status, refused.body.error.code]).toEqual([413, 'BODY_TOO_LARGE']);
    expect((await send(30)).status).toBe(400);
    expect((await send(33, h.tokens.reader)).status).toBe(400);
    expect((await send(257, h.tokens.reader)).status).toBe(413);
  });

  it('leaves out a version whose content would fill the memory', async () => {
    const repo = await gitRepo(demoPackage('1.0.0', { 'big.txt': 'x'.repeat(200_000) }), 'v1.0.0');
    const h = await harness({ 'github.com/acme/demo-pack': repo });
    expect((await inspectSource('acme/demo-pack', h.indexer)).versions).toHaveLength(1);
    await expect(inspectSource('acme/demo-pack', { ...h.indexer, maxBytes: 100_000 })).rejects.toThrow(
      /too large to be read/,
    );
  });

  it('weighs the folder of an extension, not the repository that holds it', async () => {
    const skill = '---\nname: one\ndescription: A skill.\n---\nText.\n';
    const files = { 'skills/one/SKILL.md': skill, 'skills/two/SKILL.md': skill.replace('one', 'two') };
    const repo = await gitRepo({ ...files, 'skills/two/big.txt': 'x'.repeat(200_000) }, 'v1.0.0');
    const h = await harness({ 'github.com/acme/many': repo });
    const limited = { ...h.indexer, maxBytes: 100_000 };
    const one = await inspectSource('acme/many/skills/one', limited);
    expect(one.versions.map((v) => v.version)).toEqual(['1.0.0']);
    // The rest of the repository is not read, not even for its hash.
    expect(one.versions[0]!.info.treeSha256).toBeUndefined();
    const whole = await inspectSource('acme/many/skills/one', h.indexer);
    expect(whole.versions[0]!.info.treeSha256).toMatch(/^sha256:/);
    expect((await inspectSource('acme/many/skills/two', h.indexer)).versions[0]!.info.treeSha256).toBe(
      whole.versions[0]!.info.treeSha256,
    );
    await expect(inspectSource('acme/many/skills/two', limited)).rejects.toThrow(/too large to be read/);
  });

  it('copies nothing when the disk is almost full, and erases the copies left unfinished', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ 'github.com/acme/demo-pack': repo });
    await expect(
      inspectSource('acme/demo-pack', { ...h.indexer, minFreeBytes: Number.MAX_SAFE_INTEGER }),
    ).rejects.toMatchObject({ status: 503, code: 'STORAGE_FULL' });
    const cache = await tmpDir();
    await removeUnfinishedCopies(cache);
    for (const name of ['abc', 'def.tmp-x1'])
      await mkdir(path.join(cache, 'git', name, 'objects'), { recursive: true });
    await removeUnfinishedCopies(cache);
    expect(await readdir(path.join(cache, 'git'))).toEqual(['abc']);
  });

  it('reads the same repository once at a time: the first copy is made without a clash', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    // A new copy each time: that is when two readings would get in each other's way.
    for (let round = 0; round < 12; round++) {
      const h = await harness({ 'github.com/acme/demo-pack': repo });
      const all = await Promise.allSettled([
        ...Array.from({ length: 3 }, () => inspectSource('acme/demo-pack', h.indexer)),
        inspectSource('./not-a-repository', h.indexer),
        inspectSource('acme/demo-pack', h.indexer),
      ]);
      expect(all.map((r) => r.status)).toEqual([...Array(3).fill('fulfilled'), 'rejected', 'fulfilled']);
    }
  });
});
