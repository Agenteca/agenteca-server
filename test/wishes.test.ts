import { afterAll, describe, expect, it } from 'vitest';
import { forgetOldCounts } from '../src/visits.js';
import { recordWish, wishWords } from '../src/wishes.js';
import { cleanupTmp, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const SITE = 'https://hub.example.test';
const SOURCE = 'github.com/acme/demo-pack';
const MOVE = 'Help me prepare a house move';

async function site(extra = {}) {
  const h = await harness({ [SOURCE]: await gitRepo(demoPackage('1.0.0'), 'v1.0.0') }, undefined, {
    visitCounts: true,
    webUrl: SITE,
    callerAddress: (c) => c.req.header('x-test-caller'),
    ...extra,
  });
  const from = (caller: string, headers = {}) => ({
    headers: { 'x-test-caller': caller, 'user-agent': FIREFOX, origin: SITE, ...headers },
  });
  const wish = (words: unknown, caller = '203.0.113.1', headers = {}, language = 'en') =>
    h.call('POST', '/api/v1/wishes', { body: { words, language }, ...from(caller, headers) });
  const metoo = (id: number, caller = '203.0.113.1', headers = {}) =>
    h.call('POST', `/api/v1/wishes/${id}/votes`, from(caller, headers));
  const shown = async (lang = 'en') => (await h.call('GET', `/api/v1/wishes?lang=${lang}`)).body.items;
  const all = async () => (await h.call('GET', '/api/v1/wishes/all', { token: h.tokens.admin })).body.items;
  const show = (id: number, body: unknown, token = h.tokens.admin) =>
    h.call('PUT', `/api/v1/wishes/${id}`, { token, body });
  return { h, wish, metoo, shown, all, show };
}

describe('what people would like help with', () => {
  it('is read by the team before anyone else sees it, and does not say who wrote it', async () => {
    const { h, wish, shown, all, show } = await site();
    expect(await shown()).toEqual([]);
    expect(await wish(`  ${MOVE.replace(' a ', '\n a  ')} `)).toMatchObject({
      status: 202,
      body: { received: true },
    });
    expect(await shown()).toEqual([]);
    const [row] = await all();
    expect(row).toMatchObject({ words: MOVE, language: 'en', votes: 1, waiting: true, packages: [] });
    const everything = JSON.stringify(h.db.prepare('SELECT * FROM wishes').all());
    for (const who of ['203.0.113.1', 'Firefox']) expect(everything).not.toContain(who);

    expect((await show(row.id, { packages: [] })).body).toMatchObject({ waiting: false });
    expect(await shown()).toEqual([
      {
        id: row.id,
        words: MOVE,
        language: 'en',
        votes: 1,
        day: new Date().toISOString().slice(0, 10),
        packages: [],
      },
    ]);
  });

  it('is answered with packages of the catalog, which leave the answer when they leave the catalog', async () => {
    const { h, wish, shown, all, show } = await site();
    const added = await h.call('POST', '/api/v1/packages', {
      token: h.tokens.editor,
      body: { source: SOURCE },
    });
    const { id, name } = added.body.package;
    await wish(MOVE);
    const [row] = await all();
    expect((await show(row.id, { packages: ['no-such-package'] })).status).toBe(422);
    expect((await show(row.id, { packages: [name, name] })).status).toBe(200);
    expect((await shown())[0].packages).toEqual([{ id, name, title: null }]);
    await h.call('PUT', `/api/v1/packages/${id}/titles`, {
      token: h.tokens.editor,
      body: { en: 'Prepare a move', fr: 'Préparer un déménagement' },
    });
    expect((await shown('fr'))[0].packages[0].title).toBe('Préparer un déménagement');
    await h.call('POST', `/api/v1/packages/${id}/remove`, {
      token: h.tokens.admin,
      body: { reason: 'test' },
    });
    expect((await shown())[0].packages).toEqual([]);
  });

  it('is there once, and counts those who want the same', async () => {
    const { h, wish, metoo, shown, all, show } = await site();
    await wish(MOVE);
    await wish(MOVE);
    await wish(`${MOVE.toUpperCase()} !`, '198.51.100.7');
    const [row, more] = await all();
    expect(more).toBeUndefined();
    expect(row.votes).toBe(2);
    expect((await metoo(row.id)).status).toBe(404);
    await show(row.id, { packages: [] });
    expect((await shown())[0].votes).toBe(2);
    expect((await metoo(row.id, '192.0.2.9')).body).toEqual({ votes: 3 });
    expect((await metoo(row.id, '192.0.2.9')).body).toEqual({ votes: 3 });
    expect((await shown())[0].votes).toBe(3);
    expect((await metoo(9999)).status).toBe(404);
    expect(h.db.prepare('SELECT COUNT(*) FROM wishes').pluck().get()).toBe(1);
  });

  it('forgets what the team took out of the sentence', async () => {
    const { h, wish, all, show } = await site();
    await wish('Help Jane Roe of Springfield write to her landlord');
    await wish('Write to my landlord', '198.51.100.7');
    const [jane] = await all();
    expect((await show(jane.id, { words: 'write to my landlord.', packages: [] })).status).toBe(409);
    expect((await show(jane.id, { words: 'see www.example.org', packages: [] })).status).toBe(400);
    expect((await show(jane.id, { words: 'Write a letter to a landlord', packages: [] })).status).toBe(200);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM wishes').all())).not.toMatch(/jane/i);
  });

  it('is shown, answered and erased by the administrators alone', async () => {
    const { h, wish, all, show } = await site();
    await wish(MOVE);
    const [row] = await all();
    for (const [token, status] of [
      [undefined, 401],
      [h.tokens.editor, 403],
    ] as const) {
      const as = token ? { token } : {};
      expect((await h.call('GET', '/api/v1/wishes/all', as)).status).toBe(status);
      expect(
        (await h.call('PUT', `/api/v1/wishes/${row.id}`, { ...as, body: { packages: [] } })).status,
      ).toBe(status);
      expect((await h.call('DELETE', `/api/v1/wishes/${row.id}`, as)).status).toBe(status);
    }
    const erase = () => h.call('DELETE', `/api/v1/wishes/${row.id}`, { token: h.tokens.admin });
    expect((await erase()).status).toBe(200);
    expect((await erase()).status).toBe(404);
    expect((await show(row.id, { packages: [] })).status).toBe(404);
    expect(await all()).toEqual([]);
  });

  it('refuses what can lead to a person, and what says nothing', async () => {
    const { wish, all } = await site();
    for (const words of [
      'Write to jane@example.org for me',
      'Look at https://example.org/page',
      'See www.example.org please',
      'Call 06 12 34 56 78 for me',
      '٠١٢٣٤٥ اكتب رسالة',
      '1234 !!',
      'x'.repeat(201),
      '',
      3,
    ])
      expect((await wish(words)).status, String(words)).toBe(400);
    expect((await wish(MOVE, '203.0.113.1', {}, 'xx')).status).toBe(400);
    expect(await all()).toEqual([]);
    expect(wishWords('写一封辞职信')).toBe('写一封辞职信');
    expect(wishWords('Plan\u0000 a trip\u202e for 2027')).toBe('Plan a trip for 2027');
  });

  it('comes from the site alone, a few a day, and only where the server counts', async () => {
    const { wish, metoo } = await site();
    expect((await wish(MOVE, '203.0.113.1', { origin: 'https://elsewhere.example' })).status).toBe(404);
    expect((await wish(MOVE, '203.0.113.1', { 'user-agent': 'curl/8' })).status).toBe(404);
    expect((await metoo(1, '203.0.113.1', { origin: 'https://elsewhere.example' })).status).toBe(404);
    for (const n of ['one', 'two', 'three'])
      expect((await wish(`Learn to cook, part ${n}`)).status).toBe(202);
    expect((await wish('Learn to cook, part four')).status).toBe(429);
    expect((await wish('Learn to cook, part two')).status).toBe(202);
    const off = await site({ visitCounts: false });
    expect((await off.wish(MOVE)).status).toBe(404);
    expect(await off.shown()).toEqual([]);
  });

  it('stops when too many wait, and leaves in time', async () => {
    const { h, all, show } = await site();
    const sent = new Date('2026-01-01T10:00:00Z');
    for (let n = 0; n < 300; n++) expect(recordWish(h.db, `idea number ${n}`, 'en', sent)).toBe(true);
    expect(recordWish(h.db, 'one more idea', 'en', sent)).toBe(false);
    expect(recordWish(h.db, 'Idea number 7.', 'en', sent)).toBe(true);
    const seven = (await all()).find((w: { votes: number }) => w.votes === 2);
    await show(seven.id, { packages: [] });
    forgetOldCounts(h.db, new Date('2026-01-31T10:00:00Z'));
    expect(await all()).toHaveLength(300);
    forgetOldCounts(h.db, new Date('2026-02-01T10:00:00Z'));
    expect(await all()).toHaveLength(1);
    forgetOldCounts(h.db, new Date('2027-01-02T10:00:00Z'));
    expect(await all()).toEqual([]);
  });
});
