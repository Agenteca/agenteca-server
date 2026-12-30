import { git } from '@agenteca/core';
import Database from 'better-sqlite3';
import { stat } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { type Db, MIGRATIONS, openDb, refreshAll } from '../src/index.js';
import { packText, unpackText } from '../src/texts.js';
import { cleanupTmp, commit, demoPackage, gitRepo, harness, tmpDir } from './helpers.js';

afterAll(cleanupTmp);
const SKILL = '.apm/skills/review/SKILL.md';
const NOTES = '.apm/skills/review/notes.md';
const add = async (h: Awaited<ReturnType<typeof harness>>, source: string): Promise<number> =>
  (await h.call('POST', '/api/v1/packages', { token: h.tokens.editor, body: { source } })).body.package.id;
const count = (db: Db, table: string): number =>
  db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number;
const filesOf = async (h: Awaited<ReturnType<typeof harness>>, id: number, version: string) =>
  Object.fromEntries(
    (await h.call('GET', `/api/v1/packages/${id}/versions/${version}/files`)).body.files.map(
      (f: { path: string; content: string | null }) => [f.path, f.content],
    ),
  ) as Record<string, string | null>;
/** Texts that no file uses, and files that name a text which is not there: there is never one. */
const astray = (db: Db): number =>
  (db
    .prepare(
      'SELECT COUNT(*) FROM file_texts WHERE id NOT IN (SELECT text_id FROM package_files WHERE text_id > 0)',
    )
    .pluck()
    .get() as number) + (db.pragma('foreign_key_check') as unknown[]).length;

