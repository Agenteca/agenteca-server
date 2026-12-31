import { FAILURE_REASONS } from '@agenteca/core';
import { afterAll, describe, expect, it } from 'vitest';
import { recordOutcome, REASONS } from '../src/outcomes.js';
import { recordRequest, requestedWords } from '../src/requests.js';
import {
  countedPage,
  forgetOldCounts,
  isProgram,
  languageOf,
  recordVisit,
  siteName,
  VisitGuard,
  visitReport,
} from '../src/visits.js';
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
    // The name or the number: one page, counted under its number.
    await seen({ page: '/packages/demo-pack' });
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
    // The steps from the site to an install, day by day.
    const steps = (d: { home: number; extensions: number; installClicks: number }) => [
      d.home,
      d.extensions,
      d.installClicks,
    ];
    expect(steps(report.body.days.at(-1))).toEqual([2, 1, 1]);
    expect(steps(report.body.days[0])).toEqual([0, 0, 0]);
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
      '/packages/no-such-package',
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

  it('count a search that finds nothing without its words, and the language once a day', async () => {
    const { h, seen, rows } = await site();
    await seen({ page: '/', missed: true, language: 'fr-CA' });
    await seen({ page: '/', missed: true, language: 'fr-CA' });
    // Another page has no search; a language that does not exist is not one.
    await seen({ page: '/guide', missed: true, language: 'xx' }, '198.51.100.7');
    expect(rows()).toEqual([
      { kind: 'language', name: 'fr', page: '', count: 1 },
      { kind: 'missed', name: '', page: '', count: 2 },
      { kind: 'page', name: '', page: '/', count: 2 },
      { kind: 'page', name: '', page: '/guide', count: 1 },
      { kind: 'visitor', name: '', page: '', count: 2 },
    ]);
    const report = await h.call('GET', '/api/v1/visits?days=1', { token: h.tokens.admin });
    expect(report.body.languages).toEqual([{ language: 'fr', count: 1 }]);
    expect(report.body.days.at(-1)).toMatchObject({ pages: 3, missed: 2 });
    expect([
      languageOf('EN'),
      languageOf('zh-Hant-TW'),
      languageOf('english'),
      languageOf(undefined),
    ]).toEqual(['en', 'zh', undefined, undefined]);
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
    expect(countedPage(h.db, '/guide/', () => 1)).toBe('/guide');
    expect(countedPage(h.db, '/authors/acme', () => 1)).toBe('/authors');
    expect(countedPage(h.db, '/packages/12', () => undefined)).toBeUndefined();
    expect(countedPage(h.db, '/packages/Demo/x', () => 1)).toBeUndefined();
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

describe('requests for extensions', () => {
  const ask = (
    h: Awaited<ReturnType<typeof site>>['h'],
    words: unknown,
    caller = '203.0.113.1',
    headers = {},
  ) =>
    h.call('POST', '/api/v1/requests', {
      body: { words },
      headers: { 'x-test-caller': caller, 'user-agent': FIREFOX, origin: SITE, ...headers },
    });
  const kept = (h: Awaited<ReturnType<typeof site>>['h']) =>
    h.db.prepare('SELECT words, count FROM extension_requests ORDER BY words').all();

  it('keep the words that a person chose to send, and how many asked', async () => {
    const { h } = await site();
    expect((await ask(h, '  Relire un   Contrat ')).body).toEqual({ received: true });
    // Twice from the same person: once. From another one: two.
    expect((await ask(h, 'relire un contrat')).body).toEqual({ received: true });
    expect((await ask(h, 'Relire un contrat', '198.51.100.7')).status).toBe(202);
    expect(kept(h)).toEqual([{ words: 'relire un contrat', count: 2 }]);
    const everything = JSON.stringify(h.db.prepare('SELECT * FROM extension_requests').all());
    for (const who of ['203.0.113.1', '198.51.100.7', 'Firefox']) expect(everything).not.toContain(who);

    const today = new Date().toISOString().slice(0, 10);
    const report = await h.call('GET', '/api/v1/visits', { token: h.tokens.admin });
    expect(report.body.requests).toEqual([{ words: 'relire un contrat', count: 2, lastDay: today }]);
  });

  it('refuse what can lead to a person, and what is too long', async () => {
    const { h } = await site();
    for (const words of [
      'write to jane@example.org',
      'https://example.org/page',
      'www.example.org',
      'call 06 12 34 56 78',
      '٠١٢٣٤٥',
      '!!',
      'x'.repeat(101),
      '',
      3,
    ])
      expect((await ask(h, words)).status, String(words)).toBe(400);
    expect(kept(h)).toEqual([]);
    expect(requestedWords('Excel 2026\u0000\u202e')).toBe('excel 2026');
  });

  it('come from the site alone, a few a day, and only where the server counts', async () => {
    const { h } = await site();
    expect((await ask(h, 'pdf', '203.0.113.1', { origin: 'https://elsewhere.example' })).status).toBe(404);
    expect((await ask(h, 'pdf', '203.0.113.1', { 'user-agent': 'curl/8' })).status).toBe(404);
    for (let n = 0; n < 10; n++) expect((await ask(h, `idea ${n}`)).status).toBe(202);
    expect((await ask(h, 'one more')).status).toBe(429);
    expect((await ask(h, 'idea 3')).status).toBe(202);
    expect(kept(h)).toHaveLength(10);
    const off = await site({ visitCounts: false });
    expect((await ask(off.h, 'pdf')).status).toBe(404);
  });

  it('count the IPv6 addresses of one subscriber as one', async () => {
    const { h, seen, rows } = await site();
    const added = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    const home = (n: number) => `2001:db8:12:34::${n}`;
    const count = async (path: string, body: unknown, n: number) =>
      (await h.call('POST', path, { body, headers: { 'x-test-caller': home(n) } })).body.counted;
    const { name } = added.body.package;
    const installs = { installs: [{ name, tool: 'claude' }] };
    const outcomes = { outcomes: [{ name, tool: 'claude' }] };
    for (const [path, body] of [
      ['/api/v1/installs', installs],
      ['/api/v1/outcomes', outcomes],
    ] as const)
      expect([await count(path, body, 1), await count(path, body, 2)]).toEqual([1, 0]);
    for (let n = 0; n < 10; n++) expect((await ask(h, `idea ${n}`, home(n))).status).toBe(202);
    expect((await ask(h, 'one more', home(11))).status).toBe(429);
    await seen({ page: '/' }, home(1));
    await seen({ page: '/' }, home(2));
    await seen({ page: '/' }, '2001:db8:12:35::1');
    expect(rows()).toContainEqual({ kind: 'visitor', name: '', page: '', count: 2 });
  });

  it('stop at 500 different ones a day, and leave after a year', async () => {
    const { h } = await site();
    const old = new Date('2026-01-01T10:00:00Z');
    for (let n = 0; n < 500; n++) expect(recordRequest(h.db, `idea ${n}`, old)).toBe(true);
    expect(recordRequest(h.db, 'one more', old)).toBe(false);
    expect(recordRequest(h.db, 'idea 7', old)).toBe(true);
    forgetOldCounts(h.db, new Date('2027-01-01T10:00:00Z'));
    expect(kept(h)).toHaveLength(500);
    forgetOldCounts(h.db, new Date('2027-01-02T10:00:00Z'));
    expect(kept(h)).toEqual([]);
  });
});

describe('failures and removals', () => {
  const tell = (h: Awaited<ReturnType<typeof site>>['h'], outcomes: unknown[], caller = '203.0.113.1') =>
    h.call('POST', '/api/v1/outcomes', { body: { outcomes }, headers: { 'x-test-caller': caller } });

  it('are totals per package, tool and reason, that the administrators read', async () => {
    const { h } = await site();
    const { id } = (
      await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: SOURCE } })
    ).body.package as { id: number };
    const failure = { name: 'demo-pack', version: '1.0.0', tool: 'claude', reason: 'conflict' };
    expect((await tell(h, [failure, { name: 'demo-pack', tool: 'cursor' }])).body.counted).toBe(2);
    // The same computer the same day; then another one, before its tools were known.
    expect((await tell(h, [failure])).body.counted).toBe(0);
    expect((await tell(h, [{ name: 'demo-pack', reason: 'not-found' }], '198.51.100.7')).body.counted).toBe(
      1,
    );
    // Neither a reason nor a tool; a reason or a tool that does not exist; an unknown package.
    const wrong = [
      { name: 'demo-pack' },
      { name: 'demo-pack', tool: 'claude', reason: 'EACCES /home/jane' },
      { name: 'demo-pack', tool: 'nowhere', reason: 'conflict' },
      { name: 'nothing-like-it', tool: 'claude', reason: 'conflict' },
    ];
    expect((await tell(h, wrong, '198.51.100.8')).body.counted).toBe(0);
    expect((await tell(h, [])).status).toBe(400);

    const stored = h.db.prepare('SELECT * FROM package_outcomes ORDER BY outcome').all();
    const today = new Date().toISOString().slice(0, 10);
    expect(stored).toEqual([
      { day: today, package_id: id, tool: 'claude', outcome: 'conflict', count: 1 },
      { day: today, package_id: id, tool: '', outcome: 'not-found', count: 1 },
      { day: today, package_id: id, tool: 'cursor', outcome: 'removed', count: 1 },
    ]);
    // A failure is not an install.
    expect((await h.call('GET', `/api/v1/packages/${id}`)).body.installs).toBe(0);

    const page = `/packages/${id}`;
    const report = await h.call('GET', '/api/v1/visits', { token: h.tokens.admin });
    expect(report.body.failures).toEqual([
      { page, name: 'demo-pack', tool: null, reason: 'not-found', count: 1 },
      { page, name: 'demo-pack', tool: 'claude', reason: 'conflict', count: 1 },
    ]);
    expect(report.body.removals).toEqual([{ page, name: 'demo-pack', tool: 'cursor', count: 1 }]);
    expect((await h.call('GET', '/api/v1/packages')).body.items[0]).not.toHaveProperty('failures');
  });

  it('know the same reasons as ahub, and leave after two years', async () => {
    expect(REASONS).toEqual(FAILURE_REASONS);
    const { h } = await site();
    const { id } = (
      await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source: SOURCE } })
    ).body.package as { id: number };
    recordOutcome(h.db, id, { tool: 'claude' }, new Date('2024-01-01T10:00:00Z'));
    recordOutcome(h.db, id, { tool: 'claude' }, new Date('2026-12-29T10:00:00Z'));
    forgetOldCounts(h.db, new Date('2026-12-29T10:00:00Z'));
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM package_outcomes').get()).toEqual({ n: 1 });
  });
});
