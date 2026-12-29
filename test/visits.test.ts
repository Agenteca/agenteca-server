import { afterAll, describe, expect, it } from 'vitest';
import { countedPage, isProgram, recordVisit, siteName, VisitGuard, visitReport } from '../src/visits.js';
import { cleanupTmp, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const SITE = 'https://hub.example.test';
const SOURCE = 'github.com/acme/demo-pack';

async function site(extra = {}) {
  const h = await harness({ [SOURCE]: await gitRepo(demoPackage('1.0.0'), 'v1.0.0') }, undefined, {
    visitCounts: true,
    webUrl: SITE,
    callerAddress: (c) => c.req.header('x-test-caller'),
    ...extra,
  });
  const seen = (body: unknown, caller = '203.0.113.1', headers: Record<string, string> = {}) =>
    h.call('POST', '/api/v1/visits', {
      body,
      headers: { 'x-test-caller': caller, 'user-agent': FIREFOX, origin: SITE, ...headers },
    });
  const rows = () =>
    h.db.prepare('SELECT kind, name, page, count FROM site_counts ORDER BY kind, name, page').all();
  return { h, seen, rows };
}

describe('visits of the site', () => {
  it('are totals per day, in which nothing says who came', async () => {
    const { h, seen, rows } = await site();
    const added = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    expect(added.status).toBe(201);
    const page = `/packages/${added.body.package.id}`;
    expect((await seen({ page: '/', from: 'www.Google.com' })).status).toBe(204);
    await seen({ page });
    await seen({ page, click: 'install' });
    await seen({ page: '/', from: 'news.example.org' }, '198.51.100.7');
    expect(rows()).toEqual([
      { kind: 'click', name: 'install', page, count: 1 },
      { kind: 'from', name: 'google.com', page: '', count: 1 },
      { kind: 'from', name: 'news.example.org', page: '', count: 1 },
      { kind: 'page', name: '', page: '/', count: 2 },
      { kind: 'page', name: '', page, count: 1 },
      { kind: 'visitor', name: '', page: '', count: 2 },
    ]);
    const everything = JSON.stringify(h.db.prepare('SELECT * FROM site_counts').all());
    for (const kept of ['203.0.113.1', '198.51.100.7', 'Firefox']) expect(everything).not.toContain(kept);

    const report = await h.call('GET', '/api/v1/visits?days=7', { token: h.tokens.admin });
    expect(report.body).toMatchObject({
      counting: true,
      pages: [
        { page: '/', name: null, count: 2 },
        { page, name: 'demo-pack', count: 1 },
      ],
      clicks: [{ click: 'install', count: 1 }],
      installClicks: [{ page, name: 'demo-pack', count: 1 }],
      from: [
        { site: 'google.com', count: 1 },
        { site: 'news.example.org', count: 1 },
      ],
      accounts: { total: 3, recent: 3 },
      spaces: { total: 0, recent: 0 },
    });
    expect(report.body.days).toHaveLength(7);
    expect(report.body.days.at(-1)).toMatchObject({ visitors: 2, pages: 3, clicks: 1, installs: 0 });
  });

  it('are read by the administrators only', async () => {
    const { h } = await site();
    expect((await h.call('GET', '/api/v1/visits')).status).toBe(401);
    expect((await h.call('GET', '/api/v1/visits', { token: h.tokens.editor })).status).toBe(403);
  });

  it('leave out programs, other sites, and the addresses that are not public pages', async () => {
    const { h, seen, rows } = await site();
    await seen({ page: '/' }, '203.0.113.1', { 'user-agent': 'Googlebot/2.1' });
    await seen({ page: '/' }, '203.0.113.1', { origin: 'https://elsewhere.example' });
    for (const page of [
      '/packages/999',
      '/spaces/acme',
      '/account',
      '/moderation',
      '/nothing',
      '/collections/none',
    ])
      expect((await seen({ page })).status).toBe(204);
    // A private catalog does not show in the totals either.
    h.db.prepare("UPDATE catalogs SET visibility = 'private'").run();
    expect(rows()).toEqual([]);
    expect((await seen({ page: '/', click: 'the words typed' })).status).toBe(400);
  });

  it('are not counted unless the server is told to, nor on the server of a company', async () => {
    const { h, seen, rows } = await site({ visitCounts: false });
    expect((await seen({ page: '/' })).status).toBe(204);
    expect(rows()).toEqual([]);
    expect((await h.call('GET', '/api/v1/auth/providers')).body.visits).toBe(false);
    expect((await h.call('GET', '/api/v1/visits', { token: h.tokens.admin })).body.counting).toBe(false);
  });

  it('count someone once a day, and stop someone who sends too much', () => {
    const guard = new VisitGuard(3, 2);
    const monday = new Date('2026-12-28T10:00:00Z');
    expect(guard.accept('203.0.113.1', FIREFOX, monday)).toBe('new');
    expect(guard.accept('203.0.113.1', FIREFOX, monday)).toBe('known');
    expect(guard.accept('203.0.113.1', FIREFOX, monday)).toBe('known');
    expect(guard.accept('203.0.113.1', FIREFOX, monday)).toBeUndefined();
    expect(guard.accept('203.0.113.1', 'another browser', monday)).toBe('new');
    expect(guard.accept('203.0.113.2', FIREFOX, monday)).toBeUndefined();
    expect(guard.accept('203.0.113.1', FIREFOX, new Date('2026-12-29T00:00:01Z'))).toBe('new');
  });

  it('forget the days that are too old', async () => {
    const { h, rows } = await site();
    recordVisit(h.db, { page: '/', first: true }, new Date('2024-01-01T10:00:00Z'));
    recordVisit(h.db, { page: '/guide', first: true }, new Date('2026-12-29T10:00:00Z'));
    expect(rows()).toEqual([
      { kind: 'page', name: '', page: '/guide', count: 1 },
      { kind: 'visitor', name: '', page: '', count: 1 },
    ]);
    const { days } = visitReport(h.db, 2, new Date('2026-12-30T10:00:00Z'));
    expect(days.map((d) => [d.day, d.visitors])).toEqual([
      ['2026-12-29', 1],
      ['2026-12-30', 0],
    ]);
  });

  it('name a page by its path and a site by its name alone', async () => {
    const { h } = await site();
    expect(countedPage(h.db, '/guide/', () => true)).toBe('/guide');
    expect(countedPage(h.db, '/authors/acme', () => true)).toBe('/authors');
    expect(countedPage(h.db, '/packages/12', () => false)).toBeUndefined();
    expect(siteName('www.Example.org')).toBe('example.org');
    for (const wrong of [
      undefined,
      '',
      'localhost',
      'a b.org',
      'example.org/page?q=1',
      `${'a'.repeat(90)}.org`,
    ])
      expect(siteName(wrong)).toBeUndefined();
    expect(isProgram(FIREFOX)).toBe(false);
    expect(isProgram(undefined)).toBe(true);
  });
});