describe('the texts of the files', () => {
  it('come back as they were', () => {
    for (const text of ['', 'a', 'é 审查 हिन्दी 🙂\r\n\0', 'x'.repeat(300_000)])
      expect(unpackText(packText(text))).toBe(text);
    expect(unpackText(null)).toBeNull();
  });

  it('are kept once for all the versions and all the packages', async () => {
    const image = { '.apm/skills/review/logo.png': 'PNG\0\u0001' };
    const one = await gitRepo(demoPackage('1.0.0', image), 'v1.0.0');
    await commit(one, demoPackage('1.1.0'), 'v1.1.0');
    const two = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const h = await harness({ 'github.com/acme/one': one, 'github.com/acme/two': two });
    const id = await add(h, 'acme/one');
    // The agent is the same in both versions; the skill and the manifest name their version; the image has no text.
    expect([count(h.db, 'package_files'), count(h.db, 'file_texts')]).toEqual([8, 5]);
    const other = (
      await h.call('POST', '/api/v1/packages', {
        token: h.tokens.editor,
        body: { source: 'acme/two', name: 'two' },
      })
    ).body.package.id;
    expect([count(h.db, 'package_files'), count(h.db, 'file_texts')]).toEqual([11, 5]);

    const files = await filesOf(h, id, '1.0.0');
    expect(files[SKILL]).toContain('(v1.0.0)');
    expect(files['.apm/skills/review/logo.png']).toBeNull();
    expect((await filesOf(h, id, '1.1.0'))[SKILL]).toContain('(v1.1.0)');
    const detail = (await h.call('GET', `/api/v1/packages/${id}/versions/1.0.0`)).body.files;
    expect(detail.map((f: { hasContent: boolean }) => f.hasContent)).toEqual([true, true, false, true]);

    // A package that goes away leaves the texts that another one uses, and takes the others.
    expect((await h.call('DELETE', `/api/v1/packages/${id}`, { token: h.tokens.admin })).status).toBe(200);
    expect([count(h.db, 'package_files'), count(h.db, 'file_texts')]).toEqual([3, 3]);
    expect((await filesOf(h, other, '1.0.0'))[SKILL]).toContain('(v1.0.0)');
    await h.call('DELETE', `/api/v1/packages/${other}`, { token: h.tokens.admin });
    expect([count(h.db, 'package_files'), count(h.db, 'file_texts')]).toEqual([0, 0]);
  });

  it('are not written again when nothing has changed', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    const h = await harness({ 'github.com/acme/demo-pack': repo });
    const id = await add(h, 'acme/demo-pack');
    const all = () =>
      ['package_files', 'file_texts'].map((t) => h.db.prepare(`SELECT * FROM ${t} ORDER BY id`).all());
    h.db.prepare("UPDATE package_versions SET indexed_at = '2026-01-01T00:00:00.000Z'").run();
    const versions = () =>
      h.db
        .prepare('SELECT id, version, commit_sha, indexed_at FROM package_versions ORDER BY id')
        .all() as Array<{
        id: number;
        indexed_at: string;
      }>;
    const [before, first] = [all(), versions()];
    const written = h.db.prepare('SELECT total_changes()').pluck();
    const start = written.get() as number;
    expect(await refreshAll(h.db, h.indexer)).toEqual({ refreshed: 1, unchanged: 0, failed: [] });
    // The package and the date of its two versions.
    expect((written.get() as number) - start).toBe(3);
    expect(all()).toEqual(before);
    const now = versions();
    expect(now.map((v) => v.id)).toEqual(first.map((v) => v.id));
    expect(now.every((v) => v.indexed_at > '2026-01-02')).toBe(true);

    // A new version comes first in the list, and only its own texts are added.
    const texts = count(h.db, 'file_texts');
    await commit(repo, demoPackage('1.10.0'), 'v1.10.0');
    await refreshAll(h.db, h.indexer);
    expect(count(h.db, 'file_texts')).toBe(texts + 2);
    const list = (await h.call('GET', `/api/v1/packages/${id}/versions`)).body.items;
    expect(list.map((v: { version: string }) => v.version)).toEqual(['1.10.0', '1.1.0', '1.0.0']);
    expect(astray(h.db)).toBe(0);
  });

  it('follow a branch that moves: changed, renamed, exchanged, added and removed files', async () => {
    const extra = {
      [NOTES]: 'Some notes.\n',
      '.apm/skills/review/a.md': 'A\n',
      '.apm/skills/review/b.md': 'B\n',
    };
    const repo = await gitRepo(demoPackage('1.0.0', extra));
    const h = await harness({ 'github.com/acme/demo-pack': repo });
    const id = await add(h, 'acme/demo-pack');
    const version = h.db.prepare('SELECT id FROM package_versions').pluck();
    const same = version.get();
    await git(['mv', NOTES, '.apm/skills/review/renamed.md'], { cwd: repo });
    await commit(repo, {
      [SKILL]: '---\nname: review\ndescription: Another text.\n---\n\nRead.\n',
      '.apm/skills/review/a.md': 'B\n',
      '.apm/skills/review/b.md': 'A\n',
      '.apm/skills/review/new.md': 'New.\n',
    });
    await refreshAll(h.db, h.indexer);
    expect(version.all()).toEqual([same]);
    const files = await filesOf(h, id, 'main');
    expect(files).toMatchObject({
      '.apm/skills/review/renamed.md': 'Some notes.\n',
      '.apm/skills/review/a.md': 'B\n',
      '.apm/skills/review/b.md': 'A\n',
      '.apm/skills/review/new.md': 'New.\n',
    });
    expect(files[SKILL]).toContain('Another text.');
    expect(files[NOTES]).toBeUndefined();
    expect(count(h.db, 'file_texts')).toBe(Object.keys(files).length);
    expect(astray(h.db)).toBe(0);
  });

  it('are those of the last tag, when a version number changes tag', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), '1.0.0');
    const h = await harness({ 'github.com/acme/demo-pack': repo });
    const id = await add(h, 'acme/demo-pack');
    await git(['tag', '-d', '1.0.0'], { cwd: repo });
    await commit(repo, { [NOTES]: 'Added.\n' }, 'v1.0.0');
    await refreshAll(h.db, h.indexer);
    const list = (await h.call('GET', `/api/v1/packages/${id}/versions`)).body.items;
    expect(list.map((v: { ref: string }) => v.ref)).toEqual(['v1.0.0']);
    expect((await filesOf(h, id, '1.0.0'))[NOTES]).toBe('Added.\n');
    expect(astray(h.db)).toBe(0);
  });

  it('are kept by the migration, in a much smaller file', async () => {
    const file = `${await tmpDir()}/old.sqlite`;
    const old = new Database(file);
    old.function('text_hash', (text) => text);
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const [i, m] of MIGRATIONS.slice(0, 16).entries()) {
      old.exec(m);
      old.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(i + 1, 'then');
    }
    old.exec(`
      INSERT INTO catalogs (id, slug, name, visibility, created_at) VALUES (1, 'default', 'C', 'public', 'then');
      INSERT INTO packages (id, catalog_id, name, source, tools, tags, status, created_at, updated_at)
        VALUES (7, 1, 'old', 'acme/old', '[]', '[]', 'published', 'then', 'then');
    `);
    const version = old.prepare(
      "INSERT INTO package_versions (id, package_id, version, ref, summary, indexed_at) VALUES (?, 7, ?, ?, '{}', 'then')",
    );
    const insert = old.prepare(
      'INSERT INTO package_files (version_id, path, size, sha256, content) VALUES (?, ?, ?, ?, ?)',
    );
    const long = 'The same long text. '.repeat(20_000);
    for (let v = 1; v <= 10; v++) {
      version.run(v, `1.${v}.0`, `v1.${v}.0`);
      insert.run(v, 'long.md', long.length, 'same', long);
      insert.run(v, 'version.md', 5, `text ${v}`, `1.${v}.0`);
      insert.run(v, 'empty.md', 0, 'empty', '');
      insert.run(v, 'image.png', 9, 'image', null);
    }
    const texts = (db: Db, sql: string) => db.prepare(sql).raw().all() as Array<[number, string, unknown]>;
    const before = texts(old, 'SELECT id, path, content FROM package_files ORDER BY id');
    old.close();
    const size = (await stat(file)).size;

    const db = openDb(file);
    const after = texts(
      db,
      'SELECT f.id, f.path, t.content FROM package_files f LEFT JOIN file_texts t ON t.id = f.text_id ORDER BY f.id',
    );
    expect(after.map(([id, path, content]) => [id, path, unpackText(content as Buffer | null)])).toEqual(
      before,
    );
    expect(count(db, 'file_texts')).toBe(12);
    expect((await stat(file)).size).toBeLessThan(size / 5);
    db.prepare('DELETE FROM packages WHERE id = 7').run();
    expect(count(db, 'file_texts')).toBe(0);
    db.close();
    // Opened again: nothing left to do.
    openDb(file).close();
  });
});
